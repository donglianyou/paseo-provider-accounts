import { endpoint } from "./gateway-access";
import {
  effectiveSettings,
  resolveAccessConfig,
  readAccessConfig,
  type CatalogConfig,
} from "./access-config";
import {
  bounds,
  defaultTuning,
  localGateway,
  channelProfiles,
  tuningFields,
} from "../shared/access-config";
import { mcpCall } from "./gateway-mcp";
import { dirname, join } from "node:path";
import { changeKey, hash, storedKey } from "./gateway-keys";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";
import {
  withinLimits,
  gatewaySettings,
  type GatewayCommand,
  type GatewayState,
  type GatewaySettings,
} from "../shared/gateway";
import { writeFileAtomic } from "./account-storage";
import { GatewayError, dispatch, type GatewayRoute } from "./gateway-routes";

const savedState = z.object({
  settings: gatewaySettings,
  keys: z.array(storedKey).max(bounds.limits.keys.max),
});
type Saved = z.infer<typeof savedState>;
type Directory = Map<string, GatewayRoute>;

function loginExpired(route: GatewayRoute) {
  return route.kind === "agent" && (
    (route.loginDeadline !== undefined && route.loginDeadline <= Date.now()) ||
    route.loginRejected?.() === true
  );
}

function indexRoutes(routes: GatewayRoute[]): Directory {
  const directory: Directory = new Map();
  for (const route of routes) {
    if (!directory.has(route.id)) directory.set(route.id, route);
  }
  return directory;
}
function reduced(previous: GatewaySettings, next: GatewaySettings) {
  const models = new Set(next.models);
  return (
    previous.models.some((id) => !models.has(id)) ||
    previous.hosts?.some((id) => !next.hosts?.includes(id)) ||
    previous.origins.some((origin) => !next.origins.includes(origin))
  );
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function body(req: IncomingMessage, signal: AbortSignal, maxMiB: number, mcp = false) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json")
    throw new GatewayError(415, "expected_json");
  const limit = maxMiB * 1024 * 1024;
  if (Number(req.headers["content-length"]) > limit)
    throw new GatewayError(413, "request_too_large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (signal.aborted) throw new GatewayError(503, "request_cancelled");
    size += chunk.length;
    if (size > limit) throw new GatewayError(413, "request_too_large");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (mcp) return value as Record<string, unknown>;
    if (
      typeof value === "object" &&
      value &&
      typeof value.model === "string" &&
      (value.stream === undefined || typeof value.stream === "boolean")
    )
      return value as Record<string, unknown>;
  } catch {
    /* Invalid JSON is a client error. */
  }
  throw new GatewayError(400, "invalid_request");
}

export class Gateway {
  private config = resolveAccessConfig({}, {});
  private state: Saved = { settings: this.config.initial, keys: [] };
  private configIssue?: GatewayState["configIssue"];
  private storedPort = localGateway.port;
  private forStorage(next: Saved) {
    const { settings } = next;
    const { profile } = this.config;
    const tuning = Object.fromEntries(
      tuningFields
        .filter((key) => settings.tuning?.[key] !== profile.initialTuning[key])
        .map((key) => [key, settings.tuning?.[key]]),
    );
    return {
      ...next,
      settings: {
        ...settings,
        port: profile.pinnedPort === undefined ? settings.port : this.storedPort,
        tuning,
      },
    };
  }
  private tuning = defaultTuning;
  private applyState(next: Saved) {
    this.state = next;
    this.tuning = { ...defaultTuning, ...next.settings.tuning };
    this.rebuildGrants();
  }
  private get catalogConfig(): CatalogConfig {
    return {
      workspace: this.config.profile.workspace,
      providers: this.config.providers,
      peerDeadline: this.tuning.peerDeadline,
      agentTimeoutMs: this.config.profile.limits.timeout * 1000,
    };
  }
  private usage = new Map<string, { calls: number; lastUsed: number }>();
  private keysByDigest = new Map<string, Saved["keys"][number]>();
  private grants = new Map<string, Set<string>>();
  private peerKeys = new Set<string>();
  // Only metadata for the access panel, never used for dispatch.
  private displayed?: GatewayState["routes"];
  private rebuildGrants() {
    const global = new Set(this.state.settings.models);
    this.keysByDigest.clear();
    this.peerKeys.clear();
    for (const key of this.state.keys) {
      this.keysByDigest.set(key.digest, key);
      if (
        key.agents &&
        key.channels &&
        !key.localOnly &&
        (key.models ?? this.state.settings.models).some(
          (id) => id.startsWith("agent/remote~") && global.has(id),
        )
      )
        this.peerKeys.add(key.id);
    }
    this.grants = new Map(
      this.state.keys.map((key) => [
        key.id,
        key.models ? new Set(key.models.filter((id) => global.has(id))) : global,
      ]),
    );
  }
  private server?: Server;
  private problem: GatewayState["problem"] = null;
  private pending = Promise.resolve();
  private cache?: { all: boolean; until: number; routes: Promise<Directory> };
  private active = new Map<AbortController, string>();
  private limits = new Map<string, { until: number; count: number }>();
  private metrics = { success: 0, failed: 0, lastMs: 0, lastStatus: 0 };
  constructor(
    private file: string,
    private catalog: (
      models: string[] | undefined,
      options: CatalogConfig,
    ) => Promise<GatewayRoute[]>,
    private peers?: (ids: string[], options: CatalogConfig) => Promise<GatewayRoute[]>,
    private keyFile = join(dirname(file), "gateway.key"),
  ) {}

  private serial<T>(operation: () => Promise<T>) {
    const result = this.pending.then(operation);
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  start() {
    return this.serial(async () => {
      try {
        this.config = await readAccessConfig(this.file, process.env);
      } catch {
        this.problem = "storage";
        this.configIssue = "file";
        return;
      }
      this.applyState({ settings: this.config.initial, keys: [] });
      try {
        const saved = savedState.parse(JSON.parse(await readFile(this.file, "utf8")));
        this.storedPort = saved.settings.port;
        this.applyState({ ...saved, settings: effectiveSettings(this.config, saved.settings) });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.problem = "storage";
        return;
      }
      if (!withinLimits(this.state.settings, this.config.profile)) {
        this.configIssue = "limits";
        return;
      }
      if (this.state.settings.enabled) {
        try {
          this.server = await this.listen(this.state.settings.port);
        } catch {
          this.problem = "port";
        }
      }
    });
  }

  invalidate(preserveView = false) {
    if (!preserveView) this.displayed = undefined;
    this.cache = undefined;
    this.remoteCache = undefined;
  }
  private remoteCache?: { until: number; routes: Promise<Directory> };
  private remoteRoutes() {
    const ids = this.state.settings.hosts;
    if (!ids?.length || !this.peers || ids.length > this.config.profile.limits.hosts)
      return Promise.resolve(new Map<string, GatewayRoute>());
    if (!this.remoteCache || this.remoteCache.until <= Date.now()) {
      this.remoteCache = {
        until: Date.now() + this.tuning.peerCache * 1000,
        routes: this.peers(ids, this.catalogConfig)
          .then(indexRoutes)
          .catch(() => new Map<string, GatewayRoute>()),
      };
    }
    return this.remoteCache.routes;
  }
  private routes(all = false) {
    if (this.cache && (!all || this.cache.all) && this.cache.until > Date.now())
      return this.cache.routes;
    let timer: NodeJS.Timeout;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new GatewayError(504, "catalog_timeout")),
        this.tuning.catalogDeadline,
      );
      timer.unref();
    });
    const routes = Promise.race([
      this.catalog(all ? undefined : this.state.settings.models, this.catalogConfig),
      deadline,
    ])
      .then(indexRoutes)
      .finally(() => clearTimeout(timer))
      .catch((error) => {
        if (this.cache?.routes === routes) this.invalidate();
        throw error;
      });
    this.cache = { all, routes, until: Date.now() + this.tuning.modelCache * 1000 };
    return routes;
  }

  private applyListener(previous: GatewaySettings, replacement?: Server) {
    const { settings } = this.state;
    this.problem = null;
    this.configIssue = undefined;
    this.invalidate();
    if (!settings.enabled || replacement || reduced(previous, settings)) this.abort();
    if (replacement || !settings.enabled) {
      this.stop();
      this.server = replacement;
    }
  }

  manage(command: GatewayCommand): Promise<GatewayState> {
    // Discovery runs outside the write queue so a slow peer cannot delay revocation.
    return this.serial(async () => {
      if (command.action === "status") {
        if (!command.cached) this.invalidate(true);
        return;
      }
      if (this.problem === "storage") throw Error("Gateway settings are unreadable");
      const previous = this.state.settings;
      if (command.action !== "save") {
        if (this.configIssue && (command.action === "issue" || command.action === "edit"))
          throw Error("Resolve gateway configuration first");
        const result = await changeKey(
          this.keyFile,
          command,
          this.state.keys,
          previous.models,
          this.config,
        );
        if (result.keys) {
          const next = { ...this.state, keys: result.keys };
          try {
            await writeFileAtomic(this.file, JSON.stringify(this.forStorage(next)));
          } catch {
            return { keyError: "storage" as const };
          }
          this.applyState(next);
          if (result.abort) this.abort(result.abort);
          if (command.action === "revoke") {
            this.limits.delete(command.id);
            this.usage.delete(command.id);
          }
        }
        return { secret: result.secret, keyError: result.keyError };
      }
      const settings = effectiveSettings(this.config, command.settings, previous);
      if (!withinLimits(settings, this.config.profile))
        throw Error("Gateway settings exceed configured limits");
      const next = { ...this.state, settings };
      let replacement: Server | undefined;
      if (settings.enabled && (!this.server || settings.port !== previous.port)) {
        try {
          replacement = await this.listen(settings.port);
        } catch {
          this.problem = "port";
          return;
        }
      }
      try {
        await writeFileAtomic(this.file, JSON.stringify(this.forStorage(next)));
      } catch {
        replacement?.close();
        throw Error("Cannot save gateway settings");
      }
      this.applyState(next);
      this.applyListener(previous, replacement);
    }).then((result) =>
      this.snapshot(result, command.action !== "status" && command.action !== "save"),
    );
  }

  private async snapshot(
    result: Pick<GatewayState, "secret" | "keyError"> | undefined,
    reuse: boolean,
  ): Promise<GatewayState> {
    let problem = this.problem;
    let routes = reuse ? (this.displayed ?? []) : undefined;
    if (this.problem === "storage") routes = [];
    if (!routes) {
      const settings = this.state.settings;
      const [local, remote] = await Promise.all([
        this.routes(true).catch(() => {
          problem ??= "catalog";
          return [];
        }),
        this.remoteRoutes(),
      ]);
      routes = [...local.values(), ...remote.values()].filter((r) => !loginExpired(r)).map((route) => ({
        id: route.id,
        kind: route.kind,
        hostId: route.kind === "agent" ? route.hostId : undefined,
      }));
      if (this.state.settings === settings && !problem) this.displayed = routes;
    }
    return {
      ...this.config.deployment,
      profile: this.config.profile,
      configIssue: this.configIssue,
      settings: this.state.settings,
      running: Boolean(this.server?.listening),
      problem,
      keys: this.state.keys.map(
        ({
          id,
          name,
          agents,
          created,
          channels,
          models,
          expiresAt,
          revision,
          localOnly,
          sealed,
        }) => ({
          id,
          name,
          agents,
          created,
          channels: channels ?? ["api"],
          localOnly: localOnly || !channels,
          revision,
          copyable: Boolean(sealed),
          models,
          expiresAt,
          ...this.usage.get(id),
        }),
      ),
      ...result,
      routes,
      metrics: { ...this.metrics, active: this.active.size },
    };
  }

  private listen(port: number) {
    const { http, profile, deployment } = this.config;
    const server = createServer(
      {
        headersTimeout: http.headersMs,
        requestTimeout: http.uploadMs,
        maxHeaderSize: http.headerKiB * 1024,
      },
      (req, res) => {
        if (this.server !== server) {
          res.writeHead(503);
          res.end();
          return;
        }
        void this.handle(req, res);
      },
    );
    server.maxConnections = http.maxConnections;
    server.setTimeout(profile.limits.timeout * 1000 + http.idleGraceMs);
    return new Promise<Server>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, deployment.proxyMode ? "0.0.0.0" : localGateway.host, () => {
        server.off("error", reject);
        resolve(server);
      });
    });
  }
  private abort(id?: string) {
    for (const [controller, key] of this.active) if (!id || key === id) controller.abort();
  }
  private stop() {
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
  }
  dispose() {
    return this.serial(async () => {
      this.abort();
      this.stop();
      this.invalidate();
    });
  }

  private admit(req: IncomingMessage, res: ServerResponse, start: number) {
    const { settings } = this.state;
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!settings.origins.includes(origin)) throw new GatewayError(403, "origin_denied");
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        req.headers["access-control-request-headers"] ??
          "Authorization, Content-Type, X-API-Key, Anthropic-Version",
      );
      if (req.method === "OPTIONS") {
        res.setHeader("Vary", "Origin, Access-Control-Request-Headers");
        res.setHeader("Access-Control-Max-Age", String(this.config.http.preflightSeconds));
        res.writeHead(204);
        res.end();
        return;
      }
    }
    const token =
      req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1] ?? req.headers["x-api-key"];
    const digest = typeof token === "string" ? hash(token) : "";
    const key = this.keysByDigest.get(digest);
    if (!key || (key.expiresAt !== undefined && key.expiresAt <= start)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      throw new GatewayError(401, "invalid_api_key");
    }
    const target = endpoint(req, res, key.channels ?? ["api"]);
    const bucket = this.limits.get(key.id);
    if (!bucket || bucket.until <= start)
      this.limits.set(key.id, { count: 1, until: start + 60000 });
    else if (++bucket.count > settings.rpm) {
      res.setHeader("Retry-After", Math.ceil((bucket.until - start) / 1000));
      throw new GatewayError(429, "rate_limit_exceeded");
    }
    if (this.active.size >= settings.concurrency) {
      res.setHeader("Retry-After", 1);
      throw new GatewayError(429, "gateway_busy");
    }

    const calls = (this.usage.get(key.id)?.calls ?? 0) + 1;
    this.usage.set(key.id, { calls, lastUsed: start });
    return { key, origin, ...target };
  }
  private async permitted(id: string, agents: boolean, signal: AbortSignal, model?: unknown) {
    const allowed = this.grants.get(id);
    if (!allowed?.size || signal.aborted) return [];
    const peers = agents && this.peerKeys.has(id);
    if (typeof model === "string") {
      if (!allowed.has(model)) return [];
      const remote = model.startsWith("agent/remote~");
      if (remote && !peers) return [];
      const directory = await (remote ? this.remoteRoutes() : this.routes());
      if (signal.aborted) throw new GatewayError(503, "request_cancelled");
      const route = directory.get(model);
      if (route && agents && loginExpired(route)) {
        // A caller may still have this model selected from a previous list.
        throw new GatewayError(424, "upstream_login_expired");
      }
      return route && (agents || route.kind !== "agent") ? [route] : [];
    }
    return this.listPermitted(allowed, agents, peers, signal);
  }
  private async listPermitted(
    allowed: Set<string>,
    agents: boolean,
    peers: boolean,
    signal: AbortSignal,
  ) {
    const [local, remote] = await Promise.all([
      this.routes(),
      peers ? this.remoteRoutes() : undefined,
    ]);
    if (signal.aborted) throw new GatewayError(503, "request_cancelled");
    const routes: GatewayRoute[] = [];
    for (const entry of local.values()) {
      if (loginExpired(entry)) continue;
      if (allowed.has(entry.id) && (agents || entry.kind !== "agent")) routes.push(entry);
    }
    if (remote)
      for (const entry of remote.values()) {
        if (allowed.has(entry.id)) routes.push(entry);
      }
    return routes;
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    const { settings } = this.state;
    const controller = new AbortController();
    const { signal } = controller;
    const start = Date.now();
    let timer: NodeJS.Timeout | undefined;
    let status = 200;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Vary", "Origin");
    try {
      const admission = this.admit(req, res, start);
      if (!admission) return;
      const { key, path, list, origin, channel } = admission;
      this.active.set(controller, key.id);
      let timedOut = false;
      timer = setTimeout(
        () => {
          timedOut = true;
          controller.abort();
        },
        Math.min(settings.timeout * 1000, (key.expiresAt ?? Infinity) - start),
      );
      res.once("close", () => {
        if (!res.writableFinished) controller.abort();
      });
      const run = async () => {
        const agents = key.agents && origin === undefined && channelProfiles[channel].agents;
        const resolve = (model?: unknown) => this.permitted(key.id, agents, signal, model);
        if (admission.mcp) {
          const message = await body(req, signal, this.tuning.bodyMiB, true);
          const result = await mcpCall(message, resolve, signal);
          if (signal.aborted) return;
          if (result === null) {
            res.writeHead(202);
            res.end();
          } else json(res, 200, result);
          return;
        }
        const input = list ? null : await body(req, signal, this.tuning.bodyMiB);
        const routes = await resolve(input?.model);
        if (!input) {
          json(res, 200, {
            object: "list",
            data: routes.map((route) => ({
              id: route.id,
              object: "model",
              created: 0,
              owned_by: route.kind,
            })),
          });
          return;
        }
        const route = routes.find((item) => item.id === input.model);
        if (!route) throw new GatewayError(404, "model_not_found");
        await dispatch(route, path, input, res, signal);
      };
      await Promise.race([
        run(),
        new Promise<never>((_, reject) =>
          signal.addEventListener(
            "abort",
            () =>
              reject(
                timedOut
                  ? new GatewayError(504, "upstream_timeout")
                  : new GatewayError(503, "request_cancelled"),
              ),
            { once: true },
          ),
        ),
      ]);
      this.metrics.success++;
    } catch (error) {
      const fault =
        error instanceof GatewayError
          ? error
          : new GatewayError(
              signal.aborted ? 503 : 502,
              signal.aborted ? "request_cancelled" : "upstream_failed",
            );
      status = fault.status;
      if (status === 424) this.invalidate();
      if (this.active.has(controller)) this.metrics.failed++;
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (!req.complete) req.resume();
      json(res, status, {
        error: {
          message: fault.message,
          type: status >= 500 ? "server_error" : "invalid_request_error",
          code: fault.message,
        },
      });
    } finally {
      clearTimeout(timer);
      if (this.active.delete(controller)) {
        this.metrics.lastMs = Date.now() - start;
        this.metrics.lastStatus = status;
      }
    }
  }
}
