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
  pickRemoteWorkspaceId,
  randomNonce,
  runRemoteNodeJson,
  runRemoteOneShotProviderJson,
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
  if (env.DEEPSEEK_API_KEY?.trim()) return "https://api.deepseek.com";
  if (env.Z_AI_API_KEY?.trim() || env.ZAI_API_KEY?.trim()) return "https://api.z.ai";
  if (env.BIGMODEL_API_KEY?.trim() || env.ZHIPU_API_KEY?.trim() || env.ZHIPUAI_API_KEY?.trim()) {
    return "https://open.bigmodel.cn";
  }
  if (env.MOONSHOT_API_KEY?.trim()) return "https://api.moonshot.cn";
  if (env.OPENROUTER_API_KEY?.trim()) return "https://openrouter.ai";
  if (env.SILICONFLOW_API_KEY?.trim()) return "https://api.siliconflow.cn";
  if (env.KIMI_API_KEY?.trim() || env.KIMI_TOKEN?.trim()) return "https://api.kimi.com/coding/v1";
  return null;
}

function isKnownBillingOrigin(baseUrl: string | null, apiKey: string | null): boolean {
  if (!baseUrl || !apiKey) return false;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" || url.port || url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    if (
      host === "api.deepseek.com" ||
      host === "api.moonshot.cn" ||
      host === "api.moonshot.ai" ||
      host === "openrouter.ai" ||
      host === "api.siliconflow.cn" ||
      host === "api.siliconflow.com" ||
      host === "open.bigmodel.cn" ||
      host === "api.z.ai"
    ) {
      return true;
    }
    if ((host === "api.minimaxi.com" || host === "api.minimax.io") && apiKey.startsWith("sk-cp-")) {
      return true;
    }
    if ((host === "api.kimi.com" || host === "api.kimi.ai") && /^\/coding(?:\/|$)/.test(url.pathname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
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

const REMOTE_QUOTA_TERMINAL_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const home = (process.env.PASEO_HOME || '').trim() || path.join(os.homedir(), '.paseo');
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')); } catch {}
const inst = cfg.plugins && cfg.plugins['provider-accounts'];
const pluginProbe = cfg.pluginsEnabled !== false && inst && inst.path && inst.enabled !== false
  ? path.join(inst.path, 'server', 'remote-quota-probe.mjs')
  : '';
const runtimeProbe = path.join(home, 'plugin-data', 'provider-accounts', 'runtime', 'remote-quota-probe.mjs');
const probeFile = runtimeProbe && fs.existsSync(runtimeProbe)
  ? runtimeProbe
  : pluginProbe && fs.existsSync(pluginProbe)
    ? pluginProbe
    : '';
if (!probeFile) {
  throw new Error('Remote quota probe runtime is missing on the target host.');
}
const mod = await import(pathToFileURL(probeFile).href);
const providers = (cfg.agents && cfg.agents.providers) || cfg.providers || {};
return await mod.probeAccountQuota({
  providerId: payload.providerId,
  account: payload.account,
  config: providers[payload.providerId] || payload.config || {},
  providers,
});
`;

const REMOTE_QUOTA_ONESHOT_SCRIPT =
  "import { existsSync, readFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { join } from 'node:path'; import { pathToFileURL } from 'node:url'; const home = (process.env.PASEO_HOME || '').trim() || join(homedir(), '.paseo'); const b = process.env.PASEO_QP_B || ''; const e = process.env.PASEO_QP_E || ''; const payload = JSON.parse(Buffer.from(process.env.PASEO_QP_DATA || '', 'base64').toString('utf8')); let cfg = {}; try { cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')); } catch {} const inst = cfg.plugins?.['provider-accounts']; const pluginProbe = cfg.pluginsEnabled !== false && inst?.path && inst.enabled !== false ? join(inst.path, 'server', 'remote-quota-probe.mjs') : ''; const runtimeProbe = join(home, 'plugin-data', 'provider-accounts', 'runtime', 'remote-quota-probe.mjs'); const probeFile = existsSync(runtimeProbe) ? runtimeProbe : existsSync(pluginProbe) ? pluginProbe : ''; if (!probeFile) { console.error('Missing remote-quota-probe.mjs'); process.exit(1); } const mod = await import(pathToFileURL(probeFile).href); const providers = cfg.agents?.providers || cfg.providers || {}; const res = await mod.probeAccountQuota({ providerId: payload.providerId, account: payload.account, config: providers[payload.providerId] || payload.config || {}, providers }); console.error(b + Buffer.from(JSON.stringify(res), 'utf8').toString('base64') + e); process.exit(1);";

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
  const emptyUnknown: AccountQuotaResult = { status: "unknown", remainingPct: null, resetsAt: null };

  // 1. If bound to a Codex source hosted on the plugin host itself, query that source directly!
  if (account.codexSource?.serverId === pluginHostId && account.codexSource.providerId) {
    return readLocalQuota({ provider: account.codexSource.providerId });
  }

  // 2. Inspect target host provider config.
  const client = getPaseoClient(serverId);
  const { config } = await client.config.get();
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
    config: rawProvider ?? {},
  };

  try {
    if (ensureRuntime) {
      await ensureRuntime();
    }
    const probeClient = getPaseoClient(serverId);
    const workspaceId = await pickRemoteWorkspaceId(probeClient);
    let rawResult: unknown;
    if (workspaceId && typeof probeClient.terminals?.create === "function") {
      rawResult = await runRemoteNodeJson<AccountQuotaResult>(probeClient, {
        name: "provider-accounts-quota",
        script: REMOTE_QUOTA_TERMINAL_SCRIPT,
        payload: probePayload,
        timeoutMs: 32_000,
      });
    } else if (
      typeof probeClient.config?.patch === "function" &&
      typeof probeClient.providers?.refresh === "function"
    ) {
      const nonce = randomNonce();
      const beginMarker = `PASEO_QP_B_${nonce}:`;
      const endMarker = `:PASEO_QP_E_${nonce}`;
      const isWindows = await detectRemoteIsWindows(
        probeClient,
        config as Parameters<typeof detectRemoteIsWindows>[1],
      );
      rawResult = await runRemoteOneShotProviderJson<AccountQuotaResult>(probeClient, {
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
      });
    } else {
      return emptyUnknown;
    }
    const parsed = AccountQuotaResultSchema.safeParse(rawResult);
    return parsed.success ? parsed.data : emptyUnknown;
  } catch {
    return emptyUnknown;
  }
}
