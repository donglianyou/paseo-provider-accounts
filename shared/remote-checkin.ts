import { isLegacyUnverifiedQoderAlready, shouldSkipCheckin } from "./checkin-schedule";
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
  pickRemoteWorkspaceId,
  randomNonce,
  runRemoteNodeJson,
  runRemoteOneShotProviderJson,
} from "./remote-exec";

export interface CheckinDedupSeedEntry {
  status: AccountCheckinRecord["status"];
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

const REMOTE_CHECKIN_TERMINAL_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const home = (process.env.PASEO_HOME || '').trim() || path.join(os.homedir(), '.paseo');
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')); } catch {}
const inst = cfg.plugins && cfg.plugins['provider-accounts'];
const pluginFile = cfg.pluginsEnabled !== false && inst && inst.path && inst.enabled !== false
  ? path.join(inst.path, 'server', 'remote-checkin.mjs')
  : '';
const runtimeFile = path.join(home, 'plugin-data', 'provider-accounts', 'runtime', 'remote-checkin.mjs');
const targetFile = runtimeFile && fs.existsSync(runtimeFile)
  ? runtimeFile
  : pluginFile && fs.existsSync(pluginFile)
    ? pluginFile
    : '';
if (!targetFile) {
  throw new Error('Remote check-in runtime is missing on the target host.');
}
const mod = await import(pathToFileURL(targetFile).href);
const providers = (cfg.agents && cfg.agents.providers) || cfg.providers || {};
return await mod.runRemoteCheckin({ ...payload, providers });
`;

const REMOTE_CHECKIN_ONESHOT_SCRIPT =
  "import { existsSync, readFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { join } from 'node:path'; import { pathToFileURL } from 'node:url'; const home = (process.env.PASEO_HOME || '').trim() || join(homedir(), '.paseo'); const b = process.env.PASEO_CK_B || ''; const e = process.env.PASEO_CK_E || ''; const payload = JSON.parse(Buffer.from(process.env.PASEO_CK_DATA || '', 'base64').toString('utf8')); let cfg = {}; try { cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')); } catch {} const inst = cfg.plugins?.['provider-accounts']; const pluginFile = cfg.pluginsEnabled !== false && inst?.path && inst.enabled !== false ? join(inst.path, 'server', 'remote-checkin.mjs') : ''; const runtimeFile = join(home, 'plugin-data', 'provider-accounts', 'runtime', 'remote-checkin.mjs'); const targetFile = existsSync(runtimeFile) ? runtimeFile : existsSync(pluginFile) ? pluginFile : ''; if (!targetFile) { console.error('Missing remote-checkin.mjs'); process.exit(1); } const mod = await import(pathToFileURL(targetFile).href); const providers = cfg.agents?.providers || cfg.providers || {}; const res = await mod.runRemoteCheckin({ ...payload, providers }); console.error(b + Buffer.from(JSON.stringify(res), 'utf8').toString('base64') + e); process.exit(1);";

const RemoteCheckinResultArraySchema = z.array(FleetAccountCheckinEntrySchema);

type MinimalCheckinAccount = ReturnType<typeof toMinimalAccountPayload>;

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
async function readRemoteCheckinAccounts(
  getPaseoClient: ResolveHost,
  serverId: string,
  scheduled = false,
): Promise<MinimalCheckinAccount[]> {
  const client = getPaseoClient(serverId);
  const [{ config }, snapshot] = await Promise.all([
    client.config.get(),
    client.providers?.snapshot
      ? client.providers.snapshot().catch(() => ({ entries: [] }))
      : Promise.resolve({ entries: [] }),
  ]);
  // Installed hosts own their schedules, including an explicit pause or disabled installation.
  if (scheduled && (config.pluginsEnabled === false || config.plugins?.["provider-accounts"]))
    return [];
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
  const accounts: MinimalCheckinAccount[] = [];

  for (const id of allIds) {
    const cfg = rawProviders[id] ?? {};
    const snapEntry = snapById.get(id);
    const enabled =
      typeof cfg.enabled === "boolean"
        ? cfg.enabled
        : typeof snapEntry?.enabled === "boolean"
          ? snapEntry.enabled
          : true;
    if (!enabled) continue;

    const env = asStringMap(cfg.env);
    const cmd = Array.isArray(cfg.command)
      ? cfg.command.filter((v): v is string => typeof v === "string")
      : undefined;
    const meta = classifyProviderMeta(id, {
      extends: typeof cfg.extends === "string" ? cfg.extends : undefined,
      command: cmd,
      env,
    });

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

    const acpEnv = meta.domesticPreset
      ? resolveAcpEnvironment(meta.domesticPreset, cmd, env)
      : null;
    const isolatedDir = acpEnv?.isolatedDirEnv ? env[acpEnv.isolatedDirEnv] ?? null : null;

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

    const cap = getAccountCheckinCapability({
      id,
      kind: meta.kind,
      antigravityMode: meta.antigravityMode,
      domesticPreset: meta.domesticPreset,
      codebuddyRegion: meta.codebuddyRegion,
      baseUrl,
      hasRelayCheckinConfig,
    });
    if (!cap.supported) continue;

    const label =
      (typeof cfg.label === "string" && cfg.label.trim()) ||
      (typeof snapEntry?.label === "string" && snapEntry.label.trim()) ||
      (meta.domesticPreset ? DOMESTIC_ACP_PRESETS[meta.domesticPreset]?.title : "") ||
      id;

    accounts.push({
      id,
      label,
      kind: meta.kind,
      antigravityMode: meta.antigravityMode ?? null,
      domesticPreset: meta.domesticPreset ?? null,
      codebuddyRegion: meta.codebuddyRegion ?? null,
      baseUrl,
      isolatedDir,
      hasRelayCheckinConfig,
      relayCheckinPath,
      relayCheckinUser,
      proxyUrl,
      proxySource,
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
    const prev = byId.get(next.providerId);
    if (
      prev &&
      prev.dayKey === dayKey &&
      prev.status === "claimed" &&
      prev.dedupKey === next.dedupKey &&
      next.status === "already_checked_in"
    ) {
      byId.set(next.providerId, {
        ...next,
        status: "claimed",
        ...(prev.balanceBefore !== undefined
          ? { balanceBefore: prev.balanceBefore }
          : next.balanceBefore !== undefined
            ? { balanceBefore: next.balanceBefore }
            : {}),
        ...(next.balanceAfter !== undefined
          ? { balanceAfter: next.balanceAfter }
          : prev.balanceAfter !== undefined
            ? { balanceAfter: prev.balanceAfter }
            : {}),
        ...(next.balanceUnit || prev.balanceUnit
          ? { balanceUnit: next.balanceUnit ?? prev.balanceUnit }
          : {}),
        ...(prev.rewardAmount !== undefined
          ? { rewardAmount: prev.rewardAmount }
          : next.rewardAmount !== undefined
            ? { rewardAmount: next.rewardAmount }
            : {}),
        ...(prev.rewardUnit || next.rewardUnit
          ? { rewardUnit: prev.rewardUnit ?? next.rewardUnit }
          : {}),
        ...(next.streakDays !== undefined
          ? { streakDays: next.streakDays }
          : prev.streakDays !== undefined
            ? { streakDays: prev.streakDays }
            : {}),
        ...(prev.sharedWithHostLabel && !next.sharedWithHostLabel
          ? { sharedWithHostLabel: prev.sharedWithHostLabel }
          : {}),
      });
    } else {
      byId.set(next.providerId, next);
    }
  }
  return [...byId.values()];
}

export function buildDedupSeedFromState(
  state: CheckinStateOutput | null,
  pluginHostId: string,
  pluginHostLabel: string,
  excludeServerId?: string,
): Record<string, CheckinDedupSeedEntry> {
  if (!state) return {};
  const seed: Record<string, CheckinDedupSeedEntry> = {};
  const dayKey = state.todayKey;

  const ingest = (rec: AccountCheckinRecord, hostLabel: string) => {
    if (rec.dayKey !== dayKey || !rec.dedupKey) return;
    if (isLegacyUnverifiedQoderAlready(rec)) return;
    if (rec.status !== "claimed" && rec.status !== "already_checked_in") return;
    if (seed[rec.dedupKey]) return;
    seed[rec.dedupKey] = {
      status: rec.status,
      dayKey: rec.dayKey,
      ...(rec.rewardAmount !== undefined ? { rewardAmount: rec.rewardAmount } : {}),
      ...(rec.rewardUnit ? { rewardUnit: rec.rewardUnit } : {}),
      ...(rec.balanceBefore !== undefined ? { balanceBefore: rec.balanceBefore } : {}),
      ...(rec.balanceAfter !== undefined ? { balanceAfter: rec.balanceAfter } : {}),
      ...(rec.balanceUnit ? { balanceUnit: rec.balanceUnit } : {}),
      ...(rec.streakDays !== undefined ? { streakDays: rec.streakDays } : {}),
      ...(rec.message ? { message: rec.message } : {}),
      hostLabel,
    };
  };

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

export async function runRemoteHostCheckinViaPaseoClient(getPaseoClient: ResolveHost, opts: {
  serverId: string;
  hostLabel: string;
  accounts: readonly (ManagedAccount | MinimalCheckinAccount)[];
  providerId?: string;
  mode?: CheckinMode;
  dayKey: string;
  timezone: string;
  completedByDedupKey?: Record<string, CheckinDedupSeedEntry>;
  ensureRuntime?: () => Promise<void>;
}): Promise<FleetAccountCheckinEntry[]> {
  const mode: CheckinMode = opts.mode ?? "claim";
  const targets = opts.providerId
    ? opts.accounts.filter((a) => a.id === opts.providerId)
    : opts.accounts.filter((a) => a.enabled && getAccountCheckinCapability(a).supported);
  if (targets.length === 0) return [];

  let stageError: unknown = null;
  if (opts.ensureRuntime) {
    try {
      await opts.ensureRuntime();
    } catch (err) {
      // Do not abort before checking if the target already has plugin/runtime remote-checkin.mjs.
      stageError = err;
    }
  }

  const client = getPaseoClient(opts.serverId);
  const payload = {
    mode,
    dayKey: opts.dayKey,
    timezone: opts.timezone,
    hostLabel: opts.hostLabel,
    ...(opts.providerId ? { providerId: opts.providerId } : {}),
    accounts: targets.map((a) =>
      "authState" in a ? toMinimalAccountPayload(a) : a,
    ),
    ...(mode === "claim" && opts.completedByDedupKey && Object.keys(opts.completedByDedupKey).length > 0
      ? { completedByDedupKey: opts.completedByDedupKey }
      : {}),
  };

  const runViaOneShot = async () => {
    const { config } = await client.config.get();
    const isWindows = await detectRemoteIsWindows(
      client,
      config as Parameters<typeof detectRemoteIsWindows>[1],
    );
    const nonce = randomNonce();
    const beginMarker = `PASEO_CK_B_${nonce}:`;
    const endMarker = `:PASEO_CK_E_${nonce}`;
    return runRemoteOneShotProviderJson<unknown>(client, {
      idPrefix: "paseo-checkin",
      script: REMOTE_CHECKIN_ONESHOT_SCRIPT,
      env: {
        PASEO_CK_B: beginMarker,
        PASEO_CK_E: endMarker,
        PASEO_CK_DATA: utf8ToBase64(JSON.stringify(payload)),
      },
      beginMarker,
      endMarker,
      isWindows,
    });
  };

  const canOneShot =
    typeof client.config?.patch === "function" && typeof client.providers?.refresh === "function";
  const workspaceId = await pickRemoteWorkspaceId(client);
  let rawResult: unknown;

  try {
    if (workspaceId && typeof client.terminals?.create === "function") {
      try {
        rawResult = await runRemoteNodeJson<unknown>(client, {
          name: "provider-accounts-checkin",
          script: REMOTE_CHECKIN_TERMINAL_SCRIPT,
          payload,
          timeoutMs: opts.providerId ? 35_000 : 65_000,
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

  return RemoteCheckinResultArraySchema.parse(rawResult);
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
    const accounts = (await readRemoteCheckinAccounts(getPaseoClient, host.serverId, true)).filter(
      (account) => !shouldSkipCheckin(byId.get(account.id), dayKey, now.getTime(), true),
    );
    if (!accounts.length) return null;
    const results = await runRemoteHostCheckinViaPaseoClient(getPaseoClient, {
      serverId: host.serverId,
      hostLabel: host.label,
      accounts,
      mode: "claim",
      dayKey,
      timezone: state.timezone,
      ensureRuntime,
      completedByDedupKey: buildDedupSeedFromState(state, pluginHost.id, pluginHost.label),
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

export async function runFleetCheckin(getPaseoClient: ResolveHost, opts: {
  hosts: readonly FleetHostEntryLike[];
  pluginHostId: string;
  pluginHostLabel: string;
  activeHostId: string;
  activeHostAccounts: readonly ManagedAccount[];
  currentState: CheckinStateOutput | null;
  mode: CheckinMode;
  runLocalCheckin: (input: {
    force?: boolean;
    mode?: CheckinMode;
  }) => Promise<{ results: AccountCheckinRecord[]; state: CheckinStateOutput }>;
  listLocalAccounts: () => Promise<{ accounts: ManagedAccount[] }>;
  ensureRuntime: (serverId: string) => Promise<void>;
  retryDelayMs?: number;
}): Promise<{
  checkedAt: string;
  hosts: FleetHostCheckinSnapshot[];
  allResults: FleetAccountCheckinEntry[];
  latestLocalState: CheckinStateOutput | null;
}> {
  const checkedAt = new Date().toISOString();
  const timezone = opts.currentState?.timezone || DEFAULT_CHECKIN_TIMEZONE;
  let dayKey = opts.currentState?.todayKey || formatLocalDayKey(new Date(checkedAt), timezone);
  let latestLocalState = opts.currentState;
  const dedupSeed: Record<string, CheckinDedupSeedEntry> = {};
  const hostSnapshots: FleetHostCheckinSnapshot[] = [];
  const allResults: FleetAccountCheckinEntry[] = [];

  const registerCompleted = (rec: AccountCheckinRecord, hostLabel: string) => {
    if (opts.mode !== "claim") return;
    if (rec.dayKey !== dayKey || !rec.dedupKey) return;
    if (isLegacyUnverifiedQoderAlready(rec)) return;
    if (rec.status !== "claimed" && rec.status !== "already_checked_in") return;
    if (dedupSeed[rec.dedupKey]) return;
    dedupSeed[rec.dedupKey] = {
      status: rec.status,
      dayKey: rec.dayKey,
      ...(rec.rewardAmount !== undefined ? { rewardAmount: rec.rewardAmount } : {}),
      ...(rec.rewardUnit ? { rewardUnit: rec.rewardUnit } : {}),
      ...(rec.balanceBefore !== undefined ? { balanceBefore: rec.balanceBefore } : {}),
      ...(rec.balanceAfter !== undefined ? { balanceAfter: rec.balanceAfter } : {}),
      ...(rec.balanceUnit ? { balanceUnit: rec.balanceUnit } : {}),
      ...(rec.streakDays !== undefined ? { streakDays: rec.streakDays } : {}),
      ...(rec.message ? { message: rec.message } : {}),
      hostLabel,
    };
  };

  // Run plugin host first so local credentials seed cross-host dedup cleanly.
  const orderedHosts = [
    ...opts.hosts.filter((h) => h.serverId === opts.pluginHostId),
    ...opts.hosts.filter((h) => h.serverId !== opts.pluginHostId),
  ];

  for (const hostItem of orderedHosts) {
    const existingSnap = opts.currentState?.fleetHosts?.[hostItem.serverId];
    const existingRecords =
      existingSnap && existingSnap.dayKey === dayKey ? existingSnap.records : [];

    if (hostItem.status !== "online") {
      hostSnapshots.push({
        serverId: hostItem.serverId,
        hostLabel: hostItem.label,
        status: "offline",
        checkedAt,
        dayKey,
        records: existingRecords,
      });
      continue;
    }

    if (hostItem.serverId === opts.pluginHostId) {
      try {
        const [localRes, localList] = await Promise.all([
          opts.runLocalCheckin({ force: opts.mode === "inspect", mode: opts.mode }),
          opts.activeHostId === opts.pluginHostId
            ? Promise.resolve({ accounts: [...opts.activeHostAccounts] })
            : opts.listLocalAccounts().catch(() => ({ accounts: [] as ManagedAccount[] })),
        ]);
        latestLocalState = localRes.state;
        dayKey = localRes.state.todayKey;

        const labelById = new Map(localList.accounts.map((a) => [a.id, a.label]));
        const localEntries: FleetAccountCheckinEntry[] = [];
        for (const rec of Object.values(localRes.state.records)) {
          if (rec.dayKey !== dayKey) continue;
          const entry: FleetAccountCheckinEntry = {
            ...rec,
            ...(labelById.get(rec.providerId) ? { label: labelById.get(rec.providerId) } : {}),
          };
          localEntries.push(entry);
          registerCompleted(rec, hostItem.label);
        }
        const ranIds = new Set(localRes.results.map((r) => r.providerId));
        for (const rec of localRes.results) {
          allResults.push({
            ...rec,
            ...(labelById.get(rec.providerId) ? { label: labelById.get(rec.providerId) } : {}),
          });
        }
        if (opts.mode === "claim") {
          for (const entry of localEntries) {
            if (
              !ranIds.has(entry.providerId) &&
              (entry.status === "claimed" || entry.status === "already_checked_in")
            ) {
              allResults.push({ ...entry, status: "already_checked_in" });
            }
          }
        }
        hostSnapshots.push({
          serverId: hostItem.serverId,
          hostLabel: hostItem.label,
          status: "ok",
          checkedAt,
          dayKey,
          records: localEntries,
        });
      } catch (err) {
        hostSnapshots.push({
          serverId: hostItem.serverId,
          hostLabel: hostItem.label,
          status: "error",
          checkedAt,
          dayKey,
          error: err instanceof Error ? err.message.slice(0, 200) : String(err),
          records: existingRecords,
        });
      }
      continue;
    }

    const runOneRemoteHost = async () => {
      const remoteAccounts =
        hostItem.serverId === opts.activeHostId
          ? opts.activeHostAccounts
          : await readRemoteCheckinAccounts(getPaseoClient, hostItem.serverId);
      return runRemoteHostCheckinViaPaseoClient(getPaseoClient, {
        serverId: hostItem.serverId,
        hostLabel: hostItem.label,
        accounts: remoteAccounts,
        mode: opts.mode,
        dayKey,
        timezone,
        completedByDedupKey: dedupSeed,
        ensureRuntime: () => opts.ensureRuntime(hostItem.serverId),
      });
    };

    try {
      let runResults: FleetAccountCheckinEntry[];
      try {
        runResults = await runOneRemoteHost();
      } catch (firstErr) {
        if (!isTransientHostError(firstErr)) throw firstErr;
        const backoff = opts.retryDelayMs ?? 1_500;
        if (backoff > 0) await delay(backoff);
        runResults = await runOneRemoteHost();
      }
      const merged = mergeHostCheckinRecords(existingRecords, runResults, dayKey, opts.mode);
      for (const rec of merged) {
        registerCompleted(rec, hostItem.label);
      }
      allResults.push(...runResults);
      hostSnapshots.push({
        serverId: hostItem.serverId,
        hostLabel: hostItem.label,
        status: "ok",
        checkedAt,
        dayKey,
        records: merged,
      });
    } catch (err) {
      if (isDisconnectedHostError(err)) {
        hostSnapshots.push({
          serverId: hostItem.serverId,
          hostLabel: hostItem.label,
          status: "offline",
          checkedAt,
          dayKey,
          records: existingRecords,
        });
      } else {
        hostSnapshots.push({
          serverId: hostItem.serverId,
          hostLabel: hostItem.label,
          status: "error",
          checkedAt,
          dayKey,
          error: err instanceof Error ? err.message.slice(0, 200) : String(err),
          records: existingRecords,
        });
      }
    }
  }

  return { checkedAt, hosts: hostSnapshots, allResults, latestLocalState };
}
