import operations from "./operations.json";
import type { AccountCheckinRecord, FleetAccountCheckinEntry } from "./contracts";

export const windowsLogins = new Map<
  string,
  { preset: "workbuddy" | "minimax-code"; label: string }
>([
  ["desktop-workbuddy", { preset: "workbuddy", label: "WorkBuddy" }],
  ["cli-minimax-code", { preset: "minimax-code", label: "MiniMax Code" }],
]);

const RETRY_COOLDOWN_MS = operations.checkin.retryMinutes * 60_000;

export function isUnverifiedCheckin(record: AccountCheckinRecord): boolean {
  // The v1.4.23 claim panel and its copied aliases could report success
  // while the independent status endpoint still showed today's reward as available.
  if (record.providerKind === "minimax") {
    return (
      !record.miniMaxStatusConfirmed &&
      (record.status === "claimed" || record.status === "already_checked_in")
    );
  }
  return (
    record.status === "already_checked_in" &&
    record.rewardAmount === undefined &&
    (record.providerKind === "qoder" || record.providerKind === "qoder-cn")
  );
}

export function needsConfirmation(record: AccountCheckinRecord): boolean {
  return (
    record.awaitingConfirmation === true ||
    (record.providerKind === "minimax" && isUnverifiedCheckin(record))
  );
}

// Preserve the older unacknowledged POST cooldown. A v1.4.23 panel or
// a copied success must not suppress a fresh check or block a manual claim.
export function hasPendingSubmission(record: AccountCheckinRecord): boolean {
  return (
    record.awaitingConfirmation === true ||
    (record.providerKind === "minimax" &&
      record.status === "claimed" &&
      !record.verified &&
      !record.miniMaxStatusConfirmed)
  );
}

export function preferConfirmation(
  previous:
    | (Pick<
        AccountCheckinRecord,
        "awaitingConfirmation" | "miniMaxRetryAt" | "miniMaxManualRetryAt"
      > & {
        checkedAt?: string;
      })
    | undefined,
  next: AccountCheckinRecord,
): boolean {
  if (!previous) return true;
  if (next.providerKind !== "minimax" || !previous.awaitingConfirmation) return false;
  if (previous.miniMaxRetryAt === null && next.miniMaxRetryAt !== null) return false;
  if (next.miniMaxRetryAt === null && previous.miniMaxRetryAt !== null) return true;
  if (next.miniMaxRetryAt === undefined && previous.miniMaxRetryAt !== undefined) return false;
  if (next.miniMaxRetryAt !== undefined && previous.miniMaxRetryAt === undefined) return true;
  if (next.miniMaxManualRetryAt !== previous.miniMaxManualRetryAt) {
    return (next.miniMaxManualRetryAt ?? "") > (previous.miniMaxManualRetryAt ?? "");
  }
  return next.checkedAt > (previous.checkedAt ?? "");
}

export function isTraeBusy(message: string | undefined): boolean {
  return /^(?:当前)?参与用户(?:太多|过多)[，,\s]*请稍后再试[。！!]?$/u.test(message?.trim() ?? "");
}

function skipMiniMaxRetry(record: AccountCheckinRecord, nowMs: number, scheduled: boolean) {
  if (
    record.providerKind !== "minimax" ||
    !record.awaitingConfirmation ||
    (record.miniMaxRetryAt === null && !record.miniMaxDesktopPending)
  )
    return undefined;
  const retryAt = record.miniMaxRetryAt
    ? Date.parse(record.miniMaxRetryAt)
    : Date.parse(record.checkedAt) + operations.checkin.confirmationMinutes * 60_000;
  return scheduled && nowMs < retryAt;
}

export function shouldSkipCheckin(
  record: AccountCheckinRecord | undefined,
  todayKey: string,
  nowMs: number,
  scheduled: boolean,
): boolean {
  if (!record || record.dayKey !== todayKey || record.status === "pending") return false;
  if (isUnverifiedCheckin(record)) return false;
  const skipRetry = skipMiniMaxRetry(record, nowMs, scheduled);
  if (skipRetry !== undefined) return skipRetry;
  const age = nowMs - Date.parse(record.checkedAt);
  if (record.status === "claimed" || record.status === "already_checked_in") {
    // A provider slot can switch logins. Periodically resolve its identity again.
    // The executor still reuses today's receipt for the same account.
    return !scheduled || !record.dedupKey || (age >= 0 && age < RETRY_COOLDOWN_MS);
  }
  return skipFailedCheckin(record, age, scheduled);
}

function skipFailedCheckin(record: AccountCheckinRecord, age: number, scheduled: boolean): boolean {
  const coolingDown = (minutes: number) => scheduled && age >= 0 && age < minutes * 60_000;
  // The user may have just signed back into the CLI. Re-read the host's
  // login on the next normal tick instead of waiting a full hour.
  if (
    record.providerKind === "codebuddy" &&
    (record.status === "auth_expired" ||
      (record.status === "error" && record.message?.includes("WorkBuddy")))
  ) {
    return coolingDown(operations.checkin.confirmationMinutes);
  }
  // Older versions saved transient TRAE congestion as a device restriction.
  if (
    record.status === "blocked" &&
    !(record.providerKind === "trae-cn" && isTraeBusy(record.message))
  )
    return true;
  if (record.providerKind === "trae-cn" && isTraeBusy(record.message)) {
    return coolingDown(operations.checkin.manualMinutes);
  }
  // A disconnected desktop can leave a claim unstarted. Let the next regular
  // poll check the account without launching a window or replaying a lost reply.
  if (
    record.providerId === "desktop-trae-cn" &&
    record.status === "error" &&
    !record.awaitingConfirmation
  ) {
    return coolingDown(operations.checkin.confirmationMinutes);
  }
  return (
    (scheduled || record.status === "no_campaign" || record.status === "unsupported") &&
    age >= 0 &&
    age < RETRY_COOLDOWN_MS
  );
}

// A failed refresh must not erase a submission or reset the retry deadline.
function mergeUnconfirmedCheckin(
  previous: FleetAccountCheckinEntry,
  next: FleetAccountCheckinEntry,
): FleetAccountCheckinEntry {
  if (previous.providerKind === "minimax" && previous.awaitingConfirmation) {
    if (next.awaitingConfirmation && !preferConfirmation(previous, next)) return previous;
    if (next.miniMaxRetryAt === undefined) {
      return {
        ...next,
        awaitingConfirmation: true,
        miniMaxRetryAt: previous.miniMaxRetryAt,
        miniMaxManualRetryAt: previous.miniMaxManualRetryAt,
        miniMaxDesktopPending: previous.miniMaxDesktopPending,
        miniMaxClaimMessage: previous.miniMaxClaimMessage ?? previous.message,
      };
    }
  }
  return { ...next, awaitingConfirmation: true };
}

export function mergeCheckinRecord(
  previous: FleetAccountCheckinEntry | undefined,
  next: FleetAccountCheckinEntry,
  todayKey: string,
): FleetAccountCheckinEntry {
  if (!previous || previous.dayKey !== todayKey || previous.dedupKey !== next.dedupKey) return next;
  if (hasPendingSubmission(previous) && next.status === "error") {
    return mergeUnconfirmedCheckin(previous, next);
  }
  if (previous.status !== "claimed" || isUnverifiedCheckin(previous)) return next;
  if (next.status === "error" || next.status === "pending") return previous;
  if (next.status !== "already_checked_in") return next;
  return {
    ...previous,
    ...next,
    status: "claimed",
    verified: true,
    balanceBefore: previous.balanceBefore ?? next.balanceBefore,
    balanceAfter: next.balanceAfter ?? previous.balanceAfter,
    rewardAmount: previous.rewardAmount ?? next.rewardAmount,
    rewardUnit: previous.rewardUnit ?? next.rewardUnit,
  };
}
