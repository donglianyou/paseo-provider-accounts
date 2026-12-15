import type { AccountCheckinRecord } from "./contracts";

const RETRY_COOLDOWN_MS = 60 * 60 * 1000;

export function isLegacyUnverifiedQoderAlready(record: AccountCheckinRecord): boolean {
  return (
    record.status === "already_checked_in" &&
    record.rewardAmount === undefined &&
    (record.providerKind === "qoder" || record.providerKind === "qoder-cn")
  );
}

export function isTraeBusy(message: string | undefined): boolean {
  return /^(?:当前)?参与用户太多[，, ]*请稍后再试[。！!]?$/u.test(message?.trim() ?? "");
}

export function shouldSkipCheckin(
  record: AccountCheckinRecord | undefined,
  todayKey: string,
  nowMs: number,
  scheduled: boolean,
): boolean {
  if (!record || record.dayKey !== todayKey || record.status === "pending") return false;
  if (isLegacyUnverifiedQoderAlready(record)) return false;
  if (record.status === "claimed" || record.status === "already_checked_in") return true;
  // Older versions saved transient TRAE congestion as a device restriction.
  if (
    record.status === "blocked" &&
    !(record.providerKind === "trae-cn" && isTraeBusy(record.message))
  )
    return true;
  const age = nowMs - Date.parse(record.checkedAt);
  return (
    (scheduled || record.status === "no_campaign" || record.status === "unsupported") &&
    age >= 0 &&
    age < RETRY_COOLDOWN_MS
  );
}
