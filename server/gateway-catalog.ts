import { createHash } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import vendorEndpoints from "../shared/vendor-endpoints.json";
import adapters from "../shared/provider-adapters.json";
import { catalogDefaults, type CatalogConfig } from "./access-config";
import { asModels, modelProviderIds, modelUrls, modelEndpoint } from "../shared/model-catalog";
import { asStringRecord, buildManagedAccount, readAccountProviders } from "./accounts";
import { GatewayError, type GatewayRoute } from "./gateway-routes";
import { toolSystem } from "./gateway-tool-decision";
import type { WorkBuddyLogin } from "./workbuddy-login";

type Paseo = PluginHandlerContext["paseo"];

function agentRunner(
  paseo: Paseo,
  provider: string,
  timeoutMs: number,
  profile: SessionProfile,
  checkLogin?: () => Promise<boolean>,
): Extract<GatewayRoute, { kind: "agent" }>["run"] {
  return async (prompt, signal, emit, outputSchema) => {
    const cwd = await mkdtemp(join(tmpdir(), "paseo-chat-"));
    let workspace: Workspace | undefined;
    try {
      if (signal.aborted) throw new GatewayError(503, "request_cancelled");
      if (outputSchema) {
        // Paseo needs the initial prompt to apply a schema. Create its workspace
        // separately so a title generator never receives the conversation.
        workspace = await paseo.workspaces.create({
          source: { kind: "directory", path: cwd },
          background: true,
          title: "API",
        });
      }
      return await runAgent(
        (options) =>
          workspace ? workspace.agents.create(options) : paseo.agents.create({ ...options, cwd }),
        provider,
        profile,
        timeoutMs,
        prompt,
        signal,
        emit,
        outputSchema,
      );
    } catch (error) {
      if (
        checkLogin && !signal.aborted && error instanceof GatewayError &&
        error.status === 502 && error.message === "agent_failed"
      ) {
        if (await checkLogin() && !signal.aborted) {
          throw new GatewayError(424, "upstream_login_expired");
        }
      }
      throw error;
    } finally {
      if (workspace) await paseo.workspaces.archive(workspace).catch(() => undefined);
      // Never recursively remove a directory an external agent has used.
      await rmdir(cwd).catch(() => undefined);
    }
  };
}

type Account = Awaited<ReturnType<typeof buildManagedAccount>>;
const direct = z
  .object({
    protocol: z.enum(["openai", "anthropic"]),
    upstream: z.enum(["openai", "anthropic"]).optional(),
    auth: z.enum(["anthropic", "bearer", "x-api-key"]),
  })
  .strict();
const builtins = new Map(Object.entries(z.record(z.string(), direct).parse(adapters.direct)));
type SessionProfile = Pick<
  Parameters<Paseo["agents"]["create"]>[0]["config"],
  "modeId" | "options"
>;
const profiles = new Map<string, SessionProfile>(Object.entries(adapters.agentSessions));

// Paseo validates the selected mode against the provider catalog. For Codex,
// read-only is a sandbox option and is absent from the public list of modes.
function sessionProfile(provider: string): SessionProfile {
  return profiles.get(provider) ?? profiles.get(provider.split("-")[0]) ?? {};
}

function binding(
  account: Account,
  credential: string,
  env: Record<string, string>,
  options: CatalogConfig,
) {
  if (account.proxyUrl || account.proxySource) return;
  const standard = builtins.get(account.kind);
  if (standard) {
    if (!credential) return;
    return {
      url: standard.upstream ? vendorEndpoints[standard.upstream].api : account.baseUrl,
      protocol: standard.protocol,
      credential,
      bearer:
        standard.auth === "bearer" ||
        (standard.auth === "anthropic" && env.ANTHROPIC_AUTH_TOKEN?.trim() === credential),
    };
  }
  // Custom adapters opt in by provider ID. Use only the matching endpoint and
  // key pair from that provider, never an inherited CLI login or a global secret.
  if (!Object.hasOwn(options.providers, account.id)) return;
  const custom = options.providers[account.id];
  const endpoint = modelEndpoint(env);
  if (!endpoint) return;
  const key = endpoint.keys.map((name) => env[name]?.trim()).find(Boolean);
  if (!key || (credential && key !== credential)) return;
  return {
    url: endpoint.baseUrl,
    credential: key,
    protocol: custom.protocol,
    bearer: custom.auth === "bearer",
  };
}

function directRoutes(
  account: Account,
  credential: string,
  env: Record<string, string>,
  options: CatalogConfig,
): GatewayRoute[] {
  try {
    const match = binding(account, credential, env, options);
    if (!match?.url) return [];
    const url = new URL(match.url);
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      return [];
    const base = modelUrls(match.url)[0].slice(0, -"/models".length);
    return account.models.map(({ id: model }) => ({
      id: account.id + "/" + model,
      kind: match.protocol,
      model,
      base,
      credential: match.credential,
      bearer: match.bearer,
    }));
  } catch {
    return [];
  }
}
export async function gatewayCatalog(
  paseo: Paseo,
  models?: string[],
  options: CatalogConfig = catalogDefaults,
): Promise<GatewayRoute[]> {
  const selected = models && new Set(models.map((id) => id.replace(/^agent\//, "").split("/")[0]));
  if (selected?.size === 0) return [];
  const { rawProviders, entries, snapshotMap } = await readAccountProviders(paseo, { quick: true });
  const groups = await Promise.all(
    modelProviderIds(rawProviders, entries).map(async (id) => {
      if (selected && !selected.has(id)) return [];
      const cfg = rawProviders[id] ?? {};
      const entry = snapshotMap.get(id);
      if (cfg.enabled === false || entry?.enabled === false) return [];
      let credential = "";
      let login: WorkBuddyLogin | undefined;
      const account = await buildManagedAccount(id, cfg, entry, {
        quick: true,
        readQoderStatus: false,
        refreshCodexSubscription: false,
        onWorkBuddyLogin: (value) => {
          login = value;
        },
        onApiKey: (key) => {
          credential = key.trim();
        },
      }).catch(() => null);
      if (!account || !account.enabled) return [];
      const loginDeadline = login?.deadline;
      const checkFailure = login?.checkFailure;
      if (account.authState === "logged_out" && !loginDeadline && !login?.rejected?.()) return [];

      // Keep expired model IDs for stale, authorized clients. The gateway omits them
      // from discovery and reports a login error before dispatching a request.
      const routes = loginDeadline
        ? []
        : directRoutes(account, credential, asStringRecord(cfg.env), options);
      const profile = sessionProfile(account.kind);
      if (entry?.status === "ready") {
        for (const { id: model } of account.models) {
          const provider = id + "/" + model;
          routes.push({
            kind: "agent",
            id: "agent/" + provider,
            loginDeadline,
            loginRejected: login?.rejected,
            run: agentRunner(
              paseo, provider, options.agentTimeoutMs, profile,
              checkFailure && (() => checkFailure(account)),
            ),
          });
        }
      }
      return routes;
    }),
  );
  return groups.flat();
}

type Workspace = ReturnType<Paseo["workspaces"]["ref"]>;
async function runAgent(
  create: Workspace["agents"]["create"],
  provider: string,
  profile: SessionProfile,
  timeoutMs: number,
  prompt: string,
  signal: AbortSignal,
  emit?: (text: string) => void,
  outputSchema?: Record<string, unknown>,
) {
  if (signal.aborted) throw new GatewayError(503, "request_cancelled");
  const agent = await create({
    config: {
      ...profile,
      provider,
      toolPolicy: { preapproved: [], unmatched: "deny" },
      mcpServers: {},
      systemPrompt: outputSchema
        ? toolSystem
        : "Answer the supplied conversation with text only. Do not use tools, run commands or access files.",
    },
    ...(outputSchema ? { prompt, outputSchema } : {}),
    background: true,
    title: "API",
    autoArchive: true,
  });
  let archived: Promise<unknown> | undefined;
  const archive = () => {
    archived ??= agent.archive().catch(() => undefined);
  };
  signal.addEventListener("abort", archive, { once: true });
  let subscription: ReturnType<typeof agent.timeline.subscribe> | undefined;
  try {
    if (signal.aborted) throw new GatewayError(503, "request_cancelled");
    if (emit) {
      subscription = agent.timeline.subscribe(({ event }) => {
        if (!signal.aborted && event.type === "timeline" && event.item.type === "assistant_message")
          emit(event.item.text);
      });
      await subscription.ready;
    }
    if (signal.aborted) throw new GatewayError(503, "request_cancelled");
    const result = outputSchema
      ? await agent.waitForFinish(timeoutMs)
      : await agent.run(prompt, { timeoutMs });
    if (result.status === "permission") throw new GatewayError(403, "agent_permission_required");
    if (result.status !== "idle" || !result.lastMessage)
      throw new GatewayError(502, "agent_failed");
    const usage = result.final?.lastUsage;
    return usage ? { text: result.lastMessage, usage } : result.lastMessage;
  } finally {
    subscription?.();
    signal.removeEventListener("abort", archive);
    archive();
    await archived;
  }
}

function dedicated(
  name: string,
  workspace: { workspaceDirectory?: string; archivingAt?: string | null } | null,
) {
  return (
    workspace &&
    !workspace.archivingAt &&
    workspace.workspaceDirectory?.split(/[\\/]/).findLast(Boolean) === name
  );
}

async function inspectPeer(
  paseo: Paseo,
  serverId: string,
  discovery: AbortSignal,
  options: CatalogConfig,
) {
  const peer = await paseo.hosts.client(serverId);
  let closed: Promise<unknown> | undefined;
  const close = () => {
    closed ??= peer.dispose().catch(() => undefined);
  };
  discovery.addEventListener("abort", close, { once: true });
  try {
    if (discovery.aborted) return [];
    const [list, snapshot] = await Promise.all([
      peer.workspaces.list({ filter: { query: options.workspace } }),
      peer.providers.snapshot(),
    ]);
    if (discovery.aborted) return [];
    const [candidate, duplicate] = list.entries.filter((entry) =>
      dedicated(options.workspace, entry),
    );
    if (!candidate || duplicate) return [];
    const workspaceId = candidate.id;
    const tag = createHash("sha256")
      .update(JSON.stringify([serverId, workspaceId]))
      .digest("hex")
      .slice(0, 16);
    const routes: GatewayRoute[] = [];
    const providers = new Set(modelProviderIds({}, snapshot.entries));
    for (const entry of snapshot.entries) {
      if (entry.enabled === false || entry.status !== "ready" || !providers.has(entry.provider))
        continue;
      for (const model of asModels(entry.models)) {
        const provider = entry.provider + "/" + model.id;
        routes.push({
          id: "agent/remote~" + tag + "/" + provider,
          kind: "agent",
          hostId: serverId,
          run: async (prompt, signal, emit, outputSchema) => {
            const target = await paseo.hosts.client(serverId);
            try {
              const workspace = target.workspaces.ref(workspaceId);
              if (!dedicated(options.workspace, await workspace.refresh()))
                throw new GatewayError(503, "workspace_unavailable");
              return await runAgent(
                (input) => workspace.agents.create(input),
                provider,
                sessionProfile(entry.provider),
                options.agentTimeoutMs,
                prompt,
                signal,
                emit,
                outputSchema,
              );
            } finally {
              await target.dispose().catch(() => undefined);
            }
          },
        });
      }
    }
    return routes;
  } finally {
    discovery.removeEventListener("abort", close);
    close();
    await closed;
  }
}

export async function peerCatalog(
  paseo: Paseo,
  hosts: string[],
  options: CatalogConfig = catalogDefaults,
) {
  const results = await Promise.all(
    [...new Set(hosts)].map(async (id) => {
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          inspectPeer(paseo, id, controller.signal, options),
          new Promise<GatewayRoute[]>((resolve) => {
            timer = setTimeout(() => {
              controller.abort();
              resolve([]);
            }, options.peerDeadline);
            timer.unref();
          }),
        ]);
      } catch {
        return [];
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return results.flat();
}
