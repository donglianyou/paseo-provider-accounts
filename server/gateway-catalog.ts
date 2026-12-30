import { createHash } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asModels, modelProviderIds, modelUrls } from "../shared/model-catalog";
import { asStringRecord, buildManagedAccount, readAccountProviders } from "./accounts";
import { GatewayError, type GatewayRoute } from "./gateway-routes";

type Paseo = PluginHandlerContext["paseo"];

function agentRunner(
  paseo: Paseo,
  provider: string,
  modeId?: string,
): Extract<GatewayRoute, { kind: "agent" }>["run"] {
  return async (prompt, signal, emit) => {
    const cwd = await mkdtemp(join(tmpdir(), "paseo-chat-"));
    try {
      return await runAgent(
        (options) => paseo.agents.create({ ...options, cwd }),
        provider,
        modeId,
        prompt,
        signal,
        emit,
      );
    } finally {
      // Never recursively remove a directory an external agent has used.
      await rmdir(cwd).catch(() => undefined);
    }
  };
}

function directRoutes(
  account: Awaited<ReturnType<typeof buildManagedAccount>>,
  credential: string,
  env: Record<string, string>,
): GatewayRoute[] {
  if (!credential || account.proxyUrl || account.proxySource) return [];
  const claude = account.kind === "claude-relay" || account.kind === "claude-official";
  const codex = account.kind === "codex-relay" || account.kind === "codex-official";
  if (!claude && !codex) return [];
  let url = account.baseUrl;
  if (account.kind === "codex-official") url = "https://api.openai.com";
  if (account.kind === "claude-official") url = "https://api.anthropic.com";
  if (!url) return [];
  let base: string;
  try {
    base = modelUrls(url)[0].slice(0, -"/models".length);
  } catch {
    return [];
  }
  return account.models.map(({ id: model }) => ({
    id: account.id + "/" + model,
    kind: claude ? "anthropic" : "openai",
    model,
    base,
    credential,
    bearer: codex || env.ANTHROPIC_AUTH_TOKEN?.trim() === credential,
  }));
}
export async function gatewayCatalog(paseo: Paseo, models?: string[]): Promise<GatewayRoute[]> {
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
      const account = await buildManagedAccount(id, cfg, entry, {
        quick: true,
        readQoderStatus: false,
        refreshCodexSubscription: false,
        onApiKey: (key) => {
          credential = key.trim();
        },
      }).catch(() => null);
      if (!account || !account.enabled || account.authState === "logged_out") return [];

      const routes = directRoutes(account, credential, asStringRecord(cfg.env));
      let modeId: string | undefined;
      if (account.kind.startsWith("codex-")) modeId = "read-only";
      if (account.kind.startsWith("claude-")) modeId = "plan";
      if (entry?.status === "ready") {
        for (const { id: model } of account.models) {
          const provider = id + "/" + model;
          routes.push({
            kind: "agent",
            id: "agent/" + provider,
            run: agentRunner(paseo, provider, modeId),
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
  modeId: string | undefined,
  prompt: string,
  signal: AbortSignal,
  emit?: (text: string) => void,
) {
  if (signal.aborted) throw new GatewayError(503, "request_cancelled");
  const agent = await create({
    config: {
      provider,
      modeId,
      toolPolicy: { preapproved: [], unmatched: "deny" },
      mcpServers: {},
      systemPrompt:
        "Answer the supplied conversation with text only. Do not use tools, run commands or access files.",
    },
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
    const result = await agent.run(prompt, { timeoutMs: 600000 });
    if (result.status === "permission") throw new GatewayError(403, "agent_permission_required");
    if (result.status !== "idle" || !result.lastMessage)
      throw new GatewayError(502, "agent_failed");
    return result.lastMessage;
  } finally {
    subscription?.();
    signal.removeEventListener("abort", archive);
    archive();
    await archived;
  }
}

function dedicated(workspace: { workspaceDirectory?: string; archivingAt?: string | null } | null) {
  return (
    workspace &&
    !workspace.archivingAt &&
    workspace.workspaceDirectory?.split(/[\\/]/).findLast(Boolean) === "paseo-gateway"
  );
}

async function inspectPeer(paseo: Paseo, serverId: string, discovery: AbortSignal) {
  const peer = await paseo.hosts.client(serverId);
  let closed: Promise<unknown> | undefined;
  const close = () => {
    closed ??= peer.dispose().catch(() => undefined);
  };
  discovery.addEventListener("abort", close, { once: true });
  try {
    if (discovery.aborted) return [];
    const [list, snapshot] = await Promise.all([
      peer.workspaces.list({ filter: { query: "paseo-gateway" } }),
      peer.providers.snapshot(),
    ]);
    if (discovery.aborted) return [];
    const [candidate, duplicate] = list.entries.filter(dedicated);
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
        const modes: Record<string, string> = { codex: "read-only", claude: "plan" };
        routes.push({
          id: "agent/remote~" + tag + "/" + provider,
          kind: "agent",
          hostId: serverId,
          run: async (prompt, signal, emit) => {
            const target = await paseo.hosts.client(serverId);
            try {
              const workspace = target.workspaces.ref(workspaceId);
              if (!dedicated(await workspace.refresh()))
                throw new GatewayError(503, "workspace_unavailable");
              return await runAgent(
                (options) => workspace.agents.create(options),
                provider,
                Object.hasOwn(modes, entry.provider) ? modes[entry.provider] : undefined,
                prompt,
                signal,
                emit,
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

export async function peerCatalog(paseo: Paseo, hosts: string[]) {
  const results = await Promise.all(
    [...new Set(hosts)].map(async (id) => {
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          inspectPeer(paseo, id, controller.signal),
          new Promise<GatewayRoute[]>((resolve) => {
            timer = setTimeout(() => {
              controller.abort();
              resolve([]);
            }, 4500);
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
