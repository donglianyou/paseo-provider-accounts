import type { Translate } from "./messages";
import {
  isTraeBusy,
  isUnverifiedCheckin,
  needsConfirmation,
  windowsLogins,
} from "../shared/checkin-schedule";
import type {
  CheckinProviderKind,
  CheckinStateOutput,
  CheckinStatus,
  FleetAccountCheckinEntry,
  FleetHostCheckinSnapshot,
} from "../shared/contracts";
import type { DesktopProgress, FleetCheckinHostCatalog, FleetHostEntryLike } from "./remote-checkin";

export interface FleetCheckinHostStatus {
  serverId: string;
  hostLabel: string;
  hostStatus: string;
  snapshotStatus: FleetHostCheckinSnapshot["status"] | null;
  snapshotError?: string;
}

export interface UnifiedCheckinAccountRow {
  key: string;
  label: string;
  aliasLabels: string[];
  providerKind: CheckinProviderKind | null;
  accountHint?: string;
  record: FleetAccountCheckinEntry | null;
  claimTarget?: { serverId: string; providerId: string };
  primaryHostServerId: string;
  primaryHostLabel: string;
  hostLabels: string[];
  hostServerIds: string[];
}

export interface FleetCheckinOverview {
  hostStatuses: FleetCheckinHostStatus[];
  accounts: UnifiedCheckinAccountRow[];
  onlineHostCount: number;
  totalHostCount: number;
  totalAgents: number;
  doneAgents: number;
  pendingAgents: number;
  pendingTotals: Map<string, number>;
  claimedTotals: Map<string, number>;
  balanceTotals: Map<string, number>;
  totalUnconfiguredRelays: number;
}

function lastDesktopReceipt(state: CheckinStateOutput | null, serverId: string) {
  const host = state?.fleetHosts?.[serverId];
  if (!host || host.dayKey !== state?.todayKey || host.checkedAt !== state.fleetLastRunAt) return;
  const result = host.desktopAttempt;
  if (result?.providerId === "desktop-trae-cn" && result.dayKey === host.dayKey) return result;
}

// Extension verification and a desktop claim are separate actions. Restore
// the last attempt even when failed accounts are hidden from the rewards list.
export function desktopAttempt(
  state: CheckinStateOutput | null,
  serverId: string,
  progress: DesktopProgress | undefined,
  running: boolean,
): DesktopProgress | "unconfirmed" | undefined {
  if (typeof progress === "string") return running ? progress : "unconfirmed";
  if (progress && "error" in progress) return progress;
  const live = progress?.record;
  if (running) return progress;
  const saved = lastDesktopReceipt(state, serverId);
  if (saved && (!live || saved.checkedAt > live.checkedAt)) return { record: saved };
  return live && (!state || live.dayKey === state.todayKey) ? progress : undefined;
}

function miniMaxRetryDetail(record: FleetAccountCheckinEntry, t: Translate, locale?: string) {
  const deadline = record.miniMaxRetryAt ?? record.miniMaxManualRetryAt;
  const retryAt = deadline ? Date.parse(deadline) : 0;
  const hint =
    retryAt > Date.now()
      ? t("checkin.miniMaxRetryAfter", {
          time: new Date(retryAt).toLocaleTimeString(locale, {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          }),
        })
      : t("checkin.miniMaxRetry");
  // Old unverified receipts can still say "Daily check-in claimed."
  const reason = record.status === "error" ? record.message?.trim() : undefined;
  return [reason, hint].filter(Boolean).join(" · ");
}

export function confirmationNotice(
  record: FleetAccountCheckinEntry,
  t: Translate,
  locale?: string,
) {
  let detail: string | null = null;
  if (record.providerKind === "minimax") detail = miniMaxRetryDetail(record, t, locale);
  if (record.providerKind === "codebuddy") detail = record.message ?? null;
  return {
    label: t(
      record.miniMaxDesktopPending ? "checkin.statusPending" : "checkin.awaitingConfirmation",
    ),
    tone: "warning" as const,
    detail,
  };
}

export function checkinNotice(
  record: FleetAccountCheckinEntry,
  t: Translate,
  locale?: string,
): { label: string; detail: string | null; tone: "warning" } | null {
  if (needsConfirmation(record)) return confirmationNotice(record, t, locale);
  if (record.providerKind === "trae-cn" && isTraeBusy(record.message)) {
    return { label: t("checkin.busy"), tone: "warning", detail: record.message ?? null };
  }
  if (record.status === "auth_expired" || record.status === "unsupported") {
    if (
      record.providerKind === "codebuddy" &&
      record.message?.startsWith("WorkBuddy desktop login is encrypted.")
    ) {
      return {
        label: t("account.signedOut"),
        tone: "warning",
        detail: t("checkin.loginWorkBuddy"),
      };
    }
    if (record.providerKind === "codebuddy" && record.status === "auth_expired") {
      return {
        label: t("checkin.statusAuthExpired"),
        tone: "warning",
        detail: t("checkin.renewCodeBuddy"),
      };
    }
    if (
      record.providerKind === "minimax" &&
      (record.message === "No MiniMax OAuth credentials found." ||
        record.message?.startsWith("MiniMax daily check-in requires an OAuth login"))
    ) {
      return { label: t("account.signedOut"), tone: "warning", detail: t("checkin.loginMiniMax") };
    }
    if (record.message === "TRAE CN desktop sign-in is required for daily check-in.") {
      return { label: t("account.signedOut"), tone: "warning", detail: t("checkin.loginTrae") };
    }
  }
  return null;
}

// A copied login can be rejected before a later host or the native app
// confirms the same UID. Show that receipt on the account card too, while
// keeping the original login diagnostic and the stored records unchanged.
export function withBuddyReceipts(
  records: Record<string, FleetAccountCheckinEntry>,
  state: CheckinStateOutput,
  serverId: string,
): Record<string, FleetAccountCheckinEntry> {
  const receipts = new Map<string, FleetAccountCheckinEntry>();
  function collect(record: FleetAccountCheckinEntry, source?: FleetHostCheckinSnapshot) {
    if (
      record.providerKind !== "codebuddy" ||
      !record.dedupKey ||
      record.dayKey !== state.todayKey ||
      (record.status !== "claimed" && record.status !== "already_checked_in")
    )
      return;
    const prior = receipts.get(record.dedupKey);
    if (prior && compareRecords(record, prior) <= 0) return;
    const otherHost = source && source.serverId !== serverId ? source.hostLabel : undefined;
    receipts.set(record.dedupKey, {
      ...record,
      sharedWithHostLabel: record.sharedWithHostLabel ?? otherHost,
    });
  }

  for (const host of Object.values(state.fleetHosts ?? {})) {
    if (host.dayKey === state.todayKey) for (const record of host.records) collect(record, host);
  }
  for (const record of Object.values(state.records)) collect(record);
  const result = { ...records };
  for (const [id, record] of Object.entries(records)) {
    if (
      record.providerKind !== "codebuddy" ||
      !record.dedupKey ||
      record.dayKey !== state.todayKey ||
      !(
        record.status === "auth_expired" ||
        record.status === "error" ||
        record.status === "pending" ||
        record.awaitingConfirmation
      )
    )
      continue;
    const receipt = receipts.get(record.dedupKey);
    if (receipt) {
      result[id] = {
        ...receipt,
        providerId: id,
        label: record.label,
        status: "already_checked_in",
      };
    }
  }
  return result;
}

const STATUS_PRIORITY: Record<CheckinStatus, number> = {
  claimed: 8,
  already_checked_in: 7,
  pending: 6,
  no_campaign: 5,
  blocked: 4,
  error: 3,
  auth_expired: 2,
  unsupported: 1,
};

function checkedAtMs(rec: FleetAccountCheckinEntry): number {
  const ms = Date.parse(rec.checkedAt);
  return Number.isFinite(ms) ? ms : 0;
}

function hasBalanceDelta(rec: FleetAccountCheckinEntry): boolean {
  return (
    rec.balanceBefore !== undefined &&
    rec.balanceAfter !== undefined &&
    rec.balanceAfter !== rec.balanceBefore
  );
}

function hasAnyBalance(rec: FleetAccountCheckinEntry): boolean {
  return rec.balanceAfter !== undefined || rec.balanceBefore !== undefined;
}

function isLegacyUnverifiedQoderAlready(rec: FleetAccountCheckinEntry): boolean {
  return (
    rec.status === "already_checked_in" &&
    rec.rewardAmount === undefined &&
    (rec.providerKind === "qoder" || rec.providerKind === "qoder-cn")
  );
}

function effectiveStatusPriority(rec: FleetAccountCheckinEntry): number {
  // A v1.4.23 claim panel must not outrank a fresh status from another host.
  if (rec.providerKind === "minimax" && isUnverifiedCheckin(rec)) return 0;
  if (needsConfirmation(rec)) return 6.5;
  if (isLegacyUnverifiedQoderAlready(rec)) {
    // Allow a freshly verified `no_campaign` / `pending` / `claimed` record from
    // another host to supersede a stale v1.3.4 Qoder promo-banner false positive.
    return 4.5;
  }
  return STATUS_PRIORITY[rec.status];
}

function compareRecords(a: FleetAccountCheckinEntry, b: FleetAccountCheckinEntry): number {
  const statusDiff = effectiveStatusPriority(a) - effectiveStatusPriority(b);
  if (statusDiff !== 0) return statusDiff;

  // Prefer the real direct check-in execution over a cross-host dedup copy.
  const aDirect = a.sharedWithHostLabel ? 0 : 1;
  const bDirect = b.sharedWithHostLabel ? 0 : 1;
  if (aDirect !== bDirect) return aDirect - bDirect;

  const deltaDiff = Number(hasBalanceDelta(a)) - Number(hasBalanceDelta(b));
  if (deltaDiff !== 0) return deltaDiff;

  const rewardDiff = Number(a.rewardAmount !== undefined) - Number(b.rewardAmount !== undefined);
  if (rewardDiff !== 0) return rewardDiff;

  const balanceDiff = Number(hasAnyBalance(a)) - Number(hasAnyBalance(b));
  if (balanceDiff !== 0) return balanceDiff;

  const streakDiff = Number(a.streakDays !== undefined) - Number(b.streakDays !== undefined);
  if (streakDiff !== 0) return streakDiff;

  return checkedAtMs(a) - checkedAtMs(b);
}

interface RawHostAgentItem {
  serverId: string;
  hostLabel: string;
  providerId: string;
  label: string;
  providerKind: CheckinProviderKind | null;
  accountHint?: string;
  record: FleetAccountCheckinEntry | null;
  todayDedupKey?: string;
  historicalDedupKey?: string;
}

interface AccountGroup {
  key: string;
  todayDedupKey?: string;
  historicalDedupKey?: string;
  hintKey?: string;
  items: RawHostAgentItem[];
}

function selectClaimTarget(
  group: AccountGroup,
  record: FleetAccountCheckinEntry | null,
  onlineIds: ReadonlySet<string>,
): RawHostAgentItem | undefined {
  const online = group.items.filter((item) => onlineIds.has(item.serverId));
  if (!record) return online.length === 1 ? online[0] : undefined;
  const retryable = (entry: FleetAccountCheckinEntry) => {
    if (needsConfirmation(entry)) return entry.providerKind === "minimax";
    return (
      entry.status === "pending" ||
      entry.status === "error" ||
      (entry.providerKind === "trae-cn" &&
        entry.status === "blocked" &&
        isTraeBusy(entry.message))
    );
  };
  if (record.status === "auth_expired" && !needsConfirmation(record)) {
    // Allow an immediate retry after the user signs back in on this host.
    return online.find((item) => item.record?.status === "auth_expired");
  }
  if (!retryable(record)) return undefined;
  const candidates = online.filter(
    (item) => item.record && retryable(item.record) && item.record.dedupKey === record.dedupKey,
  );
  return candidates.find((item) => item.record?.status === record.status) ?? candidates[0];
}

function normalizeHintKey(
  providerKind: CheckinProviderKind | null,
  accountHint: string | undefined,
): string | undefined {
  const trimmed = accountHint?.trim().toLowerCase();
  if (!providerKind || !trimmed) return undefined;
  return `${providerKind}:hint:${trimmed}`;
}

function canShareReward(a: CheckinStatus, b: CheckinStatus) {
  const done = (status: CheckinStatus) => status === "claimed" || status === "already_checked_in";
  return a === b || (done(a) && done(b));
}

function mergeGroupRecords(items: readonly RawHostAgentItem[]): {
  record: FleetAccountCheckinEntry | null;
  winner: RawHostAgentItem;
} {
  const withRecord = items.filter(
    (item): item is RawHostAgentItem & { record: FleetAccountCheckinEntry } => item.record !== null,
  );
  if (withRecord.length === 0) {
    return { record: null, winner: items[0]! };
  }

  let bestItem = withRecord[0]!;
  for (let i = 1; i < withRecord.length; i++) {
    const candidate = withRecord[i]!;
    if (compareRecords(candidate.record, bestItem.record) > 0) {
      bestItem = candidate;
    }
  }

  const best = bestItem.record;
  const merged: FleetAccountCheckinEntry = { ...best };
  // The unified row represents the single canonical account across all listed hosts.
  delete merged.sharedWithHostLabel;

  const bestTime = checkedAtMs(best);
  let freshestBalanceTime = hasAnyBalance(best) ? bestTime : -1;
  let freshestBalance: number | undefined = best.balanceAfter ?? best.balanceBefore;
  let freshestBalanceUnit: string | undefined = best.balanceUnit;

  for (const item of withRecord) {
    const rec = item.record;
    if (rec === best || (rec.providerKind === "minimax" && isUnverifiedCheckin(rec))) continue;

    // Fresher verified balance (e.g. later inspect on another host after an earlier claim)
    const recBal = rec.balanceAfter ?? rec.balanceBefore;
    const recTime = checkedAtMs(rec);
    if (
      recBal !== undefined &&
      rec.status !== "error" &&
      rec.status !== "auth_expired" &&
      rec.status !== "unsupported" &&
      (freshestBalance === undefined || recTime > freshestBalanceTime)
    ) {
      freshestBalance = recBal;
      freshestBalanceTime = recTime;
      if (rec.balanceUnit) freshestBalanceUnit = rec.balanceUnit;
    }

    if (merged.balanceBefore === undefined && rec.balanceBefore !== undefined) {
      merged.balanceBefore = rec.balanceBefore;
      if (!merged.balanceUnit && rec.balanceUnit) merged.balanceUnit = rec.balanceUnit;
    }

    if (canShareReward(merged.status, rec.status)) {
      if (merged.rewardAmount === undefined && rec.rewardAmount !== undefined) {
        merged.rewardAmount = rec.rewardAmount;
        if (!merged.rewardUnit && rec.rewardUnit) merged.rewardUnit = rec.rewardUnit;
      }
      if (merged.streakDays === undefined && rec.streakDays !== undefined) {
        merged.streakDays = rec.streakDays;
      }
    }
  }

  if (freshestBalance !== undefined) {
    merged.balanceAfter = freshestBalance;
    if (merged.balanceBefore === undefined) {
      merged.balanceBefore = freshestBalance;
    }
    if (freshestBalanceUnit && !merged.balanceUnit) {
      merged.balanceUnit = freshestBalanceUnit;
    }
  }

  return { record: merged, winner: bestItem };
}

// CodeBuddy often submits first. Keep the desktop name stable when both
// Windows logins have today's receipt for the same Tencent account.
function checkinLabel(items: readonly RawHostAgentItem[], winner: RawHostAgentItem) {
  if (winner.providerId !== "codebuddy-code" || !winner.todayDedupKey) return winner.label;
  const desktop = items.find(
    (item) =>
      item.providerId === "desktop-workbuddy" &&
      item.serverId === winner.serverId &&
      item.todayDedupKey === winner.todayDedupKey,
  );
  return desktop?.label ?? winner.label;
}

function unavailableTrae(record: FleetAccountCheckinEntry | null): boolean {
  return record?.providerKind === "trae-cn" &&
    !["claimed", "already_checked_in", "pending"].includes(record.status);
}

function redundantCodeBuddyEntry(
  record: FleetAccountCheckinEntry | null,
  records: Map<string, FleetAccountCheckinEntry>,
) {
  return (
    record?.providerId === "codebuddy-code" &&
    record.status === "unsupported" &&
    record.message === "No CodeBuddy / WorkBuddy OAuth session found." &&
    records.has("desktop-workbuddy")
  );
}

export function buildFleetCheckinOverview(opts: {
  hosts: readonly FleetHostEntryLike[];
  fleetCatalog: readonly FleetCheckinHostCatalog[];
  state: CheckinStateOutput | null;
  pluginHostId: string;
  todayKey?: string;
}): FleetCheckinOverview {
  const catalogById = new Map(opts.fleetCatalog.map((item) => [item.serverId, item]));
  const hostStatuses: FleetCheckinHostStatus[] = [];
  const rawItems: RawHostAgentItem[] = [];
  let totalUnconfiguredRelays = 0;

  for (const hostItem of opts.hosts) {
    const cat = catalogById.get(hostItem.serverId);
    const snap = opts.state?.fleetHosts?.[hostItem.serverId];
    totalUnconfiguredRelays += cat?.relayUnconfiguredCount ?? 0;

    const snapIsToday = Boolean(snap && (!opts.todayKey || snap.dayKey === opts.todayKey));
    hostStatuses.push({
      serverId: hostItem.serverId,
      hostLabel: hostItem.label,
      hostStatus: hostItem.status,
      snapshotStatus: snapIsToday ? (snap?.status ?? null) : null,
      snapshotError: snapIsToday ? snap?.error : undefined,
    });

    const todayRecordById = new Map<string, FleetAccountCheckinEntry>();
    const historicalDedupById = new Map<string, string>();
    if (snap) {
      for (const rec of snap.records) {
        if (rec.dedupKey) historicalDedupById.set(rec.providerId, rec.dedupKey);
        if (snapIsToday) {
          todayRecordById.set(rec.providerId, rec);
        }
      }
    }
    if (hostItem.serverId === opts.pluginHostId && opts.state?.records) {
      for (const [id, rec] of Object.entries(opts.state.records)) {
        if (rec.dedupKey) historicalDedupById.set(id, rec.dedupKey);
        if (opts.todayKey && rec.dayKey !== opts.todayKey) continue;
        const prev = todayRecordById.get(id);
        todayRecordById.set(id, {
          ...rec,
          ...(prev?.label ? { label: prev.label } : {}),
          ...(prev?.sharedWithHostLabel ? { sharedWithHostLabel: prev.sharedWithHostLabel } : {}),
        });
      }
    }

    const seenAgentIds = new Set<string>();
    if (cat && cat.agents.length > 0) {
      for (const agent of cat.agents) {
        seenAgentIds.add(agent.providerId);
        const rec = todayRecordById.get(agent.providerId) ?? null;
        if (redundantCodeBuddyEntry(rec, todayRecordById)) continue;
        rawItems.push({
          serverId: hostItem.serverId,
          hostLabel: hostItem.label,
          providerId: agent.providerId,
          label: agent.label,
          providerKind: rec?.providerKind ?? agent.providerKind,
          accountHint: agent.accountHint,
          record: rec,
          todayDedupKey: rec?.dedupKey,
          historicalDedupKey: historicalDedupById.get(agent.providerId),
        });
      }
    }
    for (const [providerId, rec] of todayRecordById) {
      // Desktop/CLI logins have receipts but no provider catalog entries.
      if (cat && !windowsLogins.has(providerId)) continue;
      if (seenAgentIds.has(providerId)) continue;
      seenAgentIds.add(providerId);
      rawItems.push({
        serverId: hostItem.serverId,
        hostLabel: hostItem.label,
        providerId,
        label: rec.label || windowsLogins.get(providerId)?.label || providerId,
        providerKind: rec.providerKind ?? null,
        record: rec,
        todayDedupKey: rec.dedupKey,
        historicalDedupKey: historicalDedupById.get(providerId),
      });
    }
  }

  // Group entries that belong to the exact same agent + same account across hosts or aliases.
  const groups: AccountGroup[] = [];
  const byDedupKey = new Map<string, AccountGroup>();
  const byHintKey = new Map<string, AccountGroup>();
  const byUnidentifiedKey = new Map<string, AccountGroup>();

  const hasDedupConflict = (
    dedupA: string | undefined,
    dedupB: string | undefined,
  ): boolean => Boolean(dedupA && dedupB && dedupA !== dedupB);

  const reindexGroup = (from: AccountGroup, into: AccountGroup) => {
    for (const [k, v] of byDedupKey) {
      if (v === from) byDedupKey.set(k, into);
    }
    for (const [k, v] of byHintKey) {
      if (v === from) byHintKey.set(k, into);
    }
    for (const [k, v] of byUnidentifiedKey) {
      if (v === from) byUnidentifiedKey.set(k, into);
    }
  };

  for (const item of rawItems) {
    const effectiveDedup = item.todayDedupKey || item.historicalDedupKey;
    const hintKey = normalizeHintKey(item.providerKind, item.accountHint);
    const isUnidentified = !effectiveDedup && !hintKey;
    const unidentifiedKey = isUnidentified
      ? `unidentified:${item.serverId}:${item.providerId}`
      : undefined;

    const dedupCandidate = effectiveDedup ? byDedupKey.get(effectiveDedup) : undefined;
    const validDedupGroup =
      dedupCandidate && !hasDedupConflict(dedupCandidate.todayDedupKey, item.todayDedupKey)
        ? dedupCandidate
        : undefined;

    const hintCandidate = hintKey ? byHintKey.get(hintKey) : undefined;
    const validHintGroup =
      hintCandidate && !hasDedupConflict(hintCandidate.todayDedupKey, item.todayDedupKey)
        ? hintCandidate
        : undefined;

    let group = validDedupGroup ?? validHintGroup;

    // Transitive merge when an item bridges an existing dedup group and a hint-only group (order-independent).
    if (
      validDedupGroup &&
      validHintGroup &&
      validDedupGroup !== validHintGroup &&
      !hasDedupConflict(validDedupGroup.todayDedupKey, validHintGroup.todayDedupKey)
    ) {
      validDedupGroup.items.push(...validHintGroup.items);
      if (validHintGroup.todayDedupKey && !validDedupGroup.todayDedupKey) {
        validDedupGroup.todayDedupKey = validHintGroup.todayDedupKey;
      }
      if (validHintGroup.historicalDedupKey && !validDedupGroup.historicalDedupKey) {
        validDedupGroup.historicalDedupKey = validHintGroup.historicalDedupKey;
      }
      if (validHintGroup.hintKey && !validDedupGroup.hintKey) {
        validDedupGroup.hintKey = validHintGroup.hintKey;
      }
      reindexGroup(validHintGroup, validDedupGroup);
      const removeIdx = groups.indexOf(validHintGroup);
      if (removeIdx >= 0) groups.splice(removeIdx, 1);
      group = validDedupGroup;
    }

    if (!group && unidentifiedKey) {
      group = byUnidentifiedKey.get(unidentifiedKey);
    }

    if (!group) {
      group = {
        key:
          effectiveDedup ||
          hintKey ||
          unidentifiedKey ||
          `${item.serverId}:${item.providerId}`,
        ...(item.todayDedupKey ? { todayDedupKey: item.todayDedupKey } : {}),
        ...(item.historicalDedupKey ? { historicalDedupKey: item.historicalDedupKey } : {}),
        ...(hintKey ? { hintKey } : {}),
        items: [item],
      };
      groups.push(group);
    } else {
      group.items.push(item);
      if (item.todayDedupKey && !group.todayDedupKey) {
        group.todayDedupKey = item.todayDedupKey;
        group.key = item.todayDedupKey;
      }
      if (item.historicalDedupKey && !group.historicalDedupKey) {
        group.historicalDedupKey = item.historicalDedupKey;
      }
      if (hintKey && !group.hintKey) {
        group.hintKey = hintKey;
      }
    }

    if (item.todayDedupKey) byDedupKey.set(item.todayDedupKey, group);
    if (item.historicalDedupKey && !byDedupKey.has(item.historicalDedupKey)) {
      byDedupKey.set(item.historicalDedupKey, group);
    }
    if (hintKey && !byHintKey.has(hintKey)) {
      byHintKey.set(hintKey, group);
    }
    if (unidentifiedKey && !byUnidentifiedKey.has(unidentifiedKey)) {
      byUnidentifiedKey.set(unidentifiedKey, group);
    }
  }

  const accounts: UnifiedCheckinAccountRow[] = [];
  const claimedTotals = new Map<string, number>();
  const pendingTotals = new Map<string, number>();
  const balanceTotals = new Map<string, number>();
  let doneAgents = 0;
  let pendingAgents = 0;

  const onlineIds = new Set(
    opts.hosts.filter((host) => host.status === "online").map((host) => host.serverId),
  );
  for (const group of groups) {
    const { record, winner } = mergeGroupRecords(group.items);
    // Filter the merged account, never the execution catalog. A working copy
    // on another host still counts once, and failed desktops remain eligible.
    if (unavailableTrae(record)) continue;
    const target = selectClaimTarget(group, record, onlineIds);

    const primaryLabel = checkinLabel(group.items, winner);
    const seenLabels = new Set<string>([primaryLabel.trim().toLowerCase()]);
    const aliasLabels: string[] = [];
    for (const item of group.items) {
      const normalized = item.label.trim().toLowerCase();
      if (normalized && !seenLabels.has(normalized)) {
        seenLabels.add(normalized);
        aliasLabels.push(item.label);
      }
    }

    const hostServerIds: string[] = [];
    const hostLabels: string[] = [];
    const seenServerIds = new Set<string>();
    for (const item of group.items) {
      if (seenServerIds.has(item.serverId)) continue;
      seenServerIds.add(item.serverId);
      hostServerIds.push(item.serverId);
      hostLabels.push(item.hostLabel);
    }

    const accountHint =
      winner.accountHint ?? group.items.find((item) => Boolean(item.accountHint))?.accountHint;
    const providerKind =
      record?.providerKind ??
      winner.providerKind ??
      group.items.find((item) => item.providerKind !== null)?.providerKind ??
      null;

    accounts.push({
      key: group.key,
      label: primaryLabel,
      aliasLabels,
      providerKind,
      ...(accountHint ? { accountHint } : {}),
      record,
      ...(target
        ? { claimTarget: { serverId: target.serverId, providerId: target.providerId } }
        : {}),
      primaryHostServerId: winner.serverId,
      primaryHostLabel: winner.hostLabel,
      hostLabels,
      hostServerIds,
    });

    if (!record) continue;
    if (
      !needsConfirmation(record) &&
      (record.status === "claimed" || record.status === "already_checked_in")
    ) {
      doneAgents += 1;
      if (record.rewardAmount !== undefined && record.rewardAmount > 0) {
        const unit = record.rewardUnit || "credits";
        claimedTotals.set(unit, (claimedTotals.get(unit) ?? 0) + record.rewardAmount);
      }
    } else if (record.status === "pending") {
      pendingAgents += 1;
      if (record.rewardAmount !== undefined && record.rewardAmount > 0) {
        const unit = record.rewardUnit || "credits";
        pendingTotals.set(unit, (pendingTotals.get(unit) ?? 0) + record.rewardAmount);
      }
    }

    const bal = record.balanceAfter ?? record.balanceBefore;
    if (bal !== undefined && bal >= 0) {
      const unit = record.balanceUnit || "credits";
      balanceTotals.set(unit, (balanceTotals.get(unit) ?? 0) + bal);
    }
  }

  return {
    hostStatuses,
    accounts,
    onlineHostCount: opts.hosts.filter((h) => h.status === "online").length,
    totalHostCount: opts.hosts.length,
    totalAgents: accounts.length,
    doneAgents,
    pendingAgents,
    pendingTotals,
    claimedTotals,
    balanceTotals,
    totalUnconfiguredRelays,
  };
}

/**
 * Deduplicates raw per-host check-in results by unique (agent + account) for toast counts,
 * preferring the highest-priority real status (e.g. `claimed` over cross-host `already_checked_in`).
 */
export function deduplicateCheckinResults(
  results: readonly FleetAccountCheckinEntry[],
): FleetAccountCheckinEntry[] {
  const byKey = new Map<string, FleetAccountCheckinEntry>();
  const order: string[] = [];

  for (const rec of results) {
    // Different hosts can use the same provider ID without sharing a login.
    const key = rec.dedupKey || `unresolved:${order.length}`;
    const existing = byKey.get(key);
    if (!existing) {
      order.push(key);
      byKey.set(key, rec);
    } else if (compareRecords(rec, existing) > 0) {
      byKey.set(key, rec);
    }
  }

  return order.map((key) => {
    const rec = byKey.get(key)!;
    if (rec.providerKind !== "minimax" || !isUnverifiedCheckin(rec)) return rec;
    // Toast counts are based on status alone, including results from older peers.
    return {
      providerId: rec.providerId,
      providerKind: rec.providerKind,
      dedupKey: rec.dedupKey,
      checkedAt: rec.checkedAt,
      dayKey: rec.dayKey,
      status: "error" as const,
      awaitingConfirmation: true,
      rewardAmount: undefined,
    };
  });
}
