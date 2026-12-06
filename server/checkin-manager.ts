import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  CHECKIN_TIME_REGEX,
  DEFAULT_CHECKIN_TIME,
  DEFAULT_CHECKIN_TIMEZONE,
  AccountCheckinRecordSchema,
  getAccountCheckinCapability,
  type AccountCheckinRecord,
  type CheckinStateOutput,
  type ListAccountsOutput,
} from "../shared/contracts";
import { listAccounts, type RawProviderConfig } from "./accounts";
import {
  executeAccountCheckin,
  type CheckinExecutionContext,
  type CheckinProviderDeps,
} from "./checkin-providers";
import { z } from "zod";

type PaseoApi = PluginHandlerContext["paseo"];

const DEFAULT_POLL_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_STARTUP_DELAY_MS = 15 * 1000;
const DEFAULT_STAGGER_MAX_MS = 4 * 1000;
const ERROR_RETRY_COOLDOWN_MS = 60 * 60 * 1000;

const PersistedCheckinStateSchema = z.object({
  version: z.literal(1).default(1),
  enabled: z.boolean().default(true),
  scheduleTime: z.string().regex(CHECKIN_TIME_REGEX).default(DEFAULT_CHECKIN_TIME),
  timezone: z.string().min(1).default(DEFAULT_CHECKIN_TIMEZONE),
  disabledAccountIds: z.array(z.string()).default([]),
  lastSweepAt: z.string().datetime().nullable().default(null),
  records: z.record(z.string(), AccountCheckinRecordSchema).default({}),
});
type PersistedCheckinState = z.infer<typeof PersistedCheckinStateSchema>;

export interface CheckinManagerDeps {
  paseoHome?: () => string;
  now?: () => Date;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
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
  force?: boolean;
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
  };
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

function isDoneForToday(
  record: AccountCheckinRecord | undefined,
  todayKey: string,
  nowMs: number,
  allowErrorRetry: boolean,
): boolean {
  if (!record || record.dayKey !== todayKey) return false;
  if (record.status === "error" && allowErrorRetry) {
    const checkedMs = Date.parse(record.checkedAt);
    if (Number.isFinite(checkedMs) && nowMs - checkedMs >= ERROR_RETRY_COOLDOWN_MS) {
      return false;
    }
  }
  return true;
}

function createDiskFallbackPaseo(paseoHome: string): PaseoApi {
  return {
    config: {
      get: async () => {
        try {
          const raw = await readFile(path.join(paseoHome, "config.json"), "utf8");
          const parsed = JSON.parse(raw) as {
            agents?: { providers?: Record<string, RawProviderConfig> };
          };
          return { config: { providers: parsed?.agents?.providers ?? {} } };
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

export class CheckinManager {
  private readonly deps: CheckinManagerDeps;
  private paseo: PaseoApi | null = null;
  private loaded = false;
  private state: PersistedCheckinState = defaultState();
  private loadPromise: Promise<void> | null = null;
  private saveChain: Promise<void> = Promise.resolve();
  private activeSweep: Promise<AccountCheckinRecord[]> | null = null;
  private readonly inflightProviders = new Map<string, Promise<AccountCheckinRecord>>();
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

  async getState(): Promise<CheckinStateOutput> {
    await this.ensureLoaded();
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

    const paseo = this.paseo ?? createDiskFallbackPaseo(resolvePaseoHome(this.deps));
    const res = await this.executeSweep(paseo, { force: false, scheduled: true });
    return res;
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
      scheduled: false,
    });
    return {
      results,
      state: this.buildStateOutput(),
    };
  }

  private async executeSweep(
    paseo: PaseoApi,
    opts: { provider?: string; force: boolean; scheduled: boolean },
  ): Promise<AccountCheckinRecord[]> {
    if (!opts.provider && this.activeSweep) {
      return this.activeSweep;
    }

    const runner = async (): Promise<AccountCheckinRecord[]> => {
      const listFn = this.deps.listAccounts ?? listAccounts;
      const execFn = this.deps.executeCheckin ?? executeAccountCheckin;
      const [listed, cfgResp] = await Promise.all([listFn(paseo), paseo.config.get()]);
      const rawProviders = (cfgResp.config.providers ?? {}) as Record<string, RawProviderConfig>;

      const tz = safeTimeZone(this.state.timezone);
      const now = this.now();
      const nowMs = now.getTime();
      const todayKey = formatDayKey(now, tz);
      const disabledSet = new Set(this.state.disabledAccountIds);

      const completedByDedupKey = new Map<string, AccountCheckinRecord>();
      for (const rec of Object.values(this.state.records)) {
        if (
          rec.dayKey === todayKey &&
          rec.dedupKey &&
          (rec.status === "claimed" || rec.status === "already_checked_in")
        ) {
          completedByDedupKey.set(rec.dedupKey, rec);
        }
      }

      const targets = listed.accounts.filter((acc) => {
        if (opts.provider) return acc.id === opts.provider;
        if (!acc.enabled) return false;
        if (disabledSet.has(acc.id)) return false;
        const cap = getAccountCheckinCapability(acc);
        if (!cap.supported) return false;
        if (!opts.force && isDoneForToday(this.state.records[acc.id], todayKey, nowMs, opts.scheduled)) {
          return false;
        }
        return true;
      });

      if (targets.length === 0) {
        if (opts.scheduled && !opts.provider) {
          this.state.lastSweepAt = this.now().toISOString();
          await this.persist();
        }
        return [];
      }

      const staggerMax = this.deps.staggerMaxMs ?? DEFAULT_STAGGER_MAX_MS;
      const randomFn = this.deps.random ?? Math.random;
      const sleepFn =
        this.deps.sleep ??
        ((ms: number) =>
          new Promise<void>((resolve) => {
            const t = (this.deps.setTimeoutFn ?? setTimeout)(resolve, ms);
            t?.unref?.();
          }));

      const results: AccountCheckinRecord[] = [];
      for (let i = 0; i < targets.length; i++) {
        if (this.disposed) break;
        const account = targets[i]!;
        if (opts.scheduled && i > 0 && staggerMax > 0) {
          const delayMs = Math.floor(randomFn() * staggerMax);
          if (delayMs > 0) await sleepFn(delayMs);
        }

        const existingInflight = this.inflightProviders.get(account.id);
        let record: AccountCheckinRecord;
        if (existingInflight) {
          record = await existingInflight;
        } else {
          const p = (async (): Promise<AccountCheckinRecord> => {
            try {
              const cfg = rawProviders[account.id] ?? {};
              return await execFn({
                account,
                config: cfg,
                dayKey: todayKey,
                timezone: tz,
                completedByDedupKey: opts.force ? undefined : completedByDedupKey,
                deps: this.deps.providerDeps ?? (this.deps.now ? { now: this.deps.now } : undefined),
              });
            } catch (err) {
              const cap = getAccountCheckinCapability(account);
              return {
                providerId: account.id,
                providerKind: cap.kind,
                status: "error",
                checkedAt: this.now().toISOString(),
                dayKey: todayKey,
                message: err instanceof Error ? err.message.slice(0, 200) : "Check-in failed",
              };
            }
          })().finally(() => {
            this.inflightProviders.delete(account.id);
          });
          this.inflightProviders.set(account.id, p);
          record = await p;
        }

        this.state.records[account.id] = record;
        if (record.dedupKey && (record.status === "claimed" || record.status === "already_checked_in")) {
          completedByDedupKey.set(record.dedupKey, record);
        }
        results.push(record);
      }

      if (!opts.provider) {
        this.state.lastSweepAt = this.now().toISOString();
      }
      await this.persist();
      return results;
    };

    if (!opts.provider) {
      const p = runner().finally(() => {
        if (this.activeSweep === p) this.activeSweep = null;
      });
      this.activeSweep = p;
      return p;
    }
    return runner();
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
      this.activeSweep ?? Promise.resolve(),
      ...this.inflightProviders.values(),
      this.saveChain,
    ]);
  }
}
