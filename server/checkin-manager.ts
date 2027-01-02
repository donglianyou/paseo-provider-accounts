import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  hasNativeCheckinLogin,
  nativeLoginPaused,
  canUseCheckinReceipt,
  withCheckinLock,
} from "./remote-checkin.mjs";
import {
  miniMaxConfirmation,
  prioritizeManualDesktop,
  runScheduledRemoteCheckin,
  runFleetCheckin,
  buildDedupSeedFromState,
  checkinAccounts,
  readRemoteCheckinAccounts,
  runRemoteHostCheckinViaPaseoClient,
  windowsLoginCandidates,
} from "../shared/remote-checkin";
import { stageRuntimeBundle } from "../shared/remote-exec";
import { buildRuntimeBundle } from "./runtime-bundle";
import {
  isTraeBusy,
  mergeCheckinRecord,
  hasPendingSubmission,
  preferConfirmation,
  isUnverifiedCheckin,
  shouldSkipCheckin,
} from "../shared/checkin-schedule";
import { readFile } from "node:fs/promises";
import { readProvidersFromDisk, writeFileAtomic } from "./account-storage";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  CHECKIN_TIME_REGEX,
  DEFAULT_CHECKIN_TIME,
  DEFAULT_CHECKIN_TIMEZONE,
  AccountCheckinRecordSchema,
  FleetHostCheckinSnapshotSchema,
  getAccountCheckinCapability,
  type AccountCheckinRecord,
  type CheckinMode,
  type CheckinStateOutput,
  type FleetHostCheckinSnapshot,
  type FleetRunRequest,
  type FleetRunReply,
  type FleetJobInput,
  type FleetJobResult,
  type ListAccountsOutput,
} from "../shared/contracts";
import { listAccounts, type RawProviderConfig } from "./accounts";
import {
  executeAccountCheckin,
  type CheckinExecutionContext,
  type CheckinProviderDeps,
} from "./checkin-providers";
import { z } from "zod";
import { accountTimer } from "./operations";

type PaseoApi = PluginHandlerContext["paseo"];

const CLIENT_LEASE_MS = 45_000;
const LEGACY_LEASE_MS = 10 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = accountTimer("checkinMinutes") * 60_000;
const DEFAULT_STARTUP_DELAY_MS = accountTimer("startupMs");
const DEFAULT_STAGGER_MAX_MS = accountTimer("staggerMs");

const PersistedCheckinStateSchema = z.object({
  version: z.literal(1).default(1),
  enabled: z.boolean().default(true),
  scheduleTime: z.string().regex(CHECKIN_TIME_REGEX).default(DEFAULT_CHECKIN_TIME),
  timezone: z.string().min(1).default(DEFAULT_CHECKIN_TIMEZONE),
  disabledAccountIds: z.array(z.string()).default([]),
  lastSweepAt: z.string().datetime().nullable().default(null),
  records: z.record(z.string(), AccountCheckinRecordSchema).default({}),
  fleetLastRunAt: z.string().datetime().nullable().default(null),
  fleetHosts: z.record(z.string(), FleetHostCheckinSnapshotSchema).default({}),
});
type PersistedCheckinState = z.infer<typeof PersistedCheckinStateSchema>;

export interface CheckinManagerDeps {
  paseoHome?: () => string;
  now?: () => Date;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  requestContext?: (home: string) => Promise<void>;
  listAccounts?: (paseo: PaseoApi) => Promise<ListAccountsOutput>;
  executeCheckin?: (ctx: CheckinExecutionContext) => Promise<AccountCheckinRecord>;
  providerDeps?: CheckinProviderDeps;
  pollIntervalMs?: number;
  startupDelayMs?: number;
  staggerMaxMs?: number;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}

export interface UpdateCheckinSettingsInput {
  enabled?: boolean;
  scheduleTime?: string;
  timezone?: string;
  accountId?: string;
  accountEnabled?: boolean;
}

export interface RunCheckinInput {
  provider?: string;
  skipDesktop?: boolean;
  force?: boolean;
  mode?: CheckinMode;
}

export interface SaveFleetCheckinInput {
  checkedAt?: string;
  hosts: FleetHostCheckinSnapshot[];
}

function resolvePaseoHome(deps?: CheckinManagerDeps): string {
  if (deps?.paseoHome) return deps.paseoHome();
  return process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function safeTimeZone(tz: string | undefined): string {
  const trimmed = (tz ?? "").trim();
  if (trimmed && isValidTimeZone(trimmed)) return trimmed;
  return DEFAULT_CHECKIN_TIMEZONE;
}

interface WallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function getWallParts(date: Date, timezone: string): WallParts {
  const tz = safeTimeZone(timezone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const rawHour = pick("hour");
  return {
    year: pick("year"),
    month: pick("month"),
    day: pick("day"),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: pick("minute"),
    second: pick("second"),
  };
}

export function formatDayKey(date: Date, timezone: string): string {
  const p = getWallParts(date, timezone);
  return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

export function getMinutesInTimezone(date: Date, timezone: string): number {
  const p = getWallParts(date, timezone);
  return p.hour * 60 + p.minute;
}

function parseScheduleMinutes(scheduleTime: string): { hour: number; minute: number; total: number } {
  const [hStr, mStr] = scheduleTime.split(":");
  const hour = Number(hStr);
  const minute = Number(mStr);
  return { hour, minute, total: hour * 60 + minute };
}

function wallClockToUtcDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): Date {
  const tz = safeTimeZone(timezone);
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetAsUtc;
  for (let i = 0; i < 3; i++) {
    const actual = getWallParts(new Date(guess), tz);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
      0,
    );
    const diff = targetAsUtc - actualAsUtc;
    guess += diff;
    if (Math.abs(diff) < 1000) break;
  }
  return new Date(guess);
}

export function computeNextRunAt(
  now: Date,
  enabled: boolean,
  scheduleTime: string,
  timezone: string,
  alreadySweptToday: boolean,
): string | null {
  if (!enabled || !CHECKIN_TIME_REGEX.test(scheduleTime)) return null;
  const tz = safeTimeZone(timezone);
  const wall = getWallParts(now, tz);
  const { hour, minute, total } = parseScheduleMinutes(scheduleTime);
  const nowMinutes = wall.hour * 60 + wall.minute;
  const runToday = !alreadySweptToday && nowMinutes < total;

  if (runToday) {
    return wallClockToUtcDate(wall.year, wall.month, wall.day, hour, minute, tz).toISOString();
  }
  // Advance one calendar day safely via UTC noon math.
  const nextCal = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + 1, 12, 0, 0));
  return wallClockToUtcDate(
    nextCal.getUTCFullYear(),
    nextCal.getUTCMonth() + 1,
    nextCal.getUTCDate(),
    hour,
    minute,
    tz,
  ).toISOString();
}

function defaultState(): PersistedCheckinState {
  return {
    version: 1,
    enabled: true,
    scheduleTime: DEFAULT_CHECKIN_TIME,
    timezone: DEFAULT_CHECKIN_TIMEZONE,
    disabledAccountIds: [],
    lastSweepAt: null,
    records: {},
    fleetLastRunAt: null,
    fleetHosts: {},
  };
}

function createDiskFallbackPaseo(paseoHome: string): PaseoApi {
  return {
    config: {
      get: async () => {
        try {
          return { config: { providers: await readProvidersFromDisk(paseoHome) } };
        } catch {
          return { config: { providers: {} } };
        }
      },
      patch: async () => ({ config: {} }),
    },
    providers: {
      snapshot: async () => ({ entries: [] }),
      refresh: async () => {},
    },
  } as unknown as PaseoApi;
}

async function readInstallation(home: string) {
  const raw = await readFile(path.join(home, "config.json"), "utf8").catch((err) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  const config = raw && JSON.parse(raw);
  const installation = config?.plugins?.["provider-accounts"];
  if (config?.pluginsEnabled === false || installation?.enabled === false) return;
  return installation;
}

export async function loadLocalPaseo(home: string) {
  const installation = await readInstallation(home);
  if (!installation?.path) return;
  // The daemon evaluates the plugin in memory. Resolve the Node SDK from
  // the installed directory, as with the Codex connection coordinator.
  const file = path.join(installation.path, "server", "local-paseo.mjs");
  return import(pathToFileURL(file).href);
}

export async function requestCheckinContext(home: string): Promise<void> {
  const runtime = await loadLocalPaseo(home);
  await runtime?.requestCheckinContext(home);
}

async function readReplicaSource(home: string): Promise<string | undefined> {
  const owner = (await readInstallation(home))?.distribution;
  if (owner?.kind !== "replica") return undefined;
  return z.string().min(1).parse(owner.sourceServerId);
}

function localCheckinAccounts(
  listed: ListAccountsOutput,
  providers: Record<string, RawProviderConfig>,
  deps: CheckinProviderDeps | undefined,
  disabled: readonly string[],
): CheckinExecutionContext["account"][] {
  // Quick listings may time out before the provider snapshot arrives. A built-in
  // login can have only an environment or an enabled flag in config.json.
  const accounts = listed.accounts.filter((account) => providers[account.id]?.enabled !== false);
  const seen = new Set(accounts.map((account) => account.id));
  const missing = checkinAccounts(providers, null).filter((account) => !seen.has(account.id));
  const candidates =
    (deps?.platform ?? listed.platform) === "win32"
      ? windowsLoginCandidates(providers, listed.accounts)
      : [];
  return [
    ...accounts,
    ...missing,
    ...candidates.filter((account) => !nativeLoginPaused(account, disabled)),
  ];
}

export class CheckinManager {
  private readonly deps: CheckinManagerDeps;
  private paseo: PaseoApi | null = null;
  private loaded = false;
  private state: PersistedCheckinState = defaultState();
  private loadPromise: Promise<void> | null = null;
  private saveChain: Promise<void> = Promise.resolve();
  private readonly activeSweeps = new Map<CheckinMode | "manualFleet", Promise<AccountCheckinRecord[]>>();
  private sweepQueue: Promise<void> = Promise.resolve();
  private deferredTick = false;
  private waitingClick?: { requestId: string; expiresAt: number };
  private clientRun?: {
    id: string;
    requestId?: string;
    background: boolean;
    expiresAt: number;
    jobs: Map<string, Promise<FleetJobResult>>;
  };
  // An RPC caller may disconnect before the daemon finishes a remote claim.
  private readonly pendingJobs = new Set<Promise<FleetJobResult>>();
  private remoteSweep?: Promise<void>;
  private readonly remoteReservations = new Map<string, number>();
  private started = false;
  private disposed = false;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: CheckinManagerDeps = {}) {
    this.deps = deps;
  }

  private getStateFilePath(): string {
    return path.join(resolvePaseoHome(this.deps), "plugin-data", "provider-accounts", "checkin-state.json");
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const raw = await readFile(this.getStateFilePath(), "utf8");
          const parsed = PersistedCheckinStateSchema.safeParse(JSON.parse(raw));
          if (parsed.success) {
            this.state = {
              ...parsed.data,
              timezone: safeTimeZone(parsed.data.timezone),
            };
          }
        } catch {
          // Use defaults when no state file exists yet or file is unreadable.
        } finally {
          this.loaded = true;
        }
      })();
    }
    await this.loadPromise;
  }

  private persist(): Promise<void> {
    const snapshot = `${JSON.stringify(this.state, null, 2)}\n`;
    const filePath = this.getStateFilePath();
    this.saveChain = this.saveChain
      .catch(() => undefined)
      .then(() => writeFileAtomic(filePath, snapshot));
    return this.saveChain;
  }

  private buildStateOutput(): CheckinStateOutput {
    const now = this.now();
    const tz = safeTimeZone(this.state.timezone);
    const todayKey = formatDayKey(now, tz);
    const lastSweepDay = this.state.lastSweepAt ? formatDayKey(new Date(this.state.lastSweepAt), tz) : null;
    const alreadySweptToday = lastSweepDay === todayKey;
    return {
      enabled: this.state.enabled,
      scheduleTime: this.state.scheduleTime,
      timezone: tz,
      todayKey,
      lastSweepAt: this.state.lastSweepAt,
      nextRunAt: computeNextRunAt(now, this.state.enabled, this.state.scheduleTime, tz, alreadySweptToday),
      disabledAccountIds: [...this.state.disabledAccountIds],
      records: { ...this.state.records },
      fleetLastRunAt: this.state.fleetLastRunAt,
      fleetHosts: { ...this.state.fleetHosts },
    };
  }

  attachPaseo(paseo: PaseoApi): void {
    if (this.disposed) return;
    this.paseo = paseo;
    if (!this.started) {
      this.start(paseo);
    }
  }

  start(paseo?: PaseoApi): void {
    if (this.disposed) return;
    if (paseo) this.paseo = paseo;
    if (this.started) return;
    this.started = true;

    const setTimeoutImpl = this.deps.setTimeoutFn ?? setTimeout;
    const setIntervalImpl = this.deps.setIntervalFn ?? setInterval;
    const startupDelay = this.deps.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
    const pollInterval = this.deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

    const onTick = () => {
      if (this.disposed) return;
      void this.runScheduledTick().catch(() => undefined);
    };

    this.startupTimer = setTimeoutImpl(() => {
      this.startupTimer = null;
      onTick();
    }, startupDelay);
    this.startupTimer?.unref?.();

    this.pollTimer = setIntervalImpl(onTick, pollInterval);
    this.pollTimer?.unref?.();
  }

  private async readRemoteReceipts(): Promise<void> {
    const file = path.join(path.dirname(this.getStateFilePath()), "checkin-remote.json");
    const raw = await readFile(file, "utf8").catch(() => null);
    if (!raw) return;
    const records = z.record(z.string(), AccountCheckinRecordSchema).parse(JSON.parse(raw));
    for (const [id, record] of Object.entries(records)) {
      const previous = this.state.records[id];
      if (!previous || record.checkedAt > previous.checkedAt) {
        this.state.records[id] = mergeCheckinRecord(previous, record, record.dayKey);
      }
    }
  }

  async getState(): Promise<CheckinStateOutput> {
    await this.ensureLoaded();
    await this.readRemoteReceipts();
    return this.buildStateOutput();
  }

  async updateSettings(input: UpdateCheckinSettingsInput): Promise<CheckinStateOutput> {
    await this.ensureLoaded();
    if (input.enabled !== undefined) {
      this.state.enabled = input.enabled;
    }
    if (input.scheduleTime !== undefined) {
      if (!CHECKIN_TIME_REGEX.test(input.scheduleTime)) {
        throw new Error("Schedule time must use 24-hour HH:mm format.");
      }
      this.state.scheduleTime = input.scheduleTime;
    }
    if (input.timezone !== undefined) {
      const tz = input.timezone.trim();
      if (!tz || !isValidTimeZone(tz)) {
        throw new Error(`Invalid IANA timezone: ${input.timezone}`);
      }
      this.state.timezone = tz;
    }
    if (input.accountId !== undefined && input.accountEnabled !== undefined) {
      const disabled = new Set(this.state.disabledAccountIds);
      if (input.accountEnabled) {
        disabled.delete(input.accountId);
      } else {
        disabled.add(input.accountId);
      }
      this.state.disabledAccountIds = [...disabled].sort();
    }
    await this.persist();
    return this.buildStateOutput();
  }

  private currentRun() {
    const run = this.clientRun;
    return run && run.expiresAt > this.now().getTime() ? run : undefined;
  }

  private waitingRequest() {
    const click = this.waitingClick;
    return click && click.expiresAt > this.now().getTime() ? click.requestId : undefined;
  }

  beginFleetRun(): string | null {
    const result = this.requestFleetRun({});
    return typeof result === "string" ? result : null;
  }

  // Keep one place for a manual click. A background sweep finishes the current
  // host and publishes its receipts before handing the fleet to that click.
  requestFleetRun({ requestId, background = false }: FleetRunRequest): FleetRunReply {
    if (this.disposed) return null;
    const run = this.currentRun();
    if (requestId && run?.requestId === requestId) return run.id;
    const waiting = this.waitingRequest();
    if ((waiting && waiting !== requestId) || (run && !run.background)) return null;
    const now = this.now().getTime();
    if (run || this.remoteSweep || this.activeSweeps.size || this.pendingJobs.size) {
      if (background || !requestId) return null;
      this.waitingClick = { requestId, expiresAt: now + 15_000 };
      return { waiting: true };
    }
    this.waitingClick = undefined;
    this.clientRun = {
      id: randomUUID(),
      requestId,
      background,
      jobs: new Map(),
      // Clients predating heartbeats still need their original timeout.
      expiresAt: now + (requestId ? CLIENT_LEASE_MS : LEGACY_LEASE_MS),
    };
    return this.clientRun.id;
  }

  renewFleetRun(id: string): boolean {
    const run = this.currentRun();
    if (!run || run.id !== id || this.disposed) return false;
    run.expiresAt = this.now().getTime() + (run.requestId ? CLIENT_LEASE_MS : LEGACY_LEASE_MS);
    return true;
  }

  endFleetRun(id: string): void {
    if (this.clientRun?.id !== id) return;
    this.clientRun = undefined;
    if (this.deferredTick && this.started && !this.waitingRequest()) {
      this.deferredTick = false;
      void this.runScheduledTick().catch(() => undefined);
    }
  }

  async connectedHosts(paseo: PaseoApi) {
    if (!paseo.hosts?.list) return [];
    const directory = await paseo.hosts.list();
    return directory.hosts.flatMap((host) => {
      const serverId = host.serverId;
      if (!serverId || !host.enabled || serverId === directory.self.serverId) return [];
      const status = host.status === "online" ? ("online" as const) : ("offline" as const);
      return [{ serverId, label: host.label || serverId, status }];
    });
  }

  // An RPC can expire before a desktop starts or a long list of accounts finishes.
  // Keep the work on the daemon and return the same result to repeat polls.
  async pollFleetJob(paseo: PaseoApi, input: FleetJobInput): Promise<FleetJobResult | null> {
    const run = this.clientRun;
    if (!run || !this.renewFleetRun(input.runId)) throw Error("Check-in run expired.");
    const key = JSON.stringify([input.serverId, input.mode, input.provider, input.skipDesktop]);
    let job = run.jobs.get(key);
    if (!job) {
      const pending = this.executeFleetJob(paseo, input);
      this.pendingJobs.add(pending);
      job = pending.finally(() => {
        this.pendingJobs.delete(pending);
      });
      run.jobs.set(key, job);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        job,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 2000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async executeFleetJob(paseo: PaseoApi, input: FleetJobInput): Promise<FleetJobResult> {
    const { serverId, provider, mode, skipDesktop } = input;
    if (!serverId) {
      const { results } = await this.runCheckin(paseo, {
        provider,
        mode,
        skipDesktop,
        force: true,
      });
      return { results };
    }
    const directory = await paseo.hosts.list();
    const target = directory.hosts.find((h) => h.serverId === serverId);
    if (!target?.enabled || target.status !== "online" || serverId === directory.self.serverId)
      throw Error("Connected host unavailable.");
    const state = await this.getState();
    const client = await paseo.hosts.client(serverId);
    const resolve = () => client;
    const ensureRuntime = async () =>
      stageRuntimeBundle(resolve, serverId, await buildRuntimeBundle(paseo), {
        forceWhenPluginEnabled: true,
      });
    const label = target.label || serverId;
    const { serverId: pluginHostId, label: pluginHostLabel } = directory.self;
    try {
      if (provider) {
        const results = await runRemoteHostCheckinViaPaseoClient(resolve, {
          serverId,
          hostLabel: label,
          providerId: provider,
          mode,
          ensureRuntime,
          accounts: await readRemoteCheckinAccounts(resolve, serverId),
          dayKey: state.todayKey,
          timezone: state.timezone,
          completedByDedupKey: buildDedupSeedFromState(state, pluginHostId, pluginHostLabel),
        });
        return { results };
      }
      const fleet = await runFleetCheckin(resolve, {
        hosts: [{ serverId, label, status: "online" }],
        pluginHostId,
        pluginHostLabel,
        mode,
        currentState: state,
        activeHostId: pluginHostId,
        activeHostAccounts: [],
        ensureRuntime,
        listLocalAccounts: () => listAccounts(paseo, { quick: true }),
        runLocalCheckin: (options) => this.runCheckin(paseo, options),
      });
      await this.saveFleetSnapshot(fleet);
      return { results: fleet.allResults, snapshot: fleet.hosts[0] };
    } finally {
      await client.dispose();
    }
  }

  async reserveRemoteCheckin(serverId: string, runId?: string): Promise<CheckinStateOutput | null> {
    await this.ensureLoaded();
    if (!this.state.enabled || this.disposed || this.waitingRequest()) return null;
    if (runId && this.currentRun()?.id !== runId) return null;
    const now = this.now();
    const tz = safeTimeZone(this.state.timezone);
    if (getMinutesInTimezone(now, tz) < parseScheduleMinutes(this.state.scheduleTime).total)
      return null;
    if ((this.remoteReservations.get(serverId) ?? 0) > now.getTime()) return null;
    this.remoteReservations.set(serverId, now.getTime() + (this.deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS));
    const replicaOf = await readReplicaSource(resolvePaseoHome(this.deps));
    return { ...this.buildStateOutput(), replicaOf };
  }

  private deferToClient(): boolean {
    if (!this.currentRun() && !this.waitingRequest() && !this.pendingJobs.size) return false;
    this.deferredTick = true;
    return true;
  }

  async runScheduledTick(): Promise<AccountCheckinRecord[]> {
    if (this.disposed) return [];
    await this.ensureLoaded();
    if (!this.state.enabled) return [];

    const now = this.now();
    const tz = safeTimeZone(this.state.timezone);
    const { total: scheduleMinutes } = parseScheduleMinutes(this.state.scheduleTime);
    if (getMinutesInTimezone(now, tz) < scheduleMinutes) {
      return [];
    }

    const home = resolvePaseoHome(this.deps);
    // Give the source two polling intervals to send the shared result. Offline
    // replicas still catch up locally, including after waking late in the day.
    const minutes = getMinutesInTimezone(now, tz);
    if (minutes < Math.min(scheduleMinutes + 10, 1439)) {
      if (await readReplicaSource(home)) {
        await this.readRemoteReceipts();
        return [];
      }
    }
    if (this.deferToClient()) return [];
    this.deferredTick = false;
    if (!this.paseo && this.started) {
      // A missing local SDK connection must not block this host's own accounts.
      await (this.deps.requestContext ?? requestCheckinContext)(home).catch(() => undefined);
      if (this.disposed || this.deferToClient()) return [];
    }
    const paseo = this.paseo ?? createDiskFallbackPaseo(home);
    // Prefer local results for deduplication, but a broken local provider list must not block other hosts.
    try {
      return await this.executeSweep(paseo, { force: false, scheduled: true, mode: "claim" });
    } finally {
      if (this.paseo?.hosts?.list && !this.disposed && !this.deferToClient()) {
        this.remoteSweep ??= this.checkConnectedHosts(this.paseo).finally(() => {
          this.remoteSweep = undefined;
        });
        await this.remoteSweep;
      }
    }
  }

  private async checkConnectedHosts(paseo: PaseoApi): Promise<void> {
    const directory = await paseo.hosts.list().catch(() => null);
    if (!directory) return;
    for (const host of directory.hosts) {
      if (this.deferToClient()) return;
      const id = host.serverId;
      if (!id || !host.enabled || host.status !== "online" || id === directory.self.serverId)
        continue;
      const state = await this.reserveRemoteCheckin(id);
      if (!state) continue;
      try {
        const client = await paseo.hosts.client(id);
        try {
          const snapshot = await runScheduledRemoteCheckin(
            () => client,
            { serverId: id, label: host.label || id, status: host.status },
            { id: directory.self.serverId, label: directory.self.label },
            state,
            async () =>
              stageRuntimeBundle(() => client, id, await buildRuntimeBundle(paseo), {
                forceWhenPluginEnabled: true,
              }),
          );
          if (!snapshot) continue;
          await this.saveFleetSnapshot({ hosts: [snapshot], checkedAt: snapshot.checkedAt });
          if (snapshot.status !== "ok") this.remoteReservations.delete(id);
        } finally {
          await client.dispose();
        }
      } catch {
        // Allow an app with a separate connection to pick up this host.
        this.remoteReservations.delete(id);
      }
    }
  }

  async runCheckin(
    paseo: PaseoApi,
    input: RunCheckinInput = {},
  ): Promise<{ results: AccountCheckinRecord[]; state: CheckinStateOutput }> {
    this.attachPaseo(paseo);
    await this.ensureLoaded();
    const results = await this.executeSweep(paseo, {
      provider: input.provider,
      force: Boolean(input.force),
      skipDesktop: input.skipDesktop,
      scheduled: false,
      mode: input.mode ?? "claim",
    });
    return {
      results,
      state: this.buildStateOutput(),
    };
  }

  async saveFleetSnapshot(input: SaveFleetCheckinInput): Promise<CheckinStateOutput> {
    await this.ensureLoaded();
    for (const hostSnap of input.hosts) {
      const previous = this.state.fleetHosts[hostSnap.serverId];
      if (previous && previous.dayKey > hostSnap.dayKey) continue;
      if (previous?.dayKey !== hostSnap.dayKey) {
        this.state.fleetHosts[hostSnap.serverId] = hostSnap;
        continue;
      }
      const latest = new Map(previous.records.map((record) => [record.providerId, record]));
      for (const record of hostSnap.records) {
        const old = latest.get(record.providerId);
        if (!old || old.checkedAt <= record.checkedAt) {
          latest.set(record.providerId, mergeCheckinRecord(old, record, hostSnap.dayKey));
        }
      }
      this.state.fleetHosts[hostSnap.serverId] = {
        ...(previous.checkedAt > hostSnap.checkedAt ? previous : hostSnap),
        records: [...latest.values()],
      };
    }
    this.state.fleetLastRunAt = input.checkedAt ?? this.now().toISOString();
    await this.persist();
    return this.buildStateOutput();
  }

  private async executeSweep(
    paseo: PaseoApi,
    opts: { provider?: string; force: boolean; scheduled: boolean; mode: CheckinMode; skipDesktop?: boolean },
  ): Promise<AccountCheckinRecord[]> {
    const inspectOnly = opts.mode === "inspect";
    // A scheduled sweep may be in flight, but it cannot provision an IDE.
    const manualClaim = !opts.scheduled && opts.force && !inspectOnly;
    const manualFleet = manualClaim && !opts.provider;
    const sweepKey = manualFleet ? "manualFleet" : opts.mode;
    if (!opts.provider) {
      const existingSweep = this.activeSweeps.get(sweepKey);
      if (existingSweep) return existingSweep;
    }

    const runner = async (): Promise<AccountCheckinRecord[]> => {
      await this.readRemoteReceipts();
      // Provider status and credentials are checked below. Avoid unrelated quota
      // requests and config repairs while other processes wait on the lock.
      const execFn = this.deps.executeCheckin ?? executeAccountCheckin;
      const [listed, cfgResp] = await Promise.all([
        this.deps.listAccounts?.(paseo) ?? listAccounts(paseo, { quick: true }),
        paseo.config.get(),
      ]);
      const rawProviders = (cfgResp.config.providers ?? {}) as Record<string, RawProviderConfig>;

      const tz = safeTimeZone(this.state.timezone);
      const now = this.now();
      const nowMs = now.getTime();
      const todayKey = formatDayKey(now, tz);
      const disabledSet = new Set(this.state.disabledAccountIds);

      const completedByDedupKey = new Map<string, AccountCheckinRecord>();
      {
        const records = [
          ...Object.values(this.state.records),
          ...Object.values(this.state.fleetHosts).flatMap((host) => host.records),
        ];
        for (const rec of records) {
          if (rec.dayKey !== todayKey || !rec.dedupKey) continue;
          if (hasPendingSubmission(rec)) {
            if (preferConfirmation(completedByDedupKey.get(rec.dedupKey), rec)) {
              completedByDedupKey.set(rec.dedupKey, {
                ...rec,
                status: "error",
                ...miniMaxConfirmation(rec),
                awaitingConfirmation: true,
              });
            }
            continue;
          }
          if (!canUseCheckinReceipt(rec, opts.mode) || isUnverifiedCheckin(rec)) continue;
          if (
            opts.scheduled &&
            rec.providerKind === "trae-cn" &&
            isTraeBusy(rec.message) &&
            shouldSkipCheckin(rec, todayKey, nowMs, true) &&
            !completedByDedupKey.has(rec.dedupKey)
          ) {
            completedByDedupKey.set(rec.dedupKey, rec);
          }
          if (rec.status !== "claimed" && rec.status !== "already_checked_in") continue;
          if (completedByDedupKey.get(rec.dedupKey)?.status !== "claimed") {
            completedByDedupKey.set(rec.dedupKey, rec);
          }
        }
      }

      const deps = this.deps.providerDeps;
      const accounts = localCheckinAccounts(
        listed,
        rawProviders,
        deps,
        opts.force || inspectOnly ? [] : this.state.disabledAccountIds,
      );
      const targets = accounts.filter((acc) => {
        if (opts.provider) return acc.id === opts.provider && acc.enabled;
        if (manualFleet && opts.skipDesktop && acc.id === "desktop-trae-cn") return false;
        if (!acc.enabled) return false;
        if (!inspectOnly && !opts.force && disabledSet.has(acc.id)) return false;
        const cap = getAccountCheckinCapability(acc);
        if (!cap.supported) return false;
        if (
          !inspectOnly &&
          !opts.force &&
          (opts.scheduled ||
            !this.state.records[acc.id]?.dedupKey ||
            this.state.records[acc.id]?.status === "no_campaign") &&
          shouldSkipCheckin(this.state.records[acc.id], todayKey, nowMs, opts.scheduled)
        ) {
          return false;
        }
        return true;
      });

      if (targets.length === 0) {
        if (opts.scheduled && !opts.provider && !inspectOnly) {
          this.state.lastSweepAt = this.now().toISOString();
          await this.persist();
        }
        return [];
      }

      prioritizeManualDesktop(targets, manualFleet);
      const staggerMax = this.deps.staggerMaxMs ?? DEFAULT_STAGGER_MAX_MS;
      const randomFn = this.deps.random ?? Math.random;
      const sleepFn =
        this.deps.sleep ??
        ((ms: number) =>
          new Promise<void>((resolve) => {
            (this.deps.setTimeoutFn ?? setTimeout)(resolve, ms);
          }));

      const results: AccountCheckinRecord[] = [];
      for (let i = 0; i < targets.length; i++) {
        if (this.disposed) break;
        const account = targets[i]!;
        if ("nativeLogin" in account && !(await hasNativeCheckinLogin(account, deps, rawProviders)))
          continue;
        if (opts.scheduled && results.length > 0 && staggerMax > 0) {
          const delayMs = Math.floor(randomFn() * staggerMax);
          if (delayMs > 0) await sleepFn(delayMs);
        }

        let record: AccountCheckinRecord;
        try {
          const cfg = rawProviders[account.id] ?? {};
          record = await execFn({
            account,
            config: cfg,
            dayKey: todayKey,
            timezone: tz,
            mode: opts.mode,
            manualFleet,
            manualClaim,
            scheduled: opts.scheduled,
            completedByDedupKey,
            deps: this.deps.providerDeps ?? (this.deps.now ? { now: this.deps.now } : undefined),
          });
        } catch (err) {
          const cap = getAccountCheckinCapability(account);
          record = {
            providerId: account.id,
            providerKind: cap.kind,
            status: "error",
            checkedAt: this.now().toISOString(),
            dayKey: todayKey,
            message: err instanceof Error ? err.message.slice(0, 200) : "Check-in failed",
          };
        }

        const merged = mergeCheckinRecord(this.state.records[account.id], record, todayKey);
        this.state.records[account.id] = merged;
        if (
          merged.dedupKey &&
          (merged.status === "claimed" ||
            merged.status === "already_checked_in" ||
            merged.status === "no_campaign" ||
            merged.status === "pending" ||
            merged.awaitingConfirmation ||
            (merged.providerKind === "trae-cn" && isTraeBusy(merged.message)))
        ) {
          completedByDedupKey.set(merged.dedupKey, merged);
        }
        // A later provider may take longer than the RPC timeout. Save submissions
        // before advancing so a restart cannot discard their receipts.
        if (merged.status === "claimed" || merged.awaitingConfirmation) await this.persist();
        results.push(record);
      }

      if (!opts.provider && !inspectOnly) {
        this.state.lastSweepAt = this.now().toISOString();
      }
      await this.persist();
      return results;
    };

    // Different provider IDs may resolve to the same login. Build the seed only
    // after the previous sweep has recorded its result, including manual runs.
    const queued = this.sweepQueue.then(() => withCheckinLock(resolvePaseoHome(this.deps), runner));
    this.sweepQueue = queued.then(
      () => undefined,
      () => undefined,
    );
    if (!opts.provider) {
      const p = queued.finally(() => {
        if (this.activeSweeps.get(sweepKey) === p) {
          this.activeSweeps.delete(sweepKey);
        }
      });
      this.activeSweeps.set(sweepKey, p);
      return p;
    }
    return queued;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.startupTimer !== null) {
      (this.deps.clearTimeoutFn ?? clearTimeout)(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.pollTimer !== null) {
      (this.deps.clearIntervalFn ?? clearInterval)(this.pollTimer);
      this.pollTimer = null;
    }
    await Promise.allSettled([
      this.remoteSweep,
      ...this.activeSweeps.values(),
      ...this.pendingJobs,
      this.sweepQueue,
      this.saveChain,
    ]);
  }
}
