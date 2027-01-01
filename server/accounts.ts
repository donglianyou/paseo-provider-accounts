import { extractProviderSnapshotEntries } from "../shared/remote-exec";
import { workBuddyExpired, workBuddyRejected } from "../shared/workbuddy-session";
import { copiedWorkBuddyLogin, inspectWorkBuddyLogin, type WorkBuddyLogin } from "./workbuddy-login";
import { packageSpec } from "../shared/launcher-bootstrap";
import vendorEndpoints from "../shared/vendor-endpoints.json";
import { matchModelEndpoint, asModels, codexRelayRuntime, mergeCatalog, modelProviderIds, modelUrls } from "../shared/model-catalog";
import { ANTIGRAVITY_SYNC_ENV_KEYS, clearAntigravitySnapshot, readLocalAntigravityAuth } from "./antigravity-auth-sync";
import { clearAntigravityKeyring, ensureSyncedAntigravityAuth } from "./antigravity-storage.mjs";
import { inspectDeepSeekHarness } from "./deepseek-account";
import { readProvidersFromDisk } from "./account-storage";
import { fetchCodexLiveSubscription } from "./codex-subscription";
import {
  clearCachedPlanExpiry,
  computePlanExpiryFingerprint,
  getCachedPlanExpiry,
  setCachedPlanExpiry,
} from "./plan-expiry-cache";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { windowsPaseoRoots } from "./installation-paths.mjs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
type PaseoApi = PluginHandlerContext["paseo"];
import {
  ACCOUNT_EMAIL_ENV,
  ACCOUNT_PLAN_ENV,
  ACCOUNT_PLAN_EXPIRES_AT_ENV,
  ANTIGRAVITY_BUILTIN_MODEL_OVERRIDES,
  ANTIGRAVITY_DEFAULT_ACP_MODELS,
  DEFAULT_LAN_NO_PROXY,
  DOMESTIC_ACP_PRESETS,
  domesticAccountDirectory,
  ISOLATED_DIR_ENV_KEYS,
  LOAD_SSH_PROXY_LAUNCHER,
  MINIMAX_AUTH_SOURCE_DIR_ENV,
  MINIMAX_AUTH_SOURCE_SERVER_ENV,
  PROVIDER_ID_REGEX,
  RELAY_CHECKIN_PATH_ENV,
  RELAY_CHECKIN_TOKEN_ENV,
  RELAY_CHECKIN_USER_ENV,
  classifyPlanExpiration,
  classifyProviderMeta,
  codexSourceAuth,
  miniMaxLoginCommand,
  usesCopiedMiniMaxLogin,
  usesCopiedLogin,
  deriveCodeBuddyRegion,
  enrichModelsWithThinkingOptions,
  formatCommandString,
  formatDiscoveredModelLabel,
  isLegacyNpxQoderCommand,
  isQoderEntryDispatcherPath,
  isQoderPreset,
  isRelayAccountKind,
  normalizePlanExpiresAt,
  normalizePortableAcpCommand,
  normalizeRelayCheckinPath,
  parseDiscoveredModelsPayload,
  resolveAccountPlanExpiration,
  resolveAcpEnvironment,
  tryNormalizePlanExpiresAt,
  isManagedDomesticPreset,
  domesticLaunchCommand,
  writeAcpEnvironment,
  inferModelThinkingOptions,
  isManagedBuiltinId,
  isSocksProxyUrl,
  maskSecret,
  mergeNoProxyValues,
  normalizeProxyAddress,
  readCodexSourceBinding,
  readProxySourceBinding,
  resolveSupportedThinkingOption,
  slugifyProviderId,
  tokenizeCommandString,
  upgradeStaleWrapperCommand,
  type AccountKind,
  type AuthState,
  type CodeBuddyRegion,
  type DiscoverModelsInput,
  type DiscoverModelsOutput,
  type DomesticAcpPreset,
  type HostNetworkInfo,
  type ListAccountsOutput,
  type ManagedAccount,
  type ModelEntry,
  type ModelThinkingOption,
  type ProviderHealth,
  type ProxySourceBinding,
  type ProxyTestResult,
  type SaveAccountInput,
  type ThinkingInferenceContext,
} from "../shared/contracts";

export const RESERVED_BUILTIN_IDS = new Set([
  "claude",
  "codex",
  "copilot",
  "opencode",
  "pi",
  "omp",
  "antigravity",
  "muse",
]);

export { LOAD_SSH_PROXY_LAUNCHER, formatDiscoveredModelLabel, parseDiscoveredModelsPayload };

export const CLAUDE_RELAY_MANAGED_ENV_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_MODEL",
  "CLAUDE_CODE_AUTO_MODE_SERVER",
  "CLAUDE_CODE_ATTRIBUTION_HEADER",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
] as const;

export interface RawProviderConfig {
  extends?: string;
  label?: string;
  description?: string;
  installLink?: string;
  command?: string[];
  env?: Record<string, string>;
  models?: ModelEntry[];
  additionalModels?: ModelEntry[];
  disallowedTools?: string[];
  enabled?: boolean;
  [key: string]: unknown;
}

export interface DecodedCodexAuth {
  loggedIn: boolean;
  authMode: "chatgpt" | "apikey" | null;
  email: string | null;
  planType: string | null;
  planExpiresAt: string | null;
  apiKey: string | null;
  configBaseUrl: string | null;
}

const refreshedMissingDirSignatures = new Set<string>();
let inFlightUsageRefresh: Promise<boolean> | null = null;

function findWindowsPaseoInstallPaths(subpathSegments: readonly string[]): string[] {
  if (process.platform !== "win32") return [];
  return windowsPaseoRoots(os.homedir(), process.env, true).map((root) =>
    path.join(root, ...subpathSegments),
  );
}

export function resolvePaseoExecutable(): string {
  const override = process.env.PASEO_BIN?.trim();
  if (override) return override;
  const home = os.homedir();
  const candidates =
    process.platform === "win32"
      ? [
          ...findWindowsPaseoInstallPaths(["npm-global", "paseo.cmd"]),
          path.join(
            process.env.APPDATA ?? path.join(home, "AppData", "Roaming"),
            "npm",
            "paseo.cmd",
          ),
        ]
      : [
          path.join(home, ".npm-global", "bin", "paseo"),
          "/opt/homebrew/bin/paseo",
          "/usr/local/bin/paseo",
          path.join(home, ".local", "bin", "paseo"),
        ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "paseo";
}

/**
 * Best-effort force-refresh of this host's daemon UsageSourceRegistry cache.
 * Antigravity / Codex / Claude usage caches are keyed by config directory & launch args for 5 minutes,
 * so switching accounts via OAuth login or logout keeps showing stale quota unless force-refreshed.
 */
export async function refreshLocalUsageCache(options?: {
  exec?: typeof execCommand;
  allowInTest?: boolean;
}): Promise<boolean> {
  if (!options?.allowInTest && process.env.VITEST) return false;
  if (inFlightUsageRefresh) return inFlightUsageRefresh;
  const run = options?.exec ?? execCommand;
  const task = (async () => {
    try {
      const bin = resolvePaseoExecutable();
      const args = ["usage", "--refresh", "--json"];
      const paseoHome = process.env.PASEO_HOME?.trim();
      if (paseoHome) {
        args.push("--home", paseoHome);
      }
      await run(bin, args, {
        env: process.env,
        timeout: 25_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      return true;
    } catch {
      return false;
    }
  })();
  inFlightUsageRefresh = task;
  try {
    return await task;
  } finally {
    if (inFlightUsageRefresh === task) inFlightUsageRefresh = null;
  }
}

export function normalizeAntigravityDirectCommand(
  command: string[] | undefined,
): string[] | undefined {
  if (!command || command.length === 0) return undefined;
  if (command.includes("acp")) return command;
  return [command[0], "acp", ...command.slice(1)];
}

export function antigravityCommandNeedsAcpHeal(cfg: RawProviderConfig | undefined): boolean {
  if (!cfg || !Array.isArray(cfg.command) || cfg.command.length === 0) return false;
  const meta = classifyProviderMeta("antigravity", cfg);
  if (meta.antigravityMode === "relay") return false;
  return !cfg.command.includes("acp");
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const decoded = Buffer.from(padded, "base64").toString("utf8");
    const parsed: unknown = JSON.parse(decoded);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractCodexAccountId(rawJson: unknown): string | null {
  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) return null;
  const obj = rawJson as Record<string, unknown>;
  const tokens =
    obj.tokens && typeof obj.tokens === "object" && !Array.isArray(obj.tokens)
      ? (obj.tokens as Record<string, unknown>)
      : null;
  if (typeof tokens?.account_id === "string" && tokens.account_id.trim()) {
    return tokens.account_id.trim();
  }
  for (const key of ["access_token", "id_token"] as const) {
    if (typeof tokens?.[key] !== "string") continue;
    const claims = decodeJwtPayload(tokens[key]);
    const authClaim = claims?.["https://api.openai.com/auth"];
    if (authClaim && typeof authClaim === "object" && !Array.isArray(authClaim)) {
      const candidate = (authClaim as Record<string, unknown>).chatgpt_account_id;
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
    }
  }
  return null;
}

export function extractCodexAuthSummary(rawJson: unknown): DecodedCodexAuth {
  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) {
    return {
      loggedIn: false,
      authMode: null,
      email: null,
      planType: null,
      planExpiresAt: null,
      apiKey: null,
      configBaseUrl: null,
    };
  }
  const obj = rawJson as Record<string, unknown>;
  const tokens =
    obj.tokens && typeof obj.tokens === "object" && !Array.isArray(obj.tokens)
      ? (obj.tokens as Record<string, unknown>)
      : null;
  const hasAccess = typeof tokens?.access_token === "string" && tokens.access_token.length > 0;
  const apiKey =
    typeof obj.OPENAI_API_KEY === "string" && obj.OPENAI_API_KEY.trim().length > 0
      ? obj.OPENAI_API_KEY.trim()
      : null;
  const explicitMode = typeof obj.auth_mode === "string" ? obj.auth_mode.toLowerCase() : "";

  if (!hasAccess && !apiKey) {
    return {
      loggedIn: false,
      authMode: null,
      email: null,
      planType: null,
      planExpiresAt: null,
      apiKey: null,
      configBaseUrl: null,
    };
  }

  const authMode: "chatgpt" | "apikey" =
    explicitMode === "apikey" || (!hasAccess && Boolean(apiKey)) ? "apikey" : "chatgpt";

  let email: string | null = null;
  let planType: string | null = null;
  let planExpiresAt: string | null = null;
  if (typeof tokens?.id_token === "string") {
    const claims = decodeJwtPayload(tokens.id_token);
    if (claims) {
      if (typeof claims.email === "string" && claims.email.trim()) {
        email = claims.email.trim();
      }
      const authClaim = claims["https://api.openai.com/auth"];
      if (authClaim && typeof authClaim === "object" && !Array.isArray(authClaim)) {
        const authRecord = authClaim as Record<string, unknown>;
        const plan = authRecord.chatgpt_plan_type;
        if (typeof plan === "string" && plan.trim()) {
          planType = plan.trim();
        }
        const activeUntil = authRecord.chatgpt_subscription_active_until;
        if (typeof activeUntil === "string" && activeUntil.trim()) {
          planExpiresAt = tryNormalizePlanExpiresAt(activeUntil);
        }
      }
    }
  }
  return {
    loggedIn: authMode === "chatgpt" && hasAccess,
    authMode,
    email,
    planType,
    planExpiresAt,
    apiKey,
    configBaseUrl: null,
  };
}

function codexModelProvider(topLevel: string): string | null {
  return topLevel.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m)?.[1]?.trim() || null;
}

export function extractCodexTomlBaseUrl(tomlContent: string): string | null {
  const topLevel = tomlContent.split(/^\s*\[/m)[0] ?? tomlContent;
  const direct = topLevel.match(/^\s*openai_base_url\s*=\s*["']([^"']+)["']/m);
  if (direct?.[1]?.trim()) return direct[1].trim();

  // Also detect custom relay provider blocks (e.g. cc-switch / Sub2API: model_provider = "custom" + [model_providers.custom]).
  const activeProvider = codexModelProvider(topLevel);
  if (activeProvider && activeProvider.toLowerCase() !== "openai") {
    const escaped = activeProvider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sectionRegex = new RegExp(
      `^\\s*\\[model_providers\\.(?:${escaped}|"${escaped}"|'${escaped}')\\]\\s*$`,
      "m",
    );
    const sectionMatch = sectionRegex.exec(tomlContent);
    if (sectionMatch) {
      const rest = tomlContent.slice(sectionMatch.index + sectionMatch[0].length);
      const sectionBody = rest.split(/^\s*\[/m)[0] ?? rest;
      const baseMatch = sectionBody.match(/^\s*base_url\s*=\s*["']([^"']+)["']/m);
      if (baseMatch?.[1]?.trim()) return baseMatch[1].trim();
    }
  }
  return null;
}

export function updateCodexTomlBaseUrl(tomlContent: string, baseUrl: string | null): string {
  const lines = tomlContent.split(/\r?\n/);
  const filtered: string[] = [];
  let inRoot = true;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) inRoot = false;
    if (inRoot && /^\s*openai_base_url\s*=/.test(line)) continue;
    // When clearing relay mode back to official OpenAI, also clear custom model_provider overrides (e.g. cc-switch / Sub2API).
    if (!baseUrl && inRoot) {
      const mp = line.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/);
      if (mp && mp[1]?.trim().toLowerCase() !== "openai") continue;
      if (/^\s*model_catalog_json\s*=.*cc-switch/i.test(line)) continue;
    }
    filtered.push(line);
  }
  if (baseUrl && baseUrl.trim()) {
    const escaped = baseUrl.trim().replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    // Insert top-level openai_base_url before the first [section] header so it stays root-scoped.
    const firstSectionIdx = filtered.findIndex((line) => /^\s*\[/.test(line));
    const entry = `openai_base_url = "${escaped}"`;
    if (firstSectionIdx >= 0) {
      filtered.splice(firstSectionIdx, 0, entry);
    } else {
      filtered.unshift(entry);
    }
  }
  const normalized = filtered.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return normalized ? `${normalized}\n` : "";
}

export async function inspectCodexAuth(
  codexHome: string,
): Promise<DecodedCodexAuth & { modelProvider: string | null; accountId: string | null }> {
  const authPath = path.join(codexHome, "auth.json");
  const tomlPath = path.join(codexHome, "config.toml");

  let modelProvider: string | null = null;
  let configBaseUrl: string | null = null;
  try {
    const toml = await readFile(tomlPath, "utf8");
    modelProvider = codexModelProvider(toml.split(/^\s*\[/m)[0] ?? toml);
    configBaseUrl = extractCodexTomlBaseUrl(toml);
  } catch {
    // No config.toml yet.
  }

  try {
    const content = await readFile(authPath, "utf8");
    const rawJson: unknown = JSON.parse(content);
    const parsed = extractCodexAuthSummary(rawJson);
    const accountId = extractCodexAccountId(rawJson);
    return { ...parsed, accountId, configBaseUrl, modelProvider };
  } catch {
    return {
      loggedIn: false,
      authMode: null,
      accountId: null,
      email: null,
      planType: null,
      planExpiresAt: null,
      apiKey: null,
      configBaseUrl,
      modelProvider,
    };
  }
}

export async function inspectCodexCliLogin(
  binary: string,
  env: NodeJS.ProcessEnv,
  chatgptOnly = false,
): Promise<"logged_in" | "logged_out" | "unknown"> {
  try {
    const { stdout, stderr } = await execCommand(binary, ["login", "status"], {
      env,
      timeout: 3000,
      maxBuffer: 8192,
    });
    if (chatgptOnly && !/^Logged in using ChatGPT\s*$/m.test(`${stdout}\n${stderr}`)) {
      return "unknown";
    }
    return "logged_in";
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === 1 &&
      ["stdout" in error && error.stdout, "stderr" in error && error.stderr].some(
        (output) => typeof output === "string" && /^Not logged in\s*$/m.test(output),
      )
    ) {
      return "logged_out";
    }
    return "unknown";
  }
}

interface InspectedClaudeState {
  authState: AuthState;
  summary: string;
  email: string | null;
  planType: string | null;
  settingsBaseUrl: string | null;
  settingsApiKey: string | null;
  settingsOauthToken: string | null;
}

async function readClaudeSettingsEnv(configDir: string): Promise<Record<string, string>> {
  const settingsPath = path.join(configDir, "settings.json");
  try {
    const parsed: unknown = JSON.parse(await readFile(settingsPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return asStringRecord((parsed as Record<string, unknown>).env);
    }
  } catch {
    // Ignore missing/invalid settings.json.
  }
  return {};
}

async function patchClaudeSettingsEnv(
  configDir: string,
  updates: Record<string, string | null>,
): Promise<void> {
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const settingsPath = path.join(configDir, "settings.json");
  let existing: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try {
      const parsed: unknown = JSON.parse(await readFile(settingsPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }
  }
  const prevEnv =
    existing.env && typeof existing.env === "object" && !Array.isArray(existing.env)
      ? { ...(existing.env as Record<string, unknown>) }
      : {};
  for (const [k, v] of Object.entries(updates)) {
    if (v === null || v === "") delete prevEnv[k];
    else prevEnv[k] = v;
  }
  const next: Record<string, unknown> = { ...existing };
  if (Object.keys(prevEnv).length > 0) {
    next.env = prevEnv;
  } else {
    delete next.env;
  }
  await writeFile(settingsPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
}

async function inspectClaudeAuth(
  configDir: string,
  binary: string | null,
  childEnv: NodeJS.ProcessEnv,
): Promise<InspectedClaudeState> {
  const settingsEnv = await readClaudeSettingsEnv(configDir);
  const settingsBaseUrl = settingsEnv.ANTHROPIC_BASE_URL?.trim() || null;
  const settingsApiKey =
    settingsEnv.ANTHROPIC_AUTH_TOKEN?.trim() || settingsEnv.ANTHROPIC_API_KEY?.trim() || null;
  const settingsOauthToken = settingsEnv.CLAUDE_CODE_OAUTH_TOKEN?.trim() || null;

  if (settingsBaseUrl) {
    return {
      authState: settingsApiKey ? "api_key" : "logged_out",
      summary: `${extractHostLabel(settingsBaseUrl)}${settingsApiKey ? " · Key configured (settings.json)" : " · Missing key"}`,
      email: null,
      planType: null,
      settingsBaseUrl,
      settingsApiKey,
      settingsOauthToken,
    };
  }

  if (settingsOauthToken) {
    return {
      authState: "logged_in",
      summary: "Official subscription token configured (CLAUDE_CODE_OAUTH_TOKEN)",
      email: null,
      planType: null,
      settingsBaseUrl: null,
      settingsApiKey: null,
      settingsOauthToken,
    };
  }

  if (settingsApiKey) {
    return {
      authState: "api_key",
      summary: "Official API key configured (settings.json)",
      email: null,
      planType: null,
      settingsBaseUrl: null,
      settingsApiKey,
      settingsOauthToken: null,
    };
  }

  const credPath = path.join(configDir, ".credentials.json");
  if (!binary) {
    const hasCredentials = existsSync(credPath);
    return {
      authState: hasCredentials ? "logged_in" : "unknown",
      summary: hasCredentials ? "Signed in (local credential file)" : "Checking sign-in status…",
      email: null,
      planType: null,
      settingsBaseUrl,
      settingsApiKey,
      settingsOauthToken,
    };
  }

  // Query `claude auth status` so macOS Keychain logins and email/plan metadata are detected accurately.
  try {
    const { stdout } = await execCommand(binary, ["auth", "status"], {
      env: { ...childEnv, CLAUDE_CONFIG_DIR: configDir },
      timeout: 3000,
      maxBuffer: 16_384,
    }).catch((error: unknown) => {
      // Claude returns exit 1 with a valid JSON status when the account is signed out.
      if (error && typeof error === "object" && "code" in error && error.code === 1 &&
          "stdout" in error && typeof error.stdout === "string") return { stdout: error.stdout };
      throw error;
    });
    const jsonMatch = stdout.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const status = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      if (status.loggedIn === true) {
        const email =
          typeof status.email === "string" && status.email.trim() ? status.email.trim() : null;
        const plan =
          typeof status.subscriptionType === "string" && status.subscriptionType.trim()
            ? formatPlanLabel(status.subscriptionType.trim())
            : null;
        return {
          authState: "logged_in",
          summary: email
            ? plan
              ? `${email} · ${plan}`
              : email
            : "Signed in to official Claude account",
          email,
          planType: plan,
          settingsBaseUrl: null,
          settingsApiKey: null,
          settingsOauthToken: null,
        };
      }
      if (status.loggedIn === false) {
        return {
          authState: "logged_out",
          summary: "Not signed in to an official Claude account",
          email: null,
          planType: null,
          settingsBaseUrl: null,
          settingsApiKey: null,
          settingsOauthToken: null,
        };
      }
    }
  } catch {
    // Fall back to filesystem probe when CLI is missing or slow.
  }

  if (existsSync(credPath)) {
    return {
      authState: "logged_in",
      summary: "Signed in (local credential file)",
      email: null,
      planType: null,
      settingsBaseUrl: null,
      settingsApiKey: null,
      settingsOauthToken: null,
    };
  }
  const settingsPath = path.join(configDir, "settings.json");
  if (existsSync(settingsPath)) {
    return {
      authState: "unknown",
      summary: "Directory initialized (no sign-in detected)",
      email: null,
      planType: null,
      settingsBaseUrl: null,
      settingsApiKey: null,
      settingsOauthToken: null,
    };
  }
  return {
    authState: "logged_out",
    summary: "Not signed in",
    email: null,
    planType: null,
    settingsBaseUrl: null,
    settingsApiKey: null,
    settingsOauthToken: null,
  };
}

async function inspectAntigravityOAuthFile(isolatedHome?: string | null): Promise<{
  email: string | null;
  authMethod: string | null;
} | null> {
  const candidates: string[] = [];
  const trimmedIsolated = isolatedHome?.trim();
  if (trimmedIsolated) {
    const resolvedIsolated = expandUserPath(trimmedIsolated);
    candidates.push(
      path.join(resolvedIsolated, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      path.join(resolvedIsolated, "antigravity-oauth-token"),
    );
  } else {
    candidates.push(path.join(os.homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token"));
    const customHome = process.env.ANTIGRAVITY_HOME?.trim();
    if (customHome) {
      const customPath = path.join(customHome, "antigravity-oauth-token");
      if (!candidates.includes(customPath)) candidates.push(customPath);
    }
  }
  for (const tokenPath of candidates) {
    try {
      const parsed: unknown = JSON.parse(await readFile(tokenPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      const tokenObj =
        rec.token && typeof rec.token === "object" && !Array.isArray(rec.token)
          ? (rec.token as Record<string, unknown>)
          : null;
      const hasToken =
        (typeof tokenObj?.access_token === "string" && tokenObj.access_token.length > 0) ||
        (typeof tokenObj?.refresh_token === "string" && tokenObj.refresh_token.length > 0);
      if (!hasToken) continue;
      const email =
        typeof rec.id_token_email === "string" && rec.id_token_email.trim()
          ? rec.id_token_email.trim()
          : null;
      const authMethod =
        typeof rec.auth_method === "string" && rec.auth_method.trim()
          ? rec.auth_method.trim()
          : null;
      return { email, authMethod };
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

export interface InspectedQoderAuth {
  loggedIn: boolean;
  email: string | null;
  username: string | null;
  planType: string | null;
  authSource: string | null;
}

export function parseQoderStatusOutput(output: string): InspectedQoderAuth {
  const clean = stripVTControlCharacters(output);
  if (/^\s*Account:\s*Not logged in\b/im.test(clean)) {
    return { loggedIn: false, email: null, username: null, planType: null, authSource: null };
  }
  const email = clean.match(/^\s*Email:\s*(.+?)\s*$/im)?.[1]?.trim() || null;
  const username = clean.match(/^\s*Username:\s*(.+?)\s*$/im)?.[1]?.trim() || null;
  const planType = clean.match(/^\s*User Type:\s*(.+?)\s*$/im)?.[1]?.trim() || null;
  const authSource = clean.match(/^\s*Auth Source:\s*(.+?)\s*$/im)?.[1]?.trim() || null;
  const loggedIn = Boolean(email || username || /^\s*Login Method:/im.test(clean));
  return { loggedIn, email, username, planType, authSource };
}

export async function inspectQoderAuth(
  binary: string,
  childEnv: NodeJS.ProcessEnv,
): Promise<InspectedQoderAuth | null> {
  if (!binary || path.basename(binary).replace(/\.(cmd|exe|bat)$/i, "").toLowerCase() === "npx") {
    return null;
  }
  try {
    const { stdout, stderr } = await execCommand(binary, ["status"], {
      env: childEnv,
      timeout: 15_000,
      maxBuffer: 16_384,
    });
    return parseQoderStatusOutput(`${stdout}\n${stderr}`);
  } catch {
    return null;
  }
}

export function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (typeof val === "string") out[key] = val;
  }
  return out;
}

function buildAntigravityBuiltinAdditionalModels(existing: unknown): ModelEntry[] {
  const builtinIds = new Set(ANTIGRAVITY_BUILTIN_MODEL_OVERRIDES.map((m) => m.id));
  const preservedCustom = asModels(existing).filter((m) => !builtinIds.has(m.id));
  return [
    ...ANTIGRAVITY_BUILTIN_MODEL_OVERRIDES.map((m) => ({
      ...m,
      thinkingOptions: m.thinkingOptions ? m.thinkingOptions.map((o) => ({ ...o })) : undefined,
    })),
    ...preservedCustom,
  ];
}

function extractHostLabel(urlString: string | null): string {
  if (!urlString) return "";
  try {
    return new URL(urlString).host;
  } catch {
    return urlString;
  }
}

function buildDefaultNoProxy(baseUrl?: string): string {
  let extra = "";
  if (baseUrl) {
    try {
      const hostname = new URL(baseUrl).hostname;
      if (hostname) extra = hostname;
    } catch {
      // Ignore malformed URL; validated separately.
    }
  }
  return mergeNoProxyValues(extra, DEFAULT_LAN_NO_PROXY);
}

export function applyProxyEnv(
  nextEnv: Record<string, string>,
  proxyUrl: string | null,
  noProxyInput?: string,
  baseUrl?: string,
): void {
  delete nextEnv.HTTP_PROXY;
  delete nextEnv.HTTPS_PROXY;
  delete nextEnv.ALL_PROXY;
  delete nextEnv.http_proxy;
  delete nextEnv.https_proxy;
  delete nextEnv.all_proxy;
  delete nextEnv.no_proxy;

  if (proxyUrl) {
    nextEnv.HTTP_PROXY = proxyUrl;
    nextEnv.HTTPS_PROXY = proxyUrl;
    if (isSocksProxyUrl(proxyUrl)) {
      nextEnv.ALL_PROXY = proxyUrl;
    }
    nextEnv.NO_PROXY = noProxyInput?.trim() || nextEnv.NO_PROXY || buildDefaultNoProxy(baseUrl);
  } else if (noProxyInput?.trim()) {
    nextEnv.NO_PROXY = noProxyInput.trim();
  } else if (baseUrl) {
    nextEnv.NO_PROXY = buildDefaultNoProxy(baseUrl);
  }
}

function isWrapperCommand(command: unknown): boolean {
  if (!Array.isArray(command) || command.length < 4) return false;
  return (
    (command[0] === "node" || command[0] === "node.exe") &&
    command.includes("--input-type=module") &&
    command.some(
      (part) =>
        typeof part === "string" &&
        (part.includes("codex-source.mjs") || part.includes("ssh-proxy-launcher.mjs")),
    )
  );
}

function parseSavedOriginalCommand(env: Record<string, string>): string[] | undefined {
  const raw = env.PASEO_ORIGINAL_COMMAND;
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((x) => typeof x === "string")) {
      return parsed;
    }
  } catch {
    // Ignore invalid JSON.
  }
  return undefined;
}

function resolveRestoredCommand(previous: RawProviderConfig): string[] | undefined {
  const prevEnv = asStringRecord(previous.env);
  if (isWrapperCommand(previous.command)) {
    return parseSavedOriginalCommand(prevEnv);
  }
  return Array.isArray(previous.command) && previous.command.length > 0
    ? previous.command
    : undefined;
}

function buildProxySourceWrappedEntry(
  agentKind: "codex" | "claude" | "antigravity",
  previous: RawProviderConfig,
  nextEnv: Record<string, string>,
  proxySource: ProxySourceBinding,
): { command: string[]; env: Record<string, string> } {
  const originalCmd = resolveRestoredCommand(previous);
  const env: Record<string, string> = {
    ...nextEnv,
    PASEO_PROXY_SOURCE_SERVER: proxySource.serverId,
    PASEO_PROXY_SOURCE_LABEL: proxySource.hostLabel,
    PASEO_PROXY_SOURCE_AGENT: agentKind,
  };
  if (proxySource.fixedProxyUrl?.trim()) {
    const normalized = normalizeProxyAddress(proxySource.fixedProxyUrl);
    if (normalized) env.PASEO_PROXY_SOURCE_FIXED_URL = normalized;
  } else {
    delete env.PASEO_PROXY_SOURCE_FIXED_URL;
  }
  if (originalCmd && originalCmd.length > 0) {
    env.PASEO_ORIGINAL_COMMAND = JSON.stringify(originalCmd);
    env.PASEO_PROXY_SOURCE_TARGET_CMD = JSON.stringify(originalCmd);
  } else {
    delete env.PASEO_PROXY_SOURCE_TARGET_CMD;
  }
  // Clear direct proxy vars when using dynamic SSH tunnel wrapper (launcher injects them).
  delete env.HTTP_PROXY;
  delete env.HTTPS_PROXY;
  delete env.ALL_PROXY;
  delete env.http_proxy;
  delete env.https_proxy;
  delete env.all_proxy;
  return {
    command: [
      process.platform === "win32" ? "node.exe" : "node",
      "--input-type=module",
      "-e",
      LOAD_SSH_PROXY_LAUNCHER,
      "--",
      `--paseo-agent=${agentKind}`,
      ...(agentKind === "antigravity" ? ["acp", "--disable-telemetry"] : []),
    ],
    env,
  };
}

function stripSourceBindingEnv(env: Record<string, string>): void {
  delete env.PASEO_CODEX_SOURCE_SERVER;
  delete env.PASEO_CODEX_SOURCE_PROVIDER;
  delete env.PASEO_CODEX_SOURCE_LABEL;
  delete env.PASEO_CODEX_SOURCE_FOR_BUILTIN;
  delete env.PASEO_CODEX_SOURCE_TRANSPORT;
  delete env.PASEO_CODEX_SOURCE_COORDINATOR;
  delete env.PASEO_PROXY_SOURCE_SERVER;
  delete env.PASEO_PROXY_SOURCE_LABEL;
  delete env.PASEO_PROXY_SOURCE_AGENT;
  delete env.PASEO_PROXY_SOURCE_FIXED_URL;
  delete env.PASEO_PROXY_SOURCE_TARGET_CMD;
  delete env.PASEO_ORIGINAL_COMMAND;
  delete env.PASEO_ANTIGRAVITY_USE_TOKEN_FILE;
  delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
}

export function expandUserPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function extractAntigravityGeminiRelDir(command: unknown): string | null {
  if (!Array.isArray(command)) return null;
  for (let i = 0; i < command.length; i += 1) {
    const arg = command[i];
    if ((arg === "--gemini-dir" || arg === "--gemini_dir") && typeof command[i + 1] === "string") {
      const next = command[i + 1].trim();
      if (next && !path.isAbsolute(next) && !next.includes("..")) return next;
    }
  }
  return null;
}

export async function ensureAntigravityApiKeySettings(geminiDirFullPath: string): Promise<void> {
  await mkdir(geminiDirFullPath, { recursive: true, mode: 0o700 });
  const settingsPath = path.join(geminiDirFullPath, "settings.json");
  let existing: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try {
      const parsed: unknown = JSON.parse(await readFile(settingsPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      // Overwrite unreadable settings file inside isolated profile dir.
    }
  }
  const prevSecurity =
    existing.security && typeof existing.security === "object" && !Array.isArray(existing.security)
      ? (existing.security as Record<string, unknown>)
      : {};
  const prevAuth =
    prevSecurity.auth && typeof prevSecurity.auth === "object" && !Array.isArray(prevSecurity.auth)
      ? (prevSecurity.auth as Record<string, unknown>)
      : {};

  if (prevAuth.selectedType !== "gemini-api-key") {
    const updated = {
      ...existing,
      security: {
        ...prevSecurity,
        auth: {
          ...prevAuth,
          selectedType: "gemini-api-key",
        },
      },
    };
    await writeFile(settingsPath, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
  }
}

async function clearAntigravityApiKeySettings(geminiDirFullPath: string): Promise<void> {
  const settingsPath = path.join(geminiDirFullPath, "settings.json");
  if (!existsSync(settingsPath)) return;
  try {
    const parsed: unknown = JSON.parse(await readFile(settingsPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const obj = parsed as Record<string, unknown>;
    const security =
      obj.security && typeof obj.security === "object" && !Array.isArray(obj.security)
        ? { ...(obj.security as Record<string, unknown>) }
        : null;
    if (!security) return;
    const auth =
      security.auth && typeof security.auth === "object" && !Array.isArray(security.auth)
        ? { ...(security.auth as Record<string, unknown>) }
        : null;
    if (!auth || auth.selectedType !== "gemini-api-key") return;
    delete auth.selectedType;
    security.auth = auth;
    await writeFile(settingsPath, `${JSON.stringify({ ...obj, security }, null, 2)}\n`, {
      mode: 0o600,
    });
  } catch {
    // Ignore unreadable settings.
  }
}

export async function ensureProviderIsolatedDirsOnDisk(
  id: string,
  cfg: RawProviderConfig | undefined,
): Promise<{
  createdAny: boolean;
  expandedEnvOverrides: Record<string, string>;
}> {
  if (!cfg) return { createdAny: false, expandedEnvOverrides: {} };
  const env = asStringRecord(cfg.env);
  let createdAny = false;
  const expandedEnvOverrides: Record<string, string> = {};

  const custom = classifyProviderMeta(id, cfg).domesticPreset === "custom-acp";
  const accountDirEnv = custom ? resolveAcpEnvironment("custom-acp", cfg.command, env).isolatedDirEnv : null;
  const dirKeys = custom ? (accountDirEnv ? [accountDirEnv] : []) : ISOLATED_DIR_ENV_KEYS;
  for (const envKey of dirKeys) {
    const rawVal = env[envKey];
    if (!rawVal || !rawVal.trim()) continue;
    const resolved = expandUserPath(rawVal);
    if (resolved !== rawVal.trim()) {
      expandedEnvOverrides[envKey] = resolved;
    }
    const created = await mkdir(resolved, { recursive: true, mode: 0o700 });
    if (created) createdAny = true;
  }

  const agyRel = extractAntigravityGeminiRelDir(cfg.command);
  if (agyRel) {
    const fullGemDir = path.join(os.homedir(), agyRel);
    const existed = existsSync(fullGemDir);
    if (env.GEMINI_API_KEY) {
      await ensureAntigravityApiKeySettings(fullGemDir);
    } else if (!existed) {
      await mkdir(fullGemDir, { recursive: true, mode: 0o700 });
    }
    if (!existed) createdAny = true;
  }

  return { createdAny, expandedEnvOverrides };
}

export async function bootstrapHealIsolatedDirsFromDisk(): Promise<void> {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  try {
    const providers = await readProvidersFromDisk(paseoHome);
    await Promise.all(
      Object.entries(providers).map(([id, cfg]) =>
        ensureProviderIsolatedDirsOnDisk(id, cfg).catch(() => undefined),
      ),
    );
  } catch {
    // Ignore if config.json does not exist yet.
  }
}

export async function readAccountProviders(paseo: PaseoApi, options?: { quick?: boolean }) {
  const pending = Promise.resolve()
    .then(() => paseo.providers.snapshot())
    .catch(() => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Discovery can outlast the worker RPC deadline during a host upgrade.
  const optionalSnapshot = Promise.race([
    pending,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), options?.quick ? 2_500 : 5_000);
    }),
  ]);
  const [{ config }, snapshot] = await Promise.all([paseo.config.get(), optionalSnapshot]).finally(
    () => clearTimeout(timer),
  );

  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const entries = extractProviderSnapshotEntries(snapshot);
  const snapshotMap = new Map(entries.map((entry) => [entry.provider, entry] as const));
  return { rawProviders, snapshotMap, entries, hasSnapshot: snapshot !== null };
}

export async function healMissingAccountDirs(paseo: PaseoApi): Promise<string[]> {
  const result = await reconcileAccountProviders(paseo, await readAccountProviders(paseo));
  return result.refreshList;
}

async function reconcileAccountProviders(
  paseo: PaseoApi,
  { rawProviders, snapshotMap }: Awaited<ReturnType<typeof readAccountProviders>>,
) {
  const directoryErrors = new Set<string>();
  const toRefresh = new Set<string>();
  const patchProviders: Record<string, RawProviderConfig> = {};

  for (const [id, cfg] of Object.entries(rawProviders)) {
    const directories = await ensureProviderIsolatedDirsOnDisk(id, cfg).catch(() => null);
    if (!directories) {
      directoryErrors.add(id);
      continue;
    }
    const { createdAny, expandedEnvOverrides } = directories;
    const enabled = cfg.enabled ?? true;
    let nextCfg: RawProviderConfig | null = null;

    if (Object.keys(expandedEnvOverrides).length > 0) {
      nextCfg = {
        ...(nextCfg ?? cfg),
        env: {
          ...asStringRecord(cfg.env),
          ...expandedEnvOverrides,
        },
      };
    }

    const upgradedWrapper = upgradeStaleWrapperCommand((nextCfg ?? cfg).command);
    if (upgradedWrapper) {
      nextCfg = { ...(nextCfg ?? cfg), command: upgradedWrapper };
    }

    const meta = classifyProviderMeta(id, nextCfg ?? cfg);
    if (meta.domesticPreset && isManagedDomesticPreset(meta.domesticPreset) && (nextCfg ?? cfg).command) {
      const baseCfg = nextCfg ?? cfg;
      const command = domesticLaunchCommand(baseCfg.command!, meta.domesticPreset, {
        isWindows: process.platform === "win32",
      });
      if (command !== baseCfg.command) {
        nextCfg = {
          ...baseCfg,
          command,
          env: { ...asStringRecord(baseCfg.env), PASEO_ACP_PRESET: meta.domesticPreset },
          ...(isQoderPreset(meta.domesticPreset) &&
          (baseCfg.installLink === vendorEndpoints.qoder.legacyInstall || !baseCfg.installLink)
            ? { installLink: DOMESTIC_ACP_PRESETS[meta.domesticPreset].installUrl }
            : {}),
        };
      }
    }
    if (
      meta.kind === "domestic-acp" &&
      isQoderPreset(meta.domesticPreset) &&
      isLegacyNpxQoderCommand((nextCfg ?? cfg).command)
    ) {
      const qoderPreset = meta.domesticPreset;
      const installedQoder =
        qoderPreset === "qoder-cn"
          ? findInstalledQoderCnExecutable()
          : findInstalledQoderExecutable();
      if (installedQoder) {
        const baseCfg = nextCfg ?? cfg;
        const normalizedTail = normalizePortableAcpCommand(
          baseCfg.command ?? [],
          qoderPreset,
        ).slice(1);
        nextCfg = {
          ...baseCfg,
          command: [installedQoder, ...(normalizedTail.length > 0 ? normalizedTail : ["--acp"])],
          ...(baseCfg.installLink === vendorEndpoints.qoder.legacyInstall || !baseCfg.installLink
            ? { installLink: DOMESTIC_ACP_PRESETS[qoderPreset].installUrl }
            : {}),
        };
      }
    }
    if (
      meta.kind === "antigravity" &&
      meta.antigravityMode === "api-key" &&
      (nextCfg ?? cfg).extends === "acp"
    ) {
      const baseCfg = nextCfg ?? cfg;
      const prevModels = asModels(baseCfg.models);
      const desiredModels = enrichModelsWithThinkingOptions(
        baseCfg.models ? prevModels : ANTIGRAVITY_DEFAULT_ACP_MODELS,
        "antigravity",
      );
      if (JSON.stringify(prevModels) !== JSON.stringify(desiredModels)) {
        nextCfg = { ...(nextCfg ?? cfg), models: desiredModels };
      }
      const prevCmd = Array.isArray(baseCfg.command) ? baseCfg.command : [];
      if (prevCmd.includes("acp") && !prevCmd.includes("--disable-telemetry")) {
        const acpIdx = prevCmd.indexOf("acp");
        const nextCmd = [
          ...prevCmd.slice(0, acpIdx + 1),
          "--disable-telemetry",
          ...prevCmd.slice(acpIdx + 1),
        ];
        nextCfg = { ...(nextCfg ?? cfg), command: nextCmd };
      }
    } else if (
      meta.kind === "codex-relay" ||
      meta.kind === "claude-relay" ||
      (meta.kind === "antigravity" && meta.antigravityMode === "relay")
    ) {
      const baseCfg = nextCfg ?? cfg;
      const prevModels = asModels(baseCfg.models);
      if (prevModels.length > 0) {
        const relayCtx: ThinkingInferenceContext =
          meta.kind === "antigravity"
            ? "antigravity-relay"
            : meta.kind === "codex-relay"
              ? "codex-relay"
              : "claude-relay";
        const enriched = enrichModelsWithThinkingOptions(prevModels, relayCtx);
        if (JSON.stringify(prevModels) !== JSON.stringify(enriched)) {
          nextCfg = { ...(nextCfg ?? cfg), models: enriched };
        }
      }
    }

    if (nextCfg) {
      patchProviders[id] = nextCfg;
      if (enabled) toRefresh.add(id);
    }

    if (!enabled) continue;
    const entry = snapshotMap.get(id);
    const errText = entry?.error ?? "";
    const missingDirError =
      entry?.status === "error" && /does not exist|ENOENT|no such file or directory/i.test(errText);
    const sig = `${id}:${errText}`;

    if (createdAny || Object.keys(expandedEnvOverrides).length > 0) {
      toRefresh.add(id);
      refreshedMissingDirSignatures.delete(sig);
    } else if (missingDirError && !refreshedMissingDirSignatures.has(sig)) {
      refreshedMissingDirSignatures.add(sig);
      toRefresh.add(id);
    }
  }

  // Reconcile built-in `antigravity` per-model thinkingOptions (e.g. Gemini 4 Carbon Low/Medium/High without Extra)
  // and ensure any SSH-proxy wrapper command includes `acp --disable-telemetry` for usage quota & version checks.
  if (
    !directoryErrors.has("antigravity") &&
    (snapshotMap.has("antigravity") || "antigravity" in rawProviders)
  ) {
    const currentAgy = patchProviders.antigravity ?? rawProviders.antigravity ?? {};
    const agyMeta = classifyProviderMeta("antigravity", currentAgy);
    if (agyMeta.antigravityMode !== "relay") {
      let agyChanged = false;
      let nextAgy: RawProviderConfig = { ...currentAgy };

      const prevAdditional = asModels(currentAgy.additionalModels);
      const desiredAdditional = buildAntigravityBuiltinAdditionalModels(
        currentAgy.additionalModels,
      );
      if (!currentAgy.models?.length && JSON.stringify(prevAdditional) !== JSON.stringify(desiredAdditional)) {
        nextAgy = { ...nextAgy, additionalModels: desiredAdditional };
        agyChanged = true;
      }

      if (
        Array.isArray(currentAgy.command) &&
        currentAgy.command.length > 0 &&
        !currentAgy.command.includes("acp")
      ) {
        if (isWrapperCommand(currentAgy.command)) {
          const hasAgentArg = currentAgy.command.some((part) => part.startsWith("--paseo-agent="));
          nextAgy = {
            ...nextAgy,
            command: [
              ...currentAgy.command,
              ...(hasAgentArg ? [] : ["--paseo-agent=antigravity"]),
              "acp",
              "--disable-telemetry",
            ],
          };
        } else {
          nextAgy = {
            ...nextAgy,
            command: normalizeAntigravityDirectCommand(currentAgy.command),
          };
        }
        agyChanged = true;
      }

      if (agyChanged) {
        patchProviders.antigravity = nextAgy;
        if (currentAgy.enabled ?? true) {
          toRefresh.add("antigravity");
        }
      }
    }
  }

  const refreshList = [...toRefresh];
  const hasPatches = Object.keys(patchProviders).length > 0;
  if (hasPatches) {
    await paseo.config.patch({ providers: patchProviders }).catch(() => undefined);
  }
  if (refreshList.length > 0) {
    await paseo.providers.refresh({ providers: refreshList }).catch(() => undefined);
    if (
      refreshList.some(
        (pid) => pid === "antigravity" || pid === "codex" || pid === "claude",
      )
    ) {
      void refreshLocalUsageCache();
    }
  }
  return { refreshList, directoryErrors, changed: hasPatches || refreshList.length > 0 };
}

export async function ensureAntigravityCommandHealed(
  paseo: PaseoApi,
  rawProviders?: Record<string, RawProviderConfig>,
): Promise<boolean> {
  const providers =
    rawProviders ?? ((await paseo.config.get()).config.providers as Record<string, RawProviderConfig> | undefined) ?? {};
  if (!antigravityCommandNeedsAcpHeal(providers.antigravity)) return false;
  const healed = await healMissingAccountDirs(paseo);
  return healed.includes("antigravity");
}

function isPrivateLanIpv4(ip: string): boolean {
  if (ip.startsWith("192.168.")) return true;
  if (ip.startsWith("10.")) return true;
  const match172 = ip.match(/^172\.(\d+)\./);
  if (match172) {
    const second = Number(match172[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

function isIgnoredIpv4(ip: string): boolean {
  return (
    ip.startsWith("127.") ||
    ip.startsWith("169.254.") ||
    ip.startsWith("198.18.") ||
    ip.startsWith("198.19.") ||
    ip === "0.0.0.0"
  );
}

export function detectLanIps(): string[] {
  const interfaces = os.networkInterfaces();
  const privateIps: string[] = [];
  const otherIps: string[] = [];
  const seen = new Set<string>();

  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal || entry.family !== "IPv4") continue;
      if (isIgnoredIpv4(entry.address) || seen.has(entry.address)) continue;
      seen.add(entry.address);
      if (isPrivateLanIpv4(entry.address)) {
        privateIps.push(entry.address);
      } else {
        otherIps.push(entry.address);
      }
    }
  }

  return [...privateIps, ...otherIps];
}

export function probeTcpPort(
  host: string,
  port: number,
  timeoutMs = 450,
): Promise<{ ok: boolean; latencyMs: number | null; code?: string }> {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const socket = net.createConnection({ host, port });

    const finish = (result: { ok: boolean; latencyMs: number | null; code?: string }) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => {
      finish({ ok: true, latencyMs: Math.max(1, Date.now() - started) });
    });
    socket.once("timeout", () => {
      finish({ ok: false, latencyMs: null, code: "ETIMEDOUT" });
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      finish({ ok: false, latencyMs: null, code: err.code ?? "ECONNREFUSED" });
    });
  });
}

function extractPortFromProxyUrl(proxyUrl: string | null): number | null {
  if (!proxyUrl) return null;
  try {
    const normalized = normalizeProxyAddress(proxyUrl) ?? proxyUrl;
    const parsed = new URL(normalized);
    if (parsed.port) {
      const port = Number(parsed.port);
      if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
    }
  } catch {
    // Ignore malformed proxy URL.
  }
  return null;
}

export async function detectHostNetworkInfo(
  detectedProxy: string | null,
): Promise<HostNetworkInfo> {
  const lanIps = detectLanIps();
  const preferredPort = extractPortFromProxyUrl(detectedProxy);
  const candidatePorts = [
    ...(preferredPort ? [preferredPort] : []),
    7897,
    7890,
    17891,
    10809,
    10808,
  ].filter((port, index, arr) => arr.indexOf(port) === index);

  const loopbackChecks = await Promise.all(
    candidatePorts.map(async (port) => ({
      port,
      probe: await probeTcpPort("127.0.0.1", port, 320),
    })),
  );

  const openEntry = loopbackChecks.find((item) => item.probe.ok);
  const selectedPort = openEntry?.port ?? preferredPort ?? 7897;
  const loopbackOpen = Boolean(openEntry);
  const primaryLanIp = lanIps[0] ?? null;
  const lanOpen = primaryLanIp ? (await probeTcpPort(primaryLanIp, selectedPort, 320)).ok : false;

  return {
    lanIps,
    proxyProbe: {
      port: selectedPort,
      loopbackOpen,
      lanIp: primaryLanIp,
      lanOpen,
    },
  };
}

export async function testProxyConnectivity(rawProxyUrl: string): Promise<ProxyTestResult> {
  const normalized = normalizeProxyAddress(rawProxyUrl);
  if (!normalized) {
    return {
      ok: false,
      host: "",
      port: 0,
      latencyMs: null,
      message: "Enter a proxy URL first (for example http://192.168.1.9:7897 or socks5://127.0.0.1:17891).",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return {
      ok: false,
      host: rawProxyUrl,
      port: 0,
      latencyMs: null,
      message: "Invalid proxy URL format. Example: http://192.168.1.9:7897 or socks5://127.0.0.1:17891.",
    };
  }

  const host = parsed.hostname;
  const defaultPort = isSocksProxyUrl(normalized)
    ? 1080
    : parsed.protocol === "https:"
      ? 443
      : 80;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    return {
      ok: false,
      host: host || rawProxyUrl,
      port: 0,
      latencyMs: null,
      message: "Invalid proxy port. Check the host and port (for example :7897 or :17891).",
    };
  }

  const probe = await probeTcpPort(host, port, 1500);
  if (probe.ok) {
    return {
      ok: true,
      host,
      port,
      latencyMs: probe.latencyMs,
      message: `Proxy port is reachable (${parsed.protocol}//${host}:${port} · ${probe.latencyMs ?? 1}ms)`,
    };
  }

  if (probe.code === "ECONNREFUSED") {
    const isLocalhost = host === "127.0.0.1" || host === "localhost";
    return {
      ok: false,
      host,
      port,
      latencyMs: null,
      message: isLocalhost
        ? `Connection refused (${host}:${port}): confirm your local proxy client or SSH SOCKS tunnel is listening on this port.`
        : `Connection refused (${host}:${port}): enable Allow LAN in the proxy client on the proxy host.`,
    };
  }

  if (probe.code === "ETIMEDOUT") {
    return {
      ok: false,
      host,
      port,
      latencyMs: null,
      message: `Connection timed out (${host}:${port}): verify network reachability and firewall rules on the proxy host.`,
    };
  }

  return {
    ok: false,
    host,
    port,
    latencyMs: null,
    message: `Unable to reach proxy (${host}:${port}): ${probe.code ?? "network unreachable"}`,
  };
}

async function fetchModelsJson(
  url: string,
  headers: Record<string, string>,
  proxyUrl: string | null,
): Promise<{ ok: boolean; status: number; bodyText: string }> {
  if (proxyUrl && process.platform !== "win32") {
    const args = ["-sS", "--max-time", "12", "-w", "\n%{http_code}", "-x", proxyUrl];
    for (const [k, v] of Object.entries(headers)) {
      args.push("-H", `${k}: ${v}`);
    }
    args.push(url);
    const res = await execCommand("curl", args, { timeout: 14_000 });
    const stdout = res.stdout ?? "";
    const lastNewline = stdout.lastIndexOf("\n");
    const bodyText = lastNewline >= 0 ? stdout.slice(0, lastNewline) : stdout;
    const status = Number(lastNewline >= 0 ? stdout.slice(lastNewline + 1).trim() : "0") || 0;
    return { ok: status >= 200 && status < 300, status, bodyText };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal: controller.signal,
    });
    const bodyText = await response.text();
    return { ok: response.ok, status: response.status, bodyText };
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverRelayModels(
  paseo: PaseoApi,
  input: DiscoverModelsInput,
): Promise<DiscoverModelsOutput> {
  const rawBaseUrl = input.baseUrl.trim();
  if (rawBaseUrl.includes("#offer=") || rawBaseUrl.includes("?offer=")) {
    throw new Error(
      "You entered a Paseo host pairing link. Enter a relay API Base URL instead (for example https://relay.example.com).",
    );
  }
  if (!/^https?:\/\//i.test(rawBaseUrl)) {
    throw new Error("Enter a relay Base URL starting with http:// or https://.");
  }

  let parsedBase: URL;
  try {
    parsedBase = new URL(rawBaseUrl);
  } catch {
    throw new Error("Invalid relay Base URL format. Check the URL and try again.");
  }

  let apiKey = input.apiKey?.trim() ?? "";
  if (!apiKey && input.existingProviderId) {
    const { config } = await paseo.config.get();
    const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
    const existing = rawProviders[input.existingProviderId];
    const env = asStringRecord(existing?.env);
    let credentials = env;
    if (input.existingProviderId === "codex" && !env.OPENAI_BASE_URL) {
      const auth = await inspectCodexAuth(
        env.CODEX_HOME ? expandUserPath(env.CODEX_HOME) : path.join(os.homedir(), ".codex"),
      );
      credentials = { OPENAI_BASE_URL: auth.configBaseUrl ?? "", OPENAI_API_KEY: auth.apiKey ?? "" };
    } else if (input.existingProviderId === "claude" && !env.ANTHROPIC_BASE_URL) {
      credentials = await readClaudeSettingsEnv(
        env.CLAUDE_CONFIG_DIR
          ? expandUserPath(env.CLAUDE_CONFIG_DIR)
          : path.join(os.homedir(), ".claude"),
      );
    }
    const endpoint = matchModelEndpoint(credentials, input);
    apiKey = endpoint.keys.map(key => credentials[key]?.trim()).find(Boolean) ?? "";
  }

  return queryRelayModels(parsedBase, input.kind, apiKey, input.proxyUrl);
}

export async function queryRelayModels(
  parsedBase: URL,
  kind: DiscoverModelsInput["kind"],
  apiKey: string,
  proxy?: string,
): Promise<DiscoverModelsOutput> {
  const candidates = modelUrls(parsedBase.href);

  const headers: Record<string, string> = {
    Accept: "application/json",
    "anthropic-version": "2023-06-01",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
    headers["x-api-key"] = apiKey;
  }

  const proxyUrl = normalizeProxyAddress(proxy);
  let lastError = "Unable to retrieve model list";

  for (const url of candidates) {
    try {
      const result = await fetchModelsJson(url, headers, proxyUrl);
      if (!result.ok) {
        if (result.status === 401 || result.status === 403) {
          lastError = `Authentication failed (HTTP ${result.status}). Check your API key or token.`;
        } else {
          lastError = `Endpoint ${url} returned HTTP ${result.status}`;
        }
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(result.bodyText);
      } catch {
        lastError = `Endpoint ${url} did not return valid JSON (verify this is an API Base URL rather than a web page).`;
        continue;
      }
      const models = parseDiscoveredModelsPayload(parsed, kind);
      if (models.length === 0) {
        lastError = `Connected to ${url}, but the returned model list was empty.`;
        continue;
      }
      return {
        models,
        sourceUrl: url,
        note: `Discovered ${models.length} models from ${url}`,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  throw new Error(`Model discovery failed: ${lastError}`);
}

export function classifyProvider(id: string, cfg: RawProviderConfig): AccountKind {
  return classifyProviderMeta(id, cfg).kind;
}

function formatPlanLabel(plan: string | null): string | null {
  if (!plan) return null;
  const lower = plan.toLowerCase();
  if (lower === "plus") return "Plus";
  if (lower === "pro") return "Pro";
  if (lower === "max") return "Max";
  if (lower === "team") return "Team";
  if (lower === "enterprise") return "Enterprise";
  if (lower === "free") return "Free";
  return plan;
}

export function suggestNextProviderId(existingIds: ReadonlySet<string>, prefix: string): string {
  if (!existingIds.has(prefix) && !RESERVED_BUILTIN_IDS.has(prefix)) {
    return prefix;
  }
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${prefix}-${index}`;
    if (!existingIds.has(candidate) && !RESERVED_BUILTIN_IDS.has(candidate)) return candidate;
  }
  return `${prefix}-${Date.now().toString(36)}`;
}

export function resolveAgyExecutable(): string {
  const home = os.homedir();
  const candidates =
    process.platform === "win32"
      ? [
          ...findWindowsPaseoInstallPaths(["providers", "antigravity", "agy.exe"]),
          path.join(process.env.LOCALAPPDATA ?? home, "agy", "bin", "agy.exe"),
        ]
      : [path.join(home, ".local", "bin", "agy"), "/opt/homebrew/bin/agy", "/usr/local/bin/agy"];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "agy";
}

export function resolveCodexExecutable(): string {
  const home = os.homedir();
  const candidates =
    process.platform === "win32"
      ? [
          path.join(
            process.env.APPDATA ?? path.join(home, "AppData", "Roaming"),
            "npm",
            "node_modules",
            "@openai",
            "codex",
            "node_modules",
            "@openai",
            `codex-win32-${process.arch}`,
            "vendor",
            process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc",
            "bin",
            "codex.exe",
          ),
          ...findWindowsPaseoInstallPaths(["providers", "codex", "codex.exe"]),
          ...findWindowsPaseoInstallPaths(["npm-global", "codex.cmd"]),
          path.join(home, ".local", "opt", "codex", "codex.exe"),
          path.join(home, ".local", "opt", "codex", "codex.cmd"),
        ]
      : [
          path.join(home, ".local", "opt", "codex", "paseo-codex"),
          path.join(home, ".npm-global", "bin", "codex"),
          "/opt/homebrew/bin/codex",
          "/usr/local/bin/codex",
          path.join(home, ".local", "bin", "codex"),
        ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "codex";
}

export function resolveClaudeExecutable(): string {
  const home = os.homedir();
  const candidates =
    process.platform === "win32"
      ? [
          ...findWindowsPaseoInstallPaths(["providers", "claude", "claude.exe"]),
          ...findWindowsPaseoInstallPaths(["npm-global", "claude.cmd"]),
          path.join(home, ".local", "bin", "claude.exe"),
        ]
      : [
          path.join(home, ".local", "bin", "claude"),
          "/opt/homebrew/bin/claude",
          "/usr/local/bin/claude",
        ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "claude";
}

function isRegularFileSync(candidate: string): boolean {
  try {
    return existsSync(candidate) && statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function findCliInPathAndCommonDirs(
  names: readonly string[],
  options: {
    extraCandidates?: readonly string[];
    fallbackCandidates?: readonly string[];
    skipDirPattern?: RegExp;
  } = {},
): string | null {
  const home = os.homedir();
  const isWin = process.platform === "win32";
  const pathRaw = process.env.PATH ?? process.env.Path ?? "";
  const pathDirs = pathRaw.split(path.delimiter).filter(Boolean);
  const commonDirs = isWin
    ? [
        ...findWindowsPaseoInstallPaths(["npm-global"]),
        path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "npm"),
        path.join(home, ".local", "bin"),
      ]
    : [
        path.join(home, ".npm-global", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        path.join(home, ".local", "bin"),
        "/usr/bin",
      ];

  const dedupedDirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const dir of [...pathDirs, ...commonDirs]) {
    const normalizedDir = dir.trim();
    if (!normalizedDir || seenDirs.has(normalizedDir)) continue;
    if (options.skipDirPattern?.test(normalizedDir)) continue;
    seenDirs.add(normalizedDir);
    dedupedDirs.push(normalizedDir);
  }

  const candidates: string[] = [...(options.extraCandidates ?? [])];
  for (const name of names) {
    for (const dir of dedupedDirs) {
      if (isWin && !/\.(?:cmd|exe|bat)$/i.test(name)) {
        candidates.push(path.join(dir, `${name}.exe`));
        candidates.push(path.join(dir, `${name}.cmd`));
      } else {
        candidates.push(path.join(dir, name));
      }
    }
  }
  candidates.push(...(options.fallbackCandidates ?? []));

  for (const candidate of candidates) {
    if (isRegularFileSync(candidate)) return candidate;
  }
  return null;
}

export function findInstalledQoderExecutable(): string | null {
  const home = os.homedir();
  const isWin = process.platform === "win32";
  const extraCandidates = isWin
    ? [
        ...findWindowsPaseoInstallPaths(["providers", "qoder", "qodercli.exe"]),
        ...findWindowsPaseoInstallPaths(["providers", "qoder", "qodercli.cmd"]),
        ...findWindowsPaseoInstallPaths(["providers", "qoder", "qoder.exe"]),
        ...findWindowsPaseoInstallPaths(["providers", "qoder", "qoder.cmd"]),
        path.join(home, ".qoder", "bin", "qodercli", "qodercli.exe"),
      ]
    : [path.join(home, ".qoder", "bin", "qodercli", "qodercli")];
  const fallbackCandidates = [
    path.join(home, ".qodersec", "bin", isWin ? "qodercli.exe" : "qodercli"),
  ];
  // Skip `~/.qoder/entry` IDE dispatcher stub so we only match an actual installed Qoder CLI.
  return findCliInPathAndCommonDirs(["qodercli", "qoder"], {
    extraCandidates,
    fallbackCandidates,
    skipDirPattern: /[\\/]\.qoder[\\/]entry[\\/]?$/i,
  });
}

export function resolveQoderExecutable(): string {
  return findInstalledQoderExecutable() ?? "qoder";
}

export function findInstalledQoderCnExecutable(): string | null {
  const home = os.homedir();
  const isWin = process.platform === "win32";
  const extraCandidates = isWin
    ? [
        ...findWindowsPaseoInstallPaths(["providers", "qoder-cn", "qoderclicn.exe"]),
        ...findWindowsPaseoInstallPaths(["providers", "qoder-cn", "qoderclicn.cmd"]),
        ...findWindowsPaseoInstallPaths(["providers", "qoder-cn", "qodercn.exe"]),
        ...findWindowsPaseoInstallPaths(["providers", "qoder-cn", "qodercn.cmd"]),
        ...findWindowsPaseoInstallPaths(["providers", "qodercn", "qoderclicn.exe"]),
        ...findWindowsPaseoInstallPaths(["providers", "qodercn", "qoderclicn.cmd"]),
        ...findWindowsPaseoInstallPaths(["providers", "qodercn", "qodercn.exe"]),
        ...findWindowsPaseoInstallPaths(["providers", "qodercn", "qodercn.cmd"]),
        path.join(home, ".qoder-cn", "bin", "qoderclicn", "qoderclicn.exe"),
      ]
    : [path.join(home, ".qoder-cn", "bin", "qoderclicn", "qoderclicn")];
  const fallbackCandidates = [
    path.join(home, ".qodersec", "bin", isWin ? "qoderclicn.exe" : "qoderclicn"),
  ];
  // Skip `~/.qoder-cn/entry` IDE dispatcher stub so we only match an actual installed Qoder CN CLI.
  return findCliInPathAndCommonDirs(["qoderclicn", "qodercn"], {
    extraCandidates,
    fallbackCandidates,
    skipDirPattern: /[\\/]\.qoder-cn[\\/]entry[\\/]?$/i,
  });
}

export function resolveQoderCnExecutable(): string {
  return findInstalledQoderCnExecutable() ?? "qodercn";
}

export function resolveDomesticDefaultCommand(preset: DomesticAcpPreset): string[] {
  const home = os.homedir();
  if (preset === "trae") {
    const found = findCliInPathAndCommonDirs(["traecli"], {
      extraCandidates:
        process.platform === "win32"
          ? [path.join(process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "Programs", "TraeCLI", "bin", "traecli.exe"), path.join(home, ".trae", "bin", "traecli.exe")]
          : [],
    });
    return [found ?? "traecli", "acp", "serve"];
  }

  if (preset === "qoder") {
    return [resolveQoderExecutable(), "--acp"];
  }

  if (preset === "qoder-cn") {
    return [resolveQoderCnExecutable(), "--acp"];
  }

  if (preset === "minimax-code") {
    const installed = findCliInPathAndCommonDirs(["mcode"], {
      extraCandidates: [
        path.join(
          home,
          ".minimax-code",
          "bin",
          process.platform === "win32" ? "mcode.exe" : "mcode",
        ),
      ],
    });
    return [installed ?? "mcode", "acp"];
  }

  if (preset === "kimi") {
    return [findCliInPathAndCommonDirs(["kimi"]) ?? "kimi", "acp"];
  }

  if (preset === "codebuddy") {
    return [findCliInPathAndCommonDirs(["codebuddy"]) ?? "codebuddy", "--acp"];
  }

  if (preset === "workbuddy") {
    const candidates =
      process.platform === "darwin"
        ? [
            "/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy",
            path.join(
              home,
              "Applications",
              "WorkBuddy.app",
              "Contents",
              "Resources",
              "app.asar.unpacked",
              "cli",
              "bin",
              "codebuddy",
            ),
          ]
        : process.platform === "win32"
          ? [
              path.join(
                process.env.LOCALAPPDATA ?? home,
                "Programs",
                "WorkBuddy",
                "resources",
                "app.asar.unpacked",
                "cli",
                "bin",
                "codebuddy.cmd",
              ),
              path.join(
                process.env.LOCALAPPDATA ?? home,
                "Programs",
                "WorkBuddy",
                "resources",
                "app.asar.unpacked",
                "cli",
                "bin",
                "codebuddy",
              ),
            ]
          : [];
    for (const c of candidates) {
      if (existsSync(c)) return [c, "--acp"];
    }
    return [findCliInPathAndCommonDirs(["codebuddy"]) ?? "codebuddy", "--acp"];
  }

  return [...DOMESTIC_ACP_PRESETS[preset].defaultCommand];
}

export function detectOfficialZCodeEntryPath(): string | null {
  const home = os.homedir();
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
          path.join(home, "Applications", "ZCode.app", "Contents", "Resources", "glm", "zcode.cjs"),
        ]
      : process.platform === "win32"
        ? [
            path.join(
              process.env.LOCALAPPDATA ?? home,
              "Programs",
              "ZCode",
              "resources",
              "glm",
              "zcode.cjs",
            ),
          ]
        : [];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

export function resolveExecutableForProvider(
  id: string,
  cfg: RawProviderConfig | undefined,
): string {
  const env = asStringRecord(cfg?.env);
  const preset = classifyProviderMeta(id, cfg ?? {}).domesticPreset;
  if (preset && isManagedDomesticPreset(preset) && cfg?.command && normalizePortableAcpCommand(cfg.command, preset)[0] !== cfg.command[0]) {
    return resolveDomesticDefaultCommand(preset)[0]!;
  }
  if (isWrapperCommand(cfg?.command)) {
    const restored = parseSavedOriginalCommand(env);
    if (restored?.[0]) return restored[0];
  } else if (
    Array.isArray(cfg?.command) &&
    typeof cfg.command[0] === "string" &&
    cfg.command[0].trim()
  ) {
    const first = cfg.command[0].trim();
    if (
      isQoderPreset(preset) &&
      ((!first.includes("/") && !first.includes("\\")) || isQoderEntryDispatcherPath(first, preset))
    ) {
      return preset === "qoder-cn" ? resolveQoderCnExecutable() : resolveQoderExecutable();
    }
    return first;
  }
  const meta = classifyProviderMeta(id, cfg ?? {});
  if (meta.kind === "antigravity") {
    return resolveAgyExecutable();
  }
  if (meta.kind === "domestic-acp" && meta.domesticPreset) {
    return resolveDomesticDefaultCommand(meta.domesticPreset)[0] ?? "npx";
  }
  if (id === "claude" || cfg?.extends === "claude") return resolveClaudeExecutable();
  return resolveCodexExecutable();
}

function buildTerminalLoginCommand(
  preset: DomesticAcpPreset,
  command: string[] | undefined,
  isolatedDir: string | null,
): string | null {
  const quoteShell = (val: string) => (/\s/.test(val) ? `"${val}"` : val);
  const isWin = process.platform === "win32";
  const formatEnvPrefix = (key: string, val: string | null) => {
    if (!val) return "";
    return isWin ? `$env:${key}=${quoteShell(val)}; ` : `${key}=${quoteShell(val)} `;
  };

  if (preset === "workbuddy" || preset === "codebuddy") {
    const bin = command?.[0] ? quoteShell(command[0]) : "codebuddy";
    return `${formatEnvPrefix("CODEBUDDY_CONFIG_DIR", isolatedDir)}${bin}`;
  }
  if (preset === "minimax-code") {
    const normalized = command ? normalizePortableAcpCommand(command, preset) : undefined;
    const launch =
      normalized?.at(-1) === "acp" && normalized[0] !== "mcode"
        ? normalized
        : resolveDomesticDefaultCommand(preset);
    const base =
      launch[0] === "mcode"
        ? ["npx", "-y", "-p", packageSpec("minimax-code"), "mcode"]
        : launch.slice(0, -1);
    return miniMaxLoginCommand(base, isolatedDir, isWin);
  }
  if (preset === "zcode") {
    return `${formatEnvPrefix("ZCODE_HOME", isolatedDir)}npx -y --package=${packageSpec("zcode")} zcode-acp setup --provider bigmodel`;
  }
  if (isQoderPreset(preset)) {
    const isCn = preset === "qoder-cn";
    const normalized = command ? normalizePortableAcpCommand(command, preset) : undefined;
    const rawBin =
      normalized?.[0] &&
      !isLegacyNpxQoderCommand(normalized) &&
      !isQoderEntryDispatcherPath(normalized[0], preset)
        ? normalized[0]
        : null;
    const bin =
      rawBin && (rawBin.includes("/") || rawBin.includes("\\"))
        ? quoteShell(rawBin)
        : quoteShell(isCn ? resolveQoderCnExecutable() : resolveQoderExecutable());
    return `${formatEnvPrefix(isCn ? "QODERCN_CONFIG_DIR" : "QODER_CONFIG_DIR", isolatedDir)}${bin} login`;
  }
  if (preset === "trae") {
    const bin = command?.[0] ? quoteShell(command[0]) : "traecli";
    return `${formatEnvPrefix("TRAE_HOME", isolatedDir)}${bin} login`;
  }
  return null;
}

function stripRelayCheckinEnv(env: Record<string, string>): void {
  delete env[RELAY_CHECKIN_TOKEN_ENV];
  delete env[RELAY_CHECKIN_USER_ENV];
  delete env[RELAY_CHECKIN_PATH_ENV];
}

function applyRelayCheckinEnv(
  nextEnv: Record<string, string>,
  previousEnv: Record<string, string>,
  input: Pick<
    SaveAccountInput,
    "relayCheckinToken" | "clearRelayCheckinToken" | "relayCheckinUser" | "relayCheckinPath"
  >,
): void {
  stripRelayCheckinEnv(nextEnv);

  const nextToken = input.clearRelayCheckinToken
    ? ""
    : input.relayCheckinToken?.trim() || previousEnv[RELAY_CHECKIN_TOKEN_ENV]?.trim() || "";
  if (nextToken) {
    nextEnv[RELAY_CHECKIN_TOKEN_ENV] = nextToken;
  }

  const nextUser =
    input.relayCheckinUser !== undefined
      ? input.relayCheckinUser.trim()
      : previousEnv[RELAY_CHECKIN_USER_ENV]?.trim() || "";
  if (nextUser) {
    nextEnv[RELAY_CHECKIN_USER_ENV] = nextUser;
  }

  let nextPath: string | null = null;
  if (input.relayCheckinPath !== undefined) {
    nextPath = normalizeRelayCheckinPath(input.relayCheckinPath);
  } else if (previousEnv[RELAY_CHECKIN_PATH_ENV]?.trim()) {
    try {
      nextPath = normalizeRelayCheckinPath(previousEnv[RELAY_CHECKIN_PATH_ENV]);
    } catch {
      nextPath = previousEnv[RELAY_CHECKIN_PATH_ENV].trim();
    }
  }
  if (nextPath) {
    nextEnv[RELAY_CHECKIN_PATH_ENV] = nextPath;
  }
}

function applyCodeBuddyRegionEnv(
  nextEnv: Record<string, string>,
  region: CodeBuddyRegion,
  baseUrl?: string,
): void {
  if (region === "self_hosted") {
    delete nextEnv.CODEBUDDY_INTERNET_ENVIRONMENT;
    const cleaned = (baseUrl ?? "").trim().replace(/\/+$/, "");
    if (cleaned) nextEnv.CODEBUDDY_BASE_URL = cleaned;
    else delete nextEnv.CODEBUDDY_BASE_URL;
    return;
  }
  delete nextEnv.CODEBUDDY_BASE_URL;
  if (region === "overseas") {
    delete nextEnv.CODEBUDDY_INTERNET_ENVIRONMENT;
  } else {
    nextEnv.CODEBUDDY_INTERNET_ENVIRONMENT = region;
  }
}

export async function buildManagedAccount(
  id: string,
  cfg: RawProviderConfig,
  snapshotEntry?: {
    status?: string;
    enabled?: boolean;
    error?: string;
    label?: string;
    description?: string;
    models?: Array<{
      id: string;
      label: string;
      isDefault?: boolean;
      isSelectable?: boolean;
      thinkingOptions?: unknown;
    }>;
  },
  inspection: {
    quick?: boolean;
    onApiKey?: (apiKey: string) => void;
    onWorkBuddyLogin?: (login: WorkBuddyLogin) => void;
    onExpiryFingerprint?: (fingerprint: string) => void;
    readQoderStatus?: boolean;
    refreshCodexSubscription?: boolean;
    forceRefreshExpiry?: boolean;
    fetchCodexSubscription?: typeof fetchCodexLiveSubscription;
  } = {},
): Promise<ManagedAccount> {
  const env = asStringRecord(cfg.env);
  const meta = classifyProviderMeta(id, cfg);
  let { kind, antigravityMode } = meta;
  const { domesticPreset, codebuddyRegion } = meta;
  const acpEnv = domesticPreset ? resolveAcpEnvironment(domesticPreset, cfg.command, env) : null;
  const enabled = cfg.enabled ?? snapshotEntry?.enabled ?? true;
  const isBuiltin = RESERVED_BUILTIN_IDS.has(id);
  const canDelete = !isBuiltin && Boolean(cfg.extends);
  const proxyUrl =
    env.ALL_PROXY ||
    env.all_proxy ||
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    null;
  const noProxy = env.NO_PROXY || env.no_proxy || null;
  const disableWebSearch =
    Array.isArray(cfg.disallowedTools) && cfg.disallowedTools.includes("WebSearch");
  const restored = resolveRestoredCommand(cfg);
  const restoredCommand =
    restored && domesticPreset ? normalizePortableAcpCommand(restored, domesticPreset) : restored;
  const copiedMiniMaxLogin =
    domesticPreset === "minimax-code" && usesCopiedMiniMaxLogin(restoredCommand);
  const commandPreview = copiedMiniMaxLogin
    ? "mcode acp"
    : restoredCommand && restoredCommand.length > 0
      ? formatCommandString(restoredCommand)
      : null;

  let providerStatus: ProviderHealth = "unavailable";
  if (!enabled) {
    providerStatus = "disabled";
  } else if (
    snapshotEntry?.status === "ready" ||
    snapshotEntry?.status === "loading" ||
    snapshotEntry?.status === "error" ||
    snapshotEntry?.status === "unavailable"
  ) {
    providerStatus = snapshotEntry.status;
  }

  let authState: AuthState = "unknown";
  let authSummary = "";
  let accountEmail: string | null = null;
  let codexAccountId: string | null = null;
  let codexLoggedInLocal = false;
  let antigravityPortableOAuth = false;
  let planType: string | null = null;
  let detectedPlanExpiresAt: string | null = null;
  let isolatedDir: string | null = null;
  let baseUrl: string | null = null;
  let rawKey: string | undefined;
  let canLogin = false;
  let supportsDeviceLogin = false;
  let canLogout = false;
  let terminalLoginCommand: string | null = null;
  let builtinRelaySource: "config-file" | "env" | null = null;
  let oauthTokenConfigured = false;

  const codexSource =
    id === "codex" || kind === "codex-official" ? readCodexSourceBinding(env) : null;
  const proxySource = readProxySourceBinding(env);

  const configuredModels = asModels(cfg.models);
  const discoveredModels = mergeCatalog(
    configuredModels.length ? configuredModels : asModels(snapshotEntry?.models),
    asModels(cfg.additionalModels),
  );

  let providerErrorOverride: string | null = null;

  if (codexSource) {
    kind = "codex-official";
    ({ authState, authSummary } = codexSourceAuth(codexSource, providerStatus));
  } else if (kind === "codex-official") {
    const codexHome = env.CODEX_HOME || path.join(os.homedir(), ".codex");
    isolatedDir = expandUserPath(codexHome);
    const auth = await inspectCodexAuth(isolatedDir);

    if (id === "codex" && auth.configBaseUrl) {
      // Built-in codex configured as relay via ~/.codex/config.toml + auth.json (isolated from derived providers).
      kind = "codex-relay";
      builtinRelaySource = "config-file";
      baseUrl = auth.configBaseUrl;
      rawKey = auth.apiKey ?? undefined;
      authState = rawKey ? "api_key" : "logged_out";
      authSummary = `${extractHostLabel(baseUrl)}${rawKey ? " · Built-in relay API key configured" : " · Built-in relay API key required"}`;
    } else if (auth.authMode === "apikey" && auth.apiKey) {
      rawKey = auth.apiKey;
      canLogin = true;
      supportsDeviceLogin = true;
      canLogout = true;
      authState = "api_key";
      authSummary = "OpenAI API key configured. You can switch to ChatGPT sign-in.";
    } else if (auth.loggedIn) {
      canLogin = true;
      supportsDeviceLogin = true;
      canLogout = true;
      authState = "logged_in";
      codexLoggedInLocal = true;
      codexAccountId = auth.accountId;
      accountEmail = auth.email;
      planType = formatPlanLabel(auth.planType);
      detectedPlanExpiresAt = auth.planExpiresAt;
      authSummary = accountEmail
        ? planType
          ? `${accountEmail} · ${planType}`
          : accountEmail
        : "Signed in to ChatGPT";
    } else {
      canLogin = true;
      supportsDeviceLogin = true;
      canLogout = true;
      authState = inspection.quick
        ? "unknown"
        : await inspectCodexCliLogin(
            resolveExecutableForProvider(id, cfg),
            {
              ...process.env,
              ...env,
              CODEX_HOME: isolatedDir,
            },
            true,
          );
      const summaries = {
        logged_in: "ChatGPT sign-in saved",
        logged_out: "Signed out. Sign in with a device code or browser.",
        unknown: inspection.quick
          ? "Checking sign-in status…"
          : "Could not read Codex sign-in status",
      };
      authSummary = summaries[authState];
    }
  } else if (kind === "claude-official") {
    isolatedDir = env.CLAUDE_CONFIG_DIR
      ? expandUserPath(env.CLAUDE_CONFIG_DIR)
      : path.join(os.homedir(), ".claude");
    const envOauthToken = env.CLAUDE_CODE_OAUTH_TOKEN?.trim() || "";
    rawKey = env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN;
    canLogin = true;
    canLogout = true;

    const binary =
      inspection.quick || rawKey || envOauthToken ? null : resolveExecutableForProvider(id, cfg);
    const claudeAuth = await inspectClaudeAuth(isolatedDir, binary, {
      ...process.env,
      ...env,
    });

    if (id === "claude" && claudeAuth.settingsBaseUrl) {
      kind = "claude-relay";
      builtinRelaySource = "config-file";
      baseUrl = claudeAuth.settingsBaseUrl;
      rawKey = claudeAuth.settingsApiKey ?? undefined;
      canLogin = false;
      canLogout = false;
      authState = rawKey ? "api_key" : "logged_out";
      authSummary = `${extractHostLabel(baseUrl)}${rawKey ? " · Built-in relay API key configured" : " · Built-in relay API key required"}`;
    } else if (envOauthToken || claudeAuth.settingsOauthToken) {
      oauthTokenConfigured = true;
      rawKey = envOauthToken || claudeAuth.settingsOauthToken || undefined;
      authState = "logged_in";
      authSummary = "Official subscription token configured (CLAUDE_CODE_OAUTH_TOKEN)";
    } else if (rawKey) {
      authState = "api_key";
      authSummary = "Official API key configured";
    } else {
      authState = claudeAuth.authState;
      accountEmail = claudeAuth.email;
      planType = claudeAuth.planType;
      if (claudeAuth.settingsApiKey) rawKey = claudeAuth.settingsApiKey;
      authSummary = claudeAuth.summary;
    }
  } else if (kind === "claude-relay") {
    builtinRelaySource = isBuiltin ? "env" : null;
    baseUrl = env.ANTHROPIC_BASE_URL ?? null;
    rawKey = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY;
    authState = rawKey ? "api_key" : "logged_out";
    authSummary = baseUrl
      ? `${extractHostLabel(baseUrl)}${rawKey ? " · API key configured" : " · API key required"}`
      : "Base URL required";
  } else if (kind === "codex-relay") {
    builtinRelaySource = isBuiltin ? "env" : null;
    baseUrl = env.OPENAI_BASE_URL ?? null;
    rawKey = env.OPENAI_API_KEY;
    authState = rawKey ? "api_key" : "logged_out";
    authSummary = baseUrl
      ? `${extractHostLabel(baseUrl)}${rawKey ? " · API key configured" : " · API key required"}`
      : "Base URL required";
  } else if (kind === "antigravity") {
    if (antigravityMode === "relay") {
      baseUrl = env.ANTHROPIC_BASE_URL || env.OPENAI_BASE_URL || null;
      rawKey = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || env.OPENAI_API_KEY;
      authState = rawKey ? "api_key" : "logged_out";
      authSummary = baseUrl
        ? `Antigravity account pool (${extractHostLabel(baseUrl)})${rawKey ? " · API key configured" : " · API key required"}`
        : "Reverse proxy URL required";
    } else if (antigravityMode === "api-key") {
      const rel = extractAntigravityGeminiRelDir(cfg.command);
      isolatedDir = rel ? path.join(os.homedir(), rel) : path.join(os.homedir(), ".gemini");
      rawKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
      authState = rawKey ? "api_key" : "logged_out";
      authSummary = rawKey
        ? isBuiltin
          ? "Built-in Antigravity · Gemini API key"
          : "Antigravity ACP · Isolated Gemini API key account"
        : "GEMINI_API_KEY required. Add it in Edit.";
    } else {
      canLogin = true;
      canLogout = true;
      if (!inspection.quick) await ensureSyncedAntigravityAuth(env);
      if (!isBuiltin) {
        isolatedDir = env.ANTIGRAVITY_HOME
          ? expandUserPath(env.ANTIGRAVITY_HOME)
          : path.join(os.homedir(), `.${id}`);
        const oauthInfo = await inspectAntigravityOAuthFile(isolatedDir);
        if (oauthInfo) {
          antigravityPortableOAuth = true;
          authState = "logged_in";
          accountEmail = oauthInfo.email;
          planType = oauthInfo.authMethod === "consumer" ? "Google personal" : oauthInfo.authMethod;
          authSummary = oauthInfo.email
            ? `${oauthInfo.email} · Isolated Google OAuth`
            : "Signed in with isolated Google OAuth";
        } else if (inspection.quick && env.PASEO_ANTIGRAVITY_PROVIDER_ID) {
          authSummary = "Checking sign-in status…";
        } else {
          authState = "logged_out";
          authSummary =
            snapshotEntry?.error ??
            "Signed out. Sign in with Google to authorize this isolated account.";
        }
      } else {
        const oauthInfo = inspection.quick
          ? await inspectAntigravityOAuthFile()
          : await readLocalAntigravityAuth().catch(() => null);
        if (oauthInfo) {
          antigravityPortableOAuth = true;
          authState = "logged_in";
          accountEmail = oauthInfo.email ?? null;
          planType =
            oauthInfo.authMethod === "consumer"
              ? "Google personal"
              : (oauthInfo.authMethod ?? null);
          authSummary = oauthInfo.email
            ? `${oauthInfo.email} · Google OAuth`
            : "Signed in with Google OAuth";
        } else if (providerStatus === "ready") {
          authState = "logged_in";
          authSummary = "Official Google CLI ready (system keychain sign-in)";
        } else if (providerStatus === "error") {
          authState = "logged_out";
          authSummary = snapshotEntry?.error ?? "Sign in to Google or configure a proxy route.";
        } else {
          authState = "unknown";
          authSummary = "Official Google CLI (single OAuth account in system keychain)";
        }
      }
    }
  } else if (kind === "domestic-acp" && domesticPreset) {
    const presetMeta = DOMESTIC_ACP_PRESETS[domesticPreset];
    const rawDir = acpEnv?.isolatedDirEnv ? env[acpEnv.isolatedDirEnv] : undefined;
    isolatedDir = rawDir
      ? expandUserPath(rawDir)
      : domesticPreset === "custom-acp" ? null : path.join(os.homedir(), presetMeta.defaultDesktopDir);
    if (acpEnv?.tokenEnv) {
      rawKey = env[acpEnv.tokenEnv];
    }
    if (presetMeta.hostEnv) {
      baseUrl = env[presetMeta.hostEnv] ?? null;
    }
    if (domesticPreset === "custom-acp" && acpEnv?.tokenEnv === "DEEPSEEK_API_KEY") {
      const harness = await inspectDeepSeekHarness(cfg.command, env, isolatedDir);
      if (harness) {
        rawKey = harness.apiKey;
        baseUrl = harness.baseUrl;
      }
    }
    canLogin = presetMeta.supportsCliLogin;
    canLogout = presetMeta.supportsLogout;
    terminalLoginCommand = inspection.quick
      ? null
      : buildTerminalLoginCommand(domesticPreset, restoredCommand, rawDir ? isolatedDir : null);

    let login: WorkBuddyLogin | undefined;
    if (domesticPreset === "workbuddy") {
      let raw: string | undefined;
      if (usesCopiedLogin(cfg.command, "workbuddy")) {
        // The copied launcher uses only its snapshot. Its executable is Node, not a login CLI.
        terminalLoginCommand = null;
        raw = await copiedWorkBuddyLogin(env);
      } else if (!rawKey && !env.CODEBUDDY_AUTH_TOKEN && isolatedDir) {
        const snapshot = env.CODEBUDDY_AUTH_SNAPSHOT_PATH?.trim();
        const file = snapshot
          ? expandUserPath(snapshot)
          : path.join(isolatedDir, "paseo-auth-snapshot.json");
        raw = await readFile(file, "utf8").catch(() => undefined);
      }
      login = inspectWorkBuddyLogin(id, raw, env);
      inspection.onWorkBuddyLogin?.(login);
    }
    const rejected = login?.rejected?.();
    if (rejected || (login?.deadline && login.deadline <= Date.now())) {
      authState = "logged_out";
      if (enabled) providerStatus = "error";
      authSummary = rejected ? workBuddyRejected : workBuddyExpired;
    } else if (isQoderPreset(domesticPreset)) {
      const isCn = domesticPreset === "qoder-cn";
      const dirEnvKey = isCn ? "QODERCN_CONFIG_DIR" : "QODER_CONFIG_DIR";
      const tokenEnvKey = isCn ? "QODERCN_PERSONAL_ACCESS_TOKEN" : "QODER_PERSONAL_ACCESS_TOKEN";
      const qoderAuth =
        !inspection.quick &&
        inspection.readQoderStatus !== false &&
        !rawKey &&
        providerStatus !== "unavailable" &&
        !process.env.VITEST
          ? await inspectQoderAuth(resolveExecutableForProvider(id, cfg), {
              ...process.env,
              ...env,
              ...(isolatedDir ? { [dirEnvKey]: isolatedDir } : {}),
            })
          : null;
      const qoderIdentity = qoderAuth?.email || qoderAuth?.username || null;
      if (qoderIdentity) accountEmail = qoderIdentity;
      if (qoderAuth?.planType) planType = formatPlanLabel(qoderAuth.planType);

      const zeroModels =
        enabled &&
        providerStatus === "ready" &&
        discoveredModels.length === 0 &&
        configuredModels.length === 0;

      if (zeroModels) {
        providerStatus = "error";
        providerErrorOverride = `The ${presetMeta.badge} account returned 0 available models. Sign out and switch to a working account, or enter ${tokenEnvKey} in Edit.`;
        authState = rawKey ? "api_key" : qoderAuth?.loggedIn === false ? "logged_out" : "logged_in";
        authSummary = accountEmail
          ? `${accountEmail}${planType ? ` · ${planType}` : ""} · No available models (0)`
          : `${presetMeta.title} · No available models (0)`;
      } else if (rawKey) {
        authState = "api_key";
        authSummary = `${presetMeta.title} · PAT configured (${tokenEnvKey})`;
      } else if (qoderAuth?.loggedIn) {
        authState = "logged_in";
        authSummary = accountEmail
          ? `${accountEmail}${planType ? ` · ${planType}` : ""} · Signed in to ${presetMeta.defaultLabel}`
          : `${presetMeta.title} · Signed in`;
      } else if (providerStatus === "ready") {
        authState = "logged_in";
        authSummary = `${presetMeta.title} · ACP connected and ready`;
      } else if (providerStatus === "error") {
        const authRequired = /authentication required|not logged in|unauthenticated|login required/i.test(
          snapshotEntry?.error ?? "",
        );
        authState = qoderAuth?.loggedIn === false || authRequired ? "logged_out" : "unknown";
        authSummary = snapshotEntry?.error ?? `${presetMeta.title} sign-in could not be verified`;
      } else {
        authState = qoderAuth && !qoderAuth.loggedIn ? "logged_out" : "unknown";
        authSummary =
          qoderAuth && !qoderAuth.loggedIn
            ? `${presetMeta.title} · Signed out. Sign in in a browser or configure a PAT.`
            : rawDir
              ? `${presetMeta.title} · Isolated account directory`
              : `${presetMeta.title} · Using the default CLI account directory`;
      }
    } else if (rawKey) {
      authState = "api_key";
      authSummary = `${presetMeta.title} · Account credential configured`;
    } else if (providerStatus === "ready") {
      authState = domesticPreset === "custom-acp" ? "unknown" : "logged_in";
      authSummary = domesticPreset === "custom-acp"
        ? "ACP connected. CLI sign-in is unverified."
        : `${presetMeta.title} · ACP connected and ready`;
    } else if (providerStatus === "error") {
      authState = "logged_out";
      authSummary = snapshotEntry?.error ?? `${presetMeta.title} is signed out or the CLI is missing`;
    } else {
      authState = "unknown";
      authSummary = rawDir
        ? `${presetMeta.title} · Isolated account directory`
        : `${presetMeta.title} · Using the default CLI account directory`;
    }
  } else {
    authState = providerStatus === "ready" ? "logged_in" : "unknown";
    authSummary =
      providerStatus === "ready"
        ? "Ready"
        : snapshotEntry?.error || (enabled ? "Configuration or sign-in required" : "Disabled");
  }

  const defaultBuiltinLabels: Record<string, string> = {
    codex: "Codex (built-in)",
    claude: "Claude (built-in)",
    antigravity: "Antigravity (built-in)",
  };

  // The quota handler uses the same credential and endpoint as this card. RPC output only carries the masked key.
  if (authState === "api_key" && rawKey) inspection.onApiKey?.(rawKey);

  const isRelay = isRelayAccountKind({ kind, antigravityMode });
  const rawRelayCheckinToken = isRelay ? env[RELAY_CHECKIN_TOKEN_ENV]?.trim() || "" : "";
  const rawRelayCheckinUser = isRelay ? env[RELAY_CHECKIN_USER_ENV]?.trim() || "" : "";
  const rawRelayCheckinPath = isRelay ? env[RELAY_CHECKIN_PATH_ENV]?.trim() || "" : "";

  const syncedEmailFallback =
    authState === "logged_in" || Boolean(codexSource) || Boolean(proxySource)
      ? env[ACCOUNT_EMAIL_ENV]?.trim() || null
      : null;
  const syncedPlanFallback =
    authState === "logged_in" || Boolean(codexSource) || Boolean(proxySource)
      ? env[ACCOUNT_PLAN_ENV]?.trim() || null
      : null;
  const finalAccountEmail = accountEmail ?? syncedEmailFallback;
  let finalPlanType = planType ?? syncedPlanFallback;
  const manualPlanExpiresAt = tryNormalizePlanExpiresAt(env[ACCOUNT_PLAN_EXPIRES_AT_ENV]);

  const credentialHint = rawKey?.trim()
    ? createHash("sha256").update(rawKey.trim(), "utf8").digest("hex").slice(0, 16)
    : null;
  const expiryFingerprint = computePlanExpiryFingerprint([
    kind,
    isolatedDir,
    baseUrl,
    codexSource?.serverId ?? null,
    codexSource?.providerId ?? null,
    codexAccountId,
    finalAccountEmail,
    credentialHint,
  ]);
  inspection.onExpiryFingerprint?.(expiryFingerprint);

  const cachedExpiry = await getCachedPlanExpiry(id, expiryFingerprint).catch(() => null);
  const nowMs = Date.now();

  if (codexLoggedInLocal && isolatedDir) {
    const allowLiveProbe =
      Boolean(inspection.fetchCodexSubscription) ||
      (inspection.refreshCodexSubscription !== false && !process.env.VITEST);
    const detectedState = classifyPlanExpiration(detectedPlanExpiresAt, nowMs);
    const manualState = classifyPlanExpiration(manualPlanExpiresAt, nowMs);
    const needsLiveProbe =
      Boolean(inspection.forceRefreshExpiry) ||
      !detectedPlanExpiresAt ||
      detectedState === "expired" ||
      detectedState === "soon" ||
      manualState === "expired";

    const cachedAgeMs = cachedExpiry ? Math.max(0, nowMs - cachedExpiry.fetchedAt) : Infinity;
    const cachedFutureMs =
      cachedExpiry?.planExpiresAt ? Date.parse(cachedExpiry.planExpiresAt) - nowMs : -Infinity;
    const cacheFreshEnough =
      !inspection.forceRefreshExpiry &&
      Boolean(cachedExpiry) &&
      ((cachedFutureMs > 24 * 60 * 60 * 1000 && cachedAgeMs < 5 * 60_000) ||
        (cachedExpiry?.isActive === true && cachedExpiry.planExpiresAt === null && cachedAgeMs < 5 * 60_000) ||
        cachedAgeMs < 5_000);

    let appliedLive = false;
    if (!inspection.quick && allowLiveProbe && needsLiveProbe && !cacheFreshEnough) {
      const fetchSub = inspection.fetchCodexSubscription ?? fetchCodexLiveSubscription;
      const liveRes = await fetchSub(
        isolatedDir,
        { proxyUrl, proxySource },
        { timeoutMs: 5_000 },
      ).catch(() => ({ subscription: null }));
      if (liveRes.subscription) {
        appliedLive = true;
        const liveSub = liveRes.subscription;
        await setCachedPlanExpiry(id, {
          planExpiresAt: liveSub.planExpiresAt,
          isActive: liveSub.isActive,
          planType: liveSub.planType,
          fingerprint: expiryFingerprint,
          fetchedAt: Date.now(),
        }).catch(() => undefined);
        if (liveSub.planExpiresAt) {
          detectedPlanExpiresAt = liveSub.planExpiresAt;
        } else if (liveSub.isActive) {
          // Active subscription with no end date (e.g. enterprise/gratis) must not show a stale expired JWT claim.
          detectedPlanExpiresAt = null;
        }
        if (
          liveSub.isActive &&
          liveSub.planType &&
          liveSub.planType.toLowerCase() !== "free" &&
          (!finalPlanType || finalPlanType.toLowerCase() === "free")
        ) {
          finalPlanType = formatPlanLabel(liveSub.planType);
          if (accountEmail) {
            authSummary = finalPlanType ? `${accountEmail} · ${finalPlanType}` : accountEmail;
          }
        }
      }
    }

    if (!appliedLive && cachedExpiry) {
      if (cachedExpiry.planExpiresAt) {
        const detectedMs = detectedPlanExpiresAt ? Date.parse(detectedPlanExpiresAt) : -Infinity;
        const cachedMs = Date.parse(cachedExpiry.planExpiresAt);
        if (!detectedPlanExpiresAt || (Number.isFinite(cachedMs) && cachedMs >= detectedMs)) {
          detectedPlanExpiresAt = cachedExpiry.planExpiresAt;
        }
      } else if (cachedExpiry.isActive === true) {
        detectedPlanExpiresAt = null;
      }
      if (
        cachedExpiry.isActive &&
        cachedExpiry.planType &&
        cachedExpiry.planType.toLowerCase() !== "free" &&
        (!finalPlanType || finalPlanType.toLowerCase() === "free")
      ) {
        finalPlanType = formatPlanLabel(cachedExpiry.planType);
        if (accountEmail) {
          authSummary = finalPlanType ? `${accountEmail} · ${finalPlanType}` : accountEmail;
        }
      }
    }
  } else if (cachedExpiry?.planExpiresAt) {
    const detectedMs = detectedPlanExpiresAt ? Date.parse(detectedPlanExpiresAt) : -Infinity;
    const cachedMs = Date.parse(cachedExpiry.planExpiresAt);
    if (!detectedPlanExpiresAt || (Number.isFinite(cachedMs) && cachedMs > detectedMs)) {
      detectedPlanExpiresAt = cachedExpiry.planExpiresAt;
    }
  }

  const { planExpiresAt: finalPlanExpiresAt, planExpiresAtSource } = resolveAccountPlanExpiration(
    manualPlanExpiresAt,
    detectedPlanExpiresAt,
    nowMs,
  );

  return {
    id,
    label: cfg.label || defaultBuiltinLabels[id] || snapshotEntry?.label || id,
    description: cfg.description || snapshotEntry?.description || "",
    kind,
    codexSource,
    proxySource,
    builtinRelaySource,
    oauthTokenConfigured,
    antigravityMode,
    domesticPreset,
    ...(domesticPreset === "custom-acp" && { customTokenEnv: acpEnv?.tokenEnv, customDirEnv: acpEnv?.isolatedDirEnv }),
    codebuddyRegion,
    commandPreview,
    terminalLoginCommand,
    extendsProvider: typeof cfg.extends === "string" ? cfg.extends : null,
    enabled,
    isBuiltin,
    canDelete,
    canLogin,
    supportsDeviceLogin,
    canLogout,
    authState,
    authSummary,
    accountEmail: finalAccountEmail,
    planType: finalPlanType,
    planExpiresAt: finalPlanExpiresAt,
    planExpiresAtSource,
    isolatedDir,
    baseUrl,
    hasApiKey: Boolean(rawKey && rawKey.trim()),
    hasPortableLogin:
      (kind === "antigravity" && antigravityMode === "google-oauth" && antigravityPortableOAuth) ||
      (domesticPreset !== "minimax-code" && Boolean(env.PASEO_ACCOUNT_LOGIN)),
    maskedApiKey: maskSecret(rawKey),
    ...(isRelay
      ? {
          hasRelayCheckinConfig: Boolean(rawRelayCheckinToken),
          maskedRelayCheckinToken: maskSecret(rawRelayCheckinToken || undefined),
          relayCheckinUser: rawRelayCheckinUser || null,
          relayCheckinPath: rawRelayCheckinPath || null,
        }
      : {}),
    proxyUrl,
    noProxy,
    disableWebSearch,
    models: discoveredModels,
    hasConfiguredModels: configuredModels.length > 0,
    providerStatus,
    providerError: providerErrorOverride ?? snapshotEntry?.error ?? null,
  };
}

export async function inspectQuotaAccount(paseo: PaseoApi, id: string) {
  const { rawProviders: providers, snapshotMap } = await readAccountProviders(paseo, { quick: true });
  const cfg = Object.hasOwn(providers, id) ? providers[id] : undefined;
  const entry = snapshotMap.get(id);
  if (isManagedBuiltinId(id) ? !cfg && !entry : !cfg?.extends) return null;
  let apiKey: string | undefined;
  let expiryFingerprint: string | undefined;
  // daemon.get_usage_info authenticates the selected Qoder account. Running a separate
  // CLI status check here can spend half of the plugin's 30-second RPC deadline.
  const account = await buildManagedAccount(id, cfg ?? {}, entry, {
    onApiKey: value => { apiKey = value; },
    onExpiryFingerprint: value => { expiryFingerprint = value; },
    readQoderStatus: false,
    refreshCodexSubscription: false,
  });
  return { account, apiKey, expiryFingerprint, providers };
}

async function unreadableAccount(
  id: string,
  cfg: RawProviderConfig,
  providerError: string,
): Promise<ManagedAccount> {
  // Retain editable settings when only a directory repair or a live inspection failed.
  const settings = await buildManagedAccount(id, cfg, undefined, { quick: true }).catch(() => null);
  if (settings) {
    return {
      ...settings,
      canLogin: false,
      canLogout: false,
      hasPortableLogin: false,
      authState: "unknown",
      authSummary: "Configuration or sign-in required",
      providerStatus: "error",
      providerError,
    };
  }
  return {
    id,
    label: cfg.label || id,
    description: cfg.description ?? "",
    kind: "other-custom",
    enabled: cfg.enabled ?? true,
    isBuiltin: RESERVED_BUILTIN_IDS.has(id),
    extendsProvider: null,
    canDelete: false,
    canLogin: false,
    supportsDeviceLogin: false,
    authState: "unknown",
    authSummary: "Configuration or sign-in required",
    accountEmail: null,
    planType: null,
    isolatedDir: null,
    baseUrl: null,
    hasApiKey: false,
    maskedApiKey: null,
    proxyUrl: null,
    noProxy: null,
    disableWebSearch: false,
    models: [],
    providerStatus: "error",
    providerError,
  };
}

export async function listAccounts(
  paseo: PaseoApi,
  options: {
    quick?: boolean;
    refreshExpiry?: boolean;
    fetchCodexSubscription?: typeof fetchCodexLiveSubscription;
  } = {},
): Promise<ListAccountsOutput> {
  const initial = await readAccountProviders(paseo, options);
  const repairs = options.quick ? null : await reconcileAccountProviders(paseo, initial);
  const { rawProviders, entries, snapshotMap, hasSnapshot } = repairs?.changed
    ? await readAccountProviders(paseo)
    : initial;
  const managedIds = modelProviderIds(rawProviders, entries);

  const accounts = await Promise.all(
    managedIds.map(async (id) => {
      const cfg = rawProviders[id] ?? {};
      if (repairs?.directoryErrors.has(id)) {
        return unreadableAccount(
          id,
          cfg,
          "Could not prepare the account directory. Check the path and permissions.",
        );
      }
      try {
        return await buildManagedAccount(id, cfg, snapshotMap.get(id), {
          quick: options.quick,
          forceRefreshExpiry: options.refreshExpiry,
          fetchCodexSubscription: options.fetchCodexSubscription,
        });
      } catch {
        // Provider errors may carry private paths, command arguments or credential data.
        return unreadableAccount(
          id,
          cfg,
          "Could not verify this account. Check its configuration and refresh.",
        );
      }
    }),
  );

  const builtinOrder: Record<string, number> = { codex: 0, claude: 1, antigravity: 2 };
  const kindRank: Record<AccountKind, number> = {
    "codex-official": 0,
    "claude-official": 1,
    antigravity: 2,
    "domestic-acp": 3,
    "claude-relay": 4,
    "codex-relay": 5,
    "other-custom": 6,
  };
  accounts.sort((a, b) => {
    if (a.isBuiltin !== b.isBuiltin) return a.isBuiltin ? -1 : 1;
    if (a.isBuiltin && b.isBuiltin) {
      return (builtinOrder[a.id] ?? 99) - (builtinOrder[b.id] ?? 99);
    }
    return kindRank[a.kind] - kindRank[b.kind] || a.label.localeCompare(b.label);
  });

  let detectedProxy: string | null = null;
  for (const preferred of [
    ...accounts.filter((a) => a.kind === "codex-official" || a.kind === "antigravity"),
    ...accounts,
  ]) {
    if (preferred.proxyUrl) {
      detectedProxy = preferred.proxyUrl;
      break;
    }
  }

  const allExistingIds = new Set<string>([...Object.keys(rawProviders), ...RESERVED_BUILTIN_IDS]);
  const suggestedNextCodexId = suggestNextProviderId(allExistingIds, "codex-official");
  const suggestedNextClaudeId = suggestNextProviderId(allExistingIds, "claude-official");
  const suggestedNextAntigravityId = suggestNextProviderId(allExistingIds, "antigravity-official");

  const network = options.quick
    ? undefined
    : await detectHostNetworkInfo(detectedProxy).catch(() => undefined);

  return {
    hostHome: os.homedir(),
    ...(!hasSnapshot && { remoteCapability: "config-only" }),
    platform: process.platform,
    detectedProxy,
    suggestedNextCodexId,
    suggestedNextClaudeId,
    suggestedNextAntigravityId,
    network,
    accounts,
  };
}

export async function saveAccount(
  paseo: PaseoApi,
  input: SaveAccountInput,
): Promise<{ account: ManagedAccount; created: boolean }> {
  const { config } = await paseo.config.get();
  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const existingIds = new Set(Object.keys(rawProviders));

  const effectiveAntigravityMode =
    input.kind === "antigravity" ? (input.antigravityMode ?? "google-oauth") : null;
  const effectiveDomesticPreset: DomesticAcpPreset = input.domesticPreset ?? "trae";

  let id = input.id?.trim().toLowerCase() ?? "";
  let effectiveMode: "create" | "edit" = input.mode;
  const editingBuiltin = isManagedBuiltinId(id) && (input.isBuiltinEdit || effectiveMode === "edit");

  if (editingBuiltin) {
    effectiveMode = id in rawProviders ? "edit" : "create";
  } else if (effectiveMode === "create") {
    if (!id) {
      const prefix =
        input.kind === "codex-official"
          ? "codex-official"
          : input.kind === "claude-official"
            ? "claude-official"
            : input.kind === "claude-relay"
              ? "claude-relay"
              : input.kind === "codex-relay"
                ? "codex-relay"
                : input.kind === "antigravity"
                  ? effectiveAntigravityMode === "relay"
                    ? "antigravity-pool"
                    : effectiveAntigravityMode === "api-key"
                      ? "antigravity-key"
                      : "antigravity-official"
                  : DOMESTIC_ACP_PRESETS[effectiveDomesticPreset].idPrefix;
      const baseSlug = slugifyProviderId(input.label, prefix);
      id =
        !existingIds.has(baseSlug) && !RESERVED_BUILTIN_IDS.has(baseSlug)
          ? baseSlug
          : suggestNextProviderId(new Set([...existingIds, ...RESERVED_BUILTIN_IDS]), prefix);
    }
    if (!PROVIDER_ID_REGEX.test(id)) {
      throw new Error(
        "Provider IDs must start with a lowercase letter and contain only lowercase letters, digits, and hyphens, such as codex-official-2.",
      );
    }
    if (RESERVED_BUILTIN_IDS.has(id)) {
      throw new Error(`"${id}" is reserved for a built-in Paseo provider. Edit the built-in card directly or choose a different ID.`);
    }
    if (existingIds.has(id)) {
      throw new Error(`Provider ID "${id}" already exists. Use a different ID or edit the existing account.`);
    }
  } else {
    if (!id) throw new Error("Specify the provider ID when editing.");
  }

  const isBuiltinTarget = isManagedBuiltinId(id);
  const previous: RawProviderConfig = rawProviders[id] ?? {};
  const previousEnv = asStringRecord(previous.env);
  if (!isBuiltinTarget && readCodexSourceBinding(previousEnv) && !input.clearSourceBinding) {
    throw new Error("Switch to the source host and send this provider again from the original Codex account.");
  }
  const proxyUrl = normalizeProxyAddress(input.proxyUrl);
  const enabled = input.enabled ?? previous.enabled ?? true;

  let nextEntry: RawProviderConfig;

  // --- Built-in Codex (Official / Relay / Proxy-source) ---
  if (id === "codex") {
    const codexHome = previousEnv.CODEX_HOME
      ? expandUserPath(previousEnv.CODEX_HOME)
      : path.join(os.homedir(), ".codex");
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    const tomlPath = path.join(codexHome, "config.toml");
    const authPath = path.join(codexHome, "auth.json");
    const restoredCmd = resolveRestoredCommand(previous);
    const nextEnv: Record<string, string> = { ...previousEnv };
    stripSourceBindingEnv(nextEnv);
    stripRelayCheckinEnv(nextEnv);
    delete nextEnv.OPENAI_BASE_URL;
    delete nextEnv.OPENAI_API_KEY;

    if (input.kind === "codex-relay") {
      const existingCodexAuth = await inspectCodexAuth(codexHome);
      const baseUrl =
        input.baseUrl?.trim() || existingCodexAuth.configBaseUrl || previousEnv.OPENAI_BASE_URL || "";
      if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
        throw new Error("Enter a valid GPT / Codex relay base URL starting with http:// or https://.");
      }
      const apiKey =
        input.apiKey?.trim() || existingCodexAuth.apiKey || previousEnv.OPENAI_API_KEY || "";
      if (!apiKey) {
        throw new Error("Enter the relay API key.");
      }
      const models = enrichModelsWithThinkingOptions(
        input.models ?? asModels(previous.models),
        "codex-relay",
      );
      if (models.length === 0) {
        throw new Error("Select or enter at least one model ID when switching built-in Codex to a relay.");
      }

      // Store relay config inside ~/.codex/{config.toml,auth.json} instead of providers.codex.env
      // so derived `extends: "codex"` accounts (like codex-official) NEVER inherit relay env vars!
      const prevToml = existsSync(tomlPath) ? await readFile(tomlPath, "utf8") : "";
      const nextToml = updateCodexTomlBaseUrl(prevToml, baseUrl);
      await writeFile(tomlPath, nextToml, { mode: 0o600 });
      await writeFile(
        authPath,
        `${JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: apiKey }, null, 2)}\n`,
        { mode: 0o600 },
      );

      applyProxyEnv(nextEnv, proxyUrl, input.noProxy, baseUrl);
      applyRelayCheckinEnv(nextEnv, previousEnv, input);
      nextEntry = {
        ...(restoredCmd ? { command: restoredCmd } : {}),
        enabled,
        models,
        ...(Object.keys(nextEnv).length > 0 ? { env: nextEnv } : {}),
      };
    } else {
      // Built-in Codex Official mode
      if (existsSync(tomlPath)) {
        const prevToml = await readFile(tomlPath, "utf8");
        const cleanedToml = updateCodexTomlBaseUrl(prevToml, null);
        if (cleanedToml !== prevToml) {
          await writeFile(tomlPath, cleanedToml, { mode: 0o600 });
        }
      }
      if (existsSync(authPath)) {
        try {
          const parsedAuth = extractCodexAuthSummary(JSON.parse(await readFile(authPath, "utf8")));
          if (parsedAuth.authMode === "apikey") {
            await rm(authPath, { force: true });
          }
        } catch {
          // Keep unknown auth.json untouched.
        }
      }

      if (input.proxySource && !input.clearSourceBinding) {
        const wrapped = buildProxySourceWrappedEntry("codex", previous, nextEnv, input.proxySource);
        nextEntry = {
          command: wrapped.command,
          enabled,
          env: wrapped.env,
          ...(input.models && input.models.length > 0 ? { models: input.models } : {}),
        };
      } else {
        applyProxyEnv(nextEnv, proxyUrl, input.noProxy);
        nextEntry = {
          ...(restoredCmd ? { command: restoredCmd } : {}),
          enabled,
          ...(Object.keys(nextEnv).length > 0 ? { env: nextEnv } : {}),
          ...(input.models && input.models.length > 0 ? { models: input.models } : {}),
        };
      }
    }
  } else if (id === "claude") {
    // --- Built-in Claude (Official / Relay / Proxy-source) ---
    const claudeDir = previousEnv.CLAUDE_CONFIG_DIR
      ? expandUserPath(previousEnv.CLAUDE_CONFIG_DIR)
      : path.join(os.homedir(), ".claude");
    await mkdir(claudeDir, { recursive: true, mode: 0o700 });
    const restoredCmd = resolveRestoredCommand(previous);
    const nextEnv: Record<string, string> = { ...previousEnv };
    stripSourceBindingEnv(nextEnv);
    stripRelayCheckinEnv(nextEnv);
    for (const key of CLAUDE_RELAY_MANAGED_ENV_KEYS) {
      delete nextEnv[key];
    }
    delete nextEnv.ANTHROPIC_API_KEY;
    delete nextEnv.CLAUDE_CODE_OAUTH_TOKEN;

    if (input.kind === "claude-relay") {
      const prevSettingsEnv = await readClaudeSettingsEnv(claudeDir);
      const baseUrl =
        input.baseUrl?.trim() ||
        prevSettingsEnv.ANTHROPIC_BASE_URL ||
        previousEnv.ANTHROPIC_BASE_URL ||
        "";
      if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
        throw new Error("Enter a valid Claude relay base URL starting with http:// or https://.");
      }
      const token =
        input.apiKey?.trim() ||
        prevSettingsEnv.ANTHROPIC_AUTH_TOKEN ||
        prevSettingsEnv.ANTHROPIC_API_KEY ||
        previousEnv.ANTHROPIC_AUTH_TOKEN ||
        previousEnv.ANTHROPIC_API_KEY ||
        "";
      if (!token) {
        throw new Error("Enter the relay API key or token.");
      }
      const models = enrichModelsWithThinkingOptions(
        input.models ?? asModels(previous.models),
        "claude-relay",
      );
      const defaultModel = models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? null;

      // Write relay env into ~/.claude/settings.json so derived `extends: "claude"` official
      // accounts with separate CLAUDE_CONFIG_DIR NEVER inherit relay env vars!
      await patchClaudeSettingsEnv(claudeDir, {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_AUTH_TOKEN: token,
        ANTHROPIC_API_KEY: null,
        CLAUDE_CODE_OAUTH_TOKEN: null,
        ANTHROPIC_MODEL: defaultModel,
        CLAUDE_CODE_AUTO_MODE_SERVER: "0",
        CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        NO_PROXY: input.noProxy?.trim() || buildDefaultNoProxy(baseUrl),
      });

      applyProxyEnv(nextEnv, proxyUrl, input.noProxy, baseUrl);
      applyRelayCheckinEnv(nextEnv, previousEnv, input);
      const hasDerivedOfficialClaude = Object.entries(rawProviders).some(
        ([pid, pcfg]) =>
          pid !== "claude" &&
          pcfg.extends === "claude" &&
          !asStringRecord(pcfg.env).ANTHROPIC_BASE_URL,
      );
      const disableWebSearch = (input.disableWebSearch ?? true) && !hasDerivedOfficialClaude;
      nextEntry = {
        ...(restoredCmd ? { command: restoredCmd } : {}),
        enabled,
        ...(Object.keys(nextEnv).length > 0 ? { env: nextEnv } : {}),
        ...(disableWebSearch ? { disallowedTools: ["WebSearch"] } : {}),
        ...(models.length > 0 ? { models } : {}),
      };
    } else {
      // Built-in Claude Official mode
      const prevSettingsEnv = await readClaudeSettingsEnv(claudeDir);
      const nextApiKey = input.apiKey?.trim() || "";
      const nextOauthToken = input.claudeOauthToken?.trim() || "";
      const envClear: Record<string, string | null> = {
        ANTHROPIC_BASE_URL: null,
        ANTHROPIC_AUTH_TOKEN: null,
        ANTHROPIC_MODEL: null,
        CLAUDE_CODE_AUTO_MODE_SERVER: null,
        CLAUDE_CODE_ATTRIBUTION_HEADER: null,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: null,
      };
      if (nextOauthToken) {
        envClear.CLAUDE_CODE_OAUTH_TOKEN = nextOauthToken;
        envClear.ANTHROPIC_API_KEY = null;
      } else if (nextApiKey) {
        envClear.ANTHROPIC_API_KEY = nextApiKey;
        envClear.CLAUDE_CODE_OAUTH_TOKEN = null;
      } else if (prevSettingsEnv.ANTHROPIC_BASE_URL) {
        // Switching away from relay mode: leave official OAuth clean.
        envClear.ANTHROPIC_API_KEY = null;
      } else if (previousEnv.CLAUDE_CODE_OAUTH_TOKEN && !prevSettingsEnv.CLAUDE_CODE_OAUTH_TOKEN) {
        // Migrate token that was previously written remotely into providers.claude.env.
        envClear.CLAUDE_CODE_OAUTH_TOKEN = previousEnv.CLAUDE_CODE_OAUTH_TOKEN;
      } else if (previousEnv.ANTHROPIC_API_KEY && !prevSettingsEnv.ANTHROPIC_API_KEY) {
        envClear.ANTHROPIC_API_KEY = previousEnv.ANTHROPIC_API_KEY;
      }
      await patchClaudeSettingsEnv(claudeDir, envClear);

      if (input.proxySource && !input.clearSourceBinding) {
        const wrapped = buildProxySourceWrappedEntry("claude", previous, nextEnv, input.proxySource);
        nextEntry = {
          command: wrapped.command,
          enabled,
          env: wrapped.env,
          ...(input.models && input.models.length > 0 ? { models: input.models } : {}),
        };
      } else {
        applyProxyEnv(nextEnv, proxyUrl, input.noProxy);
        nextEntry = {
          ...(restoredCmd ? { command: restoredCmd } : {}),
          enabled,
          ...(Object.keys(nextEnv).length > 0 ? { env: nextEnv } : {}),
          ...(input.models && input.models.length > 0 ? { models: input.models } : {}),
        };
      }
    }
  } else if (input.kind === "antigravity") {
    if (id === "antigravity" && effectiveAntigravityMode !== "relay") {
      // Built-in Antigravity (Google OAuth OR built-in Gemini API Key, with optional SSH proxy source)
      const restoredCmd = resolveRestoredCommand(previous);
      const nextEnv: Record<string, string> = { ...previousEnv };
      stripSourceBindingEnv(nextEnv);
      delete nextEnv.PASEO_ACCOUNT_KIND;

      const defaultGeminiDir = path.join(os.homedir(), ".gemini");
      const preserveAgyTokenFile = previousEnv.PASEO_ANTIGRAVITY_USE_TOKEN_FILE === "1";
      if (effectiveAntigravityMode === "api-key") {
        const apiKey =
          input.apiKey?.trim() || previousEnv.GEMINI_API_KEY || previousEnv.GOOGLE_API_KEY || "";
        if (!apiKey) {
          throw new Error("Enter a Gemini API key from Google AI Studio.");
        }
        nextEnv.GEMINI_API_KEY = apiKey;
        delete nextEnv.GOOGLE_API_KEY;
        await ensureAntigravityApiKeySettings(defaultGeminiDir);
      } else {
        delete nextEnv.GEMINI_API_KEY;
        delete nextEnv.GOOGLE_API_KEY;
        await clearAntigravityApiKeySettings(defaultGeminiDir);
        if (preserveAgyTokenFile) {
          nextEnv.PASEO_ANTIGRAVITY_USE_TOKEN_FILE = "1";
          nextEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true";
        }
      }

      const builtinModels = input.models?.length
        ? { models: input.models, additionalModels: [] }
        : { additionalModels: buildAntigravityBuiltinAdditionalModels(previous.additionalModels) };
      if (input.proxySource && !input.clearSourceBinding) {
        const wrapped = buildProxySourceWrappedEntry(
          "antigravity",
          previous,
          nextEnv,
          input.proxySource,
        );
        nextEntry = {
          command: wrapped.command,
          enabled,
          env: wrapped.env,
          ...builtinModels,
        };
      } else {
        if (
          effectiveAntigravityMode === "google-oauth" &&
          preserveAgyTokenFile &&
          !nextEnv.SSH_CONNECTION &&
          !nextEnv.SSH_CLIENT &&
          !nextEnv.SSH_TTY
        ) {
          nextEnv.SSH_CONNECTION = "127.0.0.1 1 127.0.0.1 22";
        }
        const directCmd = normalizeAntigravityDirectCommand(restoredCmd);
        applyProxyEnv(nextEnv, proxyUrl, input.noProxy);
        nextEntry = {
          ...(directCmd ? { command: directCmd } : {}),
          enabled,
          ...(Object.keys(nextEnv).length > 0 ? { env: nextEnv } : {}),
          ...builtinModels,
        };
      }
    } else if (effectiveAntigravityMode === "google-oauth") {
      const isolatedDir = input.isolatedDir?.trim()
        ? expandUserPath(input.isolatedDir)
        : previousEnv.ANTIGRAVITY_HOME?.trim()
          ? expandUserPath(previousEnv.ANTIGRAVITY_HOME)
          : path.join(os.homedir(), `.${id}`);
      await mkdir(isolatedDir, { recursive: true, mode: 0o700 });

      const nextEnv: Record<string, string> = { ...previousEnv };
      stripSourceBindingEnv(nextEnv);
      stripRelayCheckinEnv(nextEnv);
      delete nextEnv.GEMINI_API_KEY;
      delete nextEnv.GOOGLE_API_KEY;
      delete nextEnv.HOME;
      delete nextEnv.USERPROFILE;
      delete nextEnv.SSH_CONNECTION;
      nextEnv.PASEO_ACCOUNT_KIND = "antigravity-oauth";
      nextEnv.ANTIGRAVITY_HOME = isolatedDir;
      nextEnv.PASEO_ANTIGRAVITY_USE_TOKEN_FILE = "1";
      nextEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true";
      nextEnv.NO_PROXY = input.noProxy?.trim() || buildDefaultNoProxy();

      let command: string[];
      let finalEnv: Record<string, string>;
      if (input.proxySource && !input.clearSourceBinding) {
        const wrapped = buildProxySourceWrappedEntry("antigravity", {}, nextEnv, input.proxySource);
        command = wrapped.command;
        finalEnv = wrapped.env;
      } else {
        applyProxyEnv(nextEnv, proxyUrl, input.noProxy);
        command = [
          process.platform === "win32" ? "node.exe" : "node",
          "--input-type=module",
          "-e",
          LOAD_SSH_PROXY_LAUNCHER,
          "--",
          "--paseo-agent=antigravity",
          "acp",
          "--disable-telemetry",
        ];
        finalEnv = nextEnv;
      }

      nextEntry = {
        extends: "acp",
        label: input.label,
        description:
          input.description || `Isolated official Antigravity Google account (${isolatedDir})`,
        command,
        enabled,
        env: finalEnv,
        ...(input.models && input.models.length > 0 ? { models: input.models } : {}),
      };
    } else if (effectiveAntigravityMode === "api-key") {
      const apiKey =
        input.apiKey?.trim() || previousEnv.GEMINI_API_KEY || previousEnv.GOOGLE_API_KEY || "";
      if (!apiKey) {
        throw new Error("Enter a Gemini API key from Google AI Studio.");
      }
      const relGemDir = `.gemini-${id}`;
      const fullGemDir = path.join(os.homedir(), relGemDir);
      await ensureAntigravityApiKeySettings(fullGemDir);

      const agyBin = resolveAgyExecutable();
      const nextEnv: Record<string, string> = {
        PASEO_ACCOUNT_KIND: "antigravity-acp",
        GEMINI_API_KEY: apiKey,
        NO_PROXY: input.noProxy?.trim() || buildDefaultNoProxy(),
      };
      applyProxyEnv(nextEnv, proxyUrl, input.noProxy);
      const models = enrichModelsWithThinkingOptions(
        input.models && input.models.length > 0 ? input.models : ANTIGRAVITY_DEFAULT_ACP_MODELS,
        "antigravity",
      );
      nextEntry = {
        extends: "acp",
        label: input.label,
        description: input.description || `Isolated Antigravity API key account (~/${relGemDir})`,
        command: [
          agyBin,
          "acp",
          "--disable-telemetry",
          "--gemini-dir",
          relGemDir,
          "--app-data-dir",
          id,
        ],
        enabled,
        env: nextEnv,
        models,
      };
    } else {
      // antigravity relay (Sub2API / Antigravity Tools / CLIProxyAPI)
      if (id === "antigravity") {
        id = suggestNextProviderId(
          new Set([...existingIds, ...RESERVED_BUILTIN_IDS]),
          "antigravity-pool",
        );
        effectiveMode = "create";
      }
      const baseUrl = input.baseUrl?.trim() || previousEnv.ANTHROPIC_BASE_URL || "";
      if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
        throw new Error(
          "Enter a valid Antigravity reverse proxy URL, such as http://127.0.0.1:8045 or https://sub2api.example.com.",
        );
      }
      const token =
        input.apiKey?.trim() ||
        previousEnv.ANTHROPIC_AUTH_TOKEN ||
        previousEnv.ANTHROPIC_API_KEY ||
        "";
      if (!token) {
        throw new Error("Enter the reverse proxy or account pool API key or token.");
      }
      const models = enrichModelsWithThinkingOptions(
        input.models ?? asModels(previous.models),
        "antigravity-relay",
      );
      const defaultModel = models.find((m) => m.isDefault)?.id ?? models[0]?.id;
      const nextEnv: Record<string, string> = {
        PASEO_ACCOUNT_KIND: "antigravity-relay",
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_AUTH_TOKEN: token,
        CLAUDE_CODE_AUTO_MODE_SERVER: "0",
        CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        NO_PROXY: input.noProxy?.trim() || buildDefaultNoProxy(baseUrl),
      };
      if (defaultModel) {
        nextEnv.ANTHROPIC_MODEL = defaultModel;
      }
      applyProxyEnv(nextEnv, proxyUrl, input.noProxy, baseUrl);
      applyRelayCheckinEnv(nextEnv, previousEnv, input);
      const disableWebSearch = input.disableWebSearch ?? true;
      nextEntry = {
        extends: "claude",
        label: input.label,
        description: input.description || `Antigravity account pool proxy (${extractHostLabel(baseUrl)})`,
        enabled,
        env: nextEnv,
        ...(disableWebSearch ? { disallowedTools: ["WebSearch"] } : {}),
        ...(models.length > 0 ? { models } : {}),
      };
    }
  } else if (input.kind === "domestic-acp") {
    const presetMeta = DOMESTIC_ACP_PRESETS[effectiveDomesticPreset];
    const customCmdTokens = input.customCommand ? tokenizeCommandString(input.customCommand) : [];
    const defaultCommand = isManagedDomesticPreset(effectiveDomesticPreset)
      ? [...presetMeta.defaultCommand]
      : resolveDomesticDefaultCommand(effectiveDomesticPreset);
    const copiedMiniMaxLogin =
      effectiveDomesticPreset === "minimax-code" &&
      usesCopiedMiniMaxLogin(previous.command);
    const replaceWorkBuddyLogin =
      effectiveDomesticPreset === "workbuddy" &&
      Boolean(input.apiKey?.trim());
    const rawCommand =
      customCmdTokens.length > 0
        ? customCmdTokens
        : Array.isArray(previous.command) &&
            previous.command.length > 0 &&
            input.mode === "edit" &&
            !copiedMiniMaxLogin &&
            !(isQoderPreset(effectiveDomesticPreset) && isLegacyNpxQoderCommand(previous.command))
          ? previous.command
          : defaultCommand;
    const command =
      (replaceWorkBuddyLogin && usesCopiedLogin(rawCommand, "workbuddy")) ||
      (effectiveDomesticPreset === "minimax-code" && usesCopiedMiniMaxLogin(rawCommand))
        ? [...presetMeta.defaultCommand]
        : isQoderPreset(effectiveDomesticPreset) && isLegacyNpxQoderCommand(rawCommand)
          ? normalizePortableAcpCommand(rawCommand, effectiveDomesticPreset)
          : rawCommand;

    if (command.length === 0) {
      throw new Error("Enter a valid ACP launch command.");
    }

    const names = resolveAcpEnvironment(effectiveDomesticPreset, command, previousEnv, input);
    const dirEnv = names.isolatedDirEnv;
    const existingDir = dirEnv ? previousEnv[dirEnv] : undefined;
    const reuseDesktop =
      input.reuseDesktopDir ??
      ((effectiveDomesticPreset === "custom-acp" || copiedMiniMaxLogin) &&
        !input.isolatedDir &&
        !existingDir);
    let resolvedDir: string | null = null;
    if (dirEnv && !reuseDesktop) {
      resolvedDir = input.isolatedDir?.trim()
        ? expandUserPath(input.isolatedDir)
        : existingDir
          ? expandUserPath(existingDir)
          : path.join(os.homedir(), domesticAccountDirectory(id));
      await mkdir(resolvedDir, { recursive: true, mode: 0o700 });
    } else if (effectiveDomesticPreset === "workbuddy") {
      resolvedDir = path.join(os.homedir(), ".workbuddy");
      await mkdir(resolvedDir, { recursive: true, mode: 0o700 });
    }

    const nextEnv: Record<string, string> = {
      ...previousEnv,
      PASEO_ACP_PRESET: effectiveDomesticPreset,
      NO_PROXY: input.noProxy?.trim() || previousEnv.NO_PROXY || buildDefaultNoProxy(input.baseUrl),
    };
    applyProxyEnv(nextEnv, proxyUrl, input.noProxy ?? previousEnv.NO_PROXY, input.baseUrl);

    if (copiedMiniMaxLogin || replaceWorkBuddyLogin) delete nextEnv.PASEO_ACCOUNT_LOGIN;
    if (effectiveDomesticPreset === "minimax-code" && input.apiKey?.trim()) {
      delete nextEnv[MINIMAX_AUTH_SOURCE_SERVER_ENV];
      delete nextEnv[MINIMAX_AUTH_SOURCE_DIR_ENV];
    }
    writeAcpEnvironment(nextEnv, effectiveDomesticPreset, names, resolvedDir, input.apiKey);

    if (effectiveDomesticPreset === "workbuddy" || effectiveDomesticPreset === "codebuddy") {
      if (input.apiKey?.trim()) {
        delete nextEnv.CODEBUDDY_AUTH_SNAPSHOT_PATH;
        delete nextEnv.CODEBUDDY_CREDENTIALS_IN_MEMORY;
        delete nextEnv.CODEBUDDY_AUTH_TOKEN;
      }
      const region: CodeBuddyRegion =
        input.codebuddyRegion ?? deriveCodeBuddyRegion(previousEnv) ?? "internal";
      if (region === "self_hosted" && !(input.baseUrl?.trim() || previousEnv.CODEBUDDY_BASE_URL)) {
        throw new Error(
          "For a self-hosted deployment, set CODEBUDDY_BASE_URL starting with http:// or https://.",
        );
      }
      applyCodeBuddyRegionEnv(nextEnv, region, input.baseUrl ?? previousEnv.CODEBUDDY_BASE_URL);
    } else if (presetMeta.hostEnv) {
      const nextHost = input.baseUrl?.trim() ?? previousEnv[presetMeta.hostEnv] ?? "";
      if (nextHost) nextEnv[presetMeta.hostEnv] = nextHost;
      else delete nextEnv[presetMeta.hostEnv];
    }

    if (effectiveDomesticPreset === "zcode" && !nextEnv.ZCODE_BIN) {
      const detectedZCodeBin = detectOfficialZCodeEntryPath();
      if (detectedZCodeBin) {
        nextEnv.ZCODE_BIN = detectedZCodeBin;
      }
    }

    const launchCommand = domesticLaunchCommand(command, effectiveDomesticPreset, {
      isWindows: process.platform === "win32",
    });
    if (
      effectiveDomesticPreset === "trae" &&
      launchCommand === command &&
      command[0] !== "node" &&
      nextEnv.TRAECLI_PERSONAL_ACCESS_TOKEN
    ) {
      await execCommand(command[0], ["login", "--with-trae-pat"], {
        env: { ...process.env, ...nextEnv }, timeout: 30_000,
      }).catch(() => { throw new Error("TRAE PAT sign-in failed on this host."); });
    }
    const models = input.models !== undefined ? input.models : asModels(previous.models);
    nextEntry = {
      extends: "acp",
      label: input.label,
      description:
        input.description ||
        `${presetMeta.title}${resolvedDir ? ` (${resolvedDir})` : " (shared default directory)"}`,
      command: launchCommand,
      ...(presetMeta.installUrl.startsWith("https://")
        ? { installLink: presetMeta.installUrl }
        : {}),
      enabled,
      env: nextEnv,
      ...(models.length > 0 ? { models } : {}),
    };
  } else if (input.kind === "codex-official") {
    const dir = input.isolatedDir?.trim()
      ? expandUserPath(input.isolatedDir)
      : previousEnv.CODEX_HOME
        ? expandUserPath(previousEnv.CODEX_HOME)
        : path.join(os.homedir(), `.${id}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });

    const nextEnv: Record<string, string> = {
      CODEX_HOME: dir,
      NO_PROXY: input.noProxy?.trim() || buildDefaultNoProxy(),
    };
    applyProxyEnv(nextEnv, proxyUrl, input.noProxy);
    nextEntry = {
      extends: "codex",
      label: input.label,
      description: input.description || `Isolated official Codex account (${dir})`,
      enabled,
      env: nextEnv,
      ...(input.models && input.models.length > 0 ? { models: input.models } : {}),
    };
  } else if (input.kind === "claude-official") {
    const dir = input.isolatedDir?.trim()
      ? expandUserPath(input.isolatedDir)
      : previousEnv.CLAUDE_CONFIG_DIR
        ? expandUserPath(previousEnv.CLAUDE_CONFIG_DIR)
        : path.join(os.homedir(), `.${id}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });

    const apiKey = input.apiKey?.trim() || previousEnv.ANTHROPIC_API_KEY || "";
    const oauthToken = input.claudeOauthToken?.trim() || previousEnv.CLAUDE_CODE_OAUTH_TOKEN || "";
    const nextEnv: Record<string, string> = {
      CLAUDE_CONFIG_DIR: dir,
      NO_PROXY: input.noProxy?.trim() || buildDefaultNoProxy(),
    };
    if (oauthToken) nextEnv.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
    else if (apiKey) nextEnv.ANTHROPIC_API_KEY = apiKey;

    if (input.proxySource && !input.clearSourceBinding) {
      const wrapped = buildProxySourceWrappedEntry("claude", previous, nextEnv, input.proxySource);
      nextEntry = {
        extends: "claude",
        label: input.label,
        description: input.description || `Isolated official Claude account (${dir})`,
        command: wrapped.command,
        enabled,
        env: wrapped.env,
        ...(input.models && input.models.length > 0 ? { models: input.models } : {}),
      };
    } else {
      applyProxyEnv(nextEnv, proxyUrl, input.noProxy);
      nextEntry = {
        extends: "claude",
        label: input.label,
        description: input.description || `Isolated official Claude account (${dir})`,
        enabled,
        env: nextEnv,
        ...(input.models && input.models.length > 0 ? { models: input.models } : {}),
      };
    }
  } else if (input.kind === "claude-relay") {
    const baseUrl = input.baseUrl?.trim() || previousEnv.ANTHROPIC_BASE_URL || "";
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      throw new Error("Enter a valid Claude relay base URL starting with http:// or https://.");
    }
    const token =
      input.apiKey?.trim() ||
      previousEnv.ANTHROPIC_AUTH_TOKEN ||
      previousEnv.ANTHROPIC_API_KEY ||
      "";
    if (!token) {
      throw new Error("Enter the relay API key or token.");
    }
    const models = enrichModelsWithThinkingOptions(
      input.models ?? asModels(previous.models),
      "claude-relay",
    );
    const defaultModel = models.find((m) => m.isDefault)?.id ?? models[0]?.id;
    const nextEnv: Record<string, string> = {
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: token,
      CLAUDE_CODE_AUTO_MODE_SERVER: "0",
      CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      NO_PROXY: input.noProxy?.trim() || buildDefaultNoProxy(baseUrl),
    };
    if (defaultModel) {
      nextEnv.ANTHROPIC_MODEL = defaultModel;
    }
    applyProxyEnv(nextEnv, proxyUrl, input.noProxy, baseUrl);
    applyRelayCheckinEnv(nextEnv, previousEnv, input);
    const disableWebSearch = input.disableWebSearch ?? true;
    nextEntry = {
      extends: "claude",
      label: input.label,
      description: input.description || `Claude relay (${extractHostLabel(baseUrl)})`,
      enabled,
      env: nextEnv,
      ...(disableWebSearch ? { disallowedTools: ["WebSearch"] } : {}),
      ...(models.length > 0 ? { models } : {}),
    };
  } else {
    // codex-relay
    const baseUrl = input.baseUrl?.trim() || previousEnv.OPENAI_BASE_URL || "";
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      throw new Error("Enter a valid GPT / Codex relay base URL starting with http:// or https://.");
    }
    const apiKey = input.apiKey?.trim() || previousEnv.OPENAI_API_KEY || "";
    if (!apiKey) {
      throw new Error("Enter the relay API key.");
    }
    const models = enrichModelsWithThinkingOptions(
      input.models ?? asModels(previous.models),
      "codex-relay",
    );
    if (models.length === 0) {
      throw new Error("Enter at least one GPT / Codex relay model ID, one per line.");
    }
    const nextEnv: Record<string, string> = {
      OPENAI_BASE_URL: baseUrl,
      OPENAI_API_KEY: apiKey,
      NO_PROXY: input.noProxy?.trim() || buildDefaultNoProxy(baseUrl),
    };
    applyProxyEnv(nextEnv, proxyUrl, input.noProxy, baseUrl);
    applyRelayCheckinEnv(nextEnv, previousEnv, input);
    nextEntry = {
      extends: "codex",
      label: input.label,
      description: input.description || `GPT / Codex relay (${extractHostLabel(baseUrl)})`,
      enabled,
      ...codexRelayRuntime(previous, nextEnv),
      models,
    };
  }

  if (input.kind === "antigravity" && effectiveAntigravityMode !== "google-oauth") {
    await clearAntigravitySnapshot(id);
    if (nextEntry.env) {
      for (const key of ANTIGRAVITY_SYNC_ENV_KEYS) delete nextEntry.env[key];
      delete nextEntry.env.PASEO_ANTIGRAVITY_USE_TOKEN_FILE;
      delete nextEntry.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
      delete nextEntry.env[ACCOUNT_EMAIL_ENV];
      delete nextEntry.env[ACCOUNT_PLAN_ENV];
    }
  }

  const resolvedPlanExpiresAt =
    input.planExpiresAt === undefined
      ? tryNormalizePlanExpiresAt(previousEnv[ACCOUNT_PLAN_EXPIRES_AT_ENV])
      : input.planExpiresAt === null || !input.planExpiresAt.trim()
        ? null
        : normalizePlanExpiresAt(input.planExpiresAt);
  if (resolvedPlanExpiresAt) {
    nextEntry.env = {
      ...nextEntry.env,
      [ACCOUNT_PLAN_EXPIRES_AT_ENV]: resolvedPlanExpiresAt,
    };
  } else if (nextEntry.env && ACCOUNT_PLAN_EXPIRES_AT_ENV in nextEntry.env) {
    delete nextEntry.env[ACCOUNT_PLAN_EXPIRES_AT_ENV];
    if (Object.keys(nextEntry.env).length === 0) {
      delete nextEntry.env;
    }
  }

  const needsCleanReplace =
    id in rawProviders &&
    (Object.keys(previousEnv).some((key) => !(key in (nextEntry.env ?? {}))) ||
      (Array.isArray(previous.disallowedTools) && !nextEntry.disallowedTools) ||
      (Array.isArray(previous.models) && !nextEntry.models) ||
      (Array.isArray(previous.additionalModels) && !nextEntry.additionalModels) ||
      (Array.isArray(previous.command) && !nextEntry.command));

  if (needsCleanReplace) {
    await paseo.config.patch({ removeProviders: [id] });
  }
  if (Object.keys(nextEntry).length > 0) {
    await paseo.config.patch({
      providers: {
        [id]: nextEntry,
      },
    });
  }
  if (input.planExpiresAt !== undefined) {
    await clearCachedPlanExpiry(id).catch(() => undefined);
  }
  await paseo.providers.refresh({ providers: [id] }).catch(() => undefined);
  if (
    id === "antigravity" ||
    id === "codex" ||
    id === "claude" ||
    input.kind === "antigravity" ||
    input.kind === "codex-official" ||
    input.kind === "claude-official"
  ) {
    void refreshLocalUsageCache();
  }

  const refreshed = await listAccounts(paseo);
  const saved = refreshed.accounts.find((item) => item.id === id);
  if (!saved) {
    throw new Error(`Saved the configuration, but could not read back provider "${id}".`);
  }
  return { account: saved, created: effectiveMode === "create" && !isBuiltinTarget };
}

export async function toggleAccount(
  paseo: PaseoApi,
  id: string,
  enabled: boolean,
): Promise<{ ok: true }> {
  await paseo.config.patch({
    providers: {
      [id]: { enabled },
    },
  });
  await paseo.providers.refresh({ providers: [id] }).catch(() => undefined);
  return { ok: true };
}

export async function deleteAccount(
  paseo: PaseoApi,
  id: string,
  deleteCredentialsDir = false,
): Promise<{ ok: true }> {
  if (RESERVED_BUILTIN_IDS.has(id)) {
    throw new Error(`The built-in provider "${id}" can only be disabled.`);
  }
  const { config } = await paseo.config.get();
  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const existing = rawProviders[id];
  if (!existing) {
    throw new Error(`Provider "${id}" was not found.`);
  }

  await paseo.config.patch({ removeProviders: [id] });
  await clearCachedPlanExpiry(id).catch(() => undefined);

  if (deleteCredentialsDir) {
    const env = asStringRecord(existing.env);
    const home = path.resolve(os.homedir());
    const protectedDefaultDirs = new Set([
      ".codex",
      ".claude",
      ".trae",
      ".qoder",
      ".qoder-cn",
      ".minimax",
      ".minimax-code",
      ".workbuddy",
      ".codebuddy",
      ".zcode",
      ".kimi",
      ".qwen",
      ".gemini",
      ".antigravity",
    ]);

    for (const key of ISOLATED_DIR_ENV_KEYS) {
      const candidate = env[key];
      if (!candidate) continue;
      const resolved = expandUserPath(candidate);
      const baseName = path.basename(resolved);
      if (
        path.dirname(resolved) === home &&
        baseName.startsWith(".") &&
        !protectedDefaultDirs.has(baseName)
      ) {
        await rm(resolved, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    const agyRel = extractAntigravityGeminiRelDir(existing.command);
    if (agyRel && agyRel.startsWith(".gemini-")) {
      await rm(path.join(home, agyRel), { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return { ok: true };
}

export async function logoutAccount(
  paseo: PaseoApi,
  id: string,
): Promise<{ ok: true; message: string }> {
  const { config } = await paseo.config.get();
  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const cfg = rawProviders[id] ?? (isManagedBuiltinId(id) ? {} : undefined);
  if (!cfg) {
    throw new Error(`Provider "${id}" was not found.`);
  }
  const meta = classifyProviderMeta(id, cfg);
  const env = asStringRecord(cfg.env);
  if (readCodexSourceBinding(env)) {
    throw new Error("Manage sign-in on the selected Codex source host, or open Edit to unlink it.");
  }
  await clearCachedPlanExpiry(id).catch(() => undefined);

  const clearSyncedMetaEnv = async (extraKeysToRemove: readonly string[] = []) => {
    const keysToRemove = [ACCOUNT_EMAIL_ENV, ACCOUNT_PLAN_ENV, ...extraKeysToRemove];
    if (!keysToRemove.some((k) => k in env)) return;
    const cleanedEnv = { ...env };
    for (const key of keysToRemove) delete cleanedEnv[key];
    await paseo.config.patch({ removeProviders: [id] }).catch(() => undefined);
    await paseo.config
      .patch({ providers: { [id]: { ...cfg, env: cleanedEnv } } })
      .catch(() => undefined);
  };

  if (meta.kind === "codex-official" || id === "codex") {
    await ensureProviderIsolatedDirsOnDisk(id, cfg);
    const binary = resolveExecutableForProvider(id, cfg);
    const codexHome = env.CODEX_HOME ? expandUserPath(env.CODEX_HOME) : path.join(os.homedir(), ".codex");
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...env,
      CODEX_HOME: codexHome,
    };
    try {
      await execCommand(binary, ["logout"], { env: childEnv, timeout: 15_000 });
    } catch {
      // Fall back to removing auth.json directly.
    }
    await rm(path.join(codexHome, "auth.json"), { force: true }).catch(() => undefined);
    await clearSyncedMetaEnv();
    await paseo.providers.refresh({ providers: [id] }).catch(() => undefined);
    void refreshLocalUsageCache();
    return {
      ok: true,
      message: id === "codex" ? "Signed out of built-in Codex." : "Signed out of the isolated Codex account.",
    };
  }

  if (meta.kind === "claude-official" || id === "claude") {
    const claudeDir = env.CLAUDE_CONFIG_DIR
      ? expandUserPath(env.CLAUDE_CONFIG_DIR)
      : path.join(os.homedir(), ".claude");
    const binary = resolveExecutableForProvider(id, cfg);
    await execCommand(binary, ["auth", "logout"], {
      env: { ...process.env, ...env, CLAUDE_CONFIG_DIR: claudeDir },
      timeout: 15_000,
    }).catch(() => undefined);
    await rm(path.join(claudeDir, ".credentials.json"), { force: true }).catch(() => undefined);
    await patchClaudeSettingsEnv(claudeDir, { CLAUDE_CODE_OAUTH_TOKEN: null }).catch(() => undefined);
    await clearSyncedMetaEnv();
    await paseo.providers.refresh({ providers: [id] }).catch(() => undefined);
    void refreshLocalUsageCache();
    return {
      ok: true,
      message: id === "claude" ? "Signed out of built-in Claude." : "Cleared local credentials from the isolated Claude directory.",
    };
  }

  if (meta.kind === "antigravity" && meta.antigravityMode === "google-oauth") {
    await clearAntigravitySnapshot(id);
    const candidates: string[] = [];
    if (id !== "antigravity") {
      const isolatedHome = env.ANTIGRAVITY_HOME?.trim()
        ? expandUserPath(env.ANTIGRAVITY_HOME)
        : path.join(os.homedir(), `.${id}`);
      candidates.push(
        path.join(isolatedHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
        path.join(isolatedHome, "antigravity-oauth-token"),
      );
    } else {
      candidates.push(path.join(os.homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token"));
      const customHome = (env.ANTIGRAVITY_HOME || process.env.ANTIGRAVITY_HOME)?.trim();
      if (customHome) {
        const customPath = path.join(customHome, "antigravity-oauth-token");
        if (!candidates.includes(customPath)) candidates.push(customPath);
      }
    }
    let hadFile = false;
    for (const tokenPath of candidates) {
      if (existsSync(tokenPath)) {
        hadFile = true;
        await rm(tokenPath, { force: true }).catch(() => undefined);
      }
    }
    if (id === "antigravity") clearAntigravityKeyring();
    await clearSyncedMetaEnv(ANTIGRAVITY_SYNC_ENV_KEYS);
    await paseo.providers.refresh({ providers: [id] }).catch(() => undefined);
    void refreshLocalUsageCache();
    return {
      ok: true,
      message: hadFile
        ? "Cleared the local Antigravity OAuth tokens. Sign in again to switch accounts."
        : id !== "antigravity"
          ? "Cleared local credentials from the isolated Antigravity directory."
          : "If your sign-in is stored in the system keychain, use Google sign-in to switch accounts.",
    };
  }

  if (meta.kind === "domestic-acp" && meta.domesticPreset === "trae") {
    await ensureProviderIsolatedDirsOnDisk(id, cfg);
    const binary = resolveExecutableForProvider(id, cfg);
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...env,
      ...(env.TRAE_HOME ? { TRAE_HOME: expandUserPath(env.TRAE_HOME) } : {}),
    };
    await execCommand(binary, ["logout"], { env: childEnv, timeout: 15_000 }).catch(
      () => undefined,
    );
    await clearSyncedMetaEnv();
    await paseo.providers.refresh({ providers: [id] }).catch(() => undefined);
    return { ok: true, message: "Signed out of the TRAE account." };
  }

  if (meta.kind === "domestic-acp" && isQoderPreset(meta.domesticPreset)) {
    await ensureProviderIsolatedDirsOnDisk(id, cfg);
    const isCn = meta.domesticPreset === "qoder-cn";
    const dirEnvKey = isCn ? "QODERCN_CONFIG_DIR" : "QODER_CONFIG_DIR";
    const tokenEnvKey = isCn ? "QODERCN_PERSONAL_ACCESS_TOKEN" : "QODER_PERSONAL_ACCESS_TOKEN";
    const defaultDirName = isCn ? ".qoder-cn" : ".qoder";
    const label = isCn ? "Qoder CN" : "Qoder";
    const qoderDir = env[dirEnvKey]
      ? expandUserPath(env[dirEnvKey])
      : path.join(os.homedir(), defaultDirName);
    await Promise.all([
      rm(path.join(qoderDir, ".auth", "user"), { force: true }).catch(() => undefined),
      rm(path.join(qoderDir, ".auth", "user.json"), { force: true }).catch(() => undefined),
    ]);
    await clearSyncedMetaEnv();
    await paseo.providers.refresh({ providers: [id] }).catch(() => undefined);
    return {
      ok: true,
      message: env[tokenEnvKey]
        ? `Cleared local ${label} sign-in files. This account still has ${tokenEnvKey} configured. Open Edit to update it.`
        : `Signed out of the local ${label} account. Sign in in a browser to switch accounts, or enter a working PAT in Edit.`,
    };
  }

  if (meta.kind === "domestic-acp" && meta.domesticPreset === "minimax-code") {
    const dataDir = env.MINIMAX_DATA_DIR
      ? expandUserPath(env.MINIMAX_DATA_DIR)
      : path.join(os.homedir(), ".minimax");
    await rm(path.join(dataDir, "auth"), { recursive: true, force: true }).catch(() => undefined);
    await clearSyncedMetaEnv([MINIMAX_AUTH_SOURCE_SERVER_ENV, MINIMAX_AUTH_SOURCE_DIR_ENV]);
    await paseo.providers.refresh({ providers: [id] }).catch(() => undefined);
    return {
      ok: true,
      message: env.MINIMAX_API_KEY
        ? "Cleared local MiniMax Code sign-in files. This account still has MINIMAX_API_KEY configured. Open Edit to update it."
        : "Signed out of the local MiniMax Code account.",
    };
  }

  throw new Error("Sign-out is unavailable for this provider type. Open Edit to change the key or switch modes.");
}

async function cachedCodexModelSupportsFlex(
  codexHome: string,
  modelId: string | undefined,
): Promise<boolean> {
  try {
    const raw = await readFile(path.join(codexHome, "models_cache.json"), "utf8");
    const parsed = JSON.parse(raw) as {
      models?: Array<{
        slug?: string;
        id?: string;
        service_tiers?: Array<{ id?: string }>;
        serviceTiers?: Array<{ id?: string }>;
      }>;
    };
    const models = Array.isArray(parsed.models) ? parsed.models : [];
    const entry = modelId
      ? models.find((m) => m.slug === modelId || m.id === modelId)
      : models[0];
    const tiers = Array.isArray(entry?.service_tiers)
      ? entry.service_tiers
      : Array.isArray(entry?.serviceTiers)
        ? entry.serviceTiers
        : [];
    return tiers.some((t) => typeof t?.id === "string" && t.id.trim().toLowerCase() === "flex");
  } catch {
    return false;
  }
}

export async function shouldFallbackCodexFlexToDefault(
  providerId: string,
  rawProviders: Record<string, RawProviderConfig>,
  modelId?: string,
): Promise<boolean> {
  const cfg = rawProviders[providerId] ?? {};
  const isCodex = providerId === "codex" || cfg.extends === "codex";
  if (!isCodex) return false;

  const env = asStringRecord(cfg.env);
  if (env.OPENAI_BASE_URL || env.OPENAI_API_KEY) return false;

  // Cross-host codex-source always binds to a ChatGPT OAuth official account on the source host.
  if (readCodexSourceBinding(env)) return true;

  if (classifyProvider(providerId, cfg) !== "codex-official") return false;

  const codexHome = env.CODEX_HOME
    ? expandUserPath(env.CODEX_HOME)
    : path.join(os.homedir(), ".codex");
  const auth = await inspectCodexAuth(codexHome);
  if (auth.configBaseUrl) return false;
  if (auth.authMode !== "chatgpt") return false;
  if (await cachedCodexModelSupportsFlex(codexHome, modelId)) return false;
  return true;
}

export async function sanitizeCodexCreateConfigForFlex<
  T extends {
    provider: string;
    model?: string;
    providerOptions?: Record<string, unknown>;
    featureValues?: Record<string, unknown>;
  },
>(config: T, rawProviders: Record<string, RawProviderConfig>): Promise<T | null> {
  const rawTier =
    typeof config.providerOptions?.service_tier === "string"
      ? config.providerOptions.service_tier
      : typeof config.featureValues?.service_tier === "string"
        ? config.featureValues.service_tier
        : null;
  if (!rawTier || rawTier.trim().toLowerCase() !== "flex") {
    return null;
  }
  const shouldFallback = await shouldFallbackCodexFlexToDefault(
    config.provider,
    rawProviders,
    config.model,
  );
  if (!shouldFallback) {
    return null;
  }
  return {
    ...config,
    providerOptions: {
      ...config.providerOptions,
      service_tier: "default",
    },
    ...(config.featureValues
      ? {
          featureValues: {
            ...config.featureValues,
            service_tier: "default",
          },
        }
      : {}),
  };
}

export function sanitizeAgentCreateConfigForThinking<
  T extends {
    provider: string;
    model?: string;
    thinkingOptionId?: string;
  },
>(config: T, rawProviders: Record<string, RawProviderConfig>): T | null {
  if (typeof config.thinkingOptionId !== "string" || !config.thinkingOptionId.trim()) {
    return null;
  }

  const cfg = rawProviders[config.provider] ?? {};
  const meta = classifyProviderMeta(config.provider, cfg);
  const configuredModels = asModels(cfg.models);
  const additionalModels = asModels(cfg.additionalModels);
  const effectiveModelId =
    config.model?.trim() ||
    configuredModels.find((m) => m.isDefault)?.id ||
    configuredModels[0]?.id ||
    (config.provider === "antigravity" ? "gemini-4-neon" : "");

  if (!effectiveModelId) return null;

  const matchedModel =
    configuredModels.find((m) => m.id === effectiveModelId) ??
    additionalModels.find((m) => m.id === effectiveModelId);

  let supportedOptions: ModelThinkingOption[] | undefined = matchedModel?.thinkingOptions;
  if (supportedOptions === undefined) {
    if (
      config.provider === "antigravity" ||
      (meta.kind === "antigravity" && meta.antigravityMode === "api-key")
    ) {
      supportedOptions = inferModelThinkingOptions(effectiveModelId, "antigravity");
    } else if (meta.kind === "antigravity" && meta.antigravityMode === "relay") {
      supportedOptions = inferModelThinkingOptions(effectiveModelId, "antigravity-relay");
    } else if (meta.kind === "codex-relay") {
      supportedOptions = inferModelThinkingOptions(effectiveModelId, "codex-relay");
    } else if (meta.kind === "claude-relay") {
      supportedOptions = inferModelThinkingOptions(effectiveModelId, "claude-relay");
    }
  }

  const { changed, nextThinkingOptionId } = resolveSupportedThinkingOption(
    config.thinkingOptionId,
    supportedOptions,
  );
  if (!changed) return null;

  if (nextThinkingOptionId === undefined) {
    const copy = { ...config };
    delete copy.thinkingOptionId;
    return copy;
  }
  return {
    ...config,
    thinkingOptionId: nextThinkingOptionId,
  };
}
