import { billingTarget } from "../shared/billing";
import vendorEndpoints from "../shared/vendor-endpoints.json";
import { getPaseoClient } from "@getpaseo/plugin/client";
import {
  AccountQuotaResultSchema,
  RELAY_CHECKIN_TOKEN_ENV,
  RELAY_CHECKIN_USER_ENV,
  isRelayAccountKind,
  type AccountKind,
  type AccountQuotaResult,
  type AntigravitySubmode,
  type ManagedAccount,
} from "../shared/contracts";
import {
  detectRemoteIsWindows,
  hasEnabledLocalPlugin,
  isHostLivenessTimeout,
  isTransientHostError,
  pickRemoteWorkspaceId,
  randomNonce,
  runRemoteNodeJson,
  runRemoteOneShotProviderJson,
  withFreshPaseoClient,
} from "./remote-exec";
import { utf8ToBase64 } from "../shared/encoding";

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
    return env.ANTHROPIC_AUTH_TOKEN?.trim() || env.ANTHROPIC_API_KEY?.trim() || null;
  }
  if (account.kind === "antigravity") {
    if (account.antigravityMode === "relay") {
      return (
        env.ANTHROPIC_AUTH_TOKEN?.trim() ||
        env.ANTHROPIC_API_KEY?.trim() ||
        env.OPENAI_API_KEY?.trim() ||
        null
      );
    }
    return env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || null;
  }
  return (
    env.DEEPSEEK_API_KEY?.trim() ||
    env.Z_AI_API_KEY?.trim() ||
    env.ZAI_API_KEY?.trim() ||
    env.BIGMODEL_API_KEY?.trim() ||
    env.ZHIPU_API_KEY?.trim() ||
    env.ZHIPUAI_API_KEY?.trim() ||
    env.GLM_API_KEY?.trim() ||
    env.MOONSHOT_API_KEY?.trim() ||
    env.OPENROUTER_API_KEY?.trim() ||
    env.SILICONFLOW_API_KEY?.trim() ||
    env.KIMI_API_KEY?.trim() ||
    env.KIMI_TOKEN?.trim() ||
    env.MINIMAX_API_KEY?.trim() ||
    env.OPENAI_API_KEY?.trim() ||
    env.ANTHROPIC_AUTH_TOKEN?.trim() ||
    env.ANTHROPIC_API_KEY?.trim() ||
    env.API_KEY?.trim() ||
    null
  );
}

function readRelayBaseUrl(env: Record<string, string>, account: ManagedAccount): string | null {
  if (account.baseUrl?.trim()) return account.baseUrl.trim();
  const explicit =
    env.OPENAI_BASE_URL?.trim() ||
    env.ANTHROPIC_BASE_URL?.trim() ||
    env.KIMI_BASE_URL?.trim() ||
    env.MINIMAX_BASE_URL?.trim() ||
    env.GEMINI_API_BASE_URL?.trim() ||
    env.GOOGLE_GEMINI_BASE_URL?.trim() ||
    env.BASE_URL?.trim() ||
    env.API_BASE_URL?.trim() ||
    null;
  if (explicit) return explicit;
  if (env.DEEPSEEK_API_KEY?.trim()) return vendorEndpoints.deepseek.api;
  if (env.Z_AI_API_KEY?.trim() || env.ZAI_API_KEY?.trim()) return vendorEndpoints.zhipu.api;
  if (env.BIGMODEL_API_KEY?.trim() || env.ZHIPU_API_KEY?.trim() || env.ZHIPUAI_API_KEY?.trim()) {
    return vendorEndpoints.zhipu.apiCn;
  }
  if (env.MOONSHOT_API_KEY?.trim()) return vendorEndpoints.moonshot.api;
  if (env.OPENROUTER_API_KEY?.trim()) return vendorEndpoints.openrouter.api;
  if (env.SILICONFLOW_API_KEY?.trim()) return vendorEndpoints.siliconflow.api;
  if (env.KIMI_API_KEY?.trim() || env.KIMI_TOKEN?.trim()) return vendorEndpoints.kimi.api;
  return null;
}

function isKnownBillingOrigin(baseUrl: string | null, apiKey: string | null): boolean {
  return billingTarget(baseUrl, apiKey) !== null;
}

function isLoopbackProxy(proxyUrl: string | null): boolean {
  if (!proxyUrl) return false;
  try {
    const host = new URL(proxyUrl).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

// Keep the terminal and workspace-less paths on the same account and loader.
const REMOTE_QUOTA_BODY = `
const home = (process.env.PASEO_HOME || '').trim() || path.join(os.homedir(), '.paseo');
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')); } catch {}
const providers = cfg.agents?.providers || cfg.providers || {};
const selected = providers[payload.providerId] || payload.config;
const codex = payload.account.kind === 'codex-official';
const failed = failure => ({status:'unknown',remainingPct:null,resetsAt:null,failure});
if (codex && payload.providerId !== 'codex' && !selected?.env?.CODEX_HOME?.trim() && !selected?.env?.PASEO_CODEX_SOURCE_SERVER) return failed('config');
const inst = cfg.plugins?.['provider-accounts'];
const installed = cfg.pluginsEnabled !== false && inst?.path && inst.enabled !== false
  ? path.join(inst.path, 'server') : '';
const runtime = path.join(home, 'plugin-data', 'provider-accounts', 'runtime');
const dirs = codex ? [installed, runtime] : [runtime, installed];
for (const dir of dirs) {
  if (!dir || (codex && !fs.existsSync(path.join(dir, 'codex-quota-read.mjs')))) continue;
  const file = path.join(dir, 'remote-quota-probe.mjs');
  if (!fs.existsSync(file)) continue;
  const mod = await import(pathToFileURL(file).href).catch(() => null);
  if (typeof mod?.probeAccountQuota !== 'function') continue;
  return await mod.probeAccountQuota({
    providerId: payload.providerId, account: payload.account, config: selected || {}, providers,
  });
}
return failed('runtime');
`;

const REMOTE_QUOTA_TERMINAL_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
${REMOTE_QUOTA_BODY}`;

const REMOTE_QUOTA_ONESHOT_SCRIPT = `
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const payload = JSON.parse(Buffer.from(process.env.PASEO_QP_DATA, 'base64').toString('utf8'));
const res = await (async () => { ${REMOTE_QUOTA_BODY} })();
console.error(process.env.PASEO_QP_B + Buffer.from(JSON.stringify(res)).toString('base64') + process.env.PASEO_QP_E);
process.exit(1);
`
  .replace(/\s+/g, " ")
  .trim();

type Client = ReturnType<typeof getPaseoClient>;
type HostConfig = Awaited<ReturnType<Client["config"]["get"]>>["config"];
const retry = { delaysMs: [350, 1_000], retryLiveness: true };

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
    relayCheckinToken?: string;
    relayCheckinUser?: string;
  }) => Promise<AccountQuotaResult>;
  ensureRuntime?: () => Promise<void>;
}): Promise<AccountQuotaResult> {
  const { serverId, pluginHostId, account, readLocalQuota, readRemoteRelayQuota, ensureRuntime } =
    opts;

  // 1. If bound to a Codex source hosted on the plugin host itself, query that source directly!
  if (account.codexSource?.serverId === pluginHostId && account.codexSource.providerId) {
    return readLocalQuota({ provider: account.codexSource.providerId });
  }

  // 2. Inspect target host provider config.
  const { config } = await withFreshPaseoClient(serverId, (client) => client.config.get(), retry);
  const rawProviders = (config.providers ?? {}) as Record<string, Record<string, unknown>>;
  const rawProvider = rawProviders[account.id] as
    | { env?: Record<string, unknown>; command?: unknown }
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
  const relayCheckinToken = env[RELAY_CHECKIN_TOKEN_ENV]?.trim() || "";
  const relayCheckinUser = env[RELAY_CHECKIN_USER_ENV]?.trim() || "";
  const canQueryFromPluginHost = !account.proxySource && !isLoopbackProxy(proxyUrl);

  // 3. Fast path: directly query remote HTTPS relays and known API-key billing endpoints from the plugin host
  //    when no target-local proxy or SSH tunnel is required.
  const isRelay =
    isRelayAccountKind(account) ||
    (account.kind === "antigravity" && account.antigravityMode === "relay");
  if (
    canQueryFromPluginHost &&
    ((apiKey && (isRelay || isKnownBillingOrigin(baseUrl, apiKey))) ||
      (isRelay && Boolean(relayCheckinToken) && Boolean(baseUrl)))
  ) {
    return readRemoteRelayQuota({
      kind: account.kind,
      antigravityMode: account.antigravityMode ?? null,
      baseUrl,
      apiKey: apiKey ?? "",
      proxyUrl,
      ...(relayCheckinToken ? { relayCheckinToken } : {}),
      ...(relayCheckinUser ? { relayCheckinUser } : {}),
    });
  }

  // 4. For all host-local credentials, CLI-based agents (Codex, Claude, Antigravity OAuth, Qoder, Qoder CN,
  //    TRAE, CodeBuddy, WorkBuddy, MiniMax Code, Kimi, ZCode, GLM Agent, DeepSeek Harness), and proxied relays,
  //    run remote-quota-probe.mjs directly on the target host (zero plugin required on the target).
  const probePayload = {
    providerId: account.id,
    account: {
      id: account.id,
      kind: account.kind,
      isBuiltin: account.isBuiltin,
      antigravityMode: account.antigravityMode ?? null,
      domesticPreset: account.domesticPreset ?? null,
      codebuddyRegion: account.codebuddyRegion ?? null,
      authState: account.authState,
      baseUrl: account.baseUrl ?? null,
      isolatedDir: account.isolatedDir ?? null,
      proxyUrl,
      proxySource: account.proxySource ?? null,
    },
    // Codex credentials and environment must stay on the selected host.
    config: account.kind === "codex-official" ? undefined : (rawProvider ?? {}),
  };

  return queryOnHost(
    serverId,
    config,
    probePayload,
    account.kind === "codex-official",
    ensureRuntime,
  );
}

async function queryOnHost(
  serverId: string,
  config: HostConfig,
  probePayload: unknown,
  codex: boolean,
  ensureRuntime?: () => Promise<void>,
): Promise<AccountQuotaResult> {
  const emptyUnknown: AccountQuotaResult = {
    status: "unknown",
    remainingPct: null,
    resetsAt: null,
  };
  const cleanupIds = new Set<string>();
  const oneShot = async (client: Client) => {
    const nonce = randomNonce();
    const beginMarker = `PASEO_QP_B_${nonce}:`;
    const endMarker = `:PASEO_QP_E_${nonce}`;
    const isWindows = await detectRemoteIsWindows(client, config);
    return runRemoteOneShotProviderJson(client, {
      idPrefix: "paseo-quota-probe",
      script: REMOTE_QUOTA_ONESHOT_SCRIPT,
      env: {
        PASEO_QP_B: beginMarker,
        PASEO_QP_E: endMarker,
        PASEO_QP_DATA: utf8ToBase64(JSON.stringify(probePayload)),
      },
      beginMarker,
      endMarker,
      isWindows,
      cleanupIds,
      getClient: () => getPaseoClient(serverId),
    });
  };
  const terminal = (client: Client) =>
    runRemoteNodeJson(client, {
      name: "provider-accounts-quota",
      script: REMOTE_QUOTA_TERMINAL_SCRIPT,
      payload: probePayload,
      timeoutMs: 32_000,
    });

  const run = async (
    execute: (client: Client) => Promise<unknown>,
  ): Promise<AccountQuotaResult> => {
    try {
      const raw = await withFreshPaseoClient(serverId, execute, retry);
      const parsed = AccountQuotaResultSchema.safeParse(raw);
      return parsed.success ? parsed.data : { ...emptyUnknown, failure: "response" };
    } catch (error) {
      return {
        ...emptyUnknown,
        failure:
          isTransientHostError(error) || isHostLivenessTimeout(error) ? "connection" : "execution",
      };
    }
  };
  const installed = codex && hasEnabledLocalPlugin(config);
  if (!installed && ensureRuntime) {
    try {
      await ensureRuntime();
    } catch {
      // A sync failure does not invalidate a working copy already on this host.
      if (!codex) return { ...emptyUnknown, failure: "runtime" };
    }
  }
  const { useTerminal, canProbe } = await withFreshPaseoClient(
    serverId,
    async (client) => ({
      useTerminal:
        typeof client.terminals?.create === "function" && !!(await pickRemoteWorkspaceId(client)),
      canProbe:
        typeof client.config?.patch === "function" &&
        typeof client.providers?.refresh === "function",
    }),
    retry,
  );
  if (!useTerminal && !canProbe) return { ...emptyUnknown, failure: "execution" };

  const query = async () => {
    if (!useTerminal) return run(oneShot);
    const result = await run(terminal);
    // Only retry a broken transport. A valid provider response (including a
    // rate limit or unavailable login) must not cause another usage request.
    if (
      codex &&
      canProbe &&
      result.status === "unknown" &&
      (result.failure === "response" ||
        result.failure === "execution" ||
        result.failure === "connection")
    ) {
      return run(oneShot);
    }
    return result;
  };
  const result = await query();
  if (!installed || !ensureRuntime || result.failure !== "runtime") return result;
  try {
    await ensureRuntime();
  } catch {
    return result;
  }
  return query();
}
