import { isTraeBusy } from "../shared/checkin-schedule";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AccountCheckinRecord,
  CheckinMode,
  CheckinProviderKind,
  CheckinStatus,
  ManagedAccount,
} from "../shared/contracts";
import type { MinimalCheckinAccount } from "../shared/remote-checkin";
import type { RawProviderConfig } from "./accounts";
import {
  checkinHttpRequest,
  type CheckinHttpRequest,
  type CheckinHttpResponse,
} from "./checkin-http";
import type { AccountQuotaRoute } from "./quota-http";

export type Row = Record<string, unknown>;

export interface CheckinProviderDeps {
  httpRequest?: (req: CheckinHttpRequest) => Promise<CheckinHttpResponse>;
  homedir?: () => string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  desktopExec?: import("./remote-checkin.mjs").RemoteCheckinDeps["desktopExec"];
}

export interface CheckinExecutionContext {
  account: ManagedAccount | MinimalCheckinAccount;
  config: RawProviderConfig;
  dayKey: string;
  timezone: string;
  mode?: CheckinMode;
  manualFleet?: boolean;
  manualClaim?: boolean;
  scheduled?: boolean;
  completedByDedupKey?: ReadonlyMap<string, AccountCheckinRecord>;
  deps?: CheckinProviderDeps;
}

export function roundBalance(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export async function readBalanceAfterClaim(
  reader: () => Promise<number | undefined>,
  balanceBefore: number | undefined,
  deps?: CheckinProviderDeps,
): Promise<number | undefined> {
  const first = await reader().catch(() => undefined);
  if (first === undefined || balanceBefore === undefined || first !== balanceBefore) {
    return first;
  }
  // Skip settle retry when a custom mock httpRequest is injected without an explicit sleep helper.
  if (deps?.httpRequest && !deps.sleep) {
    return first;
  }
  const wait =
    deps?.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        // A one-shot Node process exits with code 13 if this awaited timer is unreferenced.
        setTimeout(resolve, ms);
      }));
  await wait(350);
  const second = await reader().catch(() => undefined);
  return second ?? first;
}

export function asRow(value: unknown): Row {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : {};
}

export function asNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function asNonNegativeInt(value: unknown): number | undefined {
  const num = asNumber(value);
  if (num === undefined || num < 0) return undefined;
  return Math.trunc(num);
}

export function asString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function sha256Short(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function sanitizeMessage(value: unknown, maxLen = 200): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\b(?:Bearer|Cloud-IDE-JWT)\s+[A-Za-z0-9._~+/=-]+/gi, "[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function expandHomeWithBase(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

export async function readJsonFile(filePath: string): Promise<Row | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Row;
    }
    return null;
  } catch {
    return null;
  }
}

export function decodePortableLoginPayload(raw: string | undefined): Row | null {
  const trimmed = asString(raw);
  if (!trimmed) return null;
  const tryParse = (text: string): Row | null => {
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Row)
        : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(trimmed);
  if (direct) return direct;
  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    return tryParse(decoded);
  } catch {
    return null;
  }
}

export function parseTimestampMs(value: unknown): number | undefined {
  const num = asNumber(value);
  if (num !== undefined && num > 0) {
    // Treat unix seconds (< 1e12) vs milliseconds (>= 1e12)
    return num < 1e12 ? num * 1000 : num;
  }
  const str = asString(value);
  if (!str) return undefined;
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? ms : undefined;
}

export function resolveHomeDir(deps?: CheckinProviderDeps): string {
  return deps?.homedir?.() ?? os.homedir();
}

export function resolvePlatform(deps?: CheckinProviderDeps): NodeJS.Platform {
  return deps?.platform ?? process.platform;
}

export function resolveProcessEnv(deps?: CheckinProviderDeps): NodeJS.ProcessEnv {
  return deps?.env ?? process.env;
}

export function resolveNow(deps?: CheckinProviderDeps): Date {
  return deps?.now?.() ?? new Date();
}

export function resolveHttpRequest(
  deps?: CheckinProviderDeps,
): (req: CheckinHttpRequest) => Promise<CheckinHttpResponse> {
  return deps?.httpRequest ?? checkinHttpRequest;
}

export function accountHttpRoute(account: CheckinExecutionContext["account"]): AccountQuotaRoute {
  return {
    proxyUrl: account.proxyUrl,
    proxySource: account.proxySource,
  };
}

export function makeRecord(
  ctx: CheckinExecutionContext,
  providerKind: CheckinProviderKind | null,
  status: CheckinStatus,
  fields: Partial<
    Omit<AccountCheckinRecord, "providerId" | "providerKind" | "status" | "checkedAt" | "dayKey">
  > = {},
): AccountCheckinRecord {
  const record: AccountCheckinRecord = {
    providerId: ctx.account.id,
    providerKind,
    status,
    checkedAt: resolveNow(ctx.deps).toISOString(),
    dayKey: ctx.dayKey,
  };
  if (Number.isFinite(fields.rewardAmount)) {
    record.rewardAmount = fields.rewardAmount;
  }
  if (fields.rewardUnit) {
    record.rewardUnit = fields.rewardUnit;
  }
  if (Number.isFinite(fields.balanceBefore)) {
    record.balanceBefore = fields.balanceBefore;
  }
  if (Number.isFinite(fields.balanceAfter)) {
    record.balanceAfter = fields.balanceAfter;
  }
  if (fields.balanceUnit) {
    record.balanceUnit = fields.balanceUnit;
  }
  if (
    fields.streakDays !== undefined &&
    Number.isInteger(fields.streakDays) &&
    fields.streakDays >= 0
  ) {
    record.streakDays = fields.streakDays;
  }
  if (fields.verified) record.verified = true;
  if (fields.miniMaxStatusConfirmed) record.miniMaxStatusConfirmed = true;
  const msg = sanitizeMessage(fields.message);
  if (msg) {
    record.message = msg;
  }
  if (fields.dedupKey) {
    record.dedupKey = fields.dedupKey;
  }
  return record;
}

export function reuseDedupRecord(
  ctx: CheckinExecutionContext,
  providerKind: CheckinProviderKind,
  dedupKey: string,
): AccountCheckinRecord | null {
  const existing = ctx.completedByDedupKey?.get(dedupKey);
  if (!existing) return null;
  if (existing.dayKey !== ctx.dayKey) return null;
  const done = existing.status === "claimed" || existing.status === "already_checked_in";
  if (done && providerKind === "minimax" && !existing.miniMaxStatusConfirmed) return null;
  const busy = providerKind === "trae-cn" && isTraeBusy(existing.message);
  if (
    !done &&
    !busy &&
    existing.status !== "no_campaign" &&
    !(existing.status === "pending" && ctx.mode === "inspect")
  )
    return null;
  const shared = makeRecord(ctx, providerKind, done ? "already_checked_in" : existing.status, {
    rewardAmount: existing.rewardAmount,
    rewardUnit: existing.rewardUnit,
    balanceBefore: existing.balanceBefore,
    balanceAfter: existing.balanceAfter,
    balanceUnit: existing.balanceUnit,
    streakDays: existing.streakDays,
    miniMaxStatusConfirmed: existing.miniMaxStatusConfirmed,
    dedupKey,
    message: existing.message,
  });
  // Copying a result must not restart its retry window.
  if (!done) shared.checkedAt = existing.checkedAt;
  return shared;
}
