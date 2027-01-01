import { workBuddyDeadline, workBuddyExpired } from "../shared/workbuddy-session";
import { asModels, codexRelayRuntime, mergeCatalog, modelProviderIds } from "../shared/model-catalog";
import { CLAUDE_AUTH_EXPORT_SCRIPT, CLAUDE_AUTH_HYDRATE_SCRIPT } from "../shared/claude-auth-scripts";
import { ClaudeSyncedAuthSchema, type ClaudeSyncedAuth } from "../shared/contracts";
import {
  ANTIGRAVITY_PROVIDER_ID_ENV, ANTIGRAVITY_AUTH_SOURCE_SERVER_ENV, ANTIGRAVITY_AUTH_SOURCE_HOME_ENV,
} from "../shared/contracts";
import { getPaseoClient } from "@getpaseo/plugin/client";
import { CODEX_BRIDGE_ERROR, CodexPairingRequired, type PreparePaseoLink } from "./codex-paseo-link";
import {
  ACCOUNT_EMAIL_ENV,
  ACCOUNT_PLAN_ENV,
  ACCOUNT_PLAN_EXPIRES_AT_ENV,
  ANTIGRAVITY_BUILTIN_MODEL_OVERRIDES,
  ANTIGRAVITY_DEFAULT_ACP_MODELS,
  DEFAULT_LAN_NO_PROXY,
  formatAntigravityPlanType,
  deploymentCommand,
  isDomesticBootstrapCommand,
  isManagedDomesticPreset,
  normalizePlanExpiresAt,
  normalizePortableAcpCommand,
  tryNormalizePlanExpiresAt,
  DOMESTIC_ACP_PRESETS,
  domesticAccountDirectory,
  ISOLATED_DIR_ENV_KEYS,
  LOAD_CODEX_SOURCE,
  LOAD_SSH_PROXY_LAUNCHER,
  MINIMAX_AUTH_SOURCE_DIR_ENV,
  MINIMAX_AUTH_SOURCE_SERVER_ENV,
  PROVIDER_ID_REGEX,
  RELAY_CHECKIN_PATH_ENV,
  RELAY_CHECKIN_TOKEN_ENV,
  RELAY_CHECKIN_USER_ENV,
  WORKBUDDY_AUTH_SNAPSHOT_FILENAME,
  classifyProviderMeta,
  codexSourceAuth,
  miniMaxLoginCommand,
  usesCopiedMiniMaxLogin,
  usesCopiedLogin,
  deriveCodeBuddyRegion,
  enrichModelsWithThinkingOptions,
  formatCommandString,
  isLegacyNpxQoderCommand,
  isMiniMaxPreset,
  isQoderEntryDispatcherPath,
  isQoderPreset,
  isRelayAccountKind,
  isWorkBuddyPreset,
  resolveAcpEnvironment,
  domesticLaunchCommand,
  writeAcpEnvironment,
  isManagedBuiltinId,
  isSocksProxyUrl,
  maskSecret,
  mergeNoProxyValues,
  normalizeProxyAddress,
  normalizeRelayCheckinPath,
  readCodexSourceBinding,
  readProxySourceBinding,
  slugifyProviderId,
  tokenizeCommandString,
  upgradeStaleWrapperCommand,
  type AccountKind,
  type AntigravityExportedAuth,
  type AuthState,
  type CodeBuddyRegion,
  type CodexSourceBinding,
  type DomesticAcpPreset,
  type ListAccountsOutput,
  type ManagedAccount,
  type MiniMaxExportedAuth,
  type MiniMaxRegion,
  type MiniMaxSyncedAuth,
  type ModelEntry,
  type ProviderHealth,
  type ProxySourceBinding,
  type QoderBrowserAuth,
  type QoderExportedAuth,
  type QoderPreset,
  type SaveAccountInput,
  type WorkBuddyExportedAuth,
  type WorkBuddySyncedAuth,
} from "../shared/contracts";
import {
  base64ToUtf8,
  chunkBase64Lines,
  extractLastFramedBase64,
  extractLastFramedJson,
  utf8ToBase64,
} from "../shared/encoding";
import {
  detectRemoteIsWindows,
  extractProviderSnapshotEntries,
  hasEnabledLocalPlugin,
  isTransientHostError,
  type HostRetryOptions,
  pickRemoteWorkspaceId,
  runRemoteNodeJson,
  runRemoteOneShotProvider,
  runRemoteOneShotProviderJson,
  withFreshPaseoClient,
} from "./remote-exec";
import {
  ensureRemoteSshRouteViaPaseoClient,
  validateRemoteSshRoute,
  type EnsureRemoteSshRouteResult,
} from "./remote-routes";

type HostPaseoClient = ReturnType<
  typeof getPaseoClient
>;

const RESERVED_BUILTIN_IDS = new Set([
  "claude",
  "codex",
  "copilot",
  "opencode",
  "pi",
  "omp",
  "antigravity",
  "muse",
]);

interface RawProviderConfig {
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

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (typeof val === "string") out[key] = val;
  }
  return out;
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
      // Ignore malformed URL.
    }
  }
  return mergeNoProxyValues(extra, DEFAULT_LAN_NO_PROXY);
}

function applyProxyEnvRemote(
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

function normalizeAntigravityDirectCommand(
  command: string[] | undefined,
): string[] | undefined {
  if (!command || command.length === 0) return undefined;
  if (command.includes("acp")) return command;
  return [command[0], "acp", ...command.slice(1)];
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

function stripRelayCheckinEnv(env: Record<string, string>): void {
  delete env[RELAY_CHECKIN_TOKEN_ENV];
  delete env[RELAY_CHECKIN_USER_ENV];
  delete env[RELAY_CHECKIN_PATH_ENV];
}

export interface SyncedAccountMetadata {
  email?: string | null;
  planType?: string | null;
  planExpiresAt?: string | null;
}

function stripSyncedAccountMetaEnv(env: Record<string, string>): void {
  delete env[ACCOUNT_EMAIL_ENV];
  delete env[ACCOUNT_PLAN_ENV];
}

function applySyncedAccountMetaEnv(
  env: Record<string, string>,
  meta?: SyncedAccountMetadata | null,
): void {
  if (!meta) return;
  const email = meta.email?.trim() ?? "";
  const planType = meta.planType?.trim() ?? "";
  const planExpiresAt = tryNormalizePlanExpiresAt(meta.planExpiresAt);
  if (email) {
    env[ACCOUNT_EMAIL_ENV] = email;
  } else if (meta.email === null) {
    delete env[ACCOUNT_EMAIL_ENV];
  }
  if (planType) {
    env[ACCOUNT_PLAN_ENV] = planType;
  } else if (meta.planType === null) {
    delete env[ACCOUNT_PLAN_ENV];
  }
  if (planExpiresAt) {
    env[ACCOUNT_PLAN_EXPIRES_AT_ENV] = planExpiresAt;
  } else if (meta.planExpiresAt === null) {
    delete env[ACCOUNT_PLAN_EXPIRES_AT_ENV];
  }
}

function resolveAntigravitySyncedMeta(
  explicit?: SyncedAccountMetadata | null,
  auth?: AntigravityExportedAuth | null,
): SyncedAccountMetadata | null {
  const email = explicit?.email?.trim() || auth?.email?.trim() || "";
  const planType =
    explicit?.planType?.trim() || formatAntigravityPlanType(auth?.authMethod) || "";
  const planExpiresAt = explicit?.planExpiresAt;
  if (!email && !planType && planExpiresAt === undefined) return null;
  return {
    ...(email ? { email } : {}),
    ...(planType ? { planType } : {}),
    ...(planExpiresAt !== undefined ? { planExpiresAt } : {}),
  };
}

function applyRelayCheckinEnvRemote(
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

function suggestNextId(existingIds: ReadonlySet<string
>, prefix: string): string {
  if (!existingIds.has(prefix) && !RESERVED_BUILTIN_IDS.has(prefix)) {
    return prefix;
  }
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${prefix}-${i}`;
    if (!existingIds.has(candidate) && !RESERVED_BUILTIN_IDS.has(candidate)) return candidate;
  }
  return `${prefix}-${Date.now().toString(36)}`;
}

function inferRemoteHome(
  providers: Record<string, RawProviderConfig>,
  extraPaths: readonly string[] = [],
  options?: { isWindows?: boolean },
): string {
  const candidates: string[] = [...extraPaths];
  for (const cfg of Object.values(providers)) {
    const env = asStringRecord(cfg.env);
    for (const key of ISOLATED_DIR_ENV_KEYS) {
      if (env[key]) candidates.push(env[key] ?? "");
    }
    if (Array.isArray(cfg.command) && typeof cfg.command[0] === "string") {
      candidates.push(cfg.command[0]);
    }
  }
  for (const raw of candidates) {
    if (options?.isWindows !== true) {
      if (/^\/root(?:\/|$)/.test(raw)) return "/root";
      const macMatch = raw.match(/^(\/Users\/[^/]+)/);
      if (macMatch?.[1]) return macMatch[1];
      const linuxMatch = raw.match(/^(\/home\/[^/]+)/);
      if (linuxMatch?.[1]) return linuxMatch[1];
    }
    if (options?.isWindows !== false) {
      const winMatch = raw.replaceAll("/", "\\").match(/^([A-Za-z]:\\Users\\[^\\]+)/i);
      if (winMatch?.[1]) return winMatch[1];
    }
  }
  return "";
}

// The SDK can wait a minute for a reply. Only optional, read-only calls may outlive the list.
async function optionalRemoteRead<T>(
  read: () => Promise<T>,
  timeoutMs?: number,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (timeoutMs === undefined) return await read();
    return await Promise.race([
      read(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function collectRemoteHintPaths(
  client: HostPaseoClient,
  timeoutMs?: number,
): Promise<string[]> {
  const paths: string[] = [];
  const [projectsRes, workspacesRes] = await Promise.all([
    optionalRemoteRead(() => client.projects.list(), timeoutMs),
    optionalRemoteRead(() => client.workspaces.list(), timeoutMs),
  ]);

  const extractList = (res: unknown): Array<Record<string, unknown>> => {
    if (!res || typeof res !== "object") return [];
    const rec = res as Record<string, unknown>;
    for (const key of ["entries", "projects", "workspaces"]) {
      if (Array.isArray(rec[key])) return rec[key] as Array<Record<string, unknown>>;
    }
    return [];
  };

  for (const item of [...extractList(workspacesRes), ...extractList(projectsRes)]) {
    if (item.archivedAt || item.archivingAt) continue;
    for (const key of ["workspaceDirectory", "projectRootPath", "rootPath", "path", "cwd"]) {
      const val = item[key];
      if (typeof val === "string" && val.trim()) paths.push(val.trim());
    }
  }
  return paths;
}

function isWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function isPosixPath(value: string): boolean {
  return value.startsWith("/");
}

function isCompatibleTargetDir(
  dir: string | undefined,
  isWindowsTarget: boolean,
  inferredHome: string,
): dir is string {
  const trimmed = dir?.trim() ?? "";
  if (!trimmed) return false;
  if (isWindowsTarget) {
    if (isPosixPath(trimmed)) return false;
  } else if (isWindowsPath(trimmed)) {
    return false;
  }
  if (inferredHome) {
    if (inferredHome.startsWith("/home/") && trimmed.startsWith("/Users/")) return false;
    if (inferredHome.startsWith("/Users/") && trimmed.startsWith("/home/")) return false;
  }
  return true;
}

function joinRemoteHome(remoteHome: string, folderName: string): string {
  const sep = remoteHome.includes("\\") ? "\\" : "/";
  const trimmed = remoteHome.replace(/[/\\]+$/, "");
  return `${trimmed}${sep}${folderName}`;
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

export function withNewRemoteModels(
  previous: ListAccountsOutput,
  result: ListAccountsOutput,
): ListAccountsOutput {
  const byId = new Map(previous.accounts.map((account) => [account.id, account]));
  const accounts = result.accounts.map((account) => {
    const before = byId.get(account.id);
    if (
      !account.enabled ||
      account.providerStatus !== "ready" ||
      before?.kind !== account.kind ||
      !before.models.length ||
      account.hasConfiguredModels
    )
      return account;
    const known = new Set(before.models.map((model) => model.id));
    const added = account.models.filter((model) => !known.has(model.id)).map((model) => model.id);
    return added.length ? { ...account, newModelIds: added } : account;
  });
  return { ...result, accounts };
}

export async function refreshAccountModels(
  serverId: string,
  accounts?: readonly ManagedAccount[],
): Promise<void> {
  await withFreshPaseoClient(serverId, async (client) => {
    let providers: string[];
    if (accounts) {
      providers = accounts.filter((account) => account.enabled).map((account) => account.id);
    } else {
      const [{ config }, snapshot] = await Promise.all([
        client.config.get(),
        client.providers.snapshot(),
      ]);
      const entries = extractProviderSnapshotEntries(snapshot);
      const configured = config.providers ?? {};
      const enabled = new Map(entries.map((entry) => [entry.provider, entry.enabled]));
      providers = modelProviderIds(configured, entries).filter(
        (id) => (configured[id]?.enabled ?? enabled.get(id)) !== false,
      );
    }
    if (providers.length > 0) {
      await client.providers.refresh({ providers });
    }
  });
}

function readRemoteSnapshot(client: HostPaseoClient) {
  return optionalRemoteRead(() => client.providers.snapshot(), 2_500);
}

async function readRemoteAccounts(client: HostPaseoClient) {
  const pendingSnapshot = readRemoteSnapshot(client);
  const { config } = await client.config.get();
  const providers = config.providers ?? {};
  const pluginPath = config.plugins?.["provider-accounts"]?.path;
  let inferredHome = inferRemoteHome(providers, pluginPath ? [pluginPath] : []);
  if (!inferredHome) {
    inferredHome = inferRemoteHome(providers, await collectRemoteHintPaths(client, 800));
  }
  return { client, config, snapshot: await pendingSnapshot, inferredHome };
}

async function repairRemoteAccounts(
  serverId: string,
  state: Awaited<ReturnType<typeof readRemoteAccounts>>,
  ensureRuntime?: () => Promise<void>,
) {
  let { client, config, snapshot } = state;
  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  let windows: Promise<boolean> | undefined;
  function isWindows() {
    return (windows ??= detectRemoteIsWindows(client, config));
  }
  const syncedAntigravity = Object.values(rawProviders)
    .map((provider) => antigravityRepairEnv(asStringRecord(provider.env)))
    .filter((env) => env[ANTIGRAVITY_PROVIDER_ID_ENV]);
  if (syncedAntigravity.length) {
    await ensureRuntime?.();
    client = getPaseoClient(serverId);
    await runRemoteAuthWrite(
      client,
      "agy-auth-verify",
      ANTIGRAVITY_REPAIR_SCRIPT,
      { envs: syncedAntigravity },
      await isWindows(),
    );
  }
  const snapshotEntries = extractProviderSnapshotEntries(snapshot);
  const snapshotMap = new Map(snapshotEntries.map((entry) => [entry.provider, entry] as const));

  // Reconcile remote host model thinkingOptions (e.g. Antigravity Carbon Low/Medium/High, Codex/Antigravity relays)
  // and upgrade any legacy wrapper `-e` scripts to standalone-capable loaders.
  const patchProviders: Record<string, RawProviderConfig> = {};
  const toRefresh: string[] = [];
  let hasAnyWrapper = false;
  for (const [id, cfg] of Object.entries(rawProviders)) {
    let workingCfg = cfg;
    const isStaleWrapper =
      isWrapperCommand(cfg.command) || isDomesticBootstrapCommand(cfg.command);
    if (isStaleWrapper) {
      hasAnyWrapper = true;
      const upgraded = upgradeStaleWrapperCommand(cfg.command);
      if (upgraded) {
        workingCfg = { ...workingCfg, command: upgraded };
        patchProviders[id] = workingCfg;
        if (cfg.enabled ?? true) toRefresh.push(id);
      }
    }
    const meta = classifyProviderMeta(id, workingCfg);
    if (
      meta.kind === "domestic-acp" &&
      meta.domesticPreset === "zcode" &&
      Array.isArray(workingCfg.command) &&
      workingCfg.command.length === 2 &&
      workingCfg.command[0] === "zcode-acp-server" &&
      workingCfg.command[1] === "server"
    ) {
      hasAnyWrapper = true;
      const isWin = await isWindows();
      const wrappedZcode = domesticLaunchCommand(workingCfg.command, "zcode", { isWindows: isWin });
      workingCfg = { ...workingCfg, command: wrappedZcode };
      patchProviders[id] = workingCfg;
      if (workingCfg.enabled ?? true) toRefresh.push(id);
    } else if (
      meta.kind === "domestic-acp" &&
      isQoderPreset(meta.domesticPreset) &&
      Array.isArray(workingCfg.command) &&
      !isDomesticBootstrapCommand(workingCfg.command, meta.domesticPreset)
    ) {
      const snapEntry = snapshotMap.get(id);
      const needsHeal =
        snapEntry?.status === "unavailable" ||
        snapEntry?.status === "error" ||
        isLegacyNpxQoderCommand(workingCfg.command) ||
        isQoderEntryDispatcherPath(workingCfg.command[0], meta.domesticPreset);
      if (needsHeal) {
        const isWin = await isWindows();
        const wrappedQoder = domesticLaunchCommand(workingCfg.command, meta.domesticPreset, {
          isWindows: isWin,
        });
        if (isDomesticBootstrapCommand(wrappedQoder, meta.domesticPreset)) {
          hasAnyWrapper = true;
          workingCfg = {
            ...workingCfg,
            command: wrappedQoder,
            env: { ...asStringRecord(workingCfg.env), PASEO_ACP_PRESET: meta.domesticPreset },
          };
          patchProviders[id] = workingCfg;
          if (workingCfg.enabled ?? true) toRefresh.push(id);
        }
      }
    }
    if (meta.kind === "antigravity" && meta.antigravityMode === "api-key" && workingCfg.extends === "acp") {
      const prevModels = asModels(workingCfg.models);
      const desiredModels = enrichModelsWithThinkingOptions(
        workingCfg.models ? prevModels : ANTIGRAVITY_DEFAULT_ACP_MODELS,
        "antigravity",
      );
      if (JSON.stringify(prevModels) !== JSON.stringify(desiredModels)) {
        patchProviders[id] = { ...workingCfg, models: desiredModels };
        if (workingCfg.enabled ?? true) toRefresh.push(id);
      }
    } else if (
      meta.kind === "codex-relay" ||
      meta.kind === "claude-relay" ||
      (meta.kind === "antigravity" && meta.antigravityMode === "relay")
    ) {
      const prevModels = asModels(workingCfg.models);
      if (prevModels.length > 0) {
        const ctx =
          meta.kind === "antigravity"
            ? "antigravity-relay"
            : meta.kind === "codex-relay"
              ? "codex-relay"
              : "claude-relay";
        const enriched = enrichModelsWithThinkingOptions(prevModels, ctx);
        if (JSON.stringify(prevModels) !== JSON.stringify(enriched)) {
          patchProviders[id] = { ...workingCfg, models: enriched };
          if (workingCfg.enabled ?? true) toRefresh.push(id);
        }
      }
    }
  }
  if (hasAnyWrapper && !syncedAntigravity.length && !hasEnabledLocalPlugin(config)) {
    await ensureRuntime?.();
    client = getPaseoClient(serverId);
  }
  if (snapshotMap.has("antigravity") || "antigravity" in rawProviders) {
    const currentAgy = patchProviders.antigravity ?? rawProviders.antigravity ?? {};
    const agyMeta = classifyProviderMeta("antigravity", currentAgy);
    if (agyMeta.antigravityMode !== "relay") {
      const prevAdditional = asModels(currentAgy.additionalModels);
      const desiredAdditional = buildAntigravityBuiltinAdditionalModels(currentAgy.additionalModels);
      let nextAgy: RawProviderConfig | null = null;
      if (!currentAgy.models?.length && JSON.stringify(prevAdditional) !== JSON.stringify(desiredAdditional)) {
        nextAgy = { ...(nextAgy ?? currentAgy), additionalModels: desiredAdditional };
      }
      if (
        Array.isArray(currentAgy.command) &&
        currentAgy.command.length > 0 &&
        !currentAgy.command.includes("acp")
      ) {
        if (isWrapperCommand(currentAgy.command)) {
          const hasAgentArg = currentAgy.command.some((part) => part.startsWith("--paseo-agent="));
          nextAgy = {
            ...(nextAgy ?? currentAgy),
            command: [
              ...currentAgy.command,
              ...(hasAgentArg ? [] : ["--paseo-agent=antigravity"]),
              "acp",
              "--disable-telemetry",
            ],
          };
        } else {
          nextAgy = {
            ...(nextAgy ?? currentAgy),
            command: normalizeAntigravityDirectCommand(currentAgy.command),
          };
        }
      }
      if (nextAgy) {
        patchProviders.antigravity = nextAgy;
        if (currentAgy.enabled ?? true) toRefresh.push("antigravity");
      }
    }
  }
  if (Object.keys(patchProviders).length > 0) {
    const patched = await client.config.patch({ providers: patchProviders });
    config = patched.config;
    if (toRefresh.length > 0) {
      await client.providers.refresh({ providers: [...new Set(toRefresh)] });
      snapshot = await readRemoteSnapshot(client);
    }
  }
  return { config, snapshot };
}

export async function listAccountsViaPaseoClient(
  serverId: string,
  options?: { repair?: boolean; ensureRuntime?: () => Promise<void> },
): Promise<ListAccountsOutput> {
  const state = await withFreshPaseoClient(serverId, readRemoteAccounts, {
    delaysMs: [600, 1_200],
    retryLiveness: true,
  });
  const { inferredHome } = state;
  let { config, snapshot } = state;
  if (options?.repair) {
    try {
      ({ config, snapshot } = await repairRemoteAccounts(serverId, state, options.ensureRuntime));
    } catch {
      // A remote tool's stderr may include credentials or a serialized provider configuration.
      throw new Error(
        "Could not repair the remote account setup. Check permissions and the plugin runtime on that host.",
      );
    }
  }
  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const snapshotEntries = extractProviderSnapshotEntries(snapshot);
  const snapshotMap = new Map(snapshotEntries.map((entry) => [entry.provider, entry] as const));
  const managedIds = modelProviderIds(rawProviders, snapshotEntries);

  const defaultBuiltinLabels: Record<string, string> = {
    codex: "Codex (built-in)",
    claude: "Claude (built-in)",
    antigravity: "Antigravity (built-in)",
  };

  const accounts: ManagedAccount[] = managedIds.map((id) => {
    const cfg = rawProviders[id] ?? {};
    const entry = snapshotMap.get(id);
    const env = asStringRecord(cfg.env);
    const meta = classifyProviderMeta(id, cfg);
    const { kind, antigravityMode, domesticPreset, codebuddyRegion } = meta;
    const acpEnv = domesticPreset ? resolveAcpEnvironment(domesticPreset, cfg.command, env) : null;
    const enabled = cfg.enabled ?? entry?.enabled ?? true;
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
    const restoredCmd = resolveRestoredCommand(cfg);
    const copiedMiniMaxLogin =
      domesticPreset === "minimax-code" && usesCopiedMiniMaxLogin(restoredCmd);
    const commandPreview = copiedMiniMaxLogin
      ? "mcode acp"
      : restoredCmd && restoredCmd.length > 0
        ? formatCommandString(
            domesticPreset ? normalizePortableAcpCommand(restoredCmd, domesticPreset) : restoredCmd,
          )
        : null;

    let providerStatus: ProviderHealth = "unavailable";
    if (!enabled) providerStatus = "disabled";
    else if (
      entry?.status === "ready" ||
      entry?.status === "loading" ||
      entry?.status === "error" ||
      entry?.status === "unavailable"
    ) {
      providerStatus = entry.status;
    }

    let authState: AuthState = "unknown";
    let authSummary = "";
    let isolatedDir: string | null = null;
    let baseUrl: string | null = null;
    let rawKey: string | undefined;
    let oauthTokenConfigured = false;
    const syncedEmail = env[ACCOUNT_EMAIL_ENV]?.trim() || null;
    const syncedPlan = env[ACCOUNT_PLAN_ENV]?.trim() || null;
    const storedPlanExpiresAt = tryNormalizePlanExpiresAt(env[ACCOUNT_PLAN_EXPIRES_AT_ENV]);

    const codexSource =
      id === "codex" || kind === "codex-official" ? readCodexSourceBinding(env) : null;
    const proxySource = readProxySourceBinding(env);

    if (kind === "codex-official") {
      if (codexSource) {
        ({ authState, authSummary } = codexSourceAuth(codexSource, providerStatus, syncedEmail));
      } else {
        isolatedDir = env.CODEX_HOME ?? (inferredHome ? joinRemoteHome(inferredHome, ".codex") : null);
        authState = providerStatus === "ready" ? "logged_in" : "unknown";
        authSummary =
          providerStatus === "ready"
            ? syncedEmail
              ? `${syncedEmail}${syncedPlan ? ` · ${syncedPlan}` : ""}`
              : "Ready. Switch to this host for sign-in details."
            : "Select this host to view sign-in status and account email.";
      }
    } else if (kind === "claude-official") {
      isolatedDir =
        env.CLAUDE_CONFIG_DIR ?? (inferredHome ? joinRemoteHome(inferredHome, ".claude") : null);
      if (env.CLAUDE_CODE_OAUTH_TOKEN) {
        oauthTokenConfigured = true;
        rawKey = env.CLAUDE_CODE_OAUTH_TOKEN;
        authState = "logged_in";
        authSummary = syncedEmail
          ? `${syncedEmail} · Official subscription token configured (CLAUDE_CODE_OAUTH_TOKEN)`
          : "Official subscription token configured (CLAUDE_CODE_OAUTH_TOKEN)";
      } else {
        rawKey = env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN;
        authState = rawKey ? "api_key" : providerStatus === "ready" ? "logged_in" : "unknown";
        authSummary = rawKey
          ? "Official API key configured"
          : proxySource
            ? syncedEmail
              ? `${syncedEmail} · SSH route via ${proxySource.hostLabel} is configured`
              : `SSH route via ${proxySource.hostLabel} is configured`
            : syncedEmail && providerStatus === "ready"
              ? `${syncedEmail}${syncedPlan ? ` · ${syncedPlan}` : ""}`
              : isBuiltin
                ? "Built-in Claude. Switch to this host to sign in or configure a relay."
                : "Isolated directory configured";
      }
    } else if (kind === "claude-relay") {
      baseUrl = env.ANTHROPIC_BASE_URL ?? null;
      rawKey = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY;
      authState = rawKey ? "api_key" : "logged_out";
      authSummary = baseUrl
        ? `${extractHostLabel(baseUrl)}${rawKey ? " · API key configured" : " · API key required"}`
        : "Base URL required";
    } else if (kind === "codex-relay") {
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
        rawKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
        authState = rawKey ? "api_key" : "logged_out";
        authSummary = rawKey
          ? isBuiltin
            ? "Built-in Antigravity · Gemini API key"
            : "Antigravity ACP · Isolated Gemini API key account"
          : "GEMINI_API_KEY required";
      } else {
        if (!isBuiltin) {
          isolatedDir = env.ANTIGRAVITY_HOME?.trim() || `~/.${id}`;
        }
        if (providerStatus === "ready") authState = "logged_in";
        else if (!isBuiltin && entry) authState = "logged_out";
        authSummary = proxySource
          ? syncedEmail
            ? `${syncedEmail} · SSH route via ${proxySource.hostLabel}${providerStatus === "ready" ? " · Ready" : " (no VPN required)"}`
            : `SSH route via ${proxySource.hostLabel}${providerStatus === "ready" ? " · Ready" : " (no VPN required)"}`
          : providerStatus === "ready"
            ? syncedEmail
              ? `${syncedEmail} · ${isBuiltin ? "Google OAuth" : "Isolated Google OAuth"}`
              : isBuiltin
                ? "Official Google CLI ready"
                : "Isolated official Google CLI ready"
            : entry?.error ||
              (isBuiltin
                ? "Official Google CLI (single account in system credential store)"
                : !entry
                  ? "Select this host to view sign-in status and account email."
                  : "Signed out. Sign in with Google to authorize this isolated account.");
      }
    } else if (kind === "domestic-acp" && domesticPreset) {
      const presetMeta = DOMESTIC_ACP_PRESETS[domesticPreset];
      isolatedDir = acpEnv?.isolatedDirEnv ? env[acpEnv.isolatedDirEnv] ?? null : null;
      if (acpEnv?.tokenEnv) rawKey = env[acpEnv.tokenEnv];
      if (presetMeta.hostEnv) baseUrl = env[presetMeta.hostEnv] ?? null;
      authState = rawKey ? "api_key" : domesticPreset !== "custom-acp" && providerStatus === "ready" ? "logged_in" : "unknown";
      authSummary = rawKey
        ? `${presetMeta.title} · Account credential configured`
        : domesticPreset === "custom-acp" && providerStatus === "ready"
          ? "ACP connected. CLI sign-in is unverified."
        : providerStatus === "ready"
          ? syncedEmail
            ? `${syncedEmail} · ${presetMeta.title} · ACP ready`
            : `${presetMeta.title} · ACP ready`
          : entry?.error || `${presetMeta.title} · Switch to this host to sign in locally`;
    } else {
      authState = providerStatus === "ready" ? "logged_in" : "unknown";
      authSummary =
        providerStatus === "ready"
          ? "Ready"
          : entry?.error || (enabled ? "Configuration or sign-in required" : "Disabled");
    }

    if (domesticPreset === "workbuddy" && usesCopiedLogin(cfg.command, "workbuddy")) {
      const deadline = workBuddyDeadline(env.PASEO_ACCOUNT_LOGIN);
      if (deadline && deadline <= Date.now()) {
        authState = "logged_out";
        if (enabled) providerStatus = "error";
        authSummary = workBuddyExpired;
      }
    }

    const configuredModels = asModels(cfg.models);
    const models = mergeCatalog(
      configuredModels.length ? configuredModels : asModels(entry?.models),
      asModels(cfg.additionalModels),
    );

    let providerErrorOverride: string | null = null;
    if (
      kind === "domestic-acp" &&
      isQoderPreset(domesticPreset) &&
      enabled &&
      providerStatus === "ready" &&
      models.length === 0 &&
      configuredModels.length === 0
    ) {
      const presetMeta = DOMESTIC_ACP_PRESETS[domesticPreset];
      const tokenEnvKey = presetMeta.tokenEnv ?? "QODER_PERSONAL_ACCESS_TOKEN";
      providerStatus = "error";
      providerErrorOverride = `The ${presetMeta.badge} account returned 0 available models. Switch to that host and sign in with a working account, or configure ${tokenEnvKey} in Edit.`;
      authState = rawKey ? "api_key" : "logged_in";
      authSummary = `${presetMeta.title} · No available models (0)`;
    }

    const isRelayAccount = isRelayAccountKind({ kind, antigravityMode });
    const rawRelayCheckinToken = isRelayAccount
      ? env[RELAY_CHECKIN_TOKEN_ENV]?.trim() || undefined
      : undefined;
    const relayCheckinUser = isRelayAccount
      ? env[RELAY_CHECKIN_USER_ENV]?.trim() || null
      : null;
    const relayCheckinPath = isRelayAccount
      ? env[RELAY_CHECKIN_PATH_ENV]?.trim() || null
      : null;

    const canLogin =
      (kind === "codex-official" && !codexSource) ||
      kind === "claude-official" ||
      (kind === "antigravity" && antigravityMode === "google-oauth") ||
      (kind === "domestic-acp" &&
        (domesticPreset === "trae" ||
          isQoderPreset(domesticPreset) ||
          domesticPreset === "kimi" ||
          domesticPreset === "minimax-code"));
    const supportsDeviceLogin = kind === "codex-official" && !codexSource;
    const canLogout =
      (kind === "codex-official" && !codexSource) ||
      kind === "claude-official" ||
      (kind === "antigravity" && antigravityMode === "google-oauth") ||
      (kind === "domestic-acp" &&
        (domesticPreset === "trae" ||
          isQoderPreset(domesticPreset) ||
          domesticPreset === "minimax-code"));

    return {
      id,
      label: cfg.label || defaultBuiltinLabels[id] || entry?.label || id,
      description: cfg.description || entry?.description || "",
      kind,
      codexSource,
      proxySource,
      builtinRelaySource: isBuiltin && (kind === "codex-relay" || kind === "claude-relay") ? "env" : null,
      oauthTokenConfigured,
      antigravityMode,
      domesticPreset,
      ...(domesticPreset === "custom-acp" && { customTokenEnv: acpEnv?.tokenEnv, customDirEnv: acpEnv?.isolatedDirEnv }),
      codebuddyRegion,
      commandPreview,
      terminalLoginCommand:
        domesticPreset === "minimax-code"
          ? miniMaxLoginCommand(
              restoredCmd?.at(-1) === "acp" ? restoredCmd.slice(0, -1) : ["mcode"],
              env.MINIMAX_DATA_DIR || null,
              isWindowsPath(config.plugins?.["provider-accounts"]?.path ?? "") ||
                isWindowsPath(inferredHome ?? ""),
            )
          : null,

      extendsProvider: typeof cfg.extends === "string" ? cfg.extends : null,
      enabled,
      isBuiltin,
      canDelete,
      canLogin,
      supportsDeviceLogin,
      canLogout,
      authState,
      authSummary,
      accountEmail: syncedEmail,
      planType: syncedPlan,
      planExpiresAt: storedPlanExpiresAt,
      planExpiresAtSource: storedPlanExpiresAt ? "manual" : null,
      isolatedDir,
      baseUrl,
      hasApiKey: Boolean(rawKey && rawKey.trim()),
      hasPortableLogin: domesticPreset !== "minimax-code" && Boolean(env.PASEO_ACCOUNT_LOGIN),
      maskedApiKey: maskSecret(rawKey),
      hasRelayCheckinConfig: Boolean(rawRelayCheckinToken),
      maskedRelayCheckinToken: maskSecret(rawRelayCheckinToken),
      relayCheckinUser,
      relayCheckinPath,
      proxyUrl,
      noProxy,
      disableWebSearch,
      models,
      hasConfiguredModels: configuredModels.length > 0,
      providerStatus,
      providerError: providerErrorOverride ?? entry?.error ?? null,
    };
  });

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

  const allExisting = new Set<string
>([...Object.keys(rawProviders), ...RESERVED_BUILTIN_IDS]);
  return {
    hostHome: inferredHome,
    ...(snapshot ? {} : { remoteCapability: "config-only" }),
    platform: inferredHome.includes("\\") ? "win32" : "remote",
    detectedProxy,
    suggestedNextCodexId: suggestNextId(allExisting, "codex-official"),
    suggestedNextClaudeId: suggestNextId(allExisting, "claude-official"),
    suggestedNextAntigravityId: suggestNextId(allExisting, "antigravity-account"),
    accounts,
  };
}

// Single-line, double-quote-free ESM one-shot hydrator that writes Qoder / Qoder CN
// `.auth/machine_id` and `.auth/user` atomically on any remote host (POSIX or Windows),
// even when `provider-accounts` is not installed on that target.
export const QODER_AUTH_HYDRATE_SCRIPT =
  "import { randomBytes } from 'node:crypto'; import { mkdir, rename, rm, writeFile } from 'node:fs/promises'; import { homedir } from 'node:os'; import { join } from 'node:path'; const u = (process.env.PASEO_QODER_SYNC_USER || '').trim(); const m = (process.env.PASEO_QODER_SYNC_MACHINE_ID || '').trim(); if (!u || !m) process.exit(1); const dirEnv = process.env.PASEO_QODER_SYNC_DIR_ENV || ''; const rawDir = ((dirEnv && process.env[dirEnv]) || '').trim(); const home = homedir(); const baseDir = !rawDir ? join(home, process.env.PASEO_QODER_SYNC_DIR_NAME || '.qoder') : rawDir === '~' ? home : (rawDir.startsWith('~/') || rawDir.startsWith('~\\\\')) ? join(home, rawDir.slice(2)) : rawDir; const authDir = join(baseDir, '.auth'); await mkdir(authDir, { recursive: true, mode: 0o700 }); const writeAtomic = async (name, val) => { const dest = join(authDir, name); const tmp = dest + '.' + randomBytes(6).toString('hex') + '.tmp'; try { await writeFile(tmp, val, { encoding: 'utf8', mode: 0o600, flag: 'wx' }); await rename(tmp, dest); } finally { await rm(tmp, { force: true }).catch(() => undefined); } }; await writeAtomic('machine_id', m); await writeAtomic('user', u); await rm(join(authDir, 'user.json'), { force: true }); const nonce = process.env.PASEO_QODER_SYNC_NONCE || ''; if (nonce) console.error('PASEO_QODER_SYNC_OK:' + nonce);";

// Single-line, double-quote-free ESM one-shot hydrator that writes WorkBuddy
// `paseo-auth-snapshot.json` atomically on any remote host (POSIX or Windows),
// even when `provider-accounts` is not installed on that target.
export const WORKBUDDY_AUTH_HYDRATE_SCRIPT =
  "import { randomBytes } from 'node:crypto'; import { mkdir, rename, rm, writeFile } from 'node:fs/promises'; import { homedir } from 'node:os'; import { join } from 'node:path'; const b64 = (process.env.PASEO_WORKBUDDY_SYNC_PAYLOAD_B64 || '').trim(); if (!b64) process.exit(1); const payload = Buffer.from(b64, 'base64').toString('utf8'); const parsed = JSON.parse(payload); if (!parsed || typeof parsed !== 'object' || (!parsed.session && !parsed.authToken)) process.exit(1); const rawDir = (process.env.CODEBUDDY_CONFIG_DIR || '').trim(); const home = homedir(); const baseDir = !rawDir ? join(home, '.workbuddy') : rawDir === '~' ? home : (rawDir.startsWith('~/') || rawDir.startsWith('~\\\\')) ? join(home, rawDir.slice(2)) : rawDir; await mkdir(baseDir, { recursive: true, mode: 0o700 }); const dest = join(baseDir, 'paseo-auth-snapshot.json'); const tmp = dest + '.' + randomBytes(6).toString('hex') + '.tmp'; try { await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' }); await rename(tmp, dest); } finally { await rm(tmp, { force: true }).catch(() => undefined); } const nonce = process.env.PASEO_WORKBUDDY_SYNC_NONCE || ''; if (nonce) console.error('PASEO_WORKBUDDY_SYNC_OK:' + nonce);";

export const MINIMAX_AUTH_HYDRATE_SCRIPT =
  "import { createHash, randomBytes } from 'node:crypto'; import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { join, resolve } from 'node:path'; const b64 = (process.env.PASEO_MINIMAX_SYNC_PAYLOAD_B64 || '').trim(); if (!b64) process.exit(1); const parsed = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')); const region = parsed && (parsed.region === 'cn' || parsed.region === 'en') ? parsed.region : null; const r = parsed && parsed.record; if (!region || !r || typeof r !== 'object' || Array.isArray(r) || !Number.isInteger(r.schemaVersion) || r.schemaVersion < 1 || typeof r.accessToken !== 'string' || !r.accessToken || typeof r.refreshToken !== 'string' || !r.refreshToken || r.tokenType !== 'Bearer' || r.clientId !== 'mcode-public' || !Array.isArray(r.scopes) || r.audience !== 'agent-backend' || typeof r.expiresAtMs !== 'number' || !Number.isFinite(r.expiresAtMs) || !Number.isSafeInteger(r.generation) || r.generation < 0) process.exit(1); const rawDir = (process.env.MINIMAX_DATA_DIR || '').trim(); const home = homedir(); const dataDir = resolve(!rawDir ? join(home, '.minimax') : rawDir === '~' ? home : (rawDir.startsWith('~/') || rawDir.startsWith('~\\\\')) ? join(home, rawDir.slice(2)) : rawDir); const authHome = join(dataDir, 'auth'); const prodDir = join(authHome, 'prod'); const regDir = join(prodDir, region); const nsDir = join(regDir, 'mcode-public'); const prefDir = join(dataDir, 'preferences'); const isWin = process.platform === 'win32'; mkdirSync(dataDir, { recursive: true, mode: 0o700 }); for (const d of [authHome, prodDir, regDir, nsDir, prefDir]) { mkdirSync(d, { recursive: true, mode: 0o700 }); if (!isWin) chmodSync(d, 0o700); } const nul = String.fromCharCode(0); const acct = createHash('sha256').update(authHome + nul + 'mcode-public').digest('base64url'); const key = 'com.minimax.mcode.oauth.prod.' + region + nul + acct; const wr = (dst, txt) => { const tmp = dst + '.' + randomBytes(6).toString('hex') + '.tmp'; try { writeFileSync(tmp, txt, { encoding: 'utf8', mode: 0o600, flag: 'wx' }); if (!isWin) chmodSync(tmp, 0o600); renameSync(tmp, dst); } finally { rmSync(tmp, { force: true }); } }; wr(join(nsDir, 'auth.json'), JSON.stringify({ schemaVersion: 1, records: { [key]: r } }, null, 2) + '\\n'); wr(join(nsDir, 'auth-state.json'), JSON.stringify({ schemaVersion: 2, status: 'authenticated', storeKind: 'file', clientId: r.clientId, scopes: r.scopes, audience: r.audience, buildEnv: 'prod', region, generation: r.generation, expiresAtMs: r.expiresAtMs }, null, 2) + '\\n'); const otherDir = join(prodDir, region === 'cn' ? 'en' : 'cn', 'mcode-public'); for (const f of ['auth.json', 'auth-state.json']) rmSync(join(otherDir, f), { force: true }); const prefPath = join(prefDir, 'mcode-region.json'); let prev = {}; try { const p = JSON.parse(readFileSync(prefPath, 'utf8')); if (p && p.version === 1 && p.regions && typeof p.regions === 'object') { for (const [k, v] of Object.entries(p.regions)) { if ((k === 'dev' || k === 'test' || k === 'staging' || k === 'prod') && (v === 'cn' || v === 'en')) prev[k] = v; } } } catch {} wr(prefPath, JSON.stringify({ version: 1, regions: { ...prev, prod: region }, updatedAtMs: Date.now() }, null, 2) + '\\n'); console.error('PASEO_MINIMAX_SYNC_OK:' + (process.env.PASEO_MINIMAX_SYNC_NONCE || '')); process.exit(1);";

const MAX_MINIMAX_RECORD_BYTES = 32_768;

const MAX_QODER_USER_BYTES = 32_768;
const MAX_QODER_MACHINE_ID_BYTES = 256;
const MAX_WORKBUDDY_SESSION_BYTES = 65_536;
const MAX_WORKBUDDY_TOKEN_BYTES = 16_384;

function randomNonce(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.replace(/[^a-z0-9]/gi, "");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function tryHydrateRemoteQoderViaTerminal(
  client: HostPaseoClient,
  opts: {
    preset: QoderPreset;
    configDir?: string;
    user: string;
    machineId: string;
  },
): Promise<boolean> {
  if (!client.terminals?.create) return false;
  const workspaceId = await pickRemoteWorkspaceId(client);
  if (!workspaceId) return false;

  const isCn = opts.preset === "qoder-cn";
  const defaultDirName = isCn ? ".qoder-cn" : ".qoder";
  const nonce = randomNonce();
  const readyMarker = `QH_R_${nonce}`;
  const okMarker = `QH_O_${nonce}`;
  const errBegin = `QH_E_${nonce}`;
  const errEnd = `QH_EE_${nonce}`;

  const cmd =
    `node -e "const fs=require('fs'),os=require('os'),p=require('path'),c=require('crypto'),n='${nonce}',s='ST_'+n,e='END_'+n;` +
    `let b='';console.log('QH_'+'R_'+n);` +
    `process.stdin.on('data',d=>{b+=d;const i=b.indexOf(e);if(i<0)return;const j=b.indexOf(s);if(j<0)return;` +
    `try{const x=JSON.parse(Buffer.from(b.slice(j+s.length,i).replace(/[^A-Za-z0-9+/=]/g,''),'base64').toString('utf8')),` +
    `h=os.homedir(),r=(x.d||'').trim(),bd=r?(r==='~'?h:r.startsWith('~/')||r.startsWith('~'+p.sep)?p.join(h,r.slice(2)):r):p.join(h,x.f),ad=p.join(bd,'.auth');` +
    `fs.mkdirSync(ad,{recursive:true,mode:0o700});` +
    `for(const[k,v]of[['machine_id',x.m],['user',x.u]]){const dst=p.join(ad,k),t=dst+'.'+c.randomBytes(6).toString('hex')+'.tmp';try{fs.writeFileSync(t,v,{encoding:'utf8',mode:0o600,flag:'wx'});fs.renameSync(t,dst)}finally{fs.rmSync(t,{force:true})}}` +
    `fs.rmSync(p.join(ad,'user.json'),{force:true});console.log('QH_'+'O_'+n)}` +
    `catch(z){console.log('QH_'+'E_'+n);console.log(Buffer.from(String(z&&z.message||z),'utf8').toString('base64'));console.log('QH_'+'EE_'+n)}process.exit(0)})"`;

  const term = await client.terminals.create({
    workspaceId,
    name: `qoder-auth-sync-${isCn ? "cn" : "intl"}`,
  });
  try {
    term.write(`${cmd}\r`);
    const deadline = Date.now() + 12_000;
    let ready = false;
    while (Date.now() < deadline) {
      const cap = await term.capture({ start: 0, stripAnsi: true });
      const joined = (cap.lines ?? []).join("\n");
      if (joined.includes(readyMarker)) {
        ready = true;
        break;
      }
      await delay(150);
    }
    if (!ready) {
      throw new Error("Timed out waiting for Node hydrator in target terminal.");
    }

    const payloadB64 = utf8ToBase64(
      JSON.stringify({
        d: opts.configDir ?? "",
        f: defaultDirName,
        u: opts.user,
        m: opts.machineId,
      }),
    );
    term.write(`ST_${nonce}\r`);
    for (const chunk of chunkBase64Lines(payloadB64, 180)) {
      term.write(`${chunk}\r`);
    }
    term.write(`END_${nonce}\r`);

    while (Date.now() < deadline) {
      const cap = await term.capture({ start: 0, stripAnsi: true });
      const lines = cap.lines ?? [];
      const joined = lines.join("\n");
      if (joined.includes(okMarker)) {
        return true;
      }
      const errB64 = extractLastFramedBase64(lines, errBegin, errEnd);
      if (errB64 !== null) {
        throw new Error(base64ToUtf8(errB64) || "Failed to write Qoder credentials in target terminal.");
      }
      await delay(150);
    }
    throw new Error("Timed out writing Qoder credentials in target terminal.");
  } finally {
    await term.kill().catch(() => undefined);
  }
}

export const QODER_AUTH_EXPORT_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = os.homedir();
const r = String(payload.dir || '').trim();
const bd = r ? (r === '~' ? h : (r.startsWith('~/') || r.startsWith('~\\\\')) ? path.join(h, r.slice(2)) : r) : path.join(h, String(payload.def || '.qoder'));
const ad = path.join(bd, '.auth');
const machineId = fs.readFileSync(path.join(ad, 'machine_id'), 'utf8').trim();
const user = fs.readFileSync(path.join(ad, 'user'), 'utf8').trim();
return { machineId, user };
`;

export async function exportQoderAuthViaPaseoClient(
  serverId: string,
  id: string,
  fallbackPreset: QoderPreset,
): Promise<QoderExportedAuth> {
  const client: HostPaseoClient = getPaseoClient(serverId);
  const { config } = await client.config.get();
  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const cfg = rawProviders[id];
  const env = asStringRecord(cfg?.env);
  const detectedPreset = cfg ? classifyProviderMeta(id, cfg).domesticPreset : undefined;
  const preset: QoderPreset = isQoderPreset(detectedPreset) ? detectedPreset : fallbackPreset;
  const isCn = preset === "qoder-cn";
  const dirEnv = isCn ? "QODERCN_CONFIG_DIR" : "QODER_CONFIG_DIR";
  const tokenEnv = isCn ? "QODERCN_PERSONAL_ACCESS_TOKEN" : "QODER_PERSONAL_ACCESS_TOKEN";
  const defaultDirName = isCn ? ".qoder-cn" : ".qoder";

  const pat = env[tokenEnv]?.trim();
  if (pat) {
    return { kind: "pat", preset, tokenEnv, token: pat };
  }

  const validateExported = (parsed: { user?: unknown; machineId?: unknown }): QoderExportedAuth => {
    const user = typeof parsed.user === "string" ? parsed.user.trim() : "";
    const machineId = typeof parsed.machineId === "string" ? parsed.machineId.trim() : "";
    if (!user || !machineId || user.includes("\0") || machineId.includes("\0")) {
      throw new Error(
        "Qoder credentials on the source host are incomplete. Sign in again before deploying.",
      );
    }
    if (user.length > MAX_QODER_USER_BYTES || machineId.length > MAX_QODER_MACHINE_ID_BYTES) {
      throw new Error("Qoder credentials on the source host exceed the maximum size limit.");
    }
    return { kind: "browser-auth", preset, user, machineId };
  };

  const hasTerminals = typeof client.terminals?.create === "function";
  const workspaceId = hasTerminals ? await pickRemoteWorkspaceId(client) : null;
  if (!hasTerminals || !workspaceId) {
    const parsed = await runRemoteNodeJson<{ user?: unknown; machineId?: unknown }>(client, {
      name: `qoder-auth-export-${isCn ? "cn" : "intl"}`,
      script: QODER_AUTH_EXPORT_SCRIPT,
      payload: { dir: env[dirEnv]?.trim() || "", def: defaultDirName },
      timeoutMs: 12_000,
    });
    return validateExported(parsed);
  }

  const nonce = randomNonce();
  const okBegin = `__QEXP_OK_${nonce}__`;
  const okEnd = `__QEXP_OKE_${nonce}__`;
  const errBegin = `__QEXP_ERR_${nonce}__`;
  const errEnd = `__QEXP_ERRE_${nonce}__`;
  const payloadB64 = utf8ToBase64(
    JSON.stringify({ dir: env[dirEnv]?.trim() || "", def: defaultDirName }),
  );
  const cmd =
    `node -e "const fs=require('fs'),os=require('os'),p=require('path'),n='${nonce}';` +
    `const emit=(t,s)=>{console.log('__QEXP_'+t+'_'+n+'__');for(let i=0;i<s.length;i+=120)console.log(s.slice(i,i+120));console.log('__QEXP_'+t+'E_'+n+'__')};` +
    `try{const x=JSON.parse(Buffer.from('${payloadB64}','base64').toString('utf8'));` +
    `const h=os.homedir(),r=(x.dir||'').trim(),bd=r?(r==='~'?h:r.startsWith('~/')||r.startsWith('~'+p.sep)?p.join(h,r.slice(2)):r):p.join(h,x.def),ad=p.join(bd,'.auth');` +
    `const machineId=fs.readFileSync(p.join(ad,'machine_id'),'utf8').trim(),user=fs.readFileSync(p.join(ad,'user'),'utf8').trim();` +
    `emit('OK',Buffer.from(JSON.stringify({machineId,user}),'utf8').toString('base64'))}` +
    `catch(e){emit('ERR',Buffer.from(String(e&&e.message||e),'utf8').toString('base64'))}"`;

  const term = await client.terminals.create({
    workspaceId,
    name: `qoder-auth-export-${isCn ? "cn" : "intl"}`,
  });
  try {
    term.write(`${cmd}\r`);
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const cap = await term.capture({ start: 0, stripAnsi: true });
      const lines = cap.lines ?? [];
      const parsed = extractLastFramedJson<{ user?: unknown; machineId?: unknown }>(
        lines,
        okBegin,
        okEnd,
      );
      if (parsed) {
        return validateExported(parsed);
      }
      const errB64 = extractLastFramedBase64(lines, errBegin, errEnd);
      if (errB64 !== null) {
        const errMsg = base64ToUtf8(errB64).trim();
        throw new Error(
          `Source host is not signed in to ${DOMESTIC_ACP_PRESETS[preset].defaultLabel}${errMsg ? `: ${errMsg}` : "."}`,
        );
      }
      await delay(150);
    }
    throw new Error(
      `Timed out reading ${DOMESTIC_ACP_PRESETS[preset].defaultLabel} sign-in credentials from the source host.`,
    );
  } finally {
    await term.kill().catch(() => undefined);
  }
}

async function hydrateRemoteQoderBrowserAuth(
  client: HostPaseoClient,
  opts: {
    preset: "qoder" | "qoder-cn";
    configDir?: string;
    isWindowsTarget: boolean;
    user: string;
    machineId: string;
  },
): Promise<void> {
  const isCn = opts.preset === "qoder-cn";
  const dirEnv = isCn ? "QODERCN_CONFIG_DIR" : "QODER_CONFIG_DIR";
  const defaultDirName = isCn ? ".qoder-cn" : ".qoder";
  const nodeBin = opts.isWindowsTarget ? "node.exe" : "node";
  const nonce = randomNonce();
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const syncId = `qoder-auth-sync-${isCn ? "cn" : "intl"}-${suffix}`;

  await client.config.patch({
    providers: {
      [syncId]: {
        extends: "acp",
        label: "Qoder Auth Sync",
        enabled: true,
        command: [nodeBin, "--input-type=module", "-e", QODER_AUTH_HYDRATE_SCRIPT],
        env: {
          ...(opts.configDir ? { [dirEnv]: opts.configDir } : {}),
          PASEO_QODER_SYNC_DIR_ENV: dirEnv,
          PASEO_QODER_SYNC_DIR_NAME: defaultDirName,
          PASEO_QODER_SYNC_USER: opts.user,
          PASEO_QODER_SYNC_MACHINE_ID: opts.machineId,
          PASEO_QODER_SYNC_NONCE: nonce,
        },
      },
    },
  });
  let acpHydrationFailure: string | null = null;
  try {
    try {
      await client.providers.refresh({ providers: [syncId] });
    } catch (err) {
      acpHydrationFailure = err instanceof Error ? err.message : String(err);
    }
    const snap = await Promise.resolve()
      .then(() => client.providers.snapshot())
      .catch(() => null);
    const syncEntry = extractProviderSnapshotEntries(snap).find(
      (entry) => entry.provider === syncId,
    );
    if (syncEntry) {
      const errText = syncEntry.error ?? "";
      const confirmedOk =
        errText.includes(`PASEO_QODER_SYNC_OK:${nonce}`) ||
        (syncEntry.status === "error" && /\bexit code 0\b/i.test(errText));
      if (confirmedOk) {
        acpHydrationFailure = null;
      } else {
        acpHydrationFailure =
          errText || `Temporary Qoder auth sync provider reported status "${syncEntry.status}".`;
      }
    } else if (acpHydrationFailure && /\bexit code 0\b/i.test(acpHydrationFailure)) {
      acpHydrationFailure = null;
    }
  } finally {
    try {
      await client.config.patch({ removeProviders: [syncId] });
    } catch {
      // Best-effort cleanup of temporary sync provider.
    }
  }

  if (acpHydrationFailure) {
    const terminalHydrated = await tryHydrateRemoteQoderViaTerminal(client, opts).catch(
      (termErr) => {
        const termMsg = termErr instanceof Error ? termErr.message : String(termErr);
        throw new Error(
          `Failed to sync Qoder sign-in to target host (${acpHydrationFailure}; terminal fallback: ${termMsg}).`,
        );
      },
    );
    if (!terminalHydrated) {
      throw new Error(`Failed to sync Qoder sign-in to target host: ${acpHydrationFailure}`);
    }
  }
}

function buildWorkBuddySnapshotPayload(auth: WorkBuddySyncedAuth): string {
  if (auth.kind === "session") {
    return JSON.stringify({ session: JSON.parse(auth.sessionJson) });
  }
  return JSON.stringify({ authToken: auth.token });
}

async function tryHydrateRemoteWorkBuddyViaTerminal(
  client: HostPaseoClient,
  opts: {
    configDir?: string;
    auth: WorkBuddySyncedAuth;
  },
): Promise<boolean> {
  if (!client.terminals?.create) return false;
  const workspaceId = await pickRemoteWorkspaceId(client);
  if (!workspaceId) return false;

  const nonce = randomNonce();
  const readyMarker = `WH_R_${nonce}`;
  const okMarker = `WH_O_${nonce}`;
  const errBegin = `WH_E_${nonce}`;
  const errEnd = `WH_EE_${nonce}`;

  const cmd =
    `node -e "const fs=require('fs'),os=require('os'),p=require('path'),c=require('crypto'),n='${nonce}',s='ST_'+n,e='END_'+n;` +
    `let b='';console.log('WH_'+'R_'+n);` +
    `process.stdin.on('data',d=>{b+=d;const i=b.indexOf(e);if(i<0)return;const j=b.indexOf(s);if(j<0)return;` +
    `try{const x=JSON.parse(Buffer.from(b.slice(j+s.length,i).replace(/[^A-Za-z0-9+/=]/g,''),'base64').toString('utf8')),` +
    `h=os.homedir(),r=(x.d||'').trim(),bd=r?(r==='~'?h:r.startsWith('~/')||r.startsWith('~'+p.sep)?p.join(h,r.slice(2)):r):p.join(h,'.workbuddy');` +
    `fs.mkdirSync(bd,{recursive:true,mode:0o700});` +
    `const dst=p.join(bd,'paseo-auth-snapshot.json'),t=dst+'.'+c.randomBytes(6).toString('hex')+'.tmp';` +
    `try{fs.writeFileSync(t,x.p,{encoding:'utf8',mode:0o600,flag:'wx'});fs.renameSync(t,dst)}finally{fs.rmSync(t,{force:true})}` +
    `console.log('WH_'+'O_'+n)}` +
    `catch(z){console.log('WH_'+'E_'+n);console.log(Buffer.from(String(z&&z.message||z),'utf8').toString('base64'));console.log('WH_'+'EE_'+n)}process.exit(0)})"`;

  const term = await client.terminals.create({
    workspaceId,
    name: "workbuddy-auth-sync",
  });
  try {
    term.write(`${cmd}\r`);
    const deadline = Date.now() + 15_000;
    let ready = false;
    while (Date.now() < deadline) {
      const cap = await term.capture({ start: 0, stripAnsi: true });
      const joined = (cap.lines ?? []).join("\n");
      if (joined.includes(readyMarker)) {
        ready = true;
        break;
      }
      await delay(150);
    }
    if (!ready) {
      throw new Error("Timed out waiting for Node hydrator in target terminal.");
    }

    const payloadB64 = utf8ToBase64(
      JSON.stringify({
        d: opts.configDir ?? "",
        p: buildWorkBuddySnapshotPayload(opts.auth),
      }),
    );
    term.write(`ST_${nonce}\r`);
    for (const chunk of chunkBase64Lines(payloadB64, 180)) {
      term.write(`${chunk}\r`);
    }
    term.write(`END_${nonce}\r`);

    while (Date.now() < deadline) {
      const cap = await term.capture({ start: 0, stripAnsi: true });
      const lines = cap.lines ?? [];
      const joined = lines.join("\n");
      if (joined.includes(okMarker)) {
        return true;
      }
      const errB64 = extractLastFramedBase64(lines, errBegin, errEnd);
      if (errB64 !== null) {
        throw new Error(base64ToUtf8(errB64) || "Failed to write WorkBuddy credentials in target terminal.");
      }
      await delay(150);
    }
    throw new Error("Timed out writing WorkBuddy credentials in target terminal.");
  } finally {
    await term.kill().catch(() => undefined);
  }
}

export async function exportWorkBuddyAuthViaPaseoClient(
  serverId: string,
  id: string,
): Promise<WorkBuddyExportedAuth> {
  const client: HostPaseoClient = getPaseoClient(serverId);
  const { config } = await client.config.get();
  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const cfg = rawProviders[id];
  const env = asStringRecord(cfg?.env);

  const apiKey = env.CODEBUDDY_API_KEY?.trim();
  if (apiKey) {
    return { kind: "api-key", tokenEnv: "CODEBUDDY_API_KEY", token: apiKey };
  }
  const authToken = env.CODEBUDDY_AUTH_TOKEN?.trim();
  if (authToken) {
    return { kind: "auth-token", token: authToken };
  }

  const preset = classifyProviderMeta(id, cfg ?? {}).domesticPreset;
  const result = await runRemoteNodeJson<WorkBuddyExportedAuth>(client, {
    name: "workbuddy-auth-export",
    payload: {
      dir: env.CODEBUDDY_CONFIG_DIR?.trim(),
      snapshot: env.CODEBUDDY_AUTH_SNAPSHOT_PATH?.trim(),
      defaultDir: preset === "codebuddy" ? ".codebuddy" : ".workbuddy",
    },
    script: String.raw`
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const home = os.homedir();
const expand = (v) => v === '~' ? home : /^~[\\/]/.test(v || '') ? path.join(home, v.slice(2)) : v;
const configDir = expand(payload.dir) || path.join(home, payload.defaultDir);
const load = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};
const valid = (session) => typeof session?.auth?.accessToken === 'string' &&
  session.auth.accessToken.trim() && session.account && typeof session.account === 'object';
for (const file of [expand(payload.snapshot), path.join(configDir, 'paseo-auth-snapshot.json')].filter(Boolean)) {
  const doc = load(file);
  if (valid(doc?.session)) return { kind: 'session', sessionJson: JSON.stringify(doc.session) };
  if (typeof doc?.authToken === 'string' && doc.authToken.trim()) {
    return { kind: 'auth-token', token: doc.authToken.trim() };
  }
}
const base = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
  : process.platform === 'win32' ? process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
  : path.join(home, '.local', 'share');
const authDir = path.join(base, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
let encrypted = false;
for (const name of ['Tencent-Cloud.coding-copilot.info', 'workbuddy-desktop.info']) {
  const session = load(path.join(authDir, name));
  if (valid(session)) return { kind: 'session', sessionJson: JSON.stringify(session) };
  encrypted ||= Boolean(session?.auth?.accessToken?.$wbEncrypted);
}
throw new Error(encrypted
  ? 'WorkBuddy Desktop session is encrypted. Sign in with the standalone CLI or enter a CODEBUDDY_API_KEY.'
  : 'No portable WorkBuddy or CodeBuddy login was found.');
`,
  });
  if (result.kind === "session" && result.sessionJson.length <= MAX_WORKBUDDY_SESSION_BYTES) return result;
  if (result.kind === "auth-token" && result.token.length <= MAX_WORKBUDDY_TOKEN_BYTES) return result;
  throw new Error("WorkBuddy or CodeBuddy credentials from the source host are invalid.");
}

async function hydrateRemoteWorkBuddyAuth(
  client: HostPaseoClient,
  opts: {
    configDir?: string;
    isWindowsTarget: boolean;
    auth: WorkBuddySyncedAuth;
  },
): Promise<void> {
  const nodeBin = opts.isWindowsTarget ? "node.exe" : "node";
  const nonce = randomNonce();
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const syncId = `workbuddy-auth-sync-${suffix}`;
  const payloadB64 = utf8ToBase64(buildWorkBuddySnapshotPayload(opts.auth));

  await client.config.patch({
    providers: {
      [syncId]: {
        extends: "acp",
        label: "WorkBuddy Auth Sync",
        enabled: true,
        command: [nodeBin, "--input-type=module", "-e", WORKBUDDY_AUTH_HYDRATE_SCRIPT],
        env: {
          ...(opts.configDir ? { CODEBUDDY_CONFIG_DIR: opts.configDir } : {}),
          PASEO_WORKBUDDY_SYNC_PAYLOAD_B64: payloadB64,
          PASEO_WORKBUDDY_SYNC_NONCE: nonce,
        },
      },
    },
  });
  let acpHydrationFailure: string | null = null;
  try {
    try {
      await client.providers.refresh({ providers: [syncId] });
    } catch (err) {
      acpHydrationFailure = err instanceof Error ? err.message : String(err);
    }
    const snap = await Promise.resolve()
      .then(() => client.providers.snapshot())
      .catch(() => null);
    const syncEntry = extractProviderSnapshotEntries(snap).find(
      (entry) => entry.provider === syncId,
    );
    if (syncEntry) {
      const errText = syncEntry.error ?? "";
      const confirmedOk =
        errText.includes(`PASEO_WORKBUDDY_SYNC_OK:${nonce}`) ||
        (syncEntry.status === "error" && /\bexit code 0\b/i.test(errText));
      if (confirmedOk) {
        acpHydrationFailure = null;
      } else {
        acpHydrationFailure =
          errText || `Temporary WorkBuddy auth sync provider reported status "${syncEntry.status}".`;
      }
    } else if (acpHydrationFailure && /\bexit code 0\b/i.test(acpHydrationFailure)) {
      acpHydrationFailure = null;
    }
  } finally {
    try {
      await client.config.patch({ removeProviders: [syncId] });
    } catch {
      // Best-effort cleanup of temporary sync provider.
    }
  }

  if (acpHydrationFailure) {
    const terminalHydrated = await tryHydrateRemoteWorkBuddyViaTerminal(client, opts).catch(
      (termErr) => {
        const termMsg = termErr instanceof Error ? termErr.message : String(termErr);
        throw new Error(
          `Failed to sync WorkBuddy sign-in to target host (${acpHydrationFailure}; terminal fallback: ${termMsg}).`,
        );
      },
    );
    if (!terminalHydrated) {
      throw new Error(`Failed to sync WorkBuddy sign-in to target host: ${acpHydrationFailure}`);
    }
  }
}

export const MINIMAX_AUTH_EXPORT_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const home = os.homedir();
const exp = (v) => !v ? '' : (v === '~' ? home : (v.startsWith('~/') || v.startsWith('~\\\\')) ? path.join(home, v.slice(2)) : v);
const dataDir = path.resolve(exp(String(payload.dataDir || '').trim()) || path.join(home, '.minimax'));
const authHome = path.join(dataDir, 'auth');
let pref = null;
try {
  const pr = JSON.parse(fs.readFileSync(path.join(dataDir, 'preferences', 'mcode-region.json'), 'utf8'));
  const r = pr && pr.version === 1 && pr.regions ? pr.regions.prod : null;
  if (r === 'cn' || r === 'en') pref = r;
} catch {}
const account = crypto.createHash('sha256').update(authHome + '\\0mcode-public').digest('base64url');
const validRec = (r) => Boolean(
  r && typeof r === 'object' && !Array.isArray(r) &&
  Number.isInteger(r.schemaVersion) && r.schemaVersion >= 1 &&
  typeof r.accessToken === 'string' && r.accessToken.length > 0 &&
  typeof r.refreshToken === 'string' && r.refreshToken.length > 0 &&
  r.tokenType === 'Bearer' && r.clientId === 'mcode-public' &&
  Array.isArray(r.scopes) && r.scopes.every((s) => typeof s === 'string') &&
  r.audience === 'agent-backend' &&
  typeof r.expiresAtMs === 'number' && Number.isFinite(r.expiresAtMs) &&
  Number.isSafeInteger(r.generation) && r.generation >= 0
);
const found = [];
for (const region of ['cn', 'en']) {
  const ns = path.join(authHome, 'prod', region, 'mcode-public');
  const svc = 'com.minimax.mcode.oauth.prod.' + region;
  const exactKey = svc + '\\0' + account;
  try {
    const a = JSON.parse(fs.readFileSync(path.join(ns, 'auth.json'), 'utf8'));
    const recs = a && typeof a === 'object' && a.records && typeof a.records === 'object' && !Array.isArray(a.records) ? a.records : null;
    if (!recs) continue;
    let rec = recs[exactKey];
    if (!validRec(rec)) {
      for (const [k, v] of Object.entries(recs)) {
        if (k.startsWith(svc + '\\0') && validRec(v)) { rec = v; break; }
      }
    }
    if (!validRec(rec)) {
      const vals = Object.values(recs).filter(validRec);
      if (vals.length === 1) rec = vals[0];
    }
    if (!validRec(rec)) continue;
    let st = null;
    try { st = JSON.parse(fs.readFileSync(path.join(ns, 'auth-state.json'), 'utf8')); } catch {}
    const isAuth = st && typeof st === 'object' && st.status === 'authenticated';
    found.push({ region, rec, score: (isAuth ? 4 : 0) + (region === pref ? 2 : 0) });
  } catch {}
}
found.sort((a, b) => (b.score - a.score) || ((b.rec.expiresAtMs || 0) - (a.rec.expiresAtMs || 0)) || ((b.rec.generation || 0) - (a.rec.generation || 0)));
if (!found.length) {
  throw new Error('MiniMax Code sign-in credentials were not found on the source host.');
}
const best = found[0];
const stateObj = {
  schemaVersion: 2,
  status: 'authenticated',
  storeKind: 'file',
  clientId: best.rec.clientId,
  scopes: best.rec.scopes,
  audience: best.rec.audience,
  buildEnv: 'prod',
  region: best.region,
  generation: best.rec.generation,
  expiresAtMs: best.rec.expiresAtMs,
};
return {
  kind: 'oauth',
  region: best.region,
  recordJson: JSON.stringify(best.rec),
  stateJson: JSON.stringify(stateObj),
  sourceDataDir: dataDir,
};
`;

export const MINIMAX_AUTH_HYDRATE_TERMINAL_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const region = payload.region === 'en' ? 'en' : payload.region === 'cn' ? 'cn' : null;
const r = JSON.parse(String(payload.recordJson || ''));
if (!region || !r || typeof r !== 'object' || Array.isArray(r) ||
    !Number.isInteger(r.schemaVersion) || r.schemaVersion < 1 ||
    typeof r.accessToken !== 'string' || !r.accessToken ||
    typeof r.refreshToken !== 'string' || !r.refreshToken ||
    r.tokenType !== 'Bearer' || r.clientId !== 'mcode-public' ||
    !Array.isArray(r.scopes) || r.audience !== 'agent-backend' ||
    typeof r.expiresAtMs !== 'number' || !Number.isFinite(r.expiresAtMs) ||
    !Number.isSafeInteger(r.generation) || r.generation < 0) {
  throw new Error('MiniMax OAuth credential payload is invalid.');
}
const home = os.homedir();
const rawDir = String(payload.configDir || '').trim();
const exp = (v) => !v ? '' : (v === '~' ? home : (v.startsWith('~/') || v.startsWith('~\\\\')) ? path.join(home, v.slice(2)) : v);
const dataDir = path.resolve(exp(rawDir) || path.join(home, '.minimax'));
const authHome = path.join(dataDir, 'auth');
const prodDir = path.join(authHome, 'prod');
const regDir = path.join(prodDir, region);
const nsDir = path.join(regDir, 'mcode-public');
const prefDir = path.join(dataDir, 'preferences');
const isWin = process.platform === 'win32';
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
for (const d of [authHome, prodDir, regDir, nsDir, prefDir]) {
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  if (!isWin) fs.chmodSync(d, 0o700);
}
const acct = crypto.createHash('sha256').update(authHome + '\\0mcode-public').digest('base64url');
const key = 'com.minimax.mcode.oauth.prod.' + region + '\\0' + acct;
const writeAtomic = (dst, txt) => {
  const tmp = dst + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmp, txt, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (!isWin) fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, dst);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
};
writeAtomic(path.join(nsDir, 'auth.json'), JSON.stringify({ schemaVersion: 1, records: { [key]: r } }, null, 2) + '\\n');
writeAtomic(path.join(nsDir, 'auth-state.json'), JSON.stringify({
  schemaVersion: 2,
  status: 'authenticated',
  storeKind: 'file',
  clientId: r.clientId,
  scopes: r.scopes,
  audience: r.audience,
  buildEnv: 'prod',
  region,
  generation: r.generation,
  expiresAtMs: r.expiresAtMs,
}, null, 2) + '\\n');
const otherDir = path.join(prodDir, region === 'cn' ? 'en' : 'cn', 'mcode-public');
for (const name of ['auth.json', 'auth-state.json']) fs.rmSync(path.join(otherDir, name), { force: true });
const prefPath = path.join(prefDir, 'mcode-region.json');
let prev = {};
try {
  const p = JSON.parse(fs.readFileSync(prefPath, 'utf8'));
  if (p && p.version === 1 && p.regions && typeof p.regions === 'object') {
    for (const [k, v] of Object.entries(p.regions)) {
      if ((k === 'dev' || k === 'test' || k === 'staging' || k === 'prod') && (v === 'cn' || v === 'en')) prev[k] = v;
    }
  }
} catch {}
writeAtomic(prefPath, JSON.stringify({ version: 1, regions: { ...prev, prod: region }, updatedAtMs: Date.now() }, null, 2) + '\\n');
return { ok: true };
`;

export async function exportMiniMaxAuthViaPaseoClient(
  serverId: string,
  id: string,
): Promise<MiniMaxExportedAuth> {
  const client: HostPaseoClient = getPaseoClient(serverId);
  const { config } = await client.config.get();
  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const cfg = rawProviders[id];
  const env = asStringRecord(cfg?.env);

  const apiKey = env.MINIMAX_API_KEY?.trim();
  if (apiKey) {
    return { kind: "api-key", tokenEnv: "MINIMAX_API_KEY", token: apiKey };
  }

  const res = await runRemoteNodeJson<{
    kind?: unknown;
    region?: unknown;
    recordJson?: unknown;
    stateJson?: unknown;
    sourceDataDir?: unknown;
  }>(client, {
    name: "minimax-auth-export",
    script: MINIMAX_AUTH_EXPORT_SCRIPT,
    payload: { dataDir: env.MINIMAX_DATA_DIR?.trim() || "" },
    timeoutMs: 15_000,
  });

  const region: MiniMaxRegion | null =
    res?.region === "cn" || res?.region === "en" ? res.region : null;
  if (
    res?.kind !== "oauth" ||
    !region ||
    typeof res.recordJson !== "string" ||
    !res.recordJson.trim() ||
    res.recordJson.includes("\0") ||
    res.recordJson.length > MAX_MINIMAX_RECORD_BYTES
  ) {
    throw new Error("MiniMax Code credentials on the source host are incomplete or invalid.");
  }

  return {
    kind: "oauth",
    region,
    recordJson: res.recordJson.trim(),
    ...(typeof res.stateJson === "string" && res.stateJson.trim()
      ? { stateJson: res.stateJson.trim() }
      : {}),
    ...(typeof res.sourceDataDir === "string" && res.sourceDataDir.trim()
      ? { sourceDataDir: res.sourceDataDir.trim() }
      : {}),
  };
}

async function hydrateRemoteMiniMaxAuth(
  client: HostPaseoClient,
  opts: {
    configDir?: string;
    isWindowsTarget: boolean;
    auth: MiniMaxSyncedAuth;
  },
): Promise<void> {
  const nonce = randomNonce();
  const recordObj = JSON.parse(opts.auth.recordJson) as Record<string, unknown>;
  const payloadB64 = utf8ToBase64(
    JSON.stringify({ region: opts.auth.region, record: recordObj }),
  );
  try {
    await runRemoteOneShotProvider(client, {
      idPrefix: "minimax-auth-sync",
      script: MINIMAX_AUTH_HYDRATE_SCRIPT,
      env: {
        ...(opts.configDir ? { MINIMAX_DATA_DIR: opts.configDir } : {}),
        PASEO_MINIMAX_SYNC_PAYLOAD_B64: payloadB64,
        PASEO_MINIMAX_SYNC_NONCE: nonce,
      },
      okMarker: `PASEO_MINIMAX_SYNC_OK:${nonce}`,
      isWindows: opts.isWindowsTarget,
    });
    return;
  } catch (oneShotErr) {
    const workspaceId = await pickRemoteWorkspaceId(client);
    if (!workspaceId || typeof client.terminals?.create !== "function") {
      throw new Error(
        `Failed to sync MiniMax Code sign-in to target host: ${oneShotErr instanceof Error ? oneShotErr.message : String(oneShotErr)}`,
      );
    }
    await runRemoteNodeJson(client, {
      name: "minimax-auth-hydrate",
      script: MINIMAX_AUTH_HYDRATE_TERMINAL_SCRIPT,
      payload: {
        configDir: opts.configDir ?? "",
        region: opts.auth.region,
        recordJson: opts.auth.recordJson,
      },
      timeoutMs: 15_000,
    });
  }
}

export interface RemoteCodexLocalAuthInfo {
  hasAuth: boolean;
  email: string | null;
}

const INSPECT_CODEX_LOCAL_AUTH_TERMINAL_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = os.homedir();
const raw = typeof payload?.codexHome === 'string' ? payload.codexHome.trim() : '';
const dir = !raw ? path.join(h, '.codex') : raw === '~' ? h : (raw.startsWith('~/') || raw.startsWith('~\\\\')) ? path.join(h, raw.slice(2)) : raw;
let hasAuth = false;
let email = null;
try {
  const auth = JSON.parse(fs.readFileSync(path.join(dir, 'auth.json'), 'utf8'));
  if (auth && typeof auth === 'object' && !Array.isArray(auth)) {
    if (typeof auth.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim()) {
      hasAuth = true;
    } else if (auth.tokens && typeof auth.tokens === 'object' && !Array.isArray(auth.tokens)) {
      const idTok = typeof auth.tokens.id_token === 'string' ? auth.tokens.id_token.trim() : '';
      const accTok = typeof auth.tokens.access_token === 'string' ? auth.tokens.access_token.trim() : '';
      if (idTok || accTok) {
        hasAuth = true;
        for (const tok of [idTok, accTok]) {
          if (!tok) continue;
          const parts = tok.split('.');
          if (parts.length < 2) continue;
          try {
            const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
            const found = (typeof claims.email === 'string' && claims.email.trim()) ||
              (claims['https://api.openai.com/profile'] && typeof claims['https://api.openai.com/profile'].email === 'string' && claims['https://api.openai.com/profile'].email.trim()) || '';
            if (found) { email = found; break; }
          } catch {}
        }
      }
    }
  }
} catch {}
return { hasAuth, email };
`;

const INSPECT_CODEX_LOCAL_AUTH_ONESHOT_SCRIPT =
  "import { readFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { join } from 'node:path'; const nonce = process.env.PASEO_AUTH_NONCE || ''; const emit = (obj) => { const b64 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64'); console.error('PASEO_CA_B:' + nonce + ':' + b64 + ':PASEO_CA_E:' + nonce); process.exit(1); }; const h = homedir(); const raw = Buffer.from(process.env.PASEO_CODEX_HOME_B64 || '', 'base64').toString('utf8').trim(); const dir = !raw ? join(h, '.codex') : raw === '~' ? h : (raw.startsWith('~/') || raw.startsWith('~\\\\')) ? join(h, raw.slice(2)) : raw; let hasAuth = false; let email = null; try { const auth = JSON.parse(readFileSync(join(dir, 'auth.json'), 'utf8')); if (auth && typeof auth === 'object' && !Array.isArray(auth)) { if (typeof auth.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim()) { hasAuth = true; } else if (auth.tokens && typeof auth.tokens === 'object' && !Array.isArray(auth.tokens)) { const idTok = typeof auth.tokens.id_token === 'string' ? auth.tokens.id_token.trim() : ''; const accTok = typeof auth.tokens.access_token === 'string' ? auth.tokens.access_token.trim() : ''; if (idTok || accTok) { hasAuth = true; for (const tok of [idTok, accTok]) { if (!tok) continue; const parts = tok.split('.'); if (parts.length < 2) continue; try { const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); const found = (typeof claims.email === 'string' && claims.email.trim()) || (claims['https://api.openai.com/profile'] && typeof claims['https://api.openai.com/profile'].email === 'string' && claims['https://api.openai.com/profile'].email.trim()) || ''; if (found) { email = found; break; } } catch {} } } } } } catch {} emit({ hasAuth, email });";

export async function inspectRemoteCodexLocalAuthViaPaseoClient(
  serverId: string,
  codexHome: string,
  options: { isWindows?: boolean; retryDelaysMs?: readonly number[] } = {},
): Promise<RemoteCodexLocalAuthInfo> {
  const retryOpts = options.retryDelaysMs ? { delaysMs: options.retryDelaysMs } : undefined;
  const isWindows =
    options.isWindows ??
    (await withFreshPaseoClient(
      serverId,
      async (client) => detectRemoteIsWindows(client, (await client.config.get()).config),
      retryOpts,
    ));
  const nonce = randomNonce();
  const cleanupIds = new Set<string>();

  try {
    return await withFreshPaseoClient(
      serverId,
      (client) =>
        runRemoteOneShotProviderJson<RemoteCodexLocalAuthInfo>(client, {
          idPrefix: "paseo-codex-auth",
          script: INSPECT_CODEX_LOCAL_AUTH_ONESHOT_SCRIPT,
          env: {
            PASEO_CODEX_HOME_B64: utf8ToBase64(codexHome),
            PASEO_AUTH_NONCE: nonce,
          },
          beginMarker: `PASEO_CA_B:${nonce}:`,
          endMarker: `:PASEO_CA_E:${nonce}`,
          isWindows,
          cleanupIds,
          getClient: () => getPaseoClient(serverId),
        }),
      retryOpts,
    );
  } catch (err) {
    if (isTransientHostError(err)) throw err;
    return await withFreshPaseoClient(
      serverId,
      async (client) => {
        const workspaceId = await pickRemoteWorkspaceId(client);
        if (!workspaceId || typeof client.terminals?.create !== "function") {
          throw new Error("Unable to inspect local Codex credentials on target host.");
        }
        return await runRemoteNodeJson<RemoteCodexLocalAuthInfo>(client, {
          name: "provider-accounts-inspect-codex-auth",
          script: INSPECT_CODEX_LOCAL_AUTH_TERMINAL_SCRIPT,
          payload: { codexHome },
          timeoutMs: 12_000,
        });
      },
      retryOpts,
    );
  }
}

type TargetConfig = Awaited<ReturnType<HostPaseoClient["config"]["get"]>>["config"];

// The daemon deep-merges env and applies removals last. A clean replacement needs
// two writes. After an ambiguous failure, restore only entries still absent.
export async function replaceProviders(
  client: HostPaseoClient,
  config: TargetConfig,
  removeProviders: string[],
  providers: Record<string, RawProviderConfig>,
) {
  if (!removeProviders.length) {
    await client.config.patch({ providers });
    return;
  }
  const metadata = config.metadataGeneration?.providers;
  const restoreMetadata = metadata?.some(
    ({ provider: id }) => removeProviders.includes(id) && id in providers,
  )
    ? {
        metadataGeneration: {
          providers: metadata.filter(
            ({ provider: id }) => !removeProviders.includes(id) || id in providers,
          ),
        },
      }
    : {};
  try {
    await client.config.patch({ removeProviders });
    await client.config.patch({ providers, ...restoreMetadata });
  } catch (error) {
    try {
      const { config: current } = await client.config.get();
      const missing = removeProviders.filter(
        (id) => config.providers?.[id] && !current.providers?.[id],
      );
      if (missing.length) {
        const previous = Object.fromEntries(missing.map((id) => [id, config.providers![id]]));
        await client.config.patch({
          providers: previous,
          ...(metadata?.some(({ provider: id }) => missing.includes(id))
            ? { metadataGeneration: { providers: metadata } }
            : {}),
        });
      }
    } catch {
      throw new Error(
        "Could not verify or restore the previous configuration. Check the target host before retrying.",
        { cause: error },
      );
    }
    throw error;
  }
}

export async function replaceProvidersForHost(
  serverId: string,
  config: TargetConfig,
  removeProviders: string[],
  providers: Record<string, RawProviderConfig>,
  retryOpts?: HostRetryOptions,
) {
  if (!removeProviders.length) {
    await withFreshPaseoClient(serverId, (client) => client.config.patch({ providers }), retryOpts);
    return;
  }
  const metadata = config.metadataGeneration?.providers;
  const restoreMetadata = metadata?.some(
    ({ provider: id }) => removeProviders.includes(id) && id in providers,
  )
    ? {
        metadataGeneration: {
          providers: metadata.filter(
            ({ provider: id }) => !removeProviders.includes(id) || id in providers,
          ),
        },
      }
    : {};
  try {
    await withFreshPaseoClient(
      serverId,
      (client) => client.config.patch({ removeProviders }),
      retryOpts,
    );
    await withFreshPaseoClient(
      serverId,
      (client) => client.config.patch({ providers, ...restoreMetadata }),
      retryOpts,
    );
  } catch (error) {
    try {
      await withFreshPaseoClient(
        serverId,
        async (client) => {
          const { config: current } = await client.config.get();
          const missing = removeProviders.filter(
            (id) => config.providers?.[id] && !current.providers?.[id],
          );
          if (missing.length) {
            const previous = Object.fromEntries(missing.map((id) => [id, config.providers![id]]));
            await client.config.patch({
              providers: previous,
              ...(metadata?.some(({ provider: id }) => missing.includes(id))
                ? { metadataGeneration: { providers: metadata } }
                : {}),
            });
          }
        },
        retryOpts,
      );
    } catch {
      throw new Error(
        "Could not verify or restore the previous configuration. Check the target host before retrying.",
        { cause: error },
      );
    }
    throw error;
  }
}

function pendingProviderWarning(id: string, entry?: { status?: string; enabled?: boolean }) {
  if (entry?.status === "ready" && entry.enabled !== false) return;
  return `Saved settings for ${id}, but readiness is not verified (${entry?.status ?? "missing"}).`;
}

async function refreshCodexSources(client: HostPaseoClient, providers: string[]) {
  await client.providers.refresh({ providers });
  const entries = extractProviderSnapshotEntries(await client.providers.snapshot());
  let pending: string | undefined;
  for (const provider of providers) {
    const entry = entries.find((candidate) => candidate.provider === provider);
    if (entry?.status === "error" || entry?.status === "unavailable") {
      return { status: "failed" as const, warning: entry.error || entry.status };
    }
    pending ??= pendingProviderWarning(provider, entry);
  }
  return pending ? { status: "pending" as const, warning: pending } : { status: "ready" as const };
}

function requireCodexSshRoute(
  { route, reason }: EnsureRemoteSshRouteResult,
  source: CodexSourceBinding,
  target: string,
): void {
  if (reason === "no-alias") {
    throw new Error(
      `${target} has no SSH alias for ${source.hostLabel}. Configure SSH access for the Paseo user on ${target}, then retry.`,
    );
  }
  if (reason === "ssh-failed") {
    throw new Error(
      `${target} could not connect to ${source.hostLabel} over SSH. Check the SSH alias, trusted host key and login permissions on ${target}.`,
    );
  }
  if (reason === "source-mismatch") {
    throw new Error(
      `SSH from ${target} did not identify ${source.hostLabel} (${source.serverId}). Verify the source host and Docker access.`,
    );
  }
  const verified = route && validateRemoteSshRoute(route);
  if (verified?.serverId !== source.serverId || !verified.container || !verified.containerUser ||
      !verified.containerHome || !verified.volumeHome || !verified.owner) {
    throw new Error(`Target host needs a complete Codex SSH route (container & volume paths) for ${source.hostLabel} (${source.serverId}). Open SSH Routes on the target host to verify it.`);
  }
}

interface CodexSourceOptions {
  targetLabel?: string;
  preparePaseoLink?: PreparePaseoLink;
  ensureRuntime?: () => Promise<void>;
  ensureRoute?: () => Promise<EnsureRemoteSshRouteResult>;
  inspectLocalCodexAuth?: (codexHome: string) => Promise<RemoteCodexLocalAuthInfo>;
  skipRefresh?: boolean;
  retryDelaysMs?: readonly number[];
}

// Only reuse an SSH binding for the same source and provider. Otherwise the
// route must be prepared before replacing any part of the account on target.
async function prepareCodexSourceTransport(
  serverId: string,
  source: CodexSourceBinding,
  previous: Array<RawProviderConfig | undefined>,
  options: CodexSourceOptions,
): ReturnType<PreparePaseoLink> {
  const matching = previous
    .map((entry) => asStringRecord(entry?.env))
    .filter(
      (env) =>
        env.PASEO_CODEX_SOURCE_SERVER === source.serverId &&
        env.PASEO_CODEX_SOURCE_PROVIDER === source.providerId,
    );
  const wasPaseo = matching.some((env) => env.PASEO_CODEX_SOURCE_TRANSPORT === "paseo");
  const ensureRoute =
    options.ensureRoute ??
    (() =>
      ensureRemoteSshRouteViaPaseoClient(serverId, source.serverId, {
        requireCodexContainer: true,
        retryDelaysMs: options.retryDelaysMs,
      }));
  const target = options.targetLabel ?? serverId;
  const prepare = options.preparePaseoLink;
  if (!prepare) {
    requireCodexSshRoute(await ensureRoute(), source, target);
    return null;
  }

  const ids = { sourceId: source.serverId, targetId: serverId, providerId: source.providerId };
  if (matching.length && !wasPaseo) {
    // An interrupted lookup does not prove a saved route is unusable.
    const result = await ensureRoute();
    try {
      requireCodexSshRoute(result, source, target);
      return null;
    } catch (error) {
      const repaired = await prepare(ids);
      if (!repaired && !result.route && (!result.reason || result.reason === "no-alias")) {
        throw new CodexPairingRequired();
      }
      if (!repaired) throw error;
      return repaired;
    }
  }
  const link = await prepare(ids);
  if (link) return link;
  if (link !== null) throw new Error(CODEX_BRIDGE_ERROR);
  if (wasPaseo) throw new CodexPairingRequired();
  const route = await ensureRoute();
  if (!route.route && (!route.reason || route.reason === "no-alias")) {
    throw new CodexPairingRequired();
  }
  requireCodexSshRoute(route, source, target);
  return null;
}

export async function saveCodexSourceViaPaseoClient(
  serverId: string,
  source: CodexSourceBinding,
  account: ManagedAccount,
  input: SaveAccountInput,
  options: CodexSourceOptions = {},
): Promise<{ id: string; label: string; warning?: string; paseoVia?: string }> {
  const retryOpts = options.retryDelaysMs ? { delaysMs: options.retryDelaysMs } : undefined;
  const { config, isWindowsTarget } = await withFreshPaseoClient(
    serverId,
    async (client) => {
      const { config: currentConfig } = await client.config.get();
      const isWin = await detectRemoteIsWindows(client, currentConfig);
      return { config: currentConfig, isWindowsTarget: isWin };
    },
    retryOpts,
  );
  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const nodeBin = isWindowsTarget ? "node.exe" : "node";

  const suffixedId = slugifyProviderId(`${source.providerId}-from-${source.serverId}`, "codex-from-host");
  const suffixedPrevious = rawProviders[suffixedId];
  const suffixedBinding = suffixedPrevious
    ? readCodexSourceBinding(asStringRecord(suffixedPrevious.env))
    : null;
  const suffixedMatchesSameSource = Boolean(
    suffixedBinding &&
      suffixedBinding.serverId === source.serverId &&
      suffixedBinding.providerId === source.providerId,
  );

  // If the target already has a same-ID isolated Codex entry (e.g. an unlogged-in stub
  // created locally before cross-host codex-source deploy, or already bound to this source),
  // upgrade it in-place so users selecting that account immediately use the source host's login
  // instead of hitting a stale unauthenticated local CODEX_HOME.
  let canRebindSameId = false;
  const sameIdPrevious =
    source.providerId !== "codex" ? rawProviders[source.providerId] : undefined;
  if (sameIdPrevious) {
    const sameIdEnv = asStringRecord(sameIdPrevious.env);
    const sameIdBinding = readCodexSourceBinding(sameIdEnv);
    if (sameIdBinding) {
      canRebindSameId =
        sameIdBinding.serverId === source.serverId &&
        sameIdBinding.providerId === source.providerId;
    } else if (
      sameIdPrevious.extends === "codex" &&
      !sameIdBinding &&
      !sameIdEnv.OPENAI_BASE_URL &&
      !sameIdEnv.OPENAI_API_KEY
    ) {
      const targetCodexHome = sameIdEnv.CODEX_HOME?.trim() || `~/.${source.providerId}`;
      try {
        const localAuth = options.inspectLocalCodexAuth
          ? await options.inspectLocalCodexAuth(targetCodexHome)
          : await inspectRemoteCodexLocalAuthViaPaseoClient(serverId, targetCodexHome, {
              isWindows: isWindowsTarget,
              retryDelaysMs: options.retryDelaysMs,
            });
        const sameEmail = Boolean(
          localAuth.email &&
            account.accountEmail &&
            localAuth.email.trim().toLowerCase() === account.accountEmail.trim().toLowerCase(),
        );
        if (!localAuth.hasAuth || sameEmail) {
          canRebindSameId = true;
        }
      } catch (err) {
        if (isTransientHostError(err)) throw err;
        // Leave target's existing local entry intact if local auth status cannot be verified.
      }
    }
  }

  const derivedId = canRebindSameId ? source.providerId : suffixedId;
  if (
    !input.overwriteTargetBuiltin &&
    !canRebindSameId &&
    suffixedPrevious &&
    !suffixedMatchesSameSource
  ) {
    throw new Error(`Provider ID ${derivedId} is already in use on the target host.`);
  }

  const previousBindings = input.overwriteTargetBuiltin
    ? [rawProviders.codex, ...(canRebindSameId ? [sameIdPrevious] : [])]
    : [rawProviders[derivedId]];
  if (canRebindSameId && suffixedMatchesSameSource) previousBindings.push(suffixedPrevious);
  const paseoVia = await prepareCodexSourceTransport(serverId, source, previousBindings, options);
  await options.ensureRuntime?.();

  let savedId: string;
  let savedLabel: string;
  const explicitModels = input.models && input.models.length > 0 ? input.models : undefined;
  const derivedLabel = `${input.label?.trim() || account.label} · ${source.hostLabel}`;
  const derivedCodexSourceEnv: Record<string, string> = {
    PASEO_CODEX_SOURCE_SERVER: source.serverId,
    PASEO_CODEX_SOURCE_PROVIDER: source.providerId,
    PASEO_CODEX_SOURCE_LABEL: source.hostLabel,
    PASEO_CODEX_SOURCE_FOR_BUILTIN: "0",
    PASEO_CODEX_CAPACITY_FALLBACK: input.codexCapacityFallback === false ? "0" : "1",
    ...(paseoVia
      ? {
          PASEO_CODEX_SOURCE_TRANSPORT: "paseo",
          PASEO_CODEX_SOURCE_COORDINATOR: paseoVia.coordinatorId,
        }
      : {}),
  };
  // A separate account still needs the target's local exec-server. Do not
  // carry over provider arguments, which may configure the local login.
  if (paseoVia) {
    const executor = resolveRestoredCommand(rawProviders.codex ?? {})?.[0];
    if (executor && /(?:^|[\\/])(?:paseo-)?codex(?:\.exe)?$/i.test(executor)) {
      derivedCodexSourceEnv.PASEO_ORIGINAL_COMMAND = JSON.stringify([executor]);
    }
  }
  const syncedPlanExpiresAt =
    input.planExpiresAt !== undefined
      ? input.planExpiresAt === null || !input.planExpiresAt.trim()
        ? null
        : normalizePlanExpiresAt(input.planExpiresAt)
      : tryNormalizePlanExpiresAt(account.planExpiresAt);
  applySyncedAccountMetaEnv(derivedCodexSourceEnv, {
    email: account.accountEmail,
    planType: account.planType,
    ...(syncedPlanExpiresAt ? { planExpiresAt: syncedPlanExpiresAt } : {}),
  });

  const providersToRefresh: string[] = [];

  if (input.overwriteTargetBuiltin) {
    const previous = rawProviders.codex ?? {};
    const builtinEnabled = input.enabled ?? previous.enabled ?? true;
    const linkedEnabled = input.enabled ?? sameIdPrevious?.enabled ?? true;
    const originalCmd = resolveRestoredCommand(previous);
    const nextEnv: Record<string, string> = {
      ...derivedCodexSourceEnv,
      PASEO_CODEX_SOURCE_FOR_BUILTIN: "1",
    };
    if (originalCmd && originalCmd.length > 0) {
      nextEnv.PASEO_ORIGINAL_COMMAND = JSON.stringify(originalCmd);
    }
    savedId = "codex";
    savedLabel = `Codex (built-in · source ${source.hostLabel})`;
    const idsToRemove: string[] = [];
    if ("codex" in rawProviders) idsToRemove.push("codex");
    if (canRebindSameId) {
      idsToRemove.push(source.providerId);
      if (suffixedId !== source.providerId && suffixedMatchesSameSource) {
        idsToRemove.push(suffixedId);
      }
    }
    await replaceProvidersForHost(
      serverId,
      config,
      idsToRemove,
      {
        codex: {
          enabled: builtinEnabled,
          command: [nodeBin, "--input-type=module", "-e", LOAD_CODEX_SOURCE, "--"],
          env: nextEnv,
          ...(explicitModels ? { models: explicitModels } : {}),
        },
        ...(canRebindSameId
          ? {
              [source.providerId]: {
                extends: "codex",
                label: derivedLabel,
                description: `Model source ${source.hostLabel} · ${source.providerId}`,
                enabled: linkedEnabled,
                command: [nodeBin, "--input-type=module", "-e", LOAD_CODEX_SOURCE, "--"],
                env: derivedCodexSourceEnv,
                ...(explicitModels ? { models: explicitModels } : {}),
              },
            }
          : {}),
      },
      retryOpts,
    );
    if (builtinEnabled) providersToRefresh.push("codex");
    if (canRebindSameId && linkedEnabled) providersToRefresh.push(source.providerId);
  } else {
    const id = derivedId;
    const previous = rawProviders[id];
    const enabled = input.enabled ?? previous?.enabled ?? true;
    savedId = id;
    savedLabel = derivedLabel;
    const idsToRemove: string[] = [];
    if (previous) {
      idsToRemove.push(id);
    }
    if (canRebindSameId && suffixedId !== id && suffixedMatchesSameSource) {
      idsToRemove.push(suffixedId);
    }
    await replaceProvidersForHost(
      serverId,
      config,
      idsToRemove,
      {
        [id]: {
          extends: "codex",
          label: savedLabel,
          description: `Model source ${source.hostLabel} · ${source.providerId}`,
          enabled,
          command: [nodeBin, "--input-type=module", "-e", LOAD_CODEX_SOURCE, "--"],
          env: derivedCodexSourceEnv,
          ...(explicitModels ? { models: explicitModels } : {}),
        },
      },
      retryOpts,
    );
    if (enabled) providersToRefresh.push(id);
  }

  const saved = {
    id: savedId,
    label: savedLabel,
    ...(paseoVia ? { paseoVia: paseoVia.label || paseoVia.coordinatorId } : {}),
  };
  if (!options.skipRefresh && providersToRefresh.length > 0) {
    const check = await withFreshPaseoClient(
      serverId,
      (client) => refreshCodexSources(client, providersToRefresh),
      retryOpts,
    );
    if (check.status !== "ready") return { ...saved, warning: check.warning };
  }

  return saved;
}

export async function syncCodexSourceDependentsViaPaseoClient(
  originServerId: string,
  originProviderId: string,
  targetServerIds: string[],
  options: {
    meta?: SyncedAccountMetadata | null;
  } = {},
): Promise<{ refreshedHosts: string[]; failedHosts: string[]; pendingHosts?: string[] }> {
  const uniqueTargets = [...new Set(targetServerIds)].filter((id) => id && id !== originServerId);
  const refreshedHosts: string[] = [];
  const failedHosts: string[] = [];
  const pendingHosts: string[] = [];

  await Promise.all(
    uniqueTargets.map(async (targetServerId) => {
      try {
        await withFreshPaseoClient(targetServerId, async (client) => {
          const { config } = await client.config.get();
          const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
          const matchedIds: string[] = [];
          const metadataPatches: Record<string, RawProviderConfig> = {};

          for (const [providerId, rawCfg] of Object.entries(rawProviders)) {
            if (!rawCfg || typeof rawCfg !== "object") continue;
            const env = asStringRecord(rawCfg.env);
            const binding = readCodexSourceBinding(env);
            if (!binding) continue;
            if (binding.serverId !== originServerId || binding.providerId !== originProviderId)
              continue;

            if (rawCfg.enabled !== false) matchedIds.push(providerId);
            if (
              options.meta &&
              (options.meta.email ||
                options.meta.planType ||
                options.meta.planExpiresAt !== undefined)
            ) {
              const nextEnv = { ...env };
              const prevEmail = nextEnv[ACCOUNT_EMAIL_ENV];
              const prevPlan = nextEnv[ACCOUNT_PLAN_ENV];
              const prevExpiresAt = nextEnv[ACCOUNT_PLAN_EXPIRES_AT_ENV];
              applySyncedAccountMetaEnv(nextEnv, options.meta);
              if (
                nextEnv[ACCOUNT_EMAIL_ENV] !== prevEmail ||
                nextEnv[ACCOUNT_PLAN_ENV] !== prevPlan ||
                nextEnv[ACCOUNT_PLAN_EXPIRES_AT_ENV] !== prevExpiresAt
              ) {
                metadataPatches[providerId] = {
                  ...rawCfg,
                  env: nextEnv,
                };
              }
            }
          }

          if (Object.keys(metadataPatches).length > 0) {
            await client.config.patch({ providers: metadataPatches });
          }
          if (matchedIds.length === 0) return;
          const check = await refreshCodexSources(client, matchedIds);
          if (check.status === "ready") refreshedHosts.push(targetServerId);
          else if (check.status === "pending") pendingHosts.push(targetServerId);
          else failedHosts.push(targetServerId);
        });
      } catch {
        failedHosts.push(targetServerId);
      }
    }),
  );

  return { refreshedHosts, failedHosts, ...(pendingHosts.length ? { pendingHosts } : {}) };
}

const ANTIGRAVITY_REPAIR_SCRIPT = `
{
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const home = process.env.PASEO_HOME || path.join(require('node:os').homedir(), '.paseo');
let config = {};
try { config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')); } catch {}
const plugin = config.plugins?.['provider-accounts'];
const candidates = [
  plugin?.path && path.join(plugin.path, 'server', 'antigravity-storage.mjs'),
  path.join(home, 'plugin-data', 'provider-accounts', 'runtime', 'antigravity-storage.mjs'),
];
const modulePath = candidates.find((candidate) => candidate && fs.existsSync(candidate));
if (!modulePath) throw new Error('The Antigravity sync runtime is missing on this host.');
const { ensureSyncedAntigravityAuth } = await import(pathToFileURL(modulePath).href);
await Promise.all(payload.envs.map((env) => ensureSyncedAntigravityAuth(env)));
}
`;

const MAX_ANTIGRAVITY_TOKEN_BYTES = 32_768;

const ANTIGRAVITY_AUTH_EXPORT_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = os.homedir();
const exp = (v) => !v ? '' : (v === '~' ? h : (v.startsWith('~/') || v.startsWith('~\\\\')) ? path.join(h, v.slice(2)) : v);
const iso = exp(typeof payload?.isolatedHome === 'string' ? payload.isolatedHome.trim() : '');
const candidates = iso
  ? [path.join(iso, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), path.join(iso, 'antigravity-oauth-token')]
  : [path.join(h, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')];
if (!iso && (process.env.ANTIGRAVITY_HOME || '').trim()) {
  candidates.push(path.join(process.env.ANTIGRAVITY_HOME.trim(), 'antigravity-oauth-token'));
}
if (!iso && process.platform === 'darwin') candidates.push(null);
for (const p of candidates) {
  try {
    let raw;
    if (p) raw = fs.readFileSync(p, 'utf8');
    else {
      raw = require('node:child_process').execFileSync('/usr/bin/security',
        ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w'],
        { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const prefix = 'go-keyring-base64:';
      if (raw.startsWith(prefix)) raw = Buffer.from(raw.slice(prefix.length), 'base64').toString('utf8');
    }
    const parsed = JSON.parse(raw);
    const tok = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.token : null;
    if (tok && typeof tok === 'object' && !Array.isArray(tok) &&
        ((typeof tok.refresh_token === 'string' && tok.refresh_token.trim()) ||
         (typeof tok.access_token === 'string' && tok.access_token.trim()))) {
      return {
        tokenJson: JSON.stringify(parsed),
        email: typeof parsed.id_token_email === 'string' && parsed.id_token_email.trim() ? parsed.id_token_email.trim() : null,
        authMethod: typeof parsed.auth_method === 'string' && parsed.auth_method.trim() ? parsed.auth_method.trim() : null,
      };
    }
  } catch {}
}
throw new Error('Antigravity OAuth token file was not found on the source host (desktop hosts using OS keychain do not store a portable token file).');
`;

const ANTIGRAVITY_AUTH_HYDRATE_SCRIPT = String.raw`
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const id = String(payload.providerId || '');
if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) throw new Error('Invalid Antigravity provider ID.');
const h = os.homedir();
const paseoHome = process.env.PASEO_HOME || path.join(h, '.paseo');
const snapshot = path.join(paseoHome, 'plugin-data', 'provider-accounts', 'antigravity-synced', id + '.json');
if (payload.clear) {
  fs.rmSync(snapshot, { force: true });
  return;
}
const parsed = JSON.parse(String(payload.tokenJson || ''));
if (Buffer.byteLength(payload.tokenJson) > 32768 || typeof parsed?.id_token_email !== 'string' ||
    !parsed.id_token_email.trim() ||
    ![parsed?.token?.refresh_token, parsed?.token?.access_token].some(
      (v) => typeof v === 'string' && v.trim() && !v.includes(String.fromCharCode(0)),
    )) {
  throw new Error('Antigravity OAuth token payload is invalid.');
}
const rawIso = String(payload.isolatedHome || '').trim();
const targetHome = !rawIso || rawIso === '~' ? h : /^~[\\/]/.test(rawIso) ? path.join(h, rawIso.slice(2)) : rawIso;
parsed.writer_id = 'paseo-sync-' + crypto.randomBytes(16).toString('hex');
if (id === 'antigravity') {
  const keyring = {
    darwin: ['/usr/bin/security', 'delete-generic-password', '-s', 'gemini', '-a', 'antigravity'],
    linux: ['secret-tool', 'clear', 'service', 'gemini', 'username', 'antigravity'],
    win32: ['cmdkey.exe', '/delete:gemini:antigravity'],
  }[process.platform];
  if (keyring) {
    try {
      require('node:child_process').execFileSync(keyring[0], keyring.slice(1), { stdio: 'ignore', timeout: 2000 });
    } catch {}
  }
}
for (const dest of [path.join(targetHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), snapshot]) {
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const tmp = dest + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(parsed) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, dest);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
`;

async function runRemoteAuthWrite(
  client: HostPaseoClient,
  name: string,
  script: string,
  payload: unknown,
  isWindows: boolean,
): Promise<void> {
  const nonce = randomNonce();
  const encoded = utf8ToBase64(JSON.stringify(payload));
  const chunks = chunkBase64Lines(encoded, 8192);
  try {
    await runRemoteOneShotProvider(client, {
      idPrefix: name,
      script: "import { createRequire } from 'node:module'; const require = createRequire(process.cwd() + '/package.json'); " +
        "const data = Array.from({ length: Number(process.env.PASEO_AUTH_SYNC_COUNT) }, (_, i) => process.env['PASEO_AUTH_SYNC_DATA_' + i]).join(''); const payload = JSON.parse(Buffer.from(data, 'base64')); " +
        "await (async () => {" + script.replaceAll('\n', ' ') + "})(); console.error('PASEO_AUTH_SYNC_OK:' + process.env.PASEO_AUTH_SYNC_NONCE); process.exit(1);",
      env: {
        ...Object.fromEntries(chunks.map((chunk, index) => [`PASEO_AUTH_SYNC_DATA_${index}`, chunk])),
        PASEO_AUTH_SYNC_COUNT: String(chunks.length), PASEO_AUTH_SYNC_NONCE: nonce,
      },
      okMarker: `PASEO_AUTH_SYNC_OK:${nonce}`,
      isWindows,
    });
  } catch {
    await runRemoteNodeJson(client, { name, script, payload, timeoutMs: 15_000 });
  }
}

export async function exportAntigravityAuthViaPaseoClient(
  serverId: string,
  providerId?: string,
): Promise<AntigravityExportedAuth> {
  const client = getPaseoClient(serverId);
  const id = providerId || "antigravity";
  const { config } = await client.config.get();
  const env = asStringRecord(config.providers?.[id]?.env);
  const isolatedHome = id !== "antigravity" ? env.ANTIGRAVITY_HOME?.trim() || `~/.${id}` : undefined;
  const res = await runRemoteNodeJson<{ tokenJson?: unknown; email?: unknown; authMethod?: unknown }>(client, {
    name: "antigravity-auth-export",
    script: env[ANTIGRAVITY_PROVIDER_ID_ENV]
      ? ANTIGRAVITY_REPAIR_SCRIPT + ANTIGRAVITY_AUTH_EXPORT_SCRIPT
      : ANTIGRAVITY_AUTH_EXPORT_SCRIPT,
    payload: { isolatedHome, envs: [antigravityRepairEnv(env)] },
    timeoutMs: 15_000,
  });
  if (
    typeof res?.tokenJson !== "string" ||
    !res.tokenJson.trim() ||
    res.tokenJson.includes("\0") ||
    res.tokenJson.length > MAX_ANTIGRAVITY_TOKEN_BYTES
  ) {
    throw new Error("Antigravity OAuth token on the source host is incomplete or invalid.");
  }
  return {
    tokenJson: res.tokenJson.trim(),
    email: typeof res.email === "string" && res.email.trim() ? res.email.trim() : null,
    authMethod: typeof res.authMethod === "string" && res.authMethod.trim() ? res.authMethod.trim() : null,
    sourceHome: isolatedHome,
  };
}

async function hydrateRemoteAntigravityAuth(
  client: HostPaseoClient,
  opts: { isWindowsTarget: boolean; tokenJson: string; isolatedHome?: string; providerId: string },
): Promise<void> {
  const { isWindowsTarget, ...payload } = opts;
  await runRemoteAuthWrite(client, "agy-auth-sync", ANTIGRAVITY_AUTH_HYDRATE_SCRIPT, payload, isWindowsTarget);
}

const antigravitySourceEnvKeys = [
  ANTIGRAVITY_PROVIDER_ID_ENV, ANTIGRAVITY_AUTH_SOURCE_SERVER_ENV, ANTIGRAVITY_AUTH_SOURCE_HOME_ENV,
] as const;

function antigravityRepairEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries([...antigravitySourceEnvKeys, "ANTIGRAVITY_HOME"]
    .filter((key) => env[key] !== undefined)
    .map((key) => [key, env[key]]));
}

function applyAntigravityAuthSourceEnv(
  env: Record<string, string>,
  id: string,
  auth: AntigravityExportedAuth,
  sourceServerId?: string,
): void {
  for (const key of antigravitySourceEnvKeys) delete env[key];
  env[ANTIGRAVITY_PROVIDER_ID_ENV] = id;
  if (sourceServerId) env[ANTIGRAVITY_AUTH_SOURCE_SERVER_ENV] = sourceServerId;
  env[ANTIGRAVITY_AUTH_SOURCE_HOME_ENV] = auth.sourceHome ?? "";
}

export const ANTIGRAVITY_APIKEY_SETTINGS_ONESHOT_SCRIPT =
  "import { randomBytes } from 'node:crypto'; import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { join } from 'node:path'; const rel = (process.env.PASEO_AGY_GEM_DIR || '.gemini').trim(); if (!rel || rel.includes('..') || rel.includes('/') || rel.includes('\\\\')) process.exit(1); const dir = join(homedir(), rel); mkdirSync(dir, { recursive: true, mode: 0o700 }); const dst = join(dir, 'settings.json'); let cur = {}; if (existsSync(dst)) { try { const p = JSON.parse(readFileSync(dst, 'utf8')); if (p && typeof p === 'object' && !Array.isArray(p)) cur = p; } catch {} } const sec = cur.security && typeof cur.security === 'object' && !Array.isArray(cur.security) ? cur.security : {}; const auth = sec.auth && typeof sec.auth === 'object' && !Array.isArray(sec.auth) ? sec.auth : {}; const next = { ...cur, security: { ...sec, auth: { ...auth, selectedType: 'gemini-api-key' } } }; const tmp = dst + '.' + randomBytes(6).toString('hex') + '.tmp'; try { writeFileSync(tmp, JSON.stringify(next, null, 2) + '\\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' }); renameSync(tmp, dst); } finally { rmSync(tmp, { force: true }); } console.error('PASEO_AGY_SET_OK:' + (process.env.PASEO_AGY_SET_NONCE || '')); process.exit(1);";

const ANTIGRAVITY_APIKEY_SETTINGS_TERMINAL_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const rel = String(payload.relGeminiDir || '.gemini').trim();
if (!rel || rel.includes('..') || rel.includes('/') || rel.includes('\\\\')) throw new Error('Invalid gemini dir');
const dir = path.join(os.homedir(), rel);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const dst = path.join(dir, 'settings.json');
let cur = {};
if (fs.existsSync(dst)) {
  try {
    const p = JSON.parse(fs.readFileSync(dst, 'utf8'));
    if (p && typeof p === 'object' && !Array.isArray(p)) cur = p;
  } catch {}
}
const sec = cur.security && typeof cur.security === 'object' && !Array.isArray(cur.security) ? cur.security : {};
const auth = sec.auth && typeof sec.auth === 'object' && !Array.isArray(sec.auth) ? sec.auth : {};
const next = { ...cur, security: { ...sec, auth: { ...auth, selectedType: 'gemini-api-key' } } };
const tmp = dst + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
try {
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, dst);
} finally {
  fs.rmSync(tmp, { force: true });
}
return { ok: true };
`;

async function hydrateRemoteAntigravityApiKeySettings(
  client: HostPaseoClient,
  opts: { isWindowsTarget: boolean; relGeminiDir: string },
): Promise<void> {
  const nonce = randomNonce();
  try {
    await runRemoteOneShotProvider(client, {
      idPrefix: "agy-key-set",
      script: ANTIGRAVITY_APIKEY_SETTINGS_ONESHOT_SCRIPT,
      env: {
        PASEO_AGY_GEM_DIR: opts.relGeminiDir,
        PASEO_AGY_SET_NONCE: nonce,
      },
      okMarker: `PASEO_AGY_SET_OK:${nonce}`,
      isWindows: opts.isWindowsTarget,
    });
  } catch (error) {
    const workspaceId = await pickRemoteWorkspaceId(client);
    if (!workspaceId || typeof client.terminals?.create !== "function") throw error;
    await runRemoteNodeJson(client, {
      name: "antigravity-key-settings",
      script: ANTIGRAVITY_APIKEY_SETTINGS_TERMINAL_SCRIPT,
      payload: { relGeminiDir: opts.relGeminiDir },
      timeoutMs: 12_000,
    });
  }
}

export async function exportClaudeAuthViaPaseoClient(serverId: string, id: string): Promise<ClaudeSyncedAuth> {
  const client = getPaseoClient(serverId);
  const { config } = await client.config.get();
  const provider = config.providers?.[id];
  if (id !== "claude" && provider?.extends !== "claude") {
    throw new Error("The selected provider is not a Claude account.");
  }
  const env = asStringRecord(provider?.env);
  const auth = await runRemoteNodeJson(client, {
    name: "claude-auth-export",
    script: CLAUDE_AUTH_EXPORT_SCRIPT,
    payload: {
      builtin: id === "claude",
      configDir: env.CLAUDE_CONFIG_DIR || (id === "claude" ? "" : `~/.${id}`),
      env: { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
        ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL },
    },
  });
  return ClaudeSyncedAuthSchema.parse(auth);
}

interface ClaudeAuthDeployOptions {
  claudeAuth?: ClaudeSyncedAuth;
  hydrateClaudeAuth?: (configDir?: string) => Promise<void>;
}

async function applyRemoteClaudeAuth(
  client: HostPaseoClient,
  env: Record<string, string>,
  options: ClaudeAuthDeployOptions,
  configDir: string | undefined,
  isWindows: boolean,
): Promise<void> {
  const auth = options.claudeAuth;
  if (!auth) return;
  if (options.hydrateClaudeAuth) await options.hydrateClaudeAuth(configDir);
  else await runRemoteAuthWrite(client, "claude-auth-sync", CLAUDE_AUTH_HYDRATE_SCRIPT, { configDir, auth }, isWindows);
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    delete env[key];
  }
  if (auth.kind === "api-key") env.ANTHROPIC_API_KEY = auth.apiKey;
  if (auth.kind === "oauth-token") env.CLAUDE_CODE_OAUTH_TOKEN = auth.token;
}

export interface SourceAccountSecrets {
  apiKey?: string;
  claudeOauthToken?: string;
  relayCheckinToken?: string;
  relayCheckinUser?: string;
  relayCheckinPath?: string;
}

export async function readSourceAccountSecretsViaPaseoClient(
  serverId: string,
  providerId: string,
  opts: {
    kind: AccountKind;
    antigravityMode?: "google-oauth" | "api-key" | "relay" | null;
    domesticPreset?: DomesticAcpPreset | null;
    customTokenEnv?: string;
  },
): Promise<SourceAccountSecrets> {
  const client = getPaseoClient(serverId);
  const { config } = await client.config.get();
  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const cfg = rawProviders[providerId];
  if (!cfg) return {};
  const env = asStringRecord(cfg.env);
  const out: SourceAccountSecrets = {};

  if (opts.kind === "codex-relay") {
    if (env.OPENAI_API_KEY?.trim()) out.apiKey = env.OPENAI_API_KEY.trim();
    if (env[RELAY_CHECKIN_TOKEN_ENV]?.trim()) {
      out.relayCheckinToken = env[RELAY_CHECKIN_TOKEN_ENV].trim();
    }
    if (env[RELAY_CHECKIN_USER_ENV]?.trim()) {
      out.relayCheckinUser = env[RELAY_CHECKIN_USER_ENV].trim();
    }
    if (env[RELAY_CHECKIN_PATH_ENV]?.trim()) {
      out.relayCheckinPath = env[RELAY_CHECKIN_PATH_ENV].trim();
    }
  } else if (opts.kind === "claude-relay") {
    const tok = env.ANTHROPIC_AUTH_TOKEN?.trim() || env.ANTHROPIC_API_KEY?.trim();
    if (tok) out.apiKey = tok;
    if (env[RELAY_CHECKIN_TOKEN_ENV]?.trim()) {
      out.relayCheckinToken = env[RELAY_CHECKIN_TOKEN_ENV].trim();
    }
    if (env[RELAY_CHECKIN_USER_ENV]?.trim()) {
      out.relayCheckinUser = env[RELAY_CHECKIN_USER_ENV].trim();
    }
    if (env[RELAY_CHECKIN_PATH_ENV]?.trim()) {
      out.relayCheckinPath = env[RELAY_CHECKIN_PATH_ENV].trim();
    }
  } else if (opts.kind === "claude-official") {
    if (env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
      out.claudeOauthToken = env.CLAUDE_CODE_OAUTH_TOKEN.trim();
    } else if (env.ANTHROPIC_API_KEY?.trim()) {
      out.apiKey = env.ANTHROPIC_API_KEY.trim();
    }
  } else if (opts.kind === "antigravity") {
    if (opts.antigravityMode === "relay") {
      const tok =
        env.ANTHROPIC_AUTH_TOKEN?.trim() ||
        env.ANTHROPIC_API_KEY?.trim() ||
        env.OPENAI_API_KEY?.trim();
      if (tok) out.apiKey = tok;
      if (env[RELAY_CHECKIN_TOKEN_ENV]?.trim()) {
        out.relayCheckinToken = env[RELAY_CHECKIN_TOKEN_ENV].trim();
      }
      if (env[RELAY_CHECKIN_USER_ENV]?.trim()) {
        out.relayCheckinUser = env[RELAY_CHECKIN_USER_ENV].trim();
      }
      if (env[RELAY_CHECKIN_PATH_ENV]?.trim()) {
        out.relayCheckinPath = env[RELAY_CHECKIN_PATH_ENV].trim();
      }
    } else if (opts.antigravityMode === "api-key") {
      const key = env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim();
      if (key) out.apiKey = key;
    }
  } else if (opts.kind === "domestic-acp" && opts.domesticPreset) {
    const names = resolveAcpEnvironment(opts.domesticPreset, cfg.command, env, {
      customTokenEnv: opts.customTokenEnv,
    });
    if (names.tokenEnv && env[names.tokenEnv]?.trim()) {
      out.apiKey = env[names.tokenEnv]!.trim();
    } else if (/(?:^|[/\\])dsh(?:\.exe|\.cmd)?$/i.test(cfg.command?.[0] ?? "")) {
      const settings = await runRemoteNodeJson<{ apiKey?: string }>(client, {
        name: "deepseek-auth-export",
        payload: { configDir: env.DSH_HOME, home: env.HOME },
        script: String.raw`
const fs = require('node:fs'), path = require('node:path');
const home = payload.home || require('node:os').homedir();
const dir = String(payload.configDir || '');
const file = path.join(/^~[\/]/.test(dir) ? path.join(home, dir.slice(2)) : dir || path.join(home, '.dsh'), '.env');
try {
  if (fs.statSync(file).size > 65536) return {};
  const settings = require('node:util').parseEnv(fs.readFileSync(file, 'utf8'));
  return { apiKey: settings.DEEPSEEK_API_KEY?.trim() };
} catch (error) {
  if (error.code === 'ENOENT') return {};
  throw error;
}
`,
      });
      if (settings.apiKey) out.apiKey = settings.apiKey;
    }
  }

  return out;
}

export async function saveProxySourceViaPaseoClient(
  serverId: string,
  agentId: "antigravity" | "claude" | "codex",
  source: ProxySourceBinding,
  options: ClaudeAuthDeployOptions & {
    enabled?: boolean;
    apiKey?: string;
    claudeOauthToken?: string;
    noProxy?: string;
    ensureRuntime?: () => Promise<void>;
    ensureRoute?: () => Promise<EnsureRemoteSshRouteResult>;
    antigravityAuth?: AntigravityExportedAuth;
    antigravityAuthSourceServerId?: string;
    hydrateAntigravityAuth?: () => Promise<void>;
    antigravityAuthWarning?: string;
    syncedAccountMeta?: SyncedAccountMetadata;
    crossHostDeploy?: boolean;
    retryDelaysMs?: readonly number[];
  } = {},
): Promise<{ id: string; label: string; warning?: string }> {
  const retryOpts = options.retryDelaysMs ? { delaysMs: options.retryDelaysMs } : undefined;
  const { config, isWindowsTarget } = await withFreshPaseoClient(
    serverId,
    async (client) => {
      const { config: currentConfig } = await client.config.get();
      const isWin = await detectRemoteIsWindows(client, currentConfig);
      return { config: currentConfig, isWindowsTarget: isWin };
    },
    retryOpts,
  );
  await options.ensureRuntime?.();
  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const previous = rawProviders[agentId] ?? {};
  const previousEnv = asStringRecord(previous.env);
  const restoredOriginalCmd = resolveRestoredCommand(previous);
  const originalCmd =
    agentId === "antigravity" &&
    restoredOriginalCmd &&
    restoredOriginalCmd[0]?.trim().toLowerCase() === "antigravity"
      ? undefined
      : restoredOriginalCmd;

  const nodeBin = isWindowsTarget ? "node.exe" : "node";

  const warnings: string[] = [];
  if (options.antigravityAuthWarning) {
    warnings.push(options.antigravityAuthWarning);
  }

  let routeResult: EnsureRemoteSshRouteResult | null = null;
  if (!source.fixedProxyUrl?.trim()) {
    try {
      routeResult = options.ensureRoute
        ? await options.ensureRoute()
        : await ensureRemoteSshRouteViaPaseoClient(serverId, source.serverId, {
            agentId,
            retryDelaysMs: options.retryDelaysMs,
          });
    } catch (err) {
      if (isTransientHostError(err)) throw err;
      routeResult = { status: "missing" };
    }
  }

  let hydratedAntigravityAuth = false;
  if (agentId === "antigravity" && options.antigravityAuth) {
    if (options.hydrateAntigravityAuth) {
      await options.hydrateAntigravityAuth();
    } else {
      await withFreshPaseoClient(
        serverId,
        (client) =>
          hydrateRemoteAntigravityAuth(client, {
            isWindowsTarget,
            tokenJson: options.antigravityAuth!.tokenJson,
            providerId: agentId,
          }),
        retryOpts,
      );
    }
    hydratedAntigravityAuth = true;
  }
  if (agentId === "antigravity" && options.apiKey?.trim()) {
    if (previousEnv[ANTIGRAVITY_PROVIDER_ID_ENV]) {
      await withFreshPaseoClient(
        serverId,
        (client) =>
          runRemoteAuthWrite(
            client,
            "agy-auth-detach",
            ANTIGRAVITY_AUTH_HYDRATE_SCRIPT,
            { providerId: agentId, clear: true },
            isWindowsTarget,
          ),
        retryOpts,
      );
      for (const key of antigravitySourceEnvKeys) delete previousEnv[key];
    }
    await withFreshPaseoClient(
      serverId,
      (client) =>
        hydrateRemoteAntigravityApiKeySettings(client, {
          isWindowsTarget,
          relGeminiDir: ".gemini",
        }),
      retryOpts,
    );
  }

  const nextEnv: Record<string, string> = { ...previousEnv };
  if (options.crossHostDeploy) {
    stripSyncedAccountMetaEnv(nextEnv);
    delete nextEnv[ACCOUNT_PLAN_EXPIRES_AT_ENV];
  }
  stripSourceBindingEnv(nextEnv);
  stripRelayCheckinEnv(nextEnv);
  delete nextEnv.HTTP_PROXY;
  delete nextEnv.HTTPS_PROXY;
  delete nextEnv.ALL_PROXY;
  delete nextEnv.http_proxy;
  delete nextEnv.https_proxy;
  delete nextEnv.all_proxy;

  const useDirectMode = !source.fixedProxyUrl?.trim() && routeResult?.status === "direct";

  if (options.noProxy?.trim()) {
    nextEnv.NO_PROXY = options.noProxy.trim();
  } else {
    nextEnv.NO_PROXY = mergeNoProxyValues(previousEnv.NO_PROXY, DEFAULT_LAN_NO_PROXY);
  }

  if (agentId === "antigravity") {
    if (options.apiKey?.trim()) {
      nextEnv.GEMINI_API_KEY = options.apiKey.trim();
      delete nextEnv.GOOGLE_API_KEY;
      stripSyncedAccountMetaEnv(nextEnv);
    } else if (hydratedAntigravityAuth) {
      delete nextEnv.GEMINI_API_KEY;
      delete nextEnv.GOOGLE_API_KEY;
      applySyncedAccountMetaEnv(
        nextEnv,
        resolveAntigravitySyncedMeta(options.syncedAccountMeta, options.antigravityAuth),
      );
    } else if (options.syncedAccountMeta) {
      applySyncedAccountMetaEnv(nextEnv, options.syncedAccountMeta);
    }
  }
  if (agentId === "antigravity" && options.antigravityAuth) {
    delete nextEnv.ANTIGRAVITY_HOME;
    applyAntigravityAuthSourceEnv(nextEnv, agentId, options.antigravityAuth, options.antigravityAuthSourceServerId);
  }
  if (agentId === "claude") {
    if (options.claudeOauthToken?.trim() || options.apiKey?.trim()) {
      delete nextEnv.ANTHROPIC_BASE_URL;
      delete nextEnv.ANTHROPIC_AUTH_TOKEN;
    }
    if (options.claudeOauthToken?.trim()) {
      delete nextEnv.ANTHROPIC_API_KEY;
      nextEnv.CLAUDE_CODE_OAUTH_TOKEN = options.claudeOauthToken.trim();
    } else if (options.apiKey?.trim()) {
      delete nextEnv.CLAUDE_CODE_OAUTH_TOKEN;
      nextEnv.ANTHROPIC_API_KEY = options.apiKey.trim();
    }
    await withFreshPaseoClient(
      serverId,
      (client) =>
        applyRemoteClaudeAuth(client, nextEnv, options, nextEnv.CLAUDE_CONFIG_DIR, isWindowsTarget),
      retryOpts,
    );
    if (options.syncedAccountMeta) {
      applySyncedAccountMetaEnv(nextEnv, options.syncedAccountMeta);
    }
  }

  const useTokenFile =
    agentId === "antigravity" &&
    !options.apiKey?.trim() &&
    (hydratedAntigravityAuth || previousEnv.PASEO_ANTIGRAVITY_USE_TOKEN_FILE === "1");
  if (useTokenFile) {
    nextEnv.PASEO_ANTIGRAVITY_USE_TOKEN_FILE = "1";
    nextEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true";
  }

  const replaced = agentId in rawProviders ? [agentId] : [];

  const nameMap = { antigravity: "Antigravity (built-in)", claude: "Claude (built-in)", codex: "Codex (built-in)" };

  if (useDirectMode) {
    if (useTokenFile && !nextEnv.SSH_CONNECTION && !nextEnv.SSH_CLIENT && !nextEnv.SSH_TTY) {
      nextEnv.SSH_CONNECTION = "127.0.0.1 1 127.0.0.1 22";
    }
    let directCmd =
      agentId === "antigravity" ? normalizeAntigravityDirectCommand(originalCmd) : originalCmd;
    if (nextEnv[ANTIGRAVITY_PROVIDER_ID_ENV]) {
      if (directCmd) {
        nextEnv.PASEO_ORIGINAL_COMMAND = JSON.stringify(directCmd);
        nextEnv.PASEO_PROXY_SOURCE_TARGET_CMD = JSON.stringify(directCmd);
      }
      directCmd = [nodeBin, "--input-type=module", "-e", LOAD_SSH_PROXY_LAUNCHER, "--",
        "--paseo-agent=antigravity", "acp", "--disable-telemetry"];
    }
    await replaceProvidersForHost(
      serverId,
      config,
      replaced,
      {
        [agentId]: {
          ...(directCmd ? { command: directCmd } : {}),
          enabled: options.enabled ?? previous.enabled ?? true,
          env: nextEnv,
          ...(agentId === "antigravity"
            ? {
                additionalModels: buildAntigravityBuiltinAdditionalModels(
                  previous.additionalModels,
                ),
              }
            : {}),
        },
      },
      retryOpts,
    );
    const liveEntry = await withFreshPaseoClient(
      serverId,
      async (client) => {
        await client.providers.refresh({ providers: [agentId] });
        const snap = await client.providers.snapshot().catch(() => null);
        return extractProviderSnapshotEntries(snap).find((e) => e.provider === agentId);
      },
      retryOpts,
    );
    if (liveEntry && (liveEntry.status === "error" || liveEntry.status === "unavailable")) {
      warnings.push(
        liveEntry.error ||
          `${agentId} is ${liveEntry.status} on the target host. Check that the CLI is installed and sign-in is ready.`,
      );
    } else if (options.crossHostDeploy && (options.enabled ?? previous.enabled ?? true)) {
      const pending = pendingProviderWarning(agentId, liveEntry);
      if (pending) warnings.push(pending);
    }
    return {
      id: agentId,
      label: `${nameMap[agentId]} · Direct`,
      ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
    };
  }

  nextEnv.PASEO_PROXY_SOURCE_SERVER = source.serverId;
  nextEnv.PASEO_PROXY_SOURCE_LABEL = source.hostLabel;
  nextEnv.PASEO_PROXY_SOURCE_AGENT = agentId;
  if (source.fixedProxyUrl?.trim()) {
    const normalized = normalizeProxyAddress(source.fixedProxyUrl);
    if (normalized) nextEnv.PASEO_PROXY_SOURCE_FIXED_URL = normalized;
  }
  if (originalCmd && originalCmd.length > 0) {
    nextEnv.PASEO_ORIGINAL_COMMAND = JSON.stringify(originalCmd);
    nextEnv.PASEO_PROXY_SOURCE_TARGET_CMD = JSON.stringify(originalCmd);
  }

  await replaceProvidersForHost(
    serverId,
    config,
    replaced,
    {
      [agentId]: {
        enabled: options.enabled ?? previous.enabled ?? true,
        command: [
          nodeBin,
          "--input-type=module",
          "-e",
          LOAD_SSH_PROXY_LAUNCHER,
          "--",
          `--paseo-agent=${agentId}`,
          ...(agentId === "antigravity" ? ["acp", "--disable-telemetry"] : []),
        ],
        env: nextEnv,
        ...(agentId === "antigravity"
          ? { additionalModels: buildAntigravityBuiltinAdditionalModels(previous.additionalModels) }
          : {}),
      },
    },
    retryOpts,
  );
  const liveEntry = await withFreshPaseoClient(
    serverId,
    async (client) => {
      await client.providers.refresh({ providers: [agentId] });
      const snap = await client.providers.snapshot().catch(() => null);
      return extractProviderSnapshotEntries(snap).find((e) => e.provider === agentId);
    },
    retryOpts,
  );
  if (!source.fixedProxyUrl?.trim() && routeResult?.status === "missing") {
    warnings.push(
      `Target host has no SSH route configured for ${source.hostLabel} (${source.serverId}). Open SSH Routes on the target host to configure it.`,
    );
  } else if (liveEntry && (liveEntry.status === "error" || liveEntry.status === "unavailable")) {
    warnings.push(
      liveEntry.error ||
        `${agentId} is ${liveEntry.status} on the target host. Check that the CLI is installed and the SSH route / sign-in is ready.`,
    );
  } else if (options.crossHostDeploy && (options.enabled ?? previous.enabled ?? true)) {
    const pending = pendingProviderWarning(agentId, liveEntry);
    if (pending) warnings.push(pending);
  }

  return {
    id: agentId,
    label: `${nameMap[agentId]} · Via ${source.hostLabel}`,
    ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
  };
}

export async function saveAccountViaPaseoClient(
  serverId: string,
  input: SaveAccountInput,
  options: ClaudeAuthDeployOptions & {
    allowUpsert?: boolean;
    crossHostDeploy?: boolean;
    deployModelKey?: (id: string) => Promise<void
>;
    qoderBrowserAuth?: QoderBrowserAuth;
    hydrateQoderAuth?: (configDir?: string) => Promise<void
>;
    workbuddyAuth?: WorkBuddySyncedAuth;
    hydrateWorkBuddyAuth?: (configDir?: string) => Promise<void
>;
    minimaxAuth?: MiniMaxSyncedAuth;
    minimaxAuthSource?: { serverId: string; dataDir?: string };
    hydrateMiniMaxAuth?: (configDir?: string) => Promise<void>;
    antigravityAuth?: AntigravityExportedAuth;
    antigravityAuthSourceServerId?: string;
    hydrateAntigravityAuth?: (antigravityHome?: string) => Promise<void>;
    antigravityAuthWarning?: string;
    syncedAccountMeta?: SyncedAccountMetadata;
    ensureRuntime?: () => Promise<void>;
    ensureRoute?: () => Promise<EnsureRemoteSshRouteResult>;
    retryDelaysMs?: readonly number[];
  } = {},
): Promise<{ id: string; label: string; warning?: string }> {
  const retryOpts = options.retryDelaysMs ? { delaysMs: options.retryDelaysMs } : undefined;
  const { client, config } = await withFreshPaseoClient(
    serverId,
    async (freshClient) => {
      const { config: currentConfig } = await freshClient.config.get();
      return { client: freshClient, config: currentConfig };
    },
    retryOpts,
  );
  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const existingIds = new Set(Object.keys(rawProviders));

  const effectiveAntigravityMode =
    input.kind === "antigravity" ? (input.antigravityMode ?? "google-oauth") : null;
  const effectiveDomesticPreset: DomesticAcpPreset = input.domesticPreset ?? "trae";

  const targetPlugin = config.plugins?.["provider-accounts"];
  const pluginPath = targetPlugin?.path;
  const pluginHintPaths =
    typeof pluginPath === "string" && pluginPath.trim() ? [pluginPath.trim()] : [];
  let inferredHome = inferRemoteHome(rawProviders, pluginHintPaths);
  const resolveCompatibleInferredHome = async (isWindowsTarget: boolean): Promise<string> => {
    if (inferredHome && isCompatibleTargetDir(inferredHome, isWindowsTarget, "")) {
      return inferredHome;
    }
    const localFiltered = inferRemoteHome(rawProviders, pluginHintPaths, {
      isWindows: isWindowsTarget,
    });
    if (localFiltered) {
      inferredHome = localFiltered;
      return localFiltered;
    }
    const hintPaths = await collectRemoteHintPaths(getPaseoClient(serverId));
    const hinted = inferRemoteHome(rawProviders, [...pluginHintPaths, ...hintPaths], {
      isWindows: isWindowsTarget,
    });
    if (hinted) inferredHome = hinted;
    return hinted;
  };
  const shouldCollectHints =
    (!inferredHome &&
      (input.kind === "codex-official" ||
        input.kind === "claude-official" ||
        (input.kind === "antigravity" && effectiveAntigravityMode === "google-oauth") ||
        (input.kind === "domestic-acp" &&
          effectiveDomesticPreset !== "custom-acp" &&
          (!input.reuseDesktopDir ||
            isQoderPreset(effectiveDomesticPreset) ||
            isWorkBuddyPreset(effectiveDomesticPreset) ||
            isMiniMaxPreset(effectiveDomesticPreset))))) ||
    (input.kind === "domestic-acp" &&
      (isQoderPreset(effectiveDomesticPreset) ||
        isWorkBuddyPreset(effectiveDomesticPreset) ||
        isMiniMaxPreset(effectiveDomesticPreset)) &&
      options.crossHostDeploy &&
      pluginHintPaths.length === 0);
  if (shouldCollectHints) {
    const hintPaths = await collectRemoteHintPaths(getPaseoClient(serverId));
    inferredHome = inferRemoteHome(rawProviders, [...pluginHintPaths, ...hintPaths]);
  }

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
        !RESERVED_BUILTIN_IDS.has(baseSlug) && (options.allowUpsert || !existingIds.has(baseSlug))
          ? baseSlug
          : suggestNextId(new Set([...existingIds, ...RESERVED_BUILTIN_IDS]), prefix);
    }
    if (!PROVIDER_ID_REGEX.test(id)) {
      throw new Error("Provider IDs must start with a lowercase letter and contain only lowercase letters, digits, and hyphens.");
    }
    if (RESERVED_BUILTIN_IDS.has(id)) {
      throw new Error(`"${id}" is reserved for a built-in Paseo provider.`);
    }
    if (existingIds.has(id)) {
      if (options.allowUpsert) {
        effectiveMode = "edit";
      } else {
        throw new Error(`Provider ID "${id}" already exists on the target host.`);
      }
    }
  } else if (!id) {
    throw new Error("Specify the provider ID when editing.");
  }

  const previous = rawProviders[id] ?? {};
  if (options.crossHostDeploy && previous.extends && !editingBuiltin) {
    const existing = classifyProviderMeta(id, previous);
    if (
      existing.kind !== input.kind ||
      (input.kind === "domestic-acp" &&
        previous.env?.PASEO_ACP_PRESET &&
        existing.domesticPreset !== effectiveDomesticPreset)
    ) {
      throw new Error(`Provider ID ${id} is already in use on the target host.`);
    }
  }
  const previousEnv = asStringRecord(previous.env);
  if (options.crossHostDeploy) {
    stripSyncedAccountMetaEnv(previousEnv);
    delete previousEnv[ACCOUNT_PLAN_EXPIRES_AT_ENV];
    stripRelayCheckinEnv(previousEnv);
  }
  const proxyUrl = normalizeProxyAddress(input.proxyUrl);
  const enabled = input.enabled ?? previous.enabled ?? true;
  let nextEntry: RawProviderConfig;
  let hasDeployedAcpKey = Boolean(
    input.apiKey?.trim() ||
      options.deployModelKey ||
      options.qoderBrowserAuth ||
      options.workbuddyAuth ||
      options.minimaxAuth,
  );
  let qoderSyncTargetDir = "";
  let qoderSyncIsWindowsTarget = false;
  let workbuddySyncTargetDir = "";
  let workbuddySyncIsWindowsTarget = false;
  let minimaxSyncTargetDir = "";
  let minimaxSyncIsWindowsTarget = false;
  let isolatedAntigravityRouteWarning: string | undefined;
  let isolatedAntigravityCheckLiveStatus = false;

  if (input.kind === "antigravity" && effectiveAntigravityMode !== "google-oauth" &&
      previousEnv[ANTIGRAVITY_PROVIDER_ID_ENV]) {
    await runRemoteAuthWrite(client, "agy-auth-detach", ANTIGRAVITY_AUTH_HYDRATE_SCRIPT,
      { providerId: id, clear: true }, await detectRemoteIsWindows(client, config));
    for (const key of antigravitySourceEnvKeys) delete previousEnv[key];
  }

  if (id === "codex" || id === "claude") {
    const restoredCmd = resolveRestoredCommand(previous);
    const nextEnv: Record<string, string> = { ...previousEnv };
    stripSourceBindingEnv(nextEnv);

    if (id === "codex" && input.kind === "codex-relay") {
      // Guard against polluting derived official codex providers on remote hosts.
      const hasDerivedOfficialCodex = Object.entries(rawProviders).some(
        ([pid, pcfg]) =>
          pid !== "codex" &&
          pcfg.extends === "codex" &&
          !asStringRecord(pcfg.env).OPENAI_BASE_URL &&
          !readCodexSourceBinding(asStringRecord(pcfg.env)),
      );
      if (hasDerivedOfficialCodex) {
        throw new Error(
          "Isolated Codex accounts on the target inherit the built-in provider environment. Edit the built-in relay on the target host to update its config.toml, or send the relay as a separate provider.",
        );
      }
      const baseUrl = input.baseUrl?.trim() || previousEnv.OPENAI_BASE_URL || "";
      const apiKey = input.apiKey?.trim() || previousEnv.OPENAI_API_KEY || "";
      const models = enrichModelsWithThinkingOptions(
        input.models ?? asModels(previous.models),
        "codex-relay",
      );
      if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) throw new Error("Enter a valid relay base URL.");
      if (!apiKey) throw new Error("Enter the relay API key.");
      if (models.length === 0) throw new Error("Enter at least one model ID.");
      nextEnv.OPENAI_BASE_URL = baseUrl;
      nextEnv.OPENAI_API_KEY = apiKey;
      stripSyncedAccountMetaEnv(nextEnv);
      applyRelayCheckinEnvRemote(nextEnv, previousEnv, input);
      applyProxyEnvRemote(nextEnv, proxyUrl, input.noProxy, baseUrl);
      nextEntry = {
        ...(restoredCmd ? { command: restoredCmd } : {}),
        enabled,
        env: nextEnv,
        models,
      };
    } else if (id === "claude" && input.kind === "claude-relay") {
      const hasDerivedOfficialClaude = Object.entries(rawProviders).some(
        ([pid, pcfg]) =>
          pid !== "claude" &&
          pcfg.extends === "claude" &&
          !asStringRecord(pcfg.env).ANTHROPIC_BASE_URL,
      );
      if (hasDerivedOfficialClaude) {
        throw new Error(
          "The target has isolated official Claude accounts. Edit the relay on the target host to update its settings.json, or send the relay as a separate provider.",
        );
      }
      const baseUrl = input.baseUrl?.trim() || previousEnv.ANTHROPIC_BASE_URL || "";
      const token =
        input.apiKey?.trim() ||
        previousEnv.ANTHROPIC_AUTH_TOKEN ||
        previousEnv.ANTHROPIC_API_KEY ||
        "";
      if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) throw new Error("Enter a valid relay base URL.");
      if (!token) throw new Error("Enter the relay API key or token.");
      const models = enrichModelsWithThinkingOptions(
        input.models ?? asModels(previous.models),
        "claude-relay",
      );
      const defaultModel = models.find((m) => m.isDefault)?.id ?? models[0]?.id;
      nextEnv.ANTHROPIC_BASE_URL = baseUrl;
      nextEnv.ANTHROPIC_AUTH_TOKEN = token;
      nextEnv.CLAUDE_CODE_AUTO_MODE_SERVER = "0";
      nextEnv.CLAUDE_CODE_ATTRIBUTION_HEADER = "0";
      nextEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
      if (defaultModel) nextEnv.ANTHROPIC_MODEL = defaultModel;
      stripSyncedAccountMetaEnv(nextEnv);
      applyRelayCheckinEnvRemote(nextEnv, previousEnv, input);
      applyProxyEnvRemote(nextEnv, proxyUrl, input.noProxy, baseUrl);
      const disableWebSearch = input.disableWebSearch ?? true;
      nextEntry = {
        ...(restoredCmd ? { command: restoredCmd } : {}),
        enabled,
        env: nextEnv,
        ...(disableWebSearch ? { disallowedTools: ["WebSearch"] } : {}),
        ...(models.length > 0 ? { models } : {}),
      };
    } else {
      // Built-in codex / claude official mode (with optional proxy or proxySource)
      stripRelayCheckinEnv(nextEnv);
      delete nextEnv.OPENAI_BASE_URL;
      delete nextEnv.OPENAI_API_KEY;
      delete nextEnv.ANTHROPIC_BASE_URL;
      delete nextEnv.ANTHROPIC_AUTH_TOKEN;
      delete nextEnv.ANTHROPIC_MODEL;
      delete nextEnv.CLAUDE_CODE_AUTO_MODE_SERVER;
      delete nextEnv.CLAUDE_CODE_ATTRIBUTION_HEADER;
      delete nextEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
      if (id === "claude") {
        if (input.claudeOauthToken?.trim()) {
          delete nextEnv.ANTHROPIC_API_KEY;
          nextEnv.CLAUDE_CODE_OAUTH_TOKEN = input.claudeOauthToken.trim();
        } else if (input.apiKey?.trim()) {
          delete nextEnv.CLAUDE_CODE_OAUTH_TOKEN;
          nextEnv.ANTHROPIC_API_KEY = input.apiKey.trim();
        }
      }

      if (input.proxySource && !input.clearSourceBinding) {
        return saveProxySourceViaPaseoClient(serverId, id, input.proxySource, {
          enabled,
          apiKey: input.apiKey,
          claudeOauthToken: input.claudeOauthToken,
          noProxy: input.noProxy,
          ensureRuntime: options.ensureRuntime,
          crossHostDeploy: options.crossHostDeploy,
          claudeAuth: options.claudeAuth,
          hydrateClaudeAuth: options.hydrateClaudeAuth,
          syncedAccountMeta: options.syncedAccountMeta,
        });
      }

      if (id === "claude" && options.claudeAuth) {
        await applyRemoteClaudeAuth(client, nextEnv, options, nextEnv.CLAUDE_CONFIG_DIR,
          await detectRemoteIsWindows(client, config));
      }
      if (options.syncedAccountMeta) {
        applySyncedAccountMetaEnv(nextEnv, options.syncedAccountMeta);
      }
      applyProxyEnvRemote(nextEnv, proxyUrl, input.noProxy);
      nextEntry = {
        ...(restoredCmd ? { command: restoredCmd } : {}),
        enabled,
        ...(Object.keys(nextEnv).length > 0 ? { env: nextEnv } : {}),
      };
    }
  } else if (input.kind === "antigravity") {
    if (id === "antigravity" && effectiveAntigravityMode !== "relay") {
      if (input.proxySource && !input.clearSourceBinding) {
        return saveProxySourceViaPaseoClient(serverId, "antigravity", input.proxySource, {
          enabled,
          apiKey: effectiveAntigravityMode === "api-key" ? input.apiKey : undefined,
          noProxy: input.noProxy,
          ensureRuntime: options.ensureRuntime,
          crossHostDeploy: options.crossHostDeploy,
          antigravityAuthSourceServerId: options.antigravityAuthSourceServerId,
          antigravityAuth: effectiveAntigravityMode === "google-oauth" ? options.antigravityAuth : undefined,
          hydrateAntigravityAuth: effectiveAntigravityMode === "google-oauth" ? options.hydrateAntigravityAuth : undefined,
          antigravityAuthWarning: effectiveAntigravityMode === "google-oauth" ? options.antigravityAuthWarning : undefined,
          syncedAccountMeta: effectiveAntigravityMode === "google-oauth" ? options.syncedAccountMeta : undefined,
        });
      }
      const restoredCmd = resolveRestoredCommand(previous);
      const nextEnv: Record<string, string> = { ...previousEnv };
      stripSourceBindingEnv(nextEnv);
      stripRelayCheckinEnv(nextEnv);
      delete nextEnv.PASEO_ACCOUNT_KIND;
      if (effectiveAntigravityMode === "api-key") {
        const apiKey =
          input.apiKey?.trim() || previousEnv.GEMINI_API_KEY || previousEnv.GOOGLE_API_KEY || "";
        if (!apiKey) throw new Error("Enter a Gemini API key.");
        nextEnv.GEMINI_API_KEY = apiKey;
        delete nextEnv.GOOGLE_API_KEY;
        stripSyncedAccountMetaEnv(nextEnv);
        const isWindowsTarget = await detectRemoteIsWindows(client, config);
        await hydrateRemoteAntigravityApiKeySettings(client, {
          isWindowsTarget,
          relGeminiDir: ".gemini",
        });
      } else {
        delete nextEnv.GEMINI_API_KEY;
        delete nextEnv.GOOGLE_API_KEY;
        const keepTokenFile =
          Boolean(options.antigravityAuth) ||
          previousEnv.PASEO_ANTIGRAVITY_USE_TOKEN_FILE === "1";
        if (options.antigravityAuth) {
          if (options.hydrateAntigravityAuth) {
            await options.hydrateAntigravityAuth();
          } else {
            const isWindowsTarget = await detectRemoteIsWindows(client, config);
            await hydrateRemoteAntigravityAuth(client, {
              isWindowsTarget,
              tokenJson: options.antigravityAuth.tokenJson,
              providerId: id,
            });
          }
        }
        if (options.antigravityAuth) {
          delete nextEnv.ANTIGRAVITY_HOME;
          applyAntigravityAuthSourceEnv(nextEnv, id, options.antigravityAuth, options.antigravityAuthSourceServerId);
        }
        if (keepTokenFile) {
          nextEnv.PASEO_ANTIGRAVITY_USE_TOKEN_FILE = "1";
          nextEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true";
          if (!nextEnv.SSH_CONNECTION && !nextEnv.SSH_CLIENT && !nextEnv.SSH_TTY) {
            nextEnv.SSH_CONNECTION = "127.0.0.1 1 127.0.0.1 22";
          }
        }
        const builtinAgyMeta = resolveAntigravitySyncedMeta(
          options.syncedAccountMeta,
          options.antigravityAuth,
        );
        if (builtinAgyMeta) {
          applySyncedAccountMetaEnv(nextEnv, builtinAgyMeta);
        } else if (options.crossHostDeploy && !options.antigravityAuth) {
          stripSyncedAccountMetaEnv(nextEnv);
        }
      }
      let directCmd = normalizeAntigravityDirectCommand(restoredCmd);
      if (nextEnv[ANTIGRAVITY_PROVIDER_ID_ENV]) {
        await options.ensureRuntime?.();
        if (directCmd) {
          nextEnv.PASEO_ORIGINAL_COMMAND = JSON.stringify(directCmd);
          nextEnv.PASEO_PROXY_SOURCE_TARGET_CMD = JSON.stringify(directCmd);
        }
        directCmd = [
          (await withFreshPaseoClient(
            serverId,
            (freshClient) => detectRemoteIsWindows(freshClient, config),
            retryOpts,
          ))
            ? "node.exe"
            : "node",
          "--input-type=module", "-e", LOAD_SSH_PROXY_LAUNCHER, "--",
          "--paseo-agent=antigravity", "acp", "--disable-telemetry",
        ];
      }
      applyProxyEnvRemote(nextEnv, proxyUrl, input.noProxy);
      nextEntry = {
        ...(directCmd ? { command: directCmd } : {}),
        enabled,
        ...(Object.keys(nextEnv).length > 0 ? { env: nextEnv } : {}),
        ...(input.models?.length
          ? { models: input.models, additionalModels: [] }
          : { additionalModels: buildAntigravityBuiltinAdditionalModels(previous.additionalModels) }),
      };
    } else if (effectiveAntigravityMode === "google-oauth") {
      await options.ensureRuntime?.().catch(() => undefined);
      const isWindowsTarget = await withFreshPaseoClient(
        serverId,
        (freshClient) => detectRemoteIsWindows(freshClient, config),
        retryOpts,
      );
      const targetHome = await resolveCompatibleInferredHome(isWindowsTarget);
      const rawInputDir = input.isolatedDir?.trim();
      const validInputDir =
        rawInputDir &&
        (!options.crossHostDeploy ||
          isCompatibleTargetDir(rawInputDir, isWindowsTarget, targetHome))
          ? rawInputDir
          : undefined;
      const validPrevDir = isCompatibleTargetDir(
        previousEnv.ANTIGRAVITY_HOME,
        isWindowsTarget,
        targetHome,
      )
        ? previousEnv.ANTIGRAVITY_HOME?.trim()
        : undefined;
      const isolatedDir =
        validInputDir ||
        validPrevDir ||
        (targetHome ? joinRemoteHome(targetHome, `.${id}`) : `~/.${id}`);

      if (options.antigravityAuth) {
        if (options.hydrateAntigravityAuth) {
          await options.hydrateAntigravityAuth(isolatedDir);
        } else {
          await withFreshPaseoClient(
            serverId,
            (freshClient) =>
              hydrateRemoteAntigravityAuth(freshClient, {
                isWindowsTarget,
                tokenJson: options.antigravityAuth!.tokenJson,
                providerId: id,
                isolatedHome: isolatedDir,
              }),
            retryOpts,
          );
        }
      }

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
      if (options.antigravityAuth) {
        applyAntigravityAuthSourceEnv(nextEnv, id, options.antigravityAuth, options.antigravityAuthSourceServerId);
      }
      const isolatedAgyMeta = resolveAntigravitySyncedMeta(
        options.syncedAccountMeta,
        options.antigravityAuth,
      );
      if (isolatedAgyMeta) {
        applySyncedAccountMetaEnv(nextEnv, isolatedAgyMeta);
      } else if (options.crossHostDeploy && !options.antigravityAuth) {
        stripSyncedAccountMetaEnv(nextEnv);
      }

      if (input.proxySource && !input.clearSourceBinding) {
        const proxySourceServerId = input.proxySource.serverId.trim();
        const proxySourceHostLabel = input.proxySource.hostLabel.trim();
        const fixedProxyUrl = input.proxySource.fixedProxyUrl?.trim() ?? "";
        let routeResult: EnsureRemoteSshRouteResult | null = null;
        if (!fixedProxyUrl) {
          try {
            routeResult = options.ensureRoute
              ? await options.ensureRoute()
              : await ensureRemoteSshRouteViaPaseoClient(serverId, proxySourceServerId, {
                  agentId: "antigravity",
                  retryDelaysMs: options.retryDelaysMs,
                });
          } catch (err) {
            if (isTransientHostError(err)) throw err;
            routeResult = { status: "missing" };
          }
        }
        const useDirectMode = !fixedProxyUrl && routeResult?.status === "direct";
        if (useDirectMode) {
          applyProxyEnvRemote(nextEnv, null, input.noProxy);
        } else {
          applyProxyEnvRemote(nextEnv, null, input.noProxy);
          nextEnv.PASEO_PROXY_SOURCE_SERVER = proxySourceServerId;
          nextEnv.PASEO_PROXY_SOURCE_LABEL = proxySourceHostLabel;
          nextEnv.PASEO_PROXY_SOURCE_AGENT = "antigravity";
          if (fixedProxyUrl) {
            const normalizedFixed = normalizeProxyAddress(fixedProxyUrl);
            if (normalizedFixed) {
              nextEnv.PASEO_PROXY_SOURCE_FIXED_URL = normalizedFixed;
            }
          } else if (routeResult?.status === "missing") {
            isolatedAntigravityRouteWarning = `Target host has no SSH route configured for ${proxySourceHostLabel} (${proxySourceServerId}). Open SSH Routes on the target host to configure it.`;
          }
        }
        isolatedAntigravityCheckLiveStatus = true;
      } else {
        applyProxyEnvRemote(nextEnv, proxyUrl, input.noProxy);
        if (options.crossHostDeploy) {
          isolatedAntigravityCheckLiveStatus = true;
        }
      }

      const models = input.models !== undefined ? input.models : asModels(previous.models);
      nextEntry = {
        extends: "acp",
        label: input.label,
        description:
          input.description || `Isolated official Antigravity Google account (${isolatedDir})`,
        command: [
          isWindowsTarget ? "node.exe" : "node",
          "--input-type=module",
          "-e",
          LOAD_SSH_PROXY_LAUNCHER,
          "--",
          "--paseo-agent=antigravity",
          "acp",
          "--disable-telemetry",
        ],
        enabled,
        env: nextEnv,
        ...(models.length > 0 ? { models } : {}),
      };
    } else if (effectiveAntigravityMode === "api-key") {
      const apiKey =
        input.apiKey?.trim() || previousEnv.GEMINI_API_KEY || previousEnv.GOOGLE_API_KEY || "";
      if (!apiKey) throw new Error("Enter a Gemini API key.");
      const relGemDir = `.gemini-${id}`;
      const isWindowsTarget = await detectRemoteIsWindows(client, config);
      await hydrateRemoteAntigravityApiKeySettings(client, {
        isWindowsTarget,
        relGeminiDir: relGemDir,
      });
      const nextEnv: Record<string, string> = {
        PASEO_ACCOUNT_KIND: "antigravity-acp",
        GEMINI_API_KEY: apiKey,
        NO_PROXY: input.noProxy?.trim() || buildDefaultNoProxy(),
      };
      applyProxyEnvRemote(nextEnv, proxyUrl, input.noProxy);
      const models = enrichModelsWithThinkingOptions(
        input.models && input.models.length > 0 ? input.models : ANTIGRAVITY_DEFAULT_ACP_MODELS,
        "antigravity",
      );
      nextEntry = {
        extends: "acp",
        label: input.label,
        description: input.description || `Isolated Antigravity API key account (~/${relGemDir})`,
        command: ["agy", "acp", "--disable-telemetry", "--gemini-dir", relGemDir, "--app-data-dir", id],
        enabled,
        env: nextEnv,
        models,
      };
    } else {
      if (id === "antigravity") {
        id = suggestNextId(new Set([...existingIds, ...RESERVED_BUILTIN_IDS]), "antigravity-pool");
        effectiveMode = "create";
      }
      const baseUrl = input.baseUrl?.trim() || previousEnv.ANTHROPIC_BASE_URL || "";
      if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
        throw new Error("Enter a valid Antigravity reverse proxy or account pool URL.");
      }
      const token =
        input.apiKey?.trim() ||
        previousEnv.ANTHROPIC_AUTH_TOKEN ||
        previousEnv.ANTHROPIC_API_KEY ||
        "";
      if (!token) throw new Error("Enter the reverse proxy or account pool API key.");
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
      if (defaultModel) nextEnv.ANTHROPIC_MODEL = defaultModel;
      stripSyncedAccountMetaEnv(nextEnv);
      applyRelayCheckinEnvRemote(nextEnv, previousEnv, input);
      applyProxyEnvRemote(nextEnv, proxyUrl, input.noProxy, baseUrl);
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
    const requestedCommand = input.customCommand ? tokenizeCommandString(input.customCommand) : [];
    const copiedMiniMaxLogin =
      effectiveDomesticPreset === "minimax-code" &&
      usesCopiedMiniMaxLogin(previous.command);
    const replaceWorkBuddyLogin =
      effectiveDomesticPreset === "workbuddy" &&
      Boolean(input.apiKey?.trim() || options.workbuddyAuth || options.deployModelKey);
    const discardLauncher = copiedMiniMaxLogin ||
      (replaceWorkBuddyLogin && usesCopiedLogin(previous.command, "workbuddy"));
    const customCmdTokens =
      (replaceWorkBuddyLogin && usesCopiedLogin(requestedCommand, "workbuddy")) ||
      (effectiveDomesticPreset === "minimax-code" && usesCopiedMiniMaxLogin(requestedCommand))
        ? [...presetMeta.defaultCommand]
        : requestedCommand;
    const command =
      customCmdTokens.length > 0
        ? options.crossHostDeploy
          ? deploymentCommand(
              customCmdTokens,
              discardLauncher ? undefined : previous.command,
              effectiveDomesticPreset,
            )
          : isQoderPreset(effectiveDomesticPreset) && isLegacyNpxQoderCommand(customCmdTokens)
            ? [...presetMeta.defaultCommand]
            : customCmdTokens
        : Array.isArray(previous.command) &&
            previous.command.length > 0 &&
            effectiveMode === "edit" &&
            !discardLauncher &&
            !(isQoderPreset(effectiveDomesticPreset) && isLegacyNpxQoderCommand(previous.command))
          ? previous.command
          : [...presetMeta.defaultCommand];

    const names = resolveAcpEnvironment(effectiveDomesticPreset, command, previousEnv, input);
    const dirEnv = names.isolatedDirEnv;
    const existingDir = dirEnv ? previousEnv[dirEnv] : undefined;
    const isWindowsTargetForAcp = await detectRemoteIsWindows(client, config);
    inferredHome = await resolveCompatibleInferredHome(isWindowsTargetForAcp);
    const validExistingDir = isCompatibleTargetDir(
      existingDir,
      isWindowsTargetForAcp,
      inferredHome,
    )
      ? existingDir
      : undefined;
    const reuseDesktop =
      input.reuseDesktopDir ??
      ((effectiveDomesticPreset === "custom-acp" || copiedMiniMaxLogin) &&
        !input.isolatedDir &&
        !validExistingDir);
    if (
      effectiveDomesticPreset === "custom-acp" &&
      dirEnv &&
      !reuseDesktop &&
      !validExistingDir &&
      !input.isolatedDir
    ) {
      // Provider commands may still point into the source host's home after an older deployment.
      inferredHome = inferRemoteHome({}, await collectRemoteHintPaths(client));
    }
    const rawInputDir = input.isolatedDir?.trim();
    const validInputDir =
      rawInputDir &&
      (!options.crossHostDeploy ||
        isCompatibleTargetDir(rawInputDir, isWindowsTargetForAcp, inferredHome))
        ? rawInputDir
        : undefined;
    const dir = options.crossHostDeploy && validExistingDir ? validExistingDir : reuseDesktop || !dirEnv
      ? isWorkBuddyPreset(effectiveDomesticPreset) && inferredHome
        ? joinRemoteHome(inferredHome, DOMESTIC_ACP_PRESETS[effectiveDomesticPreset].defaultDesktopDir!)
        : ""
      : validInputDir ||
        validExistingDir ||
        (inferredHome ? joinRemoteHome(inferredHome, domesticAccountDirectory(id)) : "");

    if (dirEnv && !reuseDesktop && !dir) {
      throw new Error(
        `The target's home directory could not be determined. Enter an absolute ${dirEnv} path in Advanced, or create the account from the plugin on the target host.`,
      );
    }

    const nextEnv: Record<string, string> = {
      ...previousEnv,
      PASEO_ACP_PRESET: effectiveDomesticPreset,
      NO_PROXY: input.noProxy?.trim() || previousEnv.NO_PROXY || buildDefaultNoProxy(input.baseUrl),
    };
    stripRelayCheckinEnv(nextEnv);
    if (options.syncedAccountMeta) {
      applySyncedAccountMetaEnv(nextEnv, options.syncedAccountMeta);
    }
    applyProxyEnvRemote(nextEnv, proxyUrl, input.noProxy ?? previousEnv.NO_PROXY, input.baseUrl);
    if (options.qoderBrowserAuth && !input.apiKey?.trim() && names.tokenEnv) {
      // Clear any stale PAT on the target so the freshly synced browser login takes effect cleanly.
      delete nextEnv[names.tokenEnv];
    }
    if (options.workbuddyAuth && !input.apiKey?.trim() && isWorkBuddyPreset(effectiveDomesticPreset)) {
      // Clear any stale API key / token on the target so the freshly synced WorkBuddy login takes effect cleanly.
      delete nextEnv.CODEBUDDY_API_KEY;
      delete nextEnv.CODEBUDDY_AUTH_TOKEN;
      if (dir) {
        nextEnv.CODEBUDDY_AUTH_SNAPSHOT_PATH = joinRemoteHome(dir, WORKBUDDY_AUTH_SNAPSHOT_FILENAME);
        nextEnv.CODEBUDDY_CREDENTIALS_IN_MEMORY = "1";
      } else {
        delete nextEnv.CODEBUDDY_AUTH_SNAPSHOT_PATH;
        nextEnv.CODEBUDDY_CREDENTIALS_IN_MEMORY = "1";
      }
    } else if (isWorkBuddyPreset(effectiveDomesticPreset) && input.apiKey?.trim()) {
      delete nextEnv.CODEBUDDY_AUTH_SNAPSHOT_PATH;
      delete nextEnv.CODEBUDDY_CREDENTIALS_IN_MEMORY;
      delete nextEnv.CODEBUDDY_AUTH_TOKEN;
    } else if (
      isWorkBuddyPreset(effectiveDomesticPreset) &&
      options.crossHostDeploy &&
      nextEnv.CODEBUDDY_AUTH_SNAPSHOT_PATH &&
      !isCompatibleTargetDir(nextEnv.CODEBUDDY_AUTH_SNAPSHOT_PATH, isWindowsTargetForAcp, inferredHome)
    ) {
      delete nextEnv.CODEBUDDY_AUTH_SNAPSHOT_PATH;
      delete nextEnv.CODEBUDDY_CREDENTIALS_IN_MEMORY;
    }
    if (copiedMiniMaxLogin || replaceWorkBuddyLogin || (options.crossHostDeploy && hasDeployedAcpKey))
      delete nextEnv.PASEO_ACCOUNT_LOGIN;
    if (options.minimaxAuth && !input.apiKey?.trim() && isMiniMaxPreset(effectiveDomesticPreset)) {
      delete nextEnv.MINIMAX_API_KEY;
      const sourceServerId = options.minimaxAuthSource?.serverId?.trim();
      const sourceDataDir =
        options.minimaxAuthSource?.dataDir?.trim() || options.minimaxAuth.sourceDataDir?.trim();
      if (sourceServerId) {
        nextEnv[MINIMAX_AUTH_SOURCE_SERVER_ENV] = sourceServerId;
        if (sourceDataDir) nextEnv[MINIMAX_AUTH_SOURCE_DIR_ENV] = sourceDataDir;
        else delete nextEnv[MINIMAX_AUTH_SOURCE_DIR_ENV];
      }
    } else if (isMiniMaxPreset(effectiveDomesticPreset) && input.apiKey?.trim()) {
      delete nextEnv[MINIMAX_AUTH_SOURCE_SERVER_ENV];
      delete nextEnv[MINIMAX_AUTH_SOURCE_DIR_ENV];
    }
    writeAcpEnvironment(nextEnv, effectiveDomesticPreset, names, dir, input.apiKey);
    if (names.tokenEnv && nextEnv[names.tokenEnv]?.trim()) {
      hasDeployedAcpKey = true;
    }
    if (isQoderPreset(effectiveDomesticPreset)) {
      qoderSyncTargetDir = dir;
      qoderSyncIsWindowsTarget = isWindowsTargetForAcp || dir.includes("\\");
    }
    if (isWorkBuddyPreset(effectiveDomesticPreset)) {
      workbuddySyncTargetDir = dir || `~/${presetMeta.defaultDesktopDir}`;
      workbuddySyncIsWindowsTarget = isWindowsTargetForAcp || dir.includes("\\");
    }
    if (isMiniMaxPreset(effectiveDomesticPreset)) {
      minimaxSyncTargetDir = dir;
      minimaxSyncIsWindowsTarget = isWindowsTargetForAcp || dir.includes("\\");
    }

    if (effectiveDomesticPreset === "workbuddy" || effectiveDomesticPreset === "codebuddy") {
      const region: CodeBuddyRegion =
        input.codebuddyRegion ?? deriveCodeBuddyRegion(previousEnv) ?? "internal";
      applyCodeBuddyRegionEnv(nextEnv, region, input.baseUrl ?? previousEnv.CODEBUDDY_BASE_URL);
    } else if (presetMeta.hostEnv) {
      const nextHost = input.baseUrl?.trim() ?? previousEnv[presetMeta.hostEnv] ?? "";
      if (nextHost) nextEnv[presetMeta.hostEnv] = nextHost;
      else delete nextEnv[presetMeta.hostEnv];
    }

    let launchCommand = domesticLaunchCommand(command, effectiveDomesticPreset, {
      isWindows: isWindowsTargetForAcp,
    });
    const portablePreset = effectiveDomesticPreset === "zcode";
    if (options.crossHostDeploy && portablePreset) {
      const portableCommand = normalizePortableAcpCommand(launchCommand, effectiveDomesticPreset);
      const usesManagedLauncher = portableCommand[0] !== launchCommand[0];
      if (usesManagedLauncher && !hasDeployedAcpKey) {
        // The target's CLI can use its own login even if Provider Accounts is older or absent there.
        launchCommand = portableCommand;
      }
    }

    if (isDomesticBootstrapCommand(launchCommand, effectiveDomesticPreset)) {
      await options.ensureRuntime?.().catch(() => undefined);
    }

    const models = input.models !== undefined ? input.models : asModels(previous.models);
    nextEntry = {
      extends: "acp",
      label: input.label,
      description:
        input.description || `${presetMeta.title}${dir ? ` (${dir})` : " (shared default directory)"}`,
      command: launchCommand,
      ...(presetMeta.installUrl.startsWith("https://")
        ? { installLink: presetMeta.installUrl }
        : {}),
      enabled,
      env: nextEnv,
      ...(models.length > 0 ? { models } : {}),
    };
  } else if (input.kind === "codex-official") {
    const isWindowsTarget = await detectRemoteIsWindows(client, config);
    const targetHome = await resolveCompatibleInferredHome(isWindowsTarget);
    const rawInputDir = input.isolatedDir?.trim();
    const validInputDir =
      rawInputDir &&
      (!options.crossHostDeploy || isCompatibleTargetDir(rawInputDir, isWindowsTarget, targetHome))
        ? rawInputDir
        : undefined;
    const validPrevDir = isCompatibleTargetDir(previousEnv.CODEX_HOME, isWindowsTarget, targetHome)
      ? previousEnv.CODEX_HOME?.trim()
      : undefined;
    const dir =
      validInputDir ||
      validPrevDir ||
      (targetHome ? joinRemoteHome(targetHome, `.${id}`) : "");
    if (!dir) {
      throw new Error(
        "The target's home directory could not be determined. Enter an absolute CODEX_HOME path in Advanced, or create the account from the plugin on the target host.",
      );
    }
    const nextEnv: Record<string, string> = {
      CODEX_HOME: dir,
      NO_PROXY: input.noProxy?.trim() || buildDefaultNoProxy(),
    };
    if (options.syncedAccountMeta) {
      applySyncedAccountMetaEnv(nextEnv, options.syncedAccountMeta);
    } else if (!options.crossHostDeploy) {
      applySyncedAccountMetaEnv(nextEnv, {
        email: previousEnv[ACCOUNT_EMAIL_ENV],
        planType: previousEnv[ACCOUNT_PLAN_ENV],
      });
    }
    applyProxyEnvRemote(nextEnv, proxyUrl, input.noProxy);
    nextEntry = {
      extends: "codex",
      label: input.label,
      description: input.description || `Isolated official Codex account (${dir})`,
      enabled,
      env: nextEnv,
      ...(input.models && input.models.length > 0 ? { models: input.models } : {}),
    };
  } else if (input.kind === "claude-official") {
    const isWindowsTarget = await detectRemoteIsWindows(client, config);
    const targetHome = await resolveCompatibleInferredHome(isWindowsTarget);
    const rawInputDir = input.isolatedDir?.trim();
    const validInputDir =
      rawInputDir &&
      (!options.crossHostDeploy || isCompatibleTargetDir(rawInputDir, isWindowsTarget, targetHome))
        ? rawInputDir
        : undefined;
    const validPrevDir = isCompatibleTargetDir(
      previousEnv.CLAUDE_CONFIG_DIR,
      isWindowsTarget,
      targetHome,
    )
      ? previousEnv.CLAUDE_CONFIG_DIR?.trim()
      : undefined;
    const dir =
      validInputDir ||
      validPrevDir ||
      (targetHome ? joinRemoteHome(targetHome, `.${id}`) : "");
    if (!dir) {
      throw new Error(
        "The target's home directory could not be determined. Enter an absolute CLAUDE_CONFIG_DIR path in Advanced.",
      );
    }
    const apiKey = input.apiKey?.trim() || previousEnv.ANTHROPIC_API_KEY || "";
    const oauthToken = input.claudeOauthToken?.trim() || previousEnv.CLAUDE_CODE_OAUTH_TOKEN || "";
    const nextEnv: Record<string, string> = {
      CLAUDE_CONFIG_DIR: dir,
      NO_PROXY: input.noProxy?.trim() || buildDefaultNoProxy(),
    };
    if (oauthToken) nextEnv.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
    else if (apiKey) nextEnv.ANTHROPIC_API_KEY = apiKey;
    await applyRemoteClaudeAuth(client, nextEnv, options, dir, isWindowsTarget);
    if (options.claudeAuth) {
      const parentEnv = asStringRecord(rawProviders.claude?.env);
      for (const key of ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) {
        if (parentEnv[key] && !(key in nextEnv)) nextEnv[key] = "";
      }
    }
    if (options.syncedAccountMeta) {
      applySyncedAccountMetaEnv(nextEnv, options.syncedAccountMeta);
    } else if (!options.crossHostDeploy) {
      applySyncedAccountMetaEnv(nextEnv, {
        email: previousEnv[ACCOUNT_EMAIL_ENV],
        planType: previousEnv[ACCOUNT_PLAN_ENV],
      });
    }
    applyProxyEnvRemote(nextEnv, proxyUrl, input.noProxy);
    nextEntry = {
      extends: "claude",
      label: input.label,
      description: input.description || `Isolated official Claude account (${dir})`,
      enabled,
      env: nextEnv,
      ...(input.models && input.models.length > 0 ? { models: input.models } : {}),
    };
  } else if (input.kind === "claude-relay") {
    const baseUrl = input.baseUrl?.trim() || previousEnv.ANTHROPIC_BASE_URL || "";
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      throw new Error("Enter a valid Claude relay base URL.");
    }
    const token =
      input.apiKey?.trim() ||
      previousEnv.ANTHROPIC_AUTH_TOKEN ||
      previousEnv.ANTHROPIC_API_KEY ||
      "";
    if (!token) throw new Error("Enter the relay API key or token.");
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
    if (defaultModel) nextEnv.ANTHROPIC_MODEL = defaultModel;
    applyRelayCheckinEnvRemote(nextEnv, previousEnv, input);
    applyProxyEnvRemote(nextEnv, proxyUrl, input.noProxy, baseUrl);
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
    const baseUrl = input.baseUrl?.trim() || previousEnv.OPENAI_BASE_URL || "";
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      throw new Error("Enter a valid GPT / Codex relay base URL.");
    }
    const apiKey = input.apiKey?.trim() || previousEnv.OPENAI_API_KEY || "";
    if (!apiKey) throw new Error("Enter the relay API key.");
    const models = enrichModelsWithThinkingOptions(
      input.models ?? asModels(previous.models),
      "codex-relay",
    );
    if (models.length === 0) throw new Error("Enter at least one model ID.");
    const nextEnv: Record<string, string> = {
      OPENAI_BASE_URL: baseUrl,
      OPENAI_API_KEY: apiKey,
      NO_PROXY: input.noProxy?.trim() || buildDefaultNoProxy(baseUrl),
    };
    applyRelayCheckinEnvRemote(nextEnv, previousEnv, input);
    applyProxyEnvRemote(nextEnv, proxyUrl, input.noProxy, baseUrl);
    nextEntry = {
      extends: "codex",
      label: input.label,
      description: input.description || `GPT / Codex relay (${extractHostLabel(baseUrl)})`,
      enabled,
      ...codexRelayRuntime(previous, nextEnv),
      models,
    };
  }

  if (
    options.qoderBrowserAuth &&
    input.kind === "domestic-acp" &&
    isQoderPreset(effectiveDomesticPreset)
  ) {
    if (options.hydrateQoderAuth) {
      await options.hydrateQoderAuth(qoderSyncTargetDir || undefined);
    } else {
      await withFreshPaseoClient(
        serverId,
        (freshClient) =>
          hydrateRemoteQoderBrowserAuth(freshClient, {
            preset: options.qoderBrowserAuth!.preset,
            configDir: qoderSyncTargetDir || undefined,
            isWindowsTarget: qoderSyncIsWindowsTarget,
            user: options.qoderBrowserAuth!.user,
            machineId: options.qoderBrowserAuth!.machineId,
          }),
        retryOpts,
      );
    }
  }

  if (
    options.workbuddyAuth &&
    input.kind === "domestic-acp" &&
    isWorkBuddyPreset(effectiveDomesticPreset)
  ) {
    if (options.hydrateWorkBuddyAuth) {
      await options.hydrateWorkBuddyAuth(workbuddySyncTargetDir || undefined);
    } else {
      await withFreshPaseoClient(
        serverId,
        (freshClient) =>
          hydrateRemoteWorkBuddyAuth(freshClient, {
            configDir: workbuddySyncTargetDir || undefined,
            isWindowsTarget: workbuddySyncIsWindowsTarget,
            auth: options.workbuddyAuth!,
          }),
        retryOpts,
      );
    }
  }

  if (
    options.minimaxAuth &&
    input.kind === "domestic-acp" &&
    isMiniMaxPreset(effectiveDomesticPreset)
  ) {
    if (options.hydrateMiniMaxAuth) {
      await options.hydrateMiniMaxAuth(minimaxSyncTargetDir || undefined);
    } else {
      await withFreshPaseoClient(
        serverId,
        (freshClient) =>
          hydrateRemoteMiniMaxAuth(freshClient, {
            configDir: minimaxSyncTargetDir || undefined,
            isWindowsTarget: minimaxSyncIsWindowsTarget,
            auth: options.minimaxAuth!,
          }),
        retryOpts,
      );
    }
  }

  const resolvedPlanExpiresAt =
    input.planExpiresAt === undefined
      ? tryNormalizePlanExpiresAt(nextEntry.env?.[ACCOUNT_PLAN_EXPIRES_AT_ENV]) ??
        tryNormalizePlanExpiresAt(previousEnv[ACCOUNT_PLAN_EXPIRES_AT_ENV])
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
    (Object.keys(asStringRecord(previous.env)).some((key) => !(key in (nextEntry.env ?? {}))) ||
      (Array.isArray(previous.disallowedTools) && !nextEntry.disallowedTools) ||
      (Array.isArray(previous.models) && !nextEntry.models) ||
      (Array.isArray(previous.command) && !nextEntry.command));

  await replaceProvidersForHost(
    serverId,
    config,
    needsCleanReplace ? [id] : [],
    { [id]: nextEntry },
    retryOpts,
  );
  if (options.deployModelKey) {
    await options.deployModelKey(id);
    hasDeployedAcpKey = true;
  }
  const deployWarnings: string[] = [];
  if (options.antigravityAuthWarning) {
    deployWarnings.push(options.antigravityAuthWarning);
  }
  if (isolatedAntigravityRouteWarning) {
    deployWarnings.push(isolatedAntigravityRouteWarning);
  }
  if (options.crossHostDeploy && input.kind === "domestic-acp" && enabled) {
    const entry = await withFreshPaseoClient(
      serverId,
      async (freshClient) => {
        await freshClient.providers.refresh({ providers: [id] });
        const entries = extractProviderSnapshotEntries(await freshClient.providers.snapshot());
        return entries.find((candidate) => candidate.provider === id);
      },
      retryOpts,
    );
    const isAuthPending =
      entry?.status === "error" &&
      /authentication required|not logged in|not authenticated|unauthenticated|sign in|login required/i.test(
        entry.error ?? "",
      );
    if (entry?.status !== "ready") {
      if (
        !hasDeployedAcpKey &&
        isAuthPending &&
        (!isManagedDomesticPreset(effectiveDomesticPreset) ||
          effectiveDomesticPreset === "minimax-code" ||
          isQoderPreset(effectiveDomesticPreset) ||
          input.mode === "create")
      ) {
        deployWarnings.push(
          effectiveDomesticPreset === "minimax-code"
            ? "Sign in on the target host, or enter a MiniMax API key and send the account again."
            : "Sign in on the target host, or enter a PAT and send the account again.",
        );
      } else {
        throw new Error(
          `Saved settings for ${input.label}, but the target host is not ready: ${entry?.error || entry?.status || "Provider not found"}. Check the target launch command and sign-in status.`,
        );
      }
    } else {
      const configuredStaticModels = Array.isArray(nextEntry.models) ? nextEntry.models : [];
      if (
        (isQoderPreset(effectiveDomesticPreset) || isManagedDomesticPreset(effectiveDomesticPreset)) &&
        configuredStaticModels.length === 0 &&
        (entry.models ?? []).length === 0
      ) {
        const tokenEnvKey =
          DOMESTIC_ACP_PRESETS[effectiveDomesticPreset].tokenEnv ?? "QODER_PERSONAL_ACCESS_TOKEN";
        throw new Error(
          `${DOMESTIC_ACP_PRESETS[effectiveDomesticPreset].defaultLabel} for ${input.label} connected, but the account on the target host returned 0 available models. Sign in with a working account on the target, or set ${tokenEnvKey} in Edit and send it again.`,
        );
      }
    }
  } else {
    await withFreshPaseoClient(
      serverId,
      (freshClient) => freshClient.providers.refresh({ providers: [id] }),
      retryOpts,
    ).catch((error) => {
      if (options.crossHostDeploy) throw error;
    });
    if (
      (options.crossHostDeploy || isolatedAntigravityCheckLiveStatus) &&
      enabled &&
      !isolatedAntigravityRouteWarning
    ) {
      const liveEntry = await withFreshPaseoClient(
        serverId,
        async (freshClient) => {
          const snap = await freshClient.providers.snapshot().catch(() => null);
          return extractProviderSnapshotEntries(snap).find(
            (candidate) => candidate.provider === id,
          );
        },
        retryOpts,
      ).catch(() => undefined);
      if (liveEntry && (liveEntry.status === "error" || liveEntry.status === "unavailable")) {
        deployWarnings.push(
          liveEntry.error ||
            `${id} is ${liveEntry.status} on the target host. Check that the CLI is installed and the SSH route / sign-in is ready.`,
        );
      } else if (options.crossHostDeploy) {
        const pending = pendingProviderWarning(id, liveEntry);
        if (pending) deployWarnings.push(pending);
      }
    }
  }
  const deployWarning = deployWarnings.length > 0 ? deployWarnings.join(" ") : undefined;
  return { id, label: input.label, ...(deployWarning ? { warning: deployWarning } : {}) };
}

export async function toggleAccountViaPaseoClient(
  serverId: string,
  id: string,
  enabled: boolean,
): Promise<void
> {
  await withFreshPaseoClient(serverId, async (client) => {
    await client.config.patch({ providers: { [id]: { enabled } } });
    await client.providers.refresh({ providers: [id] }).catch(() => undefined);
  });
}

export async function deleteAccountViaPaseoClient(serverId: string, id: string): Promise<void
> {
  if (RESERVED_BUILTIN_IDS.has(id)) {
    throw new Error(`Built-in provider "${id}" cannot be deleted.`);
  }
  await withFreshPaseoClient(serverId, (client) => client.config.patch({ removeProviders: [id] }));
}

export interface ApplyLanProxyOptions {
  proxyUrl: string | null;
  noProxy: string;
  includeAntigravity: boolean;
  includeOfficialCustom: boolean;
  includeBuiltinCli: boolean;
}

export interface ApplyHostProxyResult {
  serverId: string;
  updatedProviders: string[];
  effectiveProxy: string | null;
}

export async function applyLanProxyToHost(
  serverId: string,
  options: ApplyLanProxyOptions,
): Promise<ApplyHostProxyResult> {
  const { config, snapshot } = await withFreshPaseoClient(serverId, async (client) => {
    const [cfgRes, snap] = await Promise.all([
      client.config.get(),
      client.providers.snapshot().catch(() => ({ entries: [] })),
    ]);
    return { config: cfgRes.config, snapshot: snap };
  });

  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const snapshotIds = new Set(
    extractProviderSnapshotEntries(snapshot).map((entry) => entry.provider),
  );
  const normalizedProxy = normalizeProxyAddress(options.proxyUrl ?? undefined);
  const effectiveNoProxy = options.noProxy.trim() || DEFAULT_LAN_NO_PROXY;

  const targetIds = new Set<string
>();

  if (options.includeAntigravity) {
    if (snapshotIds.has("antigravity") || "antigravity" in rawProviders) {
      const agyEnv = asStringRecord(rawProviders.antigravity?.env);
      if (!readProxySourceBinding(agyEnv)) {
        targetIds.add("antigravity");
      }
    }
    for (const [id, cfg] of Object.entries(rawProviders)) {
      if (readProxySourceBinding(asStringRecord(cfg.env))) continue;
      const meta = classifyProviderMeta(id, cfg);
      if (
        meta.kind === "antigravity" &&
        (meta.antigravityMode === "api-key" || meta.antigravityMode === "google-oauth")
      ) {
        targetIds.add(id);
      }
    }
  }

  if (options.includeOfficialCustom) {
    for (const [id, cfg] of Object.entries(rawProviders)) {
      const env = asStringRecord(cfg.env);
      if (readCodexSourceBinding(env) || readProxySourceBinding(env)) continue;
      if (isManagedBuiltinId(id)) continue;
      const meta = classifyProviderMeta(id, cfg);
      if (meta.kind === "codex-official" || meta.kind === "claude-official") {
        targetIds.add(id);
      }
    }
  }

  if (options.includeBuiltinCli) {
    for (const builtinId of ["codex", "claude"] as const) {
      if (!snapshotIds.has(builtinId) && !(builtinId in rawProviders)) continue;
      const cfg = rawProviders[builtinId] ?? {};
      const env = asStringRecord(cfg.env);
      if (
        env.OPENAI_BASE_URL ||
        env.ANTHROPIC_BASE_URL ||
        readCodexSourceBinding(env) ||
        readProxySourceBinding(env)
      ) {
        continue;
      }
      targetIds.add(builtinId);
    }
  }

  const updatedProviders: string[] = [];
  for (const id of targetIds) {
    const previous = rawProviders[id] ?? {};
    const previousEnv = asStringRecord(previous.env);
    const nextEnv: Record<string, string> = { ...previousEnv };
    applyProxyEnvRemote(
      nextEnv,
      normalizedProxy,
      normalizedProxy
        ? mergeNoProxyValues(previousEnv.NO_PROXY || previousEnv.no_proxy, effectiveNoProxy)
        : previousEnv.NO_PROXY || previousEnv.no_proxy || undefined,
    );

    const nextEntry: RawProviderConfig = { ...previous };
    if (id === "antigravity" && !nextEntry.additionalModels) {
      nextEntry.additionalModels = [...ANTIGRAVITY_BUILTIN_MODEL_OVERRIDES];
    }
    if (Object.keys(nextEnv).length > 0) {
      nextEntry.env = nextEnv;
    } else {
      delete nextEntry.env;
    }

    const droppedEnvKey = Object.keys(asStringRecord(previous.env)).some((key) => !(key in (nextEntry.env ?? {})));
    if (id in rawProviders && droppedEnvKey) {
      await withFreshPaseoClient(serverId, (client) =>
        client.config.patch({ removeProviders: [id] }),
      );
    }

    if (Object.keys(nextEntry).length > 0) {
      await withFreshPaseoClient(serverId, (client) =>
        client.config.patch({ providers: { [id]: nextEntry } }),
      );
    }
    updatedProviders.push(id);
  }

  if (updatedProviders.length > 0) {
    await withFreshPaseoClient(serverId, (client) =>
      client.providers.refresh({ providers: updatedProviders }),
    ).catch(() => undefined);
  }

  return {
    serverId,
    updatedProviders,
    effectiveProxy: normalizedProxy,
  };
}
