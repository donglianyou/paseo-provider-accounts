import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelProviderIds, modelUrls } from "../shared/model-catalog";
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
      if (signal.aborted) throw new GatewayError(503, "request_cancelled");
      const agent = await paseo.agents.create({
        config: {
          provider,
          modeId,
          toolPolicy: { preapproved: [], unmatched: "deny" },
          mcpServers: {},
          systemPrompt:
            "Answer the supplied conversation with text only. Do not use tools, run commands or access files.",
        },
        cwd,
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
            if (
              !signal.aborted &&
              event.type === "timeline" &&
              event.item.type === "assistant_message"
            )
              emit(event.item.text);
          });
          await subscription.ready;
        }
        if (signal.aborted) throw new GatewayError(503, "request_cancelled");
        const result = await agent.run(prompt, { timeoutMs: 600000 });
        if (result.status === "permission")
          throw new GatewayError(403, "agent_permission_required");
        if (result.status !== "idle" || !result.lastMessage)
          throw new GatewayError(502, "agent_failed");
        return result.lastMessage;
      } finally {
        subscription?.();
        signal.removeEventListener("abort", archive);
        archive();
        await archived;
      }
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
