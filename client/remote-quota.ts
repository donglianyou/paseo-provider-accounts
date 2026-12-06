import { getPaseoClient } from "@getpaseo/plugin/client";
import {
  isRelayAccountKind,
  type AccountKind,
  type AccountQuotaResult,
  type AntigravitySubmode,
  type ManagedAccount,
} from "../shared/contracts";

function asStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function readRelayApiKey(env: Record<string, string>, account: ManagedAccount): string | null {
  if (account.kind === "codex-relay" || account.kind === "codex-official") {
    return env.OPENAI_API_KEY?.trim() || null;
  }
  if (account.kind === "claude-relay" || account.kind === "claude-official") {
    return env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() || null;
  }
  if (account.kind === "antigravity") {
    return env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || null;
  }
  return (
    env.OPENAI_API_KEY?.trim() ||
    env.ANTHROPIC_API_KEY?.trim() ||
    env.ANTHROPIC_AUTH_TOKEN?.trim() ||
    env.GEMINI_API_KEY?.trim() ||
    null
  );
}

function readRelayBaseUrl(env: Record<string, string>, account: ManagedAccount): string | null {
  if (account.baseUrl?.trim()) return account.baseUrl.trim();
  return (
    env.OPENAI_BASE_URL?.trim() ||
    env.ANTHROPIC_BASE_URL?.trim() ||
    env.GEMINI_API_BASE_URL?.trim() ||
    env.GOOGLE_GEMINI_BASE_URL?.trim() ||
    null
  );
}

export async function readRemoteAccountQuotaViaPaseoClient(opts: {
  serverId: string;
  pluginHostId: string;
  account: ManagedAccount;
  readLocalQuota: (input: { provider: string }) => Promise<AccountQuotaResult>;
  readRemoteRelayQuota: (input: {
    kind: AccountKind;
    antigravityMode?: AntigravitySubmode | null;
    baseUrl: string | null;
    apiKey: string;
    proxyUrl?: string | null;
  }) => Promise<AccountQuotaResult>;
}): Promise<AccountQuotaResult> {
  const { serverId, pluginHostId, account, readLocalQuota, readRemoteRelayQuota } = opts;
  const empty: AccountQuotaResult = { status: "unavailable", remainingPct: null, resetsAt: null };

  // 1. If bound to a Codex source hosted on the plugin host itself, query that source directly!
  if (account.codexSource?.serverId === pluginHostId && account.codexSource.providerId) {
    return readLocalQuota({ provider: account.codexSource.providerId });
  }

  // 2. For relay / API-key accounts, fetch raw key & endpoint from target host config
  //    and query balance from the plugin host (zero plugin required on the target).
  const client = getPaseoClient(serverId);
  const { config } = await client.config.get();
  const rawProvider = (config.providers ?? {})[account.id] as
    | { env?: Record<string, unknown> }
    | undefined;
  const env = asStringRecord(rawProvider?.env);
  const apiKey = readRelayApiKey(env, account);
  const baseUrl = readRelayBaseUrl(env, account);
  const proxyUrl =
    account.proxyUrl ??
    env.HTTPS_PROXY?.trim() ??
    env.HTTP_PROXY?.trim() ??
    env.ALL_PROXY?.trim() ??
    null;

  if (
    apiKey &&
    (isRelayAccountKind(account) ||
      (account.kind === "antigravity" && account.antigravityMode === "relay") ||
      Boolean(baseUrl))
  ) {
    return readRemoteRelayQuota({
      kind: account.kind,
      antigravityMode: account.antigravityMode ?? null,
      baseUrl,
      apiKey,
      proxyUrl,
    });
  }

  // 3. For other official accounts living only on a pluginless remote host,
  //    return an explicit unsupported status instead of navigating to a non-existent plugin page.
  return {
    ...empty,
    status: "unsupported",
  };
}
