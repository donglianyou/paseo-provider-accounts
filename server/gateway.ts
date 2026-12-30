import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";
import {
  gatewaySettings,
  keyInfo,
  type GatewayCommand,
  type GatewayState,
} from "../shared/gateway";
import { writeFileAtomic } from "./account-storage";
import { GatewayError, dispatch, type GatewayRoute } from "./gateway-routes";

const savedState = z.object({
  settings: gatewaySettings,
  keys: z.array(keyInfo.extend({ digest: z.string().length(64) })).max(64),
});
type Saved = z.infer<typeof savedState>;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function body(req: IncomingMessage, signal: AbortSignal) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json")
    throw new GatewayError(415, "expected_json");
  const limit = 4 * 1024 * 1024;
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
  private state: Saved = {
    settings: {
      enabled: false,
      port: 8787,
      concurrency: 4,
      timeout: 120,
      rpm: 60,
      origins: [],
      models: [],
    },
    keys: [],
  };
  private server?: Server;
  private problem: GatewayState["problem"] = null;
  private pending = Promise.resolve();
  private cache?: { until: number; routes: Promise<GatewayRoute[]> };
  private active = new Map<AbortController, string>();
  private limits = new Map<string, { until: number; count: number }>();
  private metrics = { success: 0, failed: 0, lastMs: 0, lastStatus: 0 };
  constructor(
    private file: string,
    private catalog: (models?: string[]) => Promise<GatewayRoute[]>,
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
        this.state = savedState.parse(JSON.parse(await readFile(this.file, "utf8")));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.problem = "storage";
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

  invalidate() {
    this.cache = undefined;
  }
  private routes(all = false) {
    if (this.cache && this.cache.until > Date.now()) return this.cache.routes;
    let timer: NodeJS.Timeout;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new GatewayError(504, "catalog_timeout")), 10000);
      timer.unref();
    });
    const routes = Promise.race([
      this.catalog(all ? undefined : this.state.settings.models),
      deadline,
    ])
      .finally(() => clearTimeout(timer))
      .catch((error) => {
        if (this.cache?.routes === routes) this.invalidate();
        throw error;
      });
    this.cache = { routes, until: Date.now() + 5000 };
    return routes;
  }

  manage(command: GatewayCommand): Promise<GatewayState> {
    return this.serial(async () => {
      let secret: string | undefined;
      if (command.action !== "status") {
        if (this.problem === "storage") throw Error("Gateway settings are unreadable");
        let next = this.state;
        let replacement: Server | undefined;
        if (command.action === "issue") {
          if (next.keys.length >= 64) throw Error("Key limit reached");
          secret = "sk-pa-" + randomBytes(32).toString("base64url");
          next = {
            ...next,
            keys: [
              ...next.keys,
              {
                id: randomUUID(),
                name: command.name,
                agents: command.agents,
                created: Date.now(),
                digest: hash(secret),
              },
            ],
          };
        } else if (command.action === "revoke") {
          next = { ...next, keys: next.keys.filter((k) => k.id !== command.id) };
        } else {
          const settings = gatewaySettings.parse(command.settings);
          next = { ...next, settings };
          if (settings.enabled && (!this.server || settings.port !== this.state.settings.port)) {
            try {
              replacement = await this.listen(settings.port);
            } catch {
              this.problem = "port";
              return this.snapshot();
            }
          }
        }
        try {
          await writeFileAtomic(this.file, JSON.stringify(next));
        } catch {
          replacement?.close();
          throw Error("Cannot save gateway settings");
        }
        const previous = this.state.settings;
        this.state = next;
        if (command.action === "save") {
          this.problem = null;
          if (
            !next.settings.enabled ||
            replacement ||
            previous.models.some((id) => !next.settings.models.includes(id)) ||
            previous.origins.some((origin) => !next.settings.origins.includes(origin))
          )
            this.abort();
          if (replacement || !next.settings.enabled) {
            this.stop();
            this.server = replacement;
          }
        } else if (command.action === "revoke") {
          this.abort(command.id);
          this.limits.delete(command.id);
        }
      }
      return this.snapshot(secret);
    });
  }

  private async snapshot(secret?: string): Promise<GatewayState> {
    this.invalidate();
    let problem = this.problem;
    const routes = await this.routes(true).catch(() => {
      problem ??= "catalog";
      return [];
    });
    return {
      settings: this.state.settings,
      running: Boolean(this.server?.listening),
      problem,
      keys: this.state.keys.map(({ id, name, agents, created }) => ({ id, name, agents, created })),
      secret,
      routes: routes.map(({ id, kind }) => ({ id, kind })),
      metrics: { ...this.metrics, active: this.active.size },
    };
  }

  private listen(port: number) {
    const server = createServer(
      { headersTimeout: 10000, requestTimeout: 30000, maxHeaderSize: 16384 },
      (req, res) => {
        if (this.server !== server) {
          res.writeHead(503);
          res.end();
          return;
        }
        void this.handle(req, res);
      },
    );
    server.maxConnections = 128;
    server.setTimeout(610000);
    return new Promise<Server>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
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
    const { settings, keys } = this.state;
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
        res.setHeader("Access-Control-Max-Age", "600");
        res.writeHead(204);
        res.end();
        return;
      }
    }
    const token =
      req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1] ?? req.headers["x-api-key"];
    const digest = typeof token === "string" ? hash(token) : "";
    const key = keys.find((item) => item.digest === digest);
    if (!key) {
      res.setHeader("WWW-Authenticate", "Bearer");
      throw new GatewayError(401, "invalid_api_key");
    }
    const path = req.url?.split("?")[0] ?? "";
    const list = req.method === "GET" && path === "/v1/models";
    if (
      !list &&
      (req.method !== "POST" ||
        !["/v1/chat/completions", "/v1/responses", "/v1/messages"].includes(path))
    )
      throw new GatewayError(404, "unknown_endpoint");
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

    return { key, path, list, origin };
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
      const { key, path, list, origin } = admission;
      this.active.set(controller, key.id);
      let timedOut = false;
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, settings.timeout * 1000);
      res.once("close", () => {
        if (!res.writableFinished) controller.abort();
      });
      const run = async () => {
        const input = list ? null : await body(req, signal);
        const allowed = new Set(settings.models);
        const routes = (await this.routes()).filter(
          (route) =>
            allowed.has(route.id) &&
            (route.kind !== "agent" || (key.agents && origin === undefined)),
        );
        if (signal.aborted) throw new GatewayError(503, "request_cancelled");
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
