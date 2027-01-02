import {
  isTraeBusy,
  mergeCheckinRecord,
  hasPendingSubmission,
  preferConfirmation,
  isUnverifiedCheckin,
  shouldSkipCheckin,
  windowsLogins,
} from "./checkin-schedule";
import { isSyncHelper } from "./model-catalog";
import type { ResolveHost } from "./remote-exec";
import { z } from "zod";
import {
  ACCOUNT_EMAIL_ENV,
  DEFAULT_CHECKIN_TIMEZONE,
  DOMESTIC_ACP_PRESETS,
  FleetAccountCheckinEntrySchema,
  RELAY_CHECKIN_PATH_ENV,
  RELAY_CHECKIN_TOKEN_ENV,
  RELAY_CHECKIN_USER_ENV,
  classifyProviderMeta,
  getAccountCheckinCapability,
  isRelayAccountKind,
  readProxySourceBinding,
  resolveAcpEnvironment,
  type AccountCheckinRecord,
  type CheckinMode,
  type CheckinProviderKind,
  type CheckinStateOutput,
  type FleetAccountCheckinEntry,
  type FleetHostCheckinSnapshot,
  type ManagedAccount,
} from "./contracts";
import { utf8ToBase64 } from "./encoding";
import {
  delay,
  detectRemoteIsWindows,
  extractProviderSnapshotEntries,
  isDisconnectedHostError,
  isTransientHostError,
  isWindowsRemoteConfig,
  pickRemoteWorkspaceId,
  randomNonce,
  runRemoteNodeJson,
  runRemoteOneShotProviderJson,
} from "./remote-exec";

export interface CheckinDedupSeedEntry {
  status: AccountCheckinRecord["status"];
  awaitingConfirmation?: boolean;
  miniMaxStatusConfirmed?: boolean;
  miniMaxRetryAt?: string | null;
  miniMaxManualRetryAt?: string;
  miniMaxDesktopPending?: true;
  checkedAt?: string;
  dayKey: string;
  rewardAmount?: number;
  rewardUnit?: string;
  balanceBefore?: number;
  balanceAfter?: number;
  balanceUnit?: string;
  streakDays?: number;
  message?: string;
  hostLabel?: string;
}

export interface FleetHostEntryLike {
  serverId: string;
  label: string;
  status: string;
  viaDaemon?: boolean;
}

export function fleetCheckinHosts(
  app: readonly FleetHostEntryLike[],
  connected: readonly FleetHostEntryLike[],
  centerId: string,
): FleetHostEntryLike[] {
  const entries = new Map(app.map((host) => [host.serverId, host]));
  for (const host of connected) {
    const direct = entries.get(host.serverId);
    if (host.serverId === centerId || direct?.status === "online") continue;
    if (!direct || host.status === "online")
      entries.set(host.serverId, { ...host, viaDaemon: true });
  }
  return [...entries.values()];
}

export interface FleetCheckinAgentSummary {
  providerId: string;
  label: string;
  providerKind: CheckinProviderKind;
  accountHint?: string;
}

function buildRelayAccountHint(
  baseUrl: string | null | undefined,
  relayUser: string | null | undefined,
): string | undefined {
  const user = relayUser?.trim();
  const rawUrl = baseUrl?.trim();
  if (!user || !rawUrl) return undefined;
  try {
    return `${new URL(rawUrl).origin}:${user}`;
  } catch {
    return undefined;
  }
}

export interface FleetCheckinHostCatalog {
  serverId: string;
  hostLabel: string;
  hostStatus: string;
  agents: FleetCheckinAgentSummary[];
  relayUnconfiguredCount: number;
}

function asStringMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function extractHostCheckinCatalogFromAccounts(
  serverId: string,
  hostLabel: string,
  hostStatus: string,
  accounts: readonly ManagedAccount[],
): FleetCheckinHostCatalog {
  const agents: FleetCheckinAgentSummary[] = [];
  let relayUnconfiguredCount = 0;
  for (const account of accounts) {
    if (!account.enabled) continue;
    const cap = getAccountCheckinCapability(account);
    if (cap.supported && cap.kind) {
      const accountHint =
        cap.kind === "relay"
          ? buildRelayAccountHint(account.baseUrl, account.relayCheckinUser) ||
            account.accountEmail?.trim() ||
            undefined
          : account.accountEmail?.trim() || undefined;
      agents.push({
        providerId: account.id,
        label: account.label || account.id,
        providerKind: cap.kind,
        ...(accountHint ? { accountHint } : {}),
      });
    } else if (isRelayAccountKind(account) && !account.hasRelayCheckinConfig) {
      relayUnconfiguredCount += 1;
    }
  }
  return { serverId, hostLabel, hostStatus, agents, relayUnconfiguredCount };
}

function fallbackCatalogFromSnapshot(
  hostItem: FleetHostEntryLike,
  snapshot: FleetHostCheckinSnapshot | undefined,
): FleetCheckinHostCatalog {
  const agents: FleetCheckinAgentSummary[] = [];
  const seen = new Set<string>();
  for (const rec of snapshot?.records ?? []) {
    if (!rec.providerKind || seen.has(rec.providerId)) continue;
    seen.add(rec.providerId);
    agents.push({
      providerId: rec.providerId,
      label: rec.label || rec.providerId,
      providerKind: rec.providerKind,
    });
  }
  return {
    serverId: hostItem.serverId,
    hostLabel: hostItem.label,
    hostStatus: hostItem.status,
    agents,
    relayUnconfiguredCount: 0,
  };
}

/**
 * Pure read-only discovery of all check-in capable agents across every configured host.
 * Uses loaded accounts for the active host, reads config+snapshot in parallel for other
 * online hosts (without mutating anything), and falls back to saved snapshots when offline.
 */
export async function discoverFleetCheckinCatalog(getPaseoClient: ResolveHost, opts: {
  hosts: readonly FleetHostEntryLike[];
  activeHostId: string;
  activeHostAccounts: readonly ManagedAccount[] | null;
  currentState: CheckinStateOutput | null;
}): Promise<FleetCheckinHostCatalog[]> {
  return Promise.all(
    opts.hosts.map(async (hostItem): Promise<FleetCheckinHostCatalog> => {
      if (hostItem.serverId === opts.activeHostId && opts.activeHostAccounts !== null) {
        return extractHostCheckinCatalogFromAccounts(
          hostItem.serverId,
          hostItem.label,
          hostItem.status,
          opts.activeHostAccounts,
        );
      }
      const existingSnap = opts.currentState?.fleetHosts?.[hostItem.serverId];
      if (hostItem.status !== "online") {
        return fallbackCatalogFromSnapshot(hostItem, existingSnap);
      }
      try {
        const client = getPaseoClient(hostItem.serverId);
        const [{ config }, snapshot] = await Promise.all([
          client.config.get(),
          client.providers?.snapshot
            ? client.providers.snapshot().catch(() => ({ entries: [] }))
            : Promise.resolve({ entries: [] }),
        ]);
        const rawProviders = ((config as { providers?: Record<string, Record<string, unknown>> })
          ?.providers ?? {}) as Record<string, Record<string, unknown>>;
        const snapEntries = extractProviderSnapshotEntries(snapshot) as Array<{
          provider?: string;
          label?: string;
          enabled?: boolean;
        }>;
        const snapById = new Map<string, { label?: string; enabled?: boolean }>();
        for (const entry of snapEntries) {
          if (typeof entry?.provider === "string" && entry.provider.trim()) {
            snapById.set(entry.provider.trim(), entry);
          }
        }
        const allIds = new Set<string>([...Object.keys(rawProviders), ...snapById.keys()]);
        const agents: FleetCheckinAgentSummary[] = [];
        let relayUnconfiguredCount = 0;

        for (const id of allIds) {
          const cfg = rawProviders[id] ?? {};
          const snapEntry = snapById.get(id);
          if (isSyncHelper(id, cfg, snapEntry?.label)) continue;
          const enabled =
            typeof cfg.enabled === "boolean"
              ? cfg.enabled
              : typeof snapEntry?.enabled === "boolean"
                ? snapEntry.enabled
                : true;
          if (!enabled) continue;

          const env = asStringMap(cfg.env);
          const meta = classifyProviderMeta(id, {
            extends: typeof cfg.extends === "string" ? cfg.extends : undefined,
            command: Array.isArray(cfg.command)
              ? cfg.command.filter((v): v is string => typeof v === "string")
              : undefined,
            env,
          });
          let baseUrl: string | null = null;
          if (meta.kind === "claude-relay") {
            baseUrl = env.ANTHROPIC_BASE_URL ?? null;
          } else if (meta.kind === "codex-relay") {
            baseUrl = env.OPENAI_BASE_URL ?? null;
          } else if (meta.kind === "antigravity" && meta.antigravityMode === "relay") {
            baseUrl = env.ANTHROPIC_BASE_URL || env.OPENAI_BASE_URL || null;
          }
          const hasRelayCheckinConfig = Boolean(
            isRelayAccountKind(meta) && env[RELAY_CHECKIN_TOKEN_ENV]?.trim(),
          );
          const cap = getAccountCheckinCapability({
            id,
            kind: meta.kind,
            antigravityMode: meta.antigravityMode,
            domesticPreset: meta.domesticPreset,
            codebuddyRegion: meta.codebuddyRegion,
            baseUrl,
            hasRelayCheckinConfig,
          });
          if (cap.supported && cap.kind) {
            const rawLabel =
              (typeof cfg.label === "string" && cfg.label.trim()) ||
              (typeof snapEntry?.label === "string" && snapEntry.label.trim()) ||
              (meta.domesticPreset ? DOMESTIC_ACP_PRESETS[meta.domesticPreset]?.title : "") ||
              id;
            const accountHint =
              cap.kind === "relay"
                ? buildRelayAccountHint(baseUrl, env[RELAY_CHECKIN_USER_ENV]) ||
                  env[ACCOUNT_EMAIL_ENV]?.trim() ||
                  undefined
                : env[ACCOUNT_EMAIL_ENV]?.trim() || undefined;
            agents.push({
              providerId: id,
              label: rawLabel,
              providerKind: cap.kind,
              ...(accountHint ? { accountHint } : {}),
            });
          } else if (isRelayAccountKind(meta) && !hasRelayCheckinConfig) {
            relayUnconfiguredCount += 1;
          }
        }

        return {
          serverId: hostItem.serverId,
          hostLabel: hostItem.label,
          hostStatus: hostItem.status,
          agents,
          relayUnconfiguredCount,
        };
      } catch {
        return fallbackCatalogFromSnapshot(hostItem, existingSnap);
      }
    }),
  );
}

// Both transports must select the same runner while an installation is being
// updated. Only fall back before starting an operation, never after submitting.
const REMOTE_CHECKIN_TERMINAL_SCRIPT = `
if (payload.installOnly && process.platform !== 'win32') return { ok: false, code: 'platform' };
const fs = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const home = (process.env.PASEO_HOME || '').trim() || join(homedir(), '.paseo');
const cfg = JSON.parse(fs.readFileSync(join(home, 'config.json'), 'utf8'));
const inst = cfg.plugins?.['provider-accounts'];
const enabled = cfg.pluginsEnabled !== false && inst?.enabled !== false;
const dir = join(home, 'plugin-data', 'provider-accounts');
if (payload.replicaOf) {
  const owner = inst?.distribution;
  const source = owner?.kind === 'source' ? payload.serverId :
    owner?.kind === 'replica' ? owner.sourceServerId : null;
  if (!enabled || source !== payload.replicaOf) return [];
  const read = name => {
    const file = join(dir, name);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  };
  const saved = read('checkin-state.json').records || {};
  const receipts = read('checkin-remote.json');
  return payload.accounts.flatMap(({ id }) => {
    const today = [saved[id], receipts[id]].filter(r => r && r.dayKey === payload.dayKey && r.providerId === id);
    return today.sort((a, b) => b.checkedAt.localeCompare(a.checkedAt)).slice(0, 1);
  });
}
const files = [join(dir, 'runtime', 'remote-checkin.mjs')];
if (enabled && inst?.path) files.push(join(inst.path, 'server', 'remote-checkin.mjs'));
const desktop = (payload.manualFleet || payload.installOnly) && process.platform === 'win32';
if (payload.installOnly || payload.prepareOnly || payload.desktopProbe?.prepared) {
  const provider = (cfg.agents?.providers ?? cfg.providers)?.['desktop-trae-cn'];
  if (!desktop || !provider || provider.enabled === false ||
      provider.env?.TRAE_CN_STORAGE_PATH || process.env.TRAE_CN_STORAGE_PATH)
    return payload.installOnly ? { ok: false, code: 'account' } : payload.prepareOnly ? { prepared: false } : [];
  // A previous synchronization may have left a stale or broken staged copy.
  files.reverse();
}
const oncePerClick = (mod, run) => payload.setupId && typeof mod.withDesktopSetup === 'function'
  ? mod.withDesktopSetup(home, payload.setupId, run) : run();
let runner;
let previous;
const waitForDesktop = payload.prepareOnly || payload.desktopProbe?.prepared;
const receiptAccounts = payload.accounts?.filter(a =>
  a.domesticPreset === 'minimax-code' || a.domesticPreset === 'workbuddy' ||
  a.domesticPreset === 'codebuddy' || /^(cli-minimax-code|minimax-code|workbuddy|codebuddy)(-|$)/.test(a.id)) ?? [];
const needsBuddy = receiptAccounts.some(a => a.domesticPreset === 'workbuddy' ||
  a.domesticPreset === 'codebuddy' || /^(workbuddy|codebuddy)(-|$)/.test(a.id));
const needsMiniMax = receiptAccounts.some(a => a.domesticPreset === 'minimax-code' ||
  /^(cli-)?minimax-code(-|$)/.test(a.id));
for (const file of files) {
  if (!fs.existsSync(file)) continue;
  const mod = await import(pathToFileURL(file).href).catch(() => null);
  if (!mod) continue;
  if (payload.accounts?.some(a => a.nativeLogin) && !mod.hasNativeCheckinLogin) {
    if (desktop && !mod.supportsTraeDesktopSession) continue;
    if (typeof mod.runRemoteCheckinOnHost === 'function') previous ??= mod;
    continue;
  }
  // Older Windows runners can miss a loading card or lose a confirmed IDE receipt.
  const oldDesktop = process.platform === 'win32' && !mod.supportsDesktopCheckinRecovery;
  if (receiptAccounts.length && (!mod.supportsWindowsCheckinReceipts ||
      (process.platform === 'win32' && !mod.supportsDailyRewardCards) ||
      (needsBuddy && !mod.supportsWorkBuddySessionRecovery) ||
      (needsMiniMax && (!mod.supportsMiniMaxStatusCheck || oldDesktop))) &&
      typeof mod.runRemoteCheckinOnHost === 'function') {
    if (!desktop || mod.supportsTraeDesktopWait) previous ??= mod;
    continue;
  }
  // A 1.4.14 installation can launch the window, but cannot poll the
  // bridge locally. Prefer the updated runner throughout the same click.
  if (waitForDesktop && (!mod.supportsTraeDesktopWait || oldDesktop)) {
    if (mod.supportsTraeDesktopSession && typeof mod.prepareTraeProbe === 'function' &&
        typeof mod.runRemoteCheckinOnHost === 'function') previous ??= mod;
    continue;
  }
  if (payload.installOnly || payload.prepareOnly) {
    const method = payload.installOnly ? mod.installTraeDesktop : mod.prepareTraeProbe;
    // A 1.4.13 or older runner rejects session 0 before looking for the IDE.
    // Request a new runtime before doing any work on that host.
    if (!mod.supportsTraeDesktopSession || typeof method !== 'function') continue;
    runner = mod;
    break;
  }
  if (typeof mod.runRemoteCheckinOnHost !== 'function') continue;
  if (desktop && typeof mod.prepareTraeProbe !== 'function') continue;
  if (!desktop || mod.supportsTraeDesktopSession) {
    runner = mod;
    break;
  }
  // A running bridge can still handle a direct claim during a rolling upgrade.
  if (!runner || mod.supportsTraeColdStart) runner = mod;
}
// A desktop setup can succeed on an older runner. Request a current copy
// before executing any account, so a retry cannot replay a submitted claim.
if (!runner && receiptAccounts.length && (payload.mode === 'claim' || needsMiniMax || needsBuddy)) {
  // Every Windows host receives discovery probes, including TRAE-only
  // machines. Pre-discovery runners can skip probes with no local profile.
  const profilePresent = a => a.domesticPreset === 'minimax-code'
    ? fs.existsSync(join(homedir(), '.minimax'))
    : fs.existsSync(join(homedir(), '.workbuddy')) ||
      fs.existsSync(join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'CodeBuddyExtension', 'Data', 'Public', 'auth'));
  if (previous?.hasNativeCheckinLogin || receiptAccounts.some(a => !a.nativeLogin || profilePresent(a)))
    return { needsRuntime: true };
}
// A startup request is read-only with respect to credits, even for an older
// runner, a stale account catalog, or an incorrect client platform hint.
if (!runner && previous && (!payload.prepareOnly || payload.allowPrevious)) runner = previous;
if ((payload.installOnly || payload.prepareOnly) && !runner) return { needsRuntime: true, compatible: !!previous };
if (payload.installOnly) {
  return await oncePerClick(runner, () => runner.installTraeDesktop(process.env, false));
}
if (payload.prepareOnly) {
  const probe = await oncePerClick(runner, () => runner.prepareTraeProbe(cfg, 'start'));
  return { prepared: true, ...probe, ...(probe.waitingForTrae ? { startedAt: Date.now() } : {}) };
}
if (runner) {
  if (!runner.hasNativeCheckinLogin && payload.accounts?.some(a => a.nativeLogin)) {
    payload.accounts = payload.accounts.filter(a => !a.nativeLogin);
    if (!payload.accounts.length) return [];
  }
  const startedAt = payload.desktopProbe?.startedAt;
  const checkDesktop = phase => runner.prepareTraeProbe(cfg, phase, process.env, undefined, startedAt);
  if (desktop && !payload.desktopPhase && payload.desktopProbe?.waitingForTrae) {
    const deadline = Date.now() + 120000;
    do {
      const phase = Date.now() < deadline ? 'wait' : 'finish';
      payload.desktopProbe = await checkDesktop(phase);
      if (!payload.desktopProbe.waitingForTrae || phase === 'finish') break;
      await new Promise(resolve => setTimeout(resolve, 2000));
    } while (true);
  }
  if (desktop && payload.desktopPhase) {
    const probe = await checkDesktop(payload.desktopPhase);
    if (probe.waitingForTrae) return probe;
    payload.desktopProbe = probe;
  }
  return await runner.runRemoteCheckinOnHost(home, payload);
}
return { checkinError: 'Remote check-in runtime is missing or outdated. Update Provider Accounts and retry.' };
`;

const REMOTE_CHECKIN_ONESHOT_SCRIPT = `
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const payload = JSON.parse(Buffer.from(process.env.PASEO_CK_DATA, 'base64').toString('utf8'));
const result = await (async () => {
if (!Number.isFinite(payload.expiresAt) || Date.now() >= payload.expiresAt) return [];
${REMOTE_CHECKIN_TERMINAL_SCRIPT}
})().catch(() => ({ checkinError: 'Unable to read check-in state on the target host.' }));
const encoded = Buffer.from(JSON.stringify(result), 'utf8').toString('base64');
console.error(process.env.PASEO_CK_B + encoded + process.env.PASEO_CK_E);
process.exitCode = 1;
`;

const RemoteCheckinResultArraySchema = z.array(FleetAccountCheckinEntrySchema);
const DesktopPreparationSchema = z.object({
  prepared: z.literal(true),
  waitingForTrae: z.boolean().optional(),
  loginGroup: z.string().optional(),
  startedAt: z.number().optional(),
  error: z.string().optional(),
});
type DesktopPreparation = z.infer<typeof DesktopPreparationSchema>;
export type DesktopProgress = "sending" | "waiting" | "connected" | "retrying" |
  { error: string } | { record: FleetAccountCheckinEntry };
type ReportDesktop = (serverId: string, progress: DesktopProgress) => void;

export type MinimalCheckinAccount = ReturnType<typeof toMinimalAccountPayload> & {
  nativeLogin?: true;
};

function toMinimalAccountPayload(account: ManagedAccount) {
  return {
    id: account.id,
    label: account.label,
    kind: account.kind,
    antigravityMode: account.antigravityMode ?? null,
    domesticPreset: account.domesticPreset ?? null,
    codebuddyRegion: account.codebuddyRegion ?? null,
    baseUrl: account.baseUrl ?? null,
    isolatedDir: account.isolatedDir ?? null,
    hasRelayCheckinConfig: Boolean(account.hasRelayCheckinConfig),
    relayCheckinPath: account.relayCheckinPath ?? null,
    relayCheckinUser: account.relayCheckinUser ?? null,
    proxyUrl: account.proxyUrl ?? null,
    proxySource: account.proxySource ?? null,
    enabled: account.enabled,
  };
}

/**
 * Pure read-only discovery of check-in account payloads for a remote host.
 * Avoids mutating remote configs or triggering unrelated Antigravity/ACP repairs.
 */
export async function readRemoteCheckinAccounts(
  getPaseoClient: ResolveHost,
  serverId: string,
  scheduledBy?: string,
  replicaOf?: string,
): Promise<MinimalCheckinAccount[]> {
  const client = getPaseoClient(serverId);
  const [{ config }, snapshot] = await Promise.all([
    client.config.get(),
    client.providers?.snapshot
      ? client.providers.snapshot().catch(() => ({ entries: [] }))
      : Promise.resolve({ entries: [] }),
  ]);
  // Only the distribution source may schedule a shared replica. The target
  // checks ownership again from disk, along with local time and pause settings.
  if (scheduledBy) {
    const inst = config.plugins?.["provider-accounts"];
    if (config.pluginsEnabled === false || inst?.enabled === false) return [];
    // Older SDKs only expose the directory path. The on-host runner checks
    // the actual sourceServerId before touching any account.
    if (replicaOf && !inst) return [];
    const owner = z
      .object({
        distribution: z.object({ kind: z.literal("replica"), sourceServerId: z.string() }),
      })
      .safeParse(inst);
    if (owner.success) {
      if (owner.data.distribution.sourceServerId !== (replicaOf ?? scheduledBy)) return [];
    } else if (
      inst &&
      serverId !== replicaOf &&
      !/[\\/]plugin-distribution[\\/]replicas[\\/]provider-accounts[\\/]/.test(inst.path)
    )
      return [];
  }
  const rawProviders = ((config as { providers?: Record<string, Record<string, unknown>> })
    ?.providers ?? {}) as Record<string, Record<string, unknown>>;
  const accounts = checkinAccounts(rawProviders, snapshot);
  if (await shouldProbeWindowsLogins(client, config, rawProviders)) {
    accounts.push(
      ...windowsLoginCandidates(rawProviders, extractProviderSnapshotEntries(snapshot)),
    );
  }
  return accounts;
}

async function shouldProbeWindowsLogins(
  client: ReturnType<ResolveHost>,
  config: Awaited<ReturnType<typeof client.config.get>>["config"],
  providers: Record<string, Record<string, unknown>>,
) {
  const hints = {
    ...config,
    // A disabled command copied from another OS is not evidence of a Windows login.
    providers: Object.fromEntries(
      Object.entries(providers).filter(
        ([id, provider]) => provider.enabled !== false && !isSyncHelper(id, provider),
      ),
    ),
  } as Parameters<typeof isWindowsRemoteConfig>[0];
  const plugin = config.plugins?.["provider-accounts"];
  if (config.pluginsEnabled === false || plugin?.enabled === false) return false;
  return isWindowsRemoteConfig(hints) || detectRemoteIsWindows(client, hints);
}

function reserveConfiguredProfiles(
  providers: Record<string, Record<string, unknown>>,
  reserved: Set<string>,
) {
  for (const [id, config] of Object.entries(providers)) {
    if (isSyncHelper(id, config)) continue;
    const preset = checkinConnection(id, config).meta.domesticPreset ?? id;
    // A copied login or a separate data directory does not cover the default profile.
    const env = asStringMap(config.env);
    const separate =
      preset === "workbuddy"
        ? env.CODEBUDDY_CONFIG_DIR || env.CODEBUDDY_AUTH_SNAPSHOT_PATH || env.PASEO_ACCOUNT_LOGIN
        : preset === "minimax-code" && (env.MINIMAX_DATA_DIR || env.PASEO_ACCOUNT_LOGIN);
    if (!separate || config.enabled === false) reserved.add(preset);
    if (windowsLogins.has(id)) reserved.add(id);
    if (id === "codebuddy-code" && config.enabled === false) reserved.add("workbuddy");
  }
}

// Probes are never saved as providers. Only the target can verify the login.
// Do not create another route around a managed or disabled account.
export function windowsLoginCandidates(
  providers: Record<string, Record<string, unknown>>,
  entries: readonly {
    provider?: string;
    id?: string;
    enabled?: boolean;
    domesticPreset?: string | null;
  }[],
): MinimalCheckinAccount[] {
  const reserved = new Set<string>();
  reserveConfiguredProfiles(providers, reserved);
  for (const entry of entries) {
    const id = entry.provider ?? entry.id;
    if (id && Object.hasOwn(providers, id) && entry.enabled !== false) continue;
    if (id) reserved.add(id);
    if (entry.domesticPreset) reserved.add(entry.domesticPreset);
    if (id === "codebuddy-code" && entry.enabled === false) reserved.add("workbuddy");
  }
  const candidates = [];
  for (const [id, { preset, label }] of windowsLogins) {
    if (reserved.has(id) || reserved.has(preset)) continue;
    candidates.push({
      id,
      label,
      enabled: true,
      kind: "domestic-acp" as const,
      domesticPreset: preset,
      nativeLogin: true as const,
      antigravityMode: null,
      codebuddyRegion: null,
      isolatedDir: null,
      baseUrl: null,
      proxyUrl: null,
      proxySource: null,
      hasRelayCheckinConfig: false,
      relayCheckinPath: null,
      relayCheckinUser: null,
    });
  }
  return candidates;
}

type CheckinMeta = ReturnType<typeof classifyProviderMeta>;

function checkinBaseUrl(meta: CheckinMeta, env: Record<string, string>) {
  let baseUrl: string | null = null;
  if (meta.kind === "claude-relay") {
    baseUrl = env.ANTHROPIC_BASE_URL ?? null;
  } else if (meta.kind === "codex-relay") {
    baseUrl = env.OPENAI_BASE_URL ?? null;
  } else if (meta.kind === "antigravity" && meta.antigravityMode === "relay") {
    baseUrl = env.ANTHROPIC_BASE_URL || env.OPENAI_BASE_URL || null;
  } else if (meta.kind === "domestic-acp" && meta.domesticPreset) {
    const presetMeta = DOMESTIC_ACP_PRESETS[meta.domesticPreset];
    if (presetMeta?.hostEnv) baseUrl = env[presetMeta.hostEnv] ?? null;
  }
  return baseUrl;
}

function checkinRoute(meta: CheckinMeta, env: Record<string, string>) {
  const isRelay = isRelayAccountKind(meta);
  const hasRelayCheckinConfig = Boolean(isRelay && env[RELAY_CHECKIN_TOKEN_ENV]?.trim());
  const relayCheckinPath = isRelay ? env[RELAY_CHECKIN_PATH_ENV]?.trim() || null : null;
  const relayCheckinUser = isRelay ? env[RELAY_CHECKIN_USER_ENV]?.trim() || null : null;
  const proxyUrl =
    env.ALL_PROXY ||
    env.all_proxy ||
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    null;
  const proxySource = readProxySourceBinding(env);
  return { hasRelayCheckinConfig, relayCheckinPath, relayCheckinUser, proxyUrl, proxySource };
}

function checkinLabel(id: string, label: unknown, fallback: string | undefined, meta: CheckinMeta) {
  return (typeof label === "string" && label.trim()) || (typeof fallback === "string" && fallback.trim()) ||
    (meta.domesticPreset ? DOMESTIC_ACP_PRESETS[meta.domesticPreset]?.title : "") || id;
}

function checkinConnection(id: string, cfg: Record<string, unknown>) {
  const env = asStringMap(cfg.env);
  const cmd = Array.isArray(cfg.command)
    ? cfg.command.filter((v): v is string => typeof v === "string")
    : undefined;
  const meta = classifyProviderMeta(id, {
    extends: typeof cfg.extends === "string" ? cfg.extends : undefined,
    command: cmd,
    env,
  });

  const baseUrl = checkinBaseUrl(meta, env);
  const route = checkinRoute(meta, env);
  const acpEnv = meta.domesticPreset
    ? resolveAcpEnvironment(meta.domesticPreset, cmd, env)
    : null;
  const isolatedDir = acpEnv?.isolatedDirEnv ? env[acpEnv.isolatedDirEnv] ?? null : null;
  return { meta, baseUrl, route, isolatedDir };
}

export function checkinAccounts(
  rawProviders: Record<string, Record<string, unknown>>,
  snapshot: unknown,
): MinimalCheckinAccount[] {
  const snapEntries = extractProviderSnapshotEntries(snapshot) as Array<{
    provider?: string;
    label?: string;
    enabled?: boolean;
  }>;
  const snapById = new Map<string, { label?: string; enabled?: boolean }>();
  for (const entry of snapEntries) {
    if (typeof entry?.provider === "string" && entry.provider.trim()) {
      snapById.set(entry.provider.trim(), entry);
    }
  }
  const allIds = new Set<string>([...Object.keys(rawProviders), ...snapById.keys()]);
  const accounts: MinimalCheckinAccount[] = [];

  for (const id of allIds) {
    const cfg = rawProviders[id] ?? {};
    const snapEntry = snapById.get(id);
    if (isSyncHelper(id, cfg, snapEntry?.label)) continue;
    const enabled = typeof cfg.enabled === "boolean" ? cfg.enabled : snapEntry?.enabled !== false;
    if (!enabled) continue;
    const { meta, baseUrl, route, isolatedDir } = checkinConnection(id, cfg);
    const cap = getAccountCheckinCapability({
      id,
      kind: meta.kind,
      antigravityMode: meta.antigravityMode,
      domesticPreset: meta.domesticPreset,
      codebuddyRegion: meta.codebuddyRegion,
      baseUrl,
      hasRelayCheckinConfig: route.hasRelayCheckinConfig,
    });
    if (!cap.supported) continue;

    const label = checkinLabel(id, cfg.label, snapEntry?.label, meta);
    accounts.push({
      id,
      label,
      kind: meta.kind,
      antigravityMode: meta.antigravityMode ?? null,
      domesticPreset: meta.domesticPreset ?? null,
      codebuddyRegion: meta.codebuddyRegion ?? null,
      baseUrl,
      isolatedDir,
      ...route,
      enabled,
    });
  }

  return accounts;
}

export function formatLocalDayKey(date: Date, timezone = DEFAULT_CHECKIN_TIMEZONE): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const pick = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    return `${String(pick("year")).padStart(4, "0")}-${String(pick("month")).padStart(2, "0")}-${String(pick("day")).padStart(2, "0")}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function mergeHostCheckinRecords(
  existing: readonly FleetAccountCheckinEntry[],
  incoming: readonly FleetAccountCheckinEntry[],
  dayKey: string,
  _mode: CheckinMode,
): FleetAccountCheckinEntry[] {
  const byId = new Map<string, FleetAccountCheckinEntry>();
  for (const rec of existing) {
    if (rec.dayKey === dayKey) {
      byId.set(rec.providerId, rec);
    }
  }
  for (const next of incoming) {
    byId.set(next.providerId, mergeCheckinRecord(byId.get(next.providerId), next, dayKey));
  }
  return [...byId.values()];
}

export function miniMaxConfirmation(rec: AccountCheckinRecord) {
  if (rec.providerKind !== "minimax") return {};
  return {
    checkedAt: rec.checkedAt,
    miniMaxRetryAt: rec.miniMaxRetryAt,
    miniMaxManualRetryAt: rec.miniMaxManualRetryAt,
    miniMaxDesktopPending: rec.miniMaxDesktopPending,
    message: rec.status === "error" ? (rec.miniMaxClaimMessage ?? rec.message) : undefined,
  };
}

function addSeed(
  seed: Record<string, CheckinDedupSeedEntry>,
  rec: AccountCheckinRecord,
  hostLabel: string,
  dayKey: string,
  sameSweep: boolean,
): void {
  if (rec.dayKey !== dayKey || !rec.dedupKey) return;
  const key = rec.dedupKey;
  if (hasPendingSubmission(rec)) {
    if (preferConfirmation(seed[key], rec)) {
      seed[key] = {
        status: "error",
        dayKey,
        awaitingConfirmation: true,
        hostLabel,
        ...miniMaxConfirmation(rec),
      };
    }
    return;
  }
  if (isUnverifiedCheckin(rec)) return;
  const done = rec.status === "claimed" || rec.status === "already_checked_in";
  const busy = rec.providerKind === "trae-cn" && isTraeBusy(rec.message);
  if (!done && !(sameSweep && (rec.status === "no_campaign" || rec.status === "pending" || busy)))
    return;
  if (seed[key]?.status === "claimed" || (seed[key] && !done)) return;
  seed[key] = {
    status: rec.status,
    dayKey,
    rewardAmount: rec.rewardAmount,
    rewardUnit: rec.rewardUnit,
    balanceBefore: rec.balanceBefore,
    balanceAfter: rec.balanceAfter,
    balanceUnit: rec.balanceUnit,
    streakDays: rec.streakDays,
    miniMaxStatusConfirmed: rec.miniMaxStatusConfirmed,
    message: busy ? rec.message : undefined,
    checkedAt: done ? undefined : rec.checkedAt,
    hostLabel,
  };
}

export function buildDedupSeedFromState(
  state: CheckinStateOutput | null,
  pluginHostId: string,
  pluginHostLabel: string,
  excludeServerId?: string,
  scheduledAt?: number,
): Record<string, CheckinDedupSeedEntry> {
  if (!state) return {};
  const seed: Record<string, CheckinDedupSeedEntry> = Object.create(null);
  const dayKey = state.todayKey;

  const ingest = (rec: AccountCheckinRecord, hostLabel: string) =>
    addSeed(
      seed,
      rec,
      hostLabel,
      dayKey,
      scheduledAt !== undefined && shouldSkipCheckin(rec, dayKey, scheduledAt, true),
    );

  if (excludeServerId !== pluginHostId) {
    for (const rec of Object.values(state.records)) {
      ingest(rec, pluginHostLabel);
    }
  }
  for (const [serverId, snap] of Object.entries(state.fleetHosts ?? {})) {
    if (serverId === excludeServerId || snap.dayKey !== dayKey) continue;
    for (const rec of snap.records) {
      ingest(rec, snap.hostLabel);
    }
  }
  return seed;
}

export function prioritizeManualDesktop(targets: { id: string }[], manualFleet: boolean): void {
  if (manualFleet) {
    targets.sort((a, b) => Number(b.id === "desktop-trae-cn") - Number(a.id === "desktop-trae-cn"));
  }
}

function manualDesktopSweep(
  opts: { manualFleet?: boolean; providerId?: string; scheduledBy?: string },
  mode: CheckinMode,
  targets: readonly { id: string }[],
): boolean {
  return opts.manualFleet === true && mode === "claim" && !opts.providerId &&
    !opts.scheduledBy && targets.some((account) => account.id === "desktop-trae-cn");
}

interface RemoteCheckinOptions {
  serverId: string;
  hostLabel: string;
  accounts: readonly (ManagedAccount | MinimalCheckinAccount)[];
  providerId?: string;
  scheduledBy?: string;
  manualFleet?: boolean;
  replicaOf?: string;
  mode?: CheckinMode;
  dayKey: string;
  timezone: string;
  completedByDedupKey?: Record<string, CheckinDedupSeedEntry>;
  desktopProbe?: DesktopPreparation;
  desktopRequestId?: string;
  deferRuntime?: boolean;
  ensureRuntime?: (retryFailed?: boolean) => Promise<void>;
}

// A disconnected client may leave an enabled probe in the host configuration.
// Provider refresh runs it again, including after a daemon restart. Only remove
// our own expired commands. Discovery and replica reads must remain read-only.
const checkinProbeLifetimeMs = 15 * 60_000;

const checkinProbeSchema = z.object({
  extends: z.literal("acp"),
  label: z.literal("Temporary Provider Accounts sync"),
  command: z.tuple([
    z.enum(["node", "node.exe"]),
    z.literal("--input-type=module"),
    z.literal("-e"),
    z.string().includes("runRemoteCheckinOnHost").includes("PASEO_CK_DATA"),
  ]),
  env: z.object({
    PASEO_CK_B: z.string().startsWith("PASEO_CK_B_"),
    PASEO_CK_E: z.string().startsWith(":PASEO_CK_E_"),
    PASEO_CK_DATA: z.string().min(1),
  }),
});

async function removeExpiredCheckinProbes(client: ReturnType<ResolveHost>) {
  const { config } = await client.config.get();
  const removeProviders: string[] = [];
  const cutoff = Date.now() - checkinProbeLifetimeMs;
  for (const [id, provider] of Object.entries(config.providers ?? {})) {
    const match = /^paseo-checkin-([a-z0-9]{8})[a-z0-9]{6}$/.exec(id);
    if (!match || Number.parseInt(match[1]!, 36) >= cutoff) continue;
    if (checkinProbeSchema.safeParse(provider).success) removeProviders.push(id);
  }
  if (removeProviders.length) await client.config.patch({ removeProviders });
}

export async function runRemoteHostCheckinViaPaseoClient(
  getPaseoClient: ResolveHost,
  opts: RemoteCheckinOptions,
): Promise<FleetAccountCheckinEntry[]> {
  const mode: CheckinMode = opts.replicaOf ? "inspect" : (opts.mode ?? "claim");
  const targets = opts.providerId
    ? opts.accounts.filter((a) => a.id === opts.providerId && a.enabled)
    : opts.accounts.filter((a) => a.enabled && getAccountCheckinCapability(a).supported);
  if (targets.length === 0) return [];

  prioritizeManualDesktop(targets, manualDesktopSweep(opts, mode, targets));
  const client = getPaseoClient(opts.serverId);
  if (mode === "claim") await removeExpiredCheckinProbes(client).catch(() => {});
  const request = { ...opts, ensureRuntime: shareCheckinStage(opts.ensureRuntime) };
  if (targets.length === 1 || opts.replicaOf)
    return sendCheckinBatch(client, targets, mode, request);
  return sendCheckinBatch(client, targets, mode, request, () =>
    sendIndividualCheckins(getPaseoClient, targets, mode, request),
  );
}

// All individual probes share a single transfer and at most one recovery.
// Retry only when the host confirms it hasn't started the requested accounts.
function shareCheckinStage(stage?: () => Promise<void>) {
  if (!stage) return undefined;
  let staged: Promise<void> | undefined;
  let recovered: Promise<void> | undefined;
  return async (retryFailed = false) => {
    try {
      await (staged ??= stage());
    } catch (error) {
      if (!retryFailed) throw error;
      await (recovered ??= stage());
      staged = recovered;
    }
  };
}

// A one-shot provider has a single probe deadline and a limited error frame.
// Give each account its own probe, including after a terminal fails.
async function sendIndividualCheckins(
  getPaseoClient: ResolveHost,
  targets: RemoteCheckinOptions["accounts"],
  mode: CheckinMode,
  opts: RemoteCheckinOptions,
): Promise<FleetAccountCheckinEntry[]> {
  const results: FleetAccountCheckinEntry[] = [];
  const seed = { ...opts.completedByDedupKey };
  for (const account of targets) {
    try {
      const rows = await sendCheckinBatch(
        getPaseoClient(opts.serverId),
        [account],
        mode,
        {
          ...opts,
          completedByDedupKey: seed,
        },
        "only",
      );
      results.push(...rows);
      if (mode === "inspect") continue;
      for (const row of rows) addSeed(seed, row, opts.hostLabel, opts.dayKey, true);
    } catch (error) {
      // A reconnect may retry the host. Only do so before receiving any receipt.
      if (!results.length && isDisconnectedHostError(error)) throw error;
      results.push({
        providerId: account.id,
        label: account.label,
        providerKind: getAccountCheckinCapability(account).kind,
        checkedAt: new Date().toISOString(),
        dayKey: opts.dayKey,
        status: "error",
        message: "Could not confirm this account on the target host. Refresh its check-in status.",
      });
    }
  }
  return results;
}

type OneShotCheckin = "only" | (() => Promise<FleetAccountCheckinEntry[]>);

async function sendCheckinBatch(
  client: ReturnType<ResolveHost>,
  targets: RemoteCheckinOptions["accounts"],
  mode: CheckinMode,
  opts: RemoteCheckinOptions,
  oneShot?: OneShotCheckin,
) {
  const manualFleet = manualDesktopSweep(opts, mode, targets);
  const desktopProbe = manualFleet ? opts.desktopProbe : undefined;
  const stage = opts.replicaOf || desktopProbe ? undefined : opts.ensureRuntime;
  const defaultTimeout = opts.providerId ? 65_000 : Math.min(300_000, 65_000 * targets.length);
  const payload = {
    ...(manualFleet ? {
      manualFleet: true, desktopProbe, desktopRequestId: opts.desktopRequestId ?? "claim-" + randomNonce(),
    } : {}),
    mode,
    dayKey: opts.dayKey,
    timezone: opts.timezone,
    hostLabel: opts.hostLabel,
    scheduledBy: opts.scheduledBy,
    ...(opts.replicaOf ? { replicaOf: opts.replicaOf, serverId: opts.serverId } : {}),
    ...(opts.providerId ? { providerId: opts.providerId } : {}),
    accounts: opts.replicaOf
      ? targets.map(({ id }) => ({ id }))
      : targets.map((a) => ("authState" in a ? toMinimalAccountPayload(a) : a)),
    ...(!opts.replicaOf &&
    opts.completedByDedupKey &&
    Object.keys(opts.completedByDedupKey).length > 0
      ? { completedByDedupKey: opts.completedByDedupKey }
      : {}),
  };

  return runWithCurrentCheckinRuntime(
    (error) =>
      sendRemoteCheckin(client, payload, manualFleet ? 300_000 : defaultTimeout, error, oneShot),
    stage,
    opts.deferRuntime,
  );
}

async function runWithCurrentCheckinRuntime(
  invoke: (stageError?: unknown) => Promise<unknown>,
  stage?: (retryFailed?: boolean) => Promise<void>,
  deferRuntime?: boolean,
) {
  // A staging failure is non-fatal if the installed copy is current.
  let stageError: unknown;
  if (stage && !deferRuntime) {
    try {
      await stage();
    } catch (err) {
      stageError = err;
    }
  }
  const missing = z.object({ needsRuntime: z.literal(true) });
  let result = await invoke(stageError);
  if (missing.safeParse(result).success && (deferRuntime || stageError !== undefined) && stage) {
    await stage(true);
    stageError = undefined;
    result = await invoke();
  }
  if (missing.safeParse(result).success) {
    throw stageError ?? new Error("Update Provider Accounts on the target host to retry check-in.");
  }
  return RemoteCheckinResultArraySchema.parse(result);
}

async function sendRemoteCheckin(
  client: ReturnType<ResolveHost>,
  payload: {
    manualFleet?: boolean;
    prepareOnly?: boolean;
    installOnly?: boolean;
    allowPrevious?: boolean;
    desktopProbe?: DesktopPreparation;
  },
  timeoutMs: number,
  stageError?: unknown,
  oneShot?: OneShotCheckin,
): Promise<unknown> {
  const { manualFleet, prepareOnly, installOnly, desktopProbe } = payload;
  const runViaOneShot = async () => {
    if (typeof oneShot === "function") return oneShot();
    const isWindows = installOnly || prepareOnly || !!desktopProbe || await detectRemoteIsWindows(
      client,
      (await client.config.get()).config as Parameters<typeof detectRemoteIsWindows>[1],
    );
    const invoke = async (desktopPhase?: "start" | "wait" | "finish") => {
      const nonce = randomNonce();
      const beginMarker = `PASEO_CK_B_${nonce}:`;
      const endMarker = `:PASEO_CK_E_${nonce}`;
      return runRemoteOneShotProviderJson<unknown>(client, {
        idPrefix: "paseo-checkin",
        script: REMOTE_CHECKIN_ONESHOT_SCRIPT,
        env: {
          PASEO_CK_B: beginMarker,
          PASEO_CK_E: endMarker,
          PASEO_CK_DATA: utf8ToBase64(
            JSON.stringify({
              ...payload,
              desktopPhase,
              expiresAt: Date.now() + checkinProbeLifetimeMs,
            }),
          ),
        },
        beginMarker,
        endMarker,
        isWindows,
      });
    };
    if (!manualFleet || prepareOnly || (desktopProbe && !desktopProbe.waitingForTrae)) return invoke();
    const waiting = z.object({ waitingForTrae: z.literal(true) });
    let result = await invoke(desktopProbe ? "wait" : "start");
    const deadline = Date.now() + 120_000;
    while (waiting.safeParse(result).success) {
      if (Date.now() >= deadline) return invoke("finish");
      await delay(2_000);
      result = await invoke("wait");
    }
    return result;
  };

  const canOneShot =
    typeof client.config?.patch === "function" && typeof client.providers?.refresh === "function";
  const workspaceId = oneShot === "only" ? null : await pickRemoteWorkspaceId(client);
  let rawResult: unknown;

  try {
    if (workspaceId && typeof client.terminals?.create === "function") {
      try {
        rawResult = await runRemoteNodeJson<unknown>(client, {
          name: installOnly ? "provider-accounts-install-trae-checkin" : "provider-accounts-checkin",
          script: REMOTE_CHECKIN_TERMINAL_SCRIPT,
          payload,
          timeoutMs,
        });
      } catch (termErr) {
        if (!canOneShot) throw termErr;
        rawResult = await runViaOneShot();
      }
    } else if (canOneShot) {
      rawResult = await runViaOneShot();
    } else {
      throw new Error("Remote host does not support terminal or one-shot execution.");
    }
  } catch (execErr) {
    const execMsg = execErr instanceof Error ? execErr.message : String(execErr);
    if (stageError && /missing|remote-checkin\.mjs/i.test(execMsg)) {
      throw stageError;
    }
    throw execErr;
  }

  const failure = z.object({ checkinError: z.string() }).safeParse(rawResult);
  if (failure.success) {
    if (stageError) throw stageError;
    throw new Error(failure.data.checkinError);
  }
  return rawResult;
}

// Both user actions can run without a workspace. Only stage the runtime and
// retry when the target confirms that it could not run the requested setup.
export async function runDesktopSetup(
  resolve: ResolveHost,
  serverId: string,
  action: "install" | "start",
  ensureRuntime: (serverId: string) => Promise<void>,
): Promise<unknown> {
  const setupId = action + "-" + randomNonce();
  const payload = action === "install" ? { installOnly: true, setupId } : { manualFleet: true, prepareOnly: true, setupId };
  const request = (allowPrevious = false) => sendRemoteCheckin(resolve(serverId), { ...payload, allowPrevious }, 150_000);
  const result = await request();
  const missing = z.object({ needsRuntime: z.literal(true), compatible: z.boolean().optional() }).safeParse(result);
  if (!missing.success) return result;
  try {
    await ensureRuntime(serverId);
  } catch (error) {
    if (!missing.data.compatible) throw error;
  }
  return request(true);
}

const desktopId = "desktop-trae-cn";

function desktopError(dayKey: string, message: string): FleetAccountCheckinEntry {
  return {
    providerId: desktopId, providerKind: "trae-cn", status: "error", dayKey,
    checkedAt: new Date().toISOString(), message,
  };
}

interface DesktopSweep {
  dayKey: string;
  timezone: string;
  checkedAt: string;
  seed: () => Record<string, CheckinDedupSeedEntry>;
  completed: (record: FleetAccountCheckinEntry, label: string) => void;
  logins: Map<string, Promise<FleetAccountCheckinEntry>>;
}

// Send the actual desktop request as soon as setup finishes. In particular,
// don't make the IDE wait for the plugin host's RPC or a provider snapshot.
async function runFleetDesktop(
  resolve: ResolveHost,
  host: FleetHostEntryLike,
  desktops: Set<string>,
  opts: FleetSetup,
  sweep: DesktopSweep,
): Promise<FleetAccountCheckinEntry | undefined> {
  const { serverId, label } = host;
  const client = resolve(serverId);
  const { config } = await client.config.get();
  const provider = config.providers?.[desktopId];
  if (!provider || provider.enabled === false || asStringMap(provider.env).TRAE_CN_STORAGE_PATH) return;
  const hints = config as Parameters<typeof isWindowsRemoteConfig>[0];
  if (!isWindowsRemoteConfig(hints) && !(await detectRemoteIsWindows(client, hints))) return;
  const [account] = checkinAccounts({ [desktopId]: provider }, null);
  if (!account || getAccountCheckinCapability(account).kind !== "trae-cn") return;

  desktops.add(serverId);
  opts.onDesktopProgress?.(serverId, "sending");
  const requestId = "claim-" + randomNonce();
  const { dayKey, timezone } = sweep;
  const check = async () => {
    const result = await runDesktopSetup(resolve, serverId, "start", opts.ensureRuntime);
    if (z.object({ prepared: z.literal(false) }).safeParse(result).success) return;
    const probe = DesktopPreparationSchema.safeParse(result).data;
    if (!probe) return desktopError(dayKey, "TRAE CN 签到组件未就绪，请检查插件是否已同步。");
    if (probe.error) return desktopError(dayKey, probe.error);
    opts.onDesktopProgress?.(serverId, probe.waitingForTrae ? "waiting" : "connected");

    // Only desktops known to share a login need to wait for each other.
    const prior = opts.currentState?.fleetHosts?.[serverId]?.records.find(r => r.providerId === desktopId);
    const login = probe.loginGroup ?? prior?.dedupKey;
    const previous = login ? sweep.logins.get(login) : undefined;
    const submit = async () => {
      if (previous) await previous.catch(() => undefined);
      const invoke = () => runRemoteHostCheckinViaPaseoClient(resolve, {
        serverId, hostLabel: label, accounts: [account], mode: "claim", manualFleet: true,
        desktopRequestId: requestId, desktopProbe: probe, dayKey, timezone,
        completedByDedupKey: sweep.seed(),
      });
      const results = await invoke().catch((error) => {
        if (!isTransientHostError(error)) throw error;
        return invoke();
      });
      const record = results.find(r => r.providerId === desktopId);
      if (!record) return desktopError(dayKey, "未收到 TRAE CN 的签到结果，请查询积分确认。");
      sweep.completed(record, label);
      return record;
    };
    const pending = submit();
    if (login) sweep.logins.set(login, pending);
    return pending;
  };
  const record = await check().catch(() =>
    desktopError(dayKey, "未能确认 TRAE CN 签到结果，请保持窗口打开并查询积分。"));
  if (!record) return;
  opts.onDesktopProgress?.(serverId, { record });
  if (opts.onDesktopComplete) {
    await opts.onDesktopComplete({
      serverId, hostLabel: label, dayKey, checkedAt: sweep.checkedAt,
      desktopAttempt: record, records: [record], status: "ok",
    }).catch(() => undefined);
  }
  return record;
}

export async function runScheduledRemoteCheckin(
  getPaseoClient: ResolveHost,
  host: FleetHostEntryLike,
  pluginHost: { id: string; label: string },
  state: CheckinStateOutput,
  ensureRuntime: () => Promise<void>,
): Promise<FleetHostCheckinSnapshot | null> {
  if (!state.enabled || host.status !== "online" || host.serverId === pluginHost.id) return null;
  const dayKey = state.todayKey;
  const previous = state.fleetHosts?.[host.serverId];
  const records = previous?.dayKey === dayKey ? previous.records : [];
  const now = new Date();
  const snapshot = {
    serverId: host.serverId,
    hostLabel: host.label,
    dayKey,
    checkedAt: now.toISOString(),
  };
  try {
    const byId = new Map(records.map((record) => [record.providerId, record]));
    const accounts = (
      await readRemoteCheckinAccounts(getPaseoClient, host.serverId, pluginHost.id, state.replicaOf)
    ).filter((account) => !shouldSkipCheckin(byId.get(account.id), dayKey, now.getTime(), true));
    if (!accounts.length) return null;
    const results = await runRemoteHostCheckinViaPaseoClient(getPaseoClient, {
      serverId: host.serverId,
      hostLabel: host.label,
      scheduledBy: pluginHost.id,
      replicaOf: state.replicaOf,
      accounts,
      mode: "claim",
      dayKey,
      timezone: state.timezone,
      ensureRuntime,
      completedByDedupKey: buildDedupSeedFromState(
        state,
        pluginHost.id,
        pluginHost.label,
        undefined,
        now.getTime(),
      ),
    });
    return {
      ...snapshot,
      status: "ok",
      records: mergeHostCheckinRecords(records, results, dayKey, "claim"),
    };
  } catch (err) {
    return {
      ...snapshot,
      records,
      status: isDisconnectedHostError(err) ? "offline" : "error",
      error: String(err).slice(0, 200),
    };
  }
}

interface FleetSetup {
  hosts: readonly FleetHostEntryLike[];
  pluginHostId: string;
  currentState: CheckinStateOutput | null;
  mode: CheckinMode;
  ensureRuntime: (serverId: string) => Promise<void>;
  onDesktopProgress?: ReportDesktop;
  onDesktopComplete?: (snapshot: FleetHostCheckinSnapshot) => Promise<void>;
}

// Desktop jobs start together. Keep the other accounts in the normal order
// so they can reuse each earlier host's receipts.
function* planFleetCheckin(resolve: ResolveHost, opts: FleetSetup, sweep: DesktopSweep) {
  const hosts = new Map(opts.hosts.map((host) => [host.serverId, host]));
  const local = hosts.get(opts.pluginHostId);
  hosts.delete(opts.pluginHostId);
  const remaining = [...hosts.values()];
  const desktops = new Set<string>();
  const preparation = new Map<string, Promise<FleetAccountCheckinEntry | undefined>>();
  if (opts.mode === "claim") {
    for (const host of local ? [local, ...remaining] : remaining) {
      if (host.status !== "online" || host.viaDaemon) continue;
      const previous = opts.currentState?.fleetHosts?.[host.serverId];
      if (previous?.desktopAttempt) desktops.add(host.serverId);
      const started = runFleetDesktop(resolve, host, desktops, opts, sweep).catch(() => {
        if (desktops.has(host.serverId)) opts.onDesktopProgress?.(host.serverId, "retrying");
        return undefined;
      });
      preparation.set(host.serverId, started);
    }
  }
  if (local) yield { hostItem: local, startup: preparation.get(local.serverId) };
  while (remaining.length) {
    const next = remaining.findIndex((host) => desktops.has(host.serverId));
    const hostItem = remaining.splice(Math.max(0, next), 1)[0]!;
    yield { hostItem, startup: preparation.get(hostItem.serverId) };
  }
}

interface FleetRunOptions extends FleetSetup {
  pluginHostLabel: string;
  activeHostId: string;
  activeHostAccounts: readonly ManagedAccount[];
  runLocalCheckin: (input: {
    force?: boolean;
    mode?: CheckinMode;
    skipDesktop?: boolean;
  }) => Promise<{ results: AccountCheckinRecord[]; state: CheckinStateOutput }>;
  listLocalAccounts: () => Promise<{ accounts: ManagedAccount[] }>;
  runConnectedHost?: (serverId: string) => Promise<{
    results: FleetAccountCheckinEntry[];
    snapshot?: FleetHostCheckinSnapshot;
  }>;
  onHostComplete?: (snapshot: FleetHostCheckinSnapshot) => Promise<void>;
  retryDelayMs?: number;
}

async function runLocalFleetAccounts(opts: FleetRunOptions, desktop?: FleetAccountCheckinEntry) {
  const local = await opts.listLocalAccounts().catch(() => ({
    accounts: opts.activeHostId === opts.pluginHostId ? [...opts.activeHostAccounts] : [],
  }));
  const { state, results } = await opts.runLocalCheckin({
    force: true, mode: opts.mode, ...(desktop ? { skipDesktop: true } : {}),
  });
  const labels = new Map(local.accounts.map(a => [a.id, a.label]));
  const labeled = (rec: AccountCheckinRecord): FleetAccountCheckinEntry => {
    const label = labels.get(rec.providerId) ?? windowsLogins.get(rec.providerId)?.label;
    return label ? { ...rec, label } : rec;
  };
  const ordinary = (rec: AccountCheckinRecord) => !desktop || rec.providerId !== desktopId;
  const entries = Object.values(state.records)
    .filter(rec => rec.dayKey === state.todayKey && ordinary(rec))
    .map(labeled);
  const current = results.filter(ordinary).map(labeled);
  if (opts.mode === "claim") {
    const ranIds = new Set(current.map(r => r.providerId));
    for (const entry of entries) {
      if (!ranIds.has(entry.providerId) && (entry.status === "claimed" || entry.status === "already_checked_in"))
        current.push({ ...entry, status: "already_checked_in" });
    }
  }
  if (desktop) entries.unshift(desktop);
  return { state, results: current, entries };
}

async function runRemoteFleetAccounts(
  getPaseoClient: ResolveHost,
  opts: FleetRunOptions,
  hostItem: FleetHostEntryLike,
  desktop: FleetAccountCheckinEntry | undefined,
  dayKey: string,
  timezone: string,
  dedupSeed: Record<string, CheckinDedupSeedEntry>,
) {
  // Keep the same click ID across terminal fallback, provider probes and reconnects.
  const desktopRequestId = "claim-" + randomNonce();
  const runOneRemoteHost = async () => {
    // The selected host's UI may still be loading, or show a previous login.
    const remoteAccounts = await readRemoteCheckinAccounts(getPaseoClient, hostItem.serverId)
      .catch((error) => {
        if (hostItem.serverId === opts.activeHostId && opts.activeHostAccounts.length)
          return opts.activeHostAccounts;
        throw error;
      });
    return runRemoteHostCheckinViaPaseoClient(getPaseoClient, {
      serverId: hostItem.serverId,
      hostLabel: hostItem.label,
      accounts: desktop ? remoteAccounts.filter(a => a.id !== desktopId) : remoteAccounts,
      manualFleet: opts.mode === "claim",
      desktopRequestId,
      mode: opts.mode,
      dayKey,
      timezone,
      completedByDedupKey: dedupSeed,
      deferRuntime: desktop && desktop.status !== "error",
      ensureRuntime: () => opts.ensureRuntime(hostItem.serverId),
    });
  };
  try {
    return await runOneRemoteHost();
  } catch (firstErr) {
    if (!isTransientHostError(firstErr)) throw firstErr;
    const backoff = opts.retryDelayMs ?? 1_500;
    if (backoff > 0) await delay(backoff);
    return runOneRemoteHost();
  }
}

async function remoteResult(
  host: FleetHostEntryLike,
  opts: FleetRunOptions,
  direct: () => Promise<FleetAccountCheckinEntry[]>,
) {
  if (!host.viaDaemon) return { results: await direct(), snapshot: undefined };
  const job = await opts.runConnectedHost?.(host.serverId);
  if (!job?.snapshot || job.snapshot.serverId !== host.serverId)
    throw new Error("Missing check-in result from the connected host.");
  return job;
}

function hostFailure(err: unknown, remote: boolean) {
  if (remote && isDisconnectedHostError(err)) return { status: "offline" as const };
  const message = err instanceof Error ? err.message : String(err);
  return { status: "error" as const, error: message.slice(0, 200) };
}

function fleetDate(state: CheckinStateOutput | null, checkedAt: string) {
  const timezone = state?.timezone || DEFAULT_CHECKIN_TIMEZONE;
  return {
    timezone,
    todayKey: state?.todayKey || formatLocalDayKey(new Date(checkedAt), timezone),
  };
}

export async function runFleetCheckin(getPaseoClient: ResolveHost, opts: FleetRunOptions): Promise<{
  checkedAt: string;
  hosts: FleetHostCheckinSnapshot[];
  allResults: FleetAccountCheckinEntry[];
  latestLocalState: CheckinStateOutput | null;
}> {
  const checkedAt = new Date().toISOString();
  const { timezone, todayKey } = fleetDate(opts.currentState, checkedAt);
  let dayKey = todayKey;
  let latestLocalState = opts.currentState;
  let dedupSeed =
    opts.mode === "claim"
      ? buildDedupSeedFromState(opts.currentState, opts.pluginHostId, opts.pluginHostLabel)
      : {};
  const hostSnapshots: FleetHostCheckinSnapshot[] = [];
  const allResults: FleetAccountCheckinEntry[] = [];

  const registerCompleted = (rec: AccountCheckinRecord, hostLabel: string) =>
    addSeed(dedupSeed, rec, hostLabel, dayKey, true);

  const save = async (snapshot: FleetHostCheckinSnapshot) => {
    hostSnapshots.push(snapshot);
    // The caller also persists the final batch. A UI update must never retry a claim.
    if (opts.onHostComplete) await opts.onHostComplete(snapshot).catch(() => undefined);
  };
  const desktopSweep: DesktopSweep = {
    dayKey, timezone, checkedAt, seed: () => dedupSeed,
    completed: registerCompleted, logins: new Map(),
  };
  for (const { hostItem, startup } of planFleetCheckin(getPaseoClient, opts, desktopSweep)) {
    const existingSnap = opts.currentState?.fleetHosts?.[hostItem.serverId];
    const desktop = await startup;
    const previous = existingSnap?.dayKey === dayKey ? existingSnap.records : [];
    const existingRecords = desktop ? mergeHostCheckinRecords(previous, [desktop], dayKey, opts.mode) : previous;
    const host = {
      serverId: hostItem.serverId, hostLabel: hostItem.label, checkedAt,
      ...(desktop ? { desktopAttempt: desktop } : {}),
    };
    if (desktop) allResults.push(desktop);

    if (hostItem.status !== "online") {
      await save({ ...host, status: "offline", dayKey, records: existingRecords });
      continue;
    }

    const remote = hostItem.serverId !== opts.pluginHostId;
    try {
      if (!remote) {
        const local = await runLocalFleetAccounts(opts, desktop);
        latestLocalState = local.state;
        dayKey = local.state.todayKey;
        if (opts.mode === "claim") {
          const saved = buildDedupSeedFromState(local.state, opts.pluginHostId, opts.pluginHostLabel);
          // A concurrently completed desktop may not be in the RPC snapshot yet.
          dedupSeed = Object.assign(saved, dedupSeed);
        }
        for (const rec of local.entries) registerCompleted(rec, hostItem.label);
        allResults.push(...local.results);
        await save({ ...host, status: "ok", dayKey, records: local.entries });
        continue;
      }

      const { results, snapshot } = await remoteResult(hostItem, opts, () =>
        runRemoteFleetAccounts(
          getPaseoClient,
          opts,
          hostItem,
          desktop,
          dayKey,
          timezone,
          dedupSeed,
        ),
      );
      for (const rec of results) registerCompleted(rec, hostItem.label);
      allResults.push(...results);
      await save(
        snapshot ?? {
          ...host,
          status: "ok",
          dayKey,
          records: mergeHostCheckinRecords(existingRecords, results, dayKey, opts.mode),
        },
      );
    } catch (err) {
      await save({ ...host, ...hostFailure(err, remote), dayKey, records: existingRecords });
    }
  }

  return { checkedAt, hosts: hostSnapshots, allResults, latestLocalState };
}
