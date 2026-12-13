import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import {
  CHECKIN_TIME_REGEX,
  type CheckinStateOutput,
  type FleetAccountCheckinEntry,
  type FleetHostCheckinSnapshot,
} from "../shared/contracts";
import { messages, type Translate } from "./messages";
import type { FleetCheckinHostCatalog, FleetHostEntryLike } from "./remote-checkin";
import { ActionButton, MetaChip, StatusPill, type PillTone } from "./ui-kit";

const panelStyles = StyleSheet.create({
  card: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  titleGroup: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 7,
    flex: 1,
    minWidth: 180,
  },
  title: {
    fontSize: 13,
    fontWeight: "600",
  },
  summaryRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  controlsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  controlsRowCompact: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 10,
  },
  scheduleGroup: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  scheduleLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  timeInput: {
    minHeight: 44,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 13,
    minWidth: 74,
    width: 78,
    textAlign: "center",
  },
  hintText: {
    fontSize: 12,
    lineHeight: 18,
  },
  errorText: {
    fontSize: 11,
    lineHeight: 16,
  },
  runActionWrap: {
    maxWidth: "100%",
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  fleetBox: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 10,
    gap: 8,
  },
  fleetHeader: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  fleetHeaderRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  fleetTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  fleetToggleLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  hostList: {
    gap: 8,
  },
  hostCard: {
    borderRadius: 9,
    borderWidth: 1,
    padding: 9,
    gap: 7,
  },
  hostHeaderRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  hostTitleWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
    minWidth: 0,
  },
  fleetDot: {
    width: 7,
    height: 7,
    borderRadius: 999,
    flexShrink: 0,
  },
  hostName: {
    fontSize: 12,
    fontWeight: "600",
    flexShrink: 1,
  },
  hostMeta: {
    fontSize: 11,
    fontWeight: "500",
    flexShrink: 1,
  },
  agentList: {
    gap: 5,
  },
  agentRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    paddingTop: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  agentLeft: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
    minWidth: 0,
  },
  agentLabel: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1,
  },
  agentDetail: {
    fontSize: 11,
    lineHeight: 16,
    flexShrink: 1,
  },
  emptyHostText: {
    fontSize: 11,
    lineHeight: 16,
  },
});

function formatCheckinDateTime(
  iso: string | null | undefined,
  locale: string,
  timezone?: string,
): string | null {
  if (!iso) return null;
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return null;
    return new Intl.DateTimeFormat(locale, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      ...(timezone ? { timeZone: timezone } : {}),
    }).format(date);
  } catch {
    try {
      return new Date(iso).toLocaleString(locale);
    } catch {
      return iso;
    }
  }
}

function formatAmount(amount: number, unit: string | undefined, locale: string): string {
  const formatted = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(amount);
  if (unit === "USD") return `$${formatted}`;
  return `${formatted}${unit ? ` ${unit}` : ""}`;
}

function formatUnitTotals(totals: Map<string, number>, locale: string, prefix = ""): string | null {
  if (totals.size === 0) return null;
  const parts: string[] = [];
  for (const [unit, amount] of totals) {
    parts.push(`${prefix}${formatAmount(amount, unit, locale)}`);
  }
  return parts.join(" · ");
}

function dedupKeyForRecord(serverId: string, rec: FleetAccountCheckinEntry): string {
  return rec.dedupKey || `${serverId}:${rec.providerId}`;
}

interface FleetAgentRowDisplay {
  providerId: string;
  label: string;
  record: FleetAccountCheckinEntry | null;
}

interface FleetHostRowDisplay {
  serverId: string;
  hostLabel: string;
  hostStatus: string;
  snapshotStatus: FleetHostCheckinSnapshot["status"] | null;
  snapshotError?: string;
  agents: FleetAgentRowDisplay[];
  doneCount: number;
  pendingCount: number;
  rewardSummary: string | null;
}

function resolveAgentVisual(
  record: FleetAccountCheckinEntry | null,
  locale: string,
  t: Translate,
): { label: string; tone: PillTone; detail: string | null } {
  if (!record) {
    return { label: t("checkin.statusNotCheckedToday"), tone: "muted", detail: null };
  }
  const reward =
    record.rewardAmount !== undefined
      ? formatAmount(record.rewardAmount, record.rewardUnit, locale)
      : null;
  const balance =
    record.balanceBefore !== undefined &&
    record.balanceAfter !== undefined &&
    record.balanceAfter !== record.balanceBefore
      ? `${formatAmount(record.balanceBefore, record.balanceUnit, locale)} → ${formatAmount(record.balanceAfter, record.balanceUnit, locale)}`
      : (record.balanceAfter ?? record.balanceBefore) !== undefined
        ? t("checkin.balanceLabel", {
            balance: formatAmount(
              (record.balanceAfter ?? record.balanceBefore)!,
              record.balanceUnit,
              locale,
            ),
          })
        : null;
  const streak =
    record.streakDays !== undefined && record.streakDays > 0
      ? t("checkin.streakDays", { days: record.streakDays })
      : null;
  const shared = record.sharedWithHostLabel
    ? t("checkin.sharedWithHost", { host: record.sharedWithHostLabel })
    : null;

  switch (record.status) {
    case "pending":
      return {
        label: t("checkin.statusPending"),
        tone: "accent",
        detail: [reward ? `+${reward}` : null, balance, streak].filter(Boolean).join(" · ") || null,
      };
    case "claimed":
      return {
        label: reward ? t("checkin.statusClaimedReward", { reward }) : t("checkin.statusClaimed"),
        tone: "success",
        detail: [balance, streak, shared].filter(Boolean).join(" · ") || null,
      };
    case "already_checked_in":
      return {
        label: t("checkin.statusAlreadyCheckedIn"),
        tone: "success",
        detail:
          [reward ? `+${reward}` : null, balance, streak, shared].filter(Boolean).join(" · ") ||
          null,
      };
    case "no_campaign":
      return { label: t("checkin.statusNoCampaign"), tone: "muted", detail: balance };
    case "auth_expired":
      return {
        label: t("checkin.statusAuthExpired"),
        tone: "warning",
        detail: record.message?.trim() || null,
      };
    case "blocked":
      return {
        label: t("checkin.statusBlocked"),
        tone: "danger",
        detail: [balance, record.message?.trim() || null].filter(Boolean).join(" · ") || null,
      };
    case "unsupported":
      return {
        label: t("checkin.statusUnsupported"),
        tone: "muted",
        detail: record.message?.trim() || null,
      };
    default:
      return {
        label: t("checkin.statusError"),
        tone: "danger",
        detail: [balance, record.message?.trim() || null].filter(Boolean).join(" · ") || null,
      };
  }
}

function summarizeHostRewards(
  agents: readonly FleetAgentRowDisplay[],
  locale: string,
): string | null {
  const totals = new Map<string, number>();
  const seen = new Set<string>();
  for (const agent of agents) {
    const rec = agent.record;
    if (!rec) continue;
    if (rec.status !== "claimed" && rec.status !== "already_checked_in") continue;
    if (rec.rewardAmount === undefined || rec.rewardAmount <= 0) continue;
    const key = rec.dedupKey || agent.providerId;
    if (seen.has(key)) continue;
    seen.add(key);
    const unit = rec.rewardUnit || "credits";
    totals.set(unit, (totals.get(unit) ?? 0) + rec.rewardAmount);
  }
  return formatUnitTotals(totals, locale, "+");
}

export interface CheckinPanelProps {
  hosts: readonly FleetHostEntryLike[];
  fleetCatalog: readonly FleetCheckinHostCatalog[];
  state: CheckinStateOutput | null;
  pluginHostId: string;
  pluginHostLabel: string;
  activeHostId: string;
  activeHostLabel: string;
  isLocalHost: boolean;
  loading: boolean;
  savingSettings: boolean;
  inspectingFleet: boolean;
  runningFleet: boolean;
  compact: boolean;
  theme: PluginTheme;
  onToggleGlobal: (enabled: boolean) => void;
  onSaveScheduleTime: (scheduleTime: string) => void;
  onInspectFleet: () => void;
  onRunFleetAll: () => void;
  onSelectHost?: (serverId: string) => void;
}

export function CheckinPanel({
  hosts,
  fleetCatalog,
  state,
  pluginHostId,
  pluginHostLabel,
  activeHostId,
  activeHostLabel,
  isLocalHost,
  loading,
  savingSettings,
  inspectingFleet,
  runningFleet,
  compact,
  theme,
  onToggleGlobal,
  onSaveScheduleTime,
  onInspectFleet,
  onRunFleetAll,
  onSelectHost,
}: CheckinPanelProps) {
  const { t, locale } = useTranslation(messages);
  const [timeDraft, setTimeDraft] = useState(state?.scheduleTime ?? "10:05");
  const [detailsExpanded, setDetailsExpanded] = useState(false);

  useEffect(() => {
    if (state?.scheduleTime) {
      setTimeDraft(state.scheduleTime);
    }
  }, [state?.scheduleTime]);

  const todayKey = state?.todayKey;

  const {
    hostRows,
    onlineHostCount,
    totalHostCount,
    totalAgents,
    doneAgents,
    pendingAgents,
    pendingRewardSummary,
    claimedRewardSummary,
    totalBalanceSummary,
    totalUnconfiguredRelays,
  } = useMemo(() => {
    const catalogById = new Map(fleetCatalog.map((item) => [item.serverId, item]));
    const rows: FleetHostRowDisplay[] = [];

    const claimedTotals = new Map<string, number>();
    const seenClaimedKeys = new Set<string>();
    const pendingTotals = new Map<string, number>();
    const seenPendingKeys = new Set<string>();
    const balanceTotals = new Map<string, number>();
    const seenBalanceKeys = new Set<string>();

    let allAgentsCount = 0;
    let allDoneCount = 0;
    let allPendingCount = 0;
    let unconfiguredRelays = 0;

    for (const hostItem of hosts) {
      const cat = catalogById.get(hostItem.serverId);
      const snap = state?.fleetHosts?.[hostItem.serverId];
      unconfiguredRelays += cat?.relayUnconfiguredCount ?? 0;

      // Build today's record lookup for this host.
      const recordById = new Map<string, FleetAccountCheckinEntry>();
      if (snap && (!todayKey || snap.dayKey === todayKey)) {
        for (const rec of snap.records) {
          recordById.set(rec.providerId, rec);
        }
      }
      // Plugin host's live records overlay persisted fleet snapshot so scheduled/single runs show immediately.
      if (hostItem.serverId === pluginHostId && state?.records) {
        for (const [id, rec] of Object.entries(state.records)) {
          if (todayKey && rec.dayKey !== todayKey) continue;
          const prev = recordById.get(id);
          recordById.set(id, {
            ...rec,
            ...(prev?.label ? { label: prev.label } : {}),
            ...(prev?.sharedWithHostLabel ? { sharedWithHostLabel: prev.sharedWithHostLabel } : {}),
          });
        }
      }

      const agents: FleetAgentRowDisplay[] = [];
      const seenAgentIds = new Set<string>();
      if (cat && cat.agents.length > 0) {
        for (const agent of cat.agents) {
          seenAgentIds.add(agent.providerId);
          agents.push({
            providerId: agent.providerId,
            label: agent.label,
            record: recordById.get(agent.providerId) ?? null,
          });
        }
      }
      // If catalog hasn't loaded yet (or host is offline), show records from today's snapshot.
      if (!cat) {
        for (const [providerId, rec] of recordById) {
          if (seenAgentIds.has(providerId)) continue;
          seenAgentIds.add(providerId);
          agents.push({
            providerId,
            label: rec.label || providerId,
            record: rec,
          });
        }
      }

      let hostDone = 0;
      let hostPending = 0;
      for (const agent of agents) {
        const rec = agent.record;
        if (!rec) continue;
        const dKey = dedupKeyForRecord(hostItem.serverId, rec);
        if (rec.status === "claimed" || rec.status === "already_checked_in") {
          hostDone += 1;
          if (rec.rewardAmount !== undefined && rec.rewardAmount > 0 && !seenClaimedKeys.has(dKey)) {
            seenClaimedKeys.add(dKey);
            const unit = rec.rewardUnit || "credits";
            claimedTotals.set(unit, (claimedTotals.get(unit) ?? 0) + rec.rewardAmount);
          }
        } else if (rec.status === "pending") {
          hostPending += 1;
          if (rec.rewardAmount !== undefined && rec.rewardAmount > 0 && !seenPendingKeys.has(dKey)) {
            seenPendingKeys.add(dKey);
            const unit = rec.rewardUnit || "credits";
            pendingTotals.set(unit, (pendingTotals.get(unit) ?? 0) + rec.rewardAmount);
          }
        }
        const bal = rec.balanceAfter ?? rec.balanceBefore;
        if (bal !== undefined && bal >= 0 && !seenBalanceKeys.has(dKey)) {
          seenBalanceKeys.add(dKey);
          const unit = rec.balanceUnit || "credits";
          balanceTotals.set(unit, (balanceTotals.get(unit) ?? 0) + bal);
        }
      }

      allAgentsCount += agents.length;
      allDoneCount += hostDone;
      allPendingCount += hostPending;

      const snapIsToday = Boolean(snap && (!todayKey || snap.dayKey === todayKey));
      rows.push({
        serverId: hostItem.serverId,
        hostLabel: hostItem.label,
        hostStatus: hostItem.status,
        snapshotStatus: snapIsToday ? (snap?.status ?? null) : null,
        snapshotError: snapIsToday ? snap?.error : undefined,
        agents,
        doneCount: hostDone,
        pendingCount: hostPending,
        rewardSummary: summarizeHostRewards(agents, locale),
      });
    }

    return {
      hostRows: rows,
      onlineHostCount: hosts.filter((h) => h.status === "online").length,
      totalHostCount: hosts.length,
      totalAgents: allAgentsCount,
      doneAgents: allDoneCount,
      pendingAgents: allPendingCount,
      pendingRewardSummary: formatUnitTotals(pendingTotals, locale, "+"),
      claimedRewardSummary: formatUnitTotals(claimedTotals, locale, "+"),
      totalBalanceSummary: formatUnitTotals(balanceTotals, locale),
      totalUnconfiguredRelays: unconfiguredRelays,
    };
  }, [hosts, fleetCatalog, state, pluginHostId, todayKey, locale]);

  const nextRunText = useMemo(
    () => formatCheckinDateTime(state?.nextRunAt, locale, state?.timezone),
    [state?.nextRunAt, locale, state?.timezone],
  );
  const lastRunIso = useMemo(() => {
    const a = state?.fleetLastRunAt;
    const b = state?.lastSweepAt;
    if (a && b) return Date.parse(a) >= Date.parse(b) ? a : b;
    return a ?? b ?? null;
  }, [state?.fleetLastRunAt, state?.lastSweepAt]);
  const lastRunText = useMemo(
    () => formatCheckinDateTime(lastRunIso, locale, state?.timezone),
    [lastRunIso, locale, state?.timezone],
  );

  const trimmedTime = timeDraft.trim();
  const timeValid = CHECKIN_TIME_REGEX.test(trimmedTime);
  const timeModified = Boolean(state && trimmedTime !== state.scheduleTime);
  const showTimeError = timeDraft.length > 0 && !timeValid;
  const anyBusy = savingSettings || inspectingFleet || runningFleet;

  let pillLabel = t("checkin.paused");
  let pillTone: PillTone = "muted";
  if (loading && !state) {
    pillLabel = t("checkin.loading");
    pillTone = "muted";
  } else if (!state) {
    pillLabel = t("checkin.unavailable");
    pillTone = "warning";
  } else if (state.enabled) {
    pillLabel = t("checkin.enabled");
    pillTone = "success";
  }

  return (
    <View
      style={[
        panelStyles.card,
        {
          backgroundColor: theme.colors.surface1,
          borderColor:
            onlineHostCount > 0 && (state?.enabled || !isLocalHost)
              ? theme.colors.accent
              : theme.colors.border,
        },
      ]}
    >
      <View style={panelStyles.headerRow}>
        <View style={panelStyles.titleGroup}>
          <Icon name="CalendarCheck" size={15} color={theme.colors.accent} />
          <Text
            accessibilityLanguage={locale}
            style={[panelStyles.title, { color: theme.colors.foreground }]}
          >
            {t("checkin.title")}
          </Text>
          <StatusPill label={pillLabel} tone={pillTone} theme={theme} />
          {!isLocalHost && onlineHostCount > 0 ? (
            <StatusPill label={t("checkin.remoteReady")} tone="accent" theme={theme} />
          ) : null}
        </View>
        {isLocalHost && state ? (
          <Switch
            value={state.enabled}
            disabled={anyBusy}
            trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
            thumbColor="#ffffff"
            onValueChange={onToggleGlobal}
          />
        ) : null}
      </View>

      {isLocalHost && loading && !state ? (
        <Text
          accessibilityLanguage={locale}
          style={[panelStyles.hintText, { color: theme.colors.foregroundMuted }]}
        >
          {t("checkin.loadingState")}
        </Text>
      ) : isLocalHost && !state ? (
        <Text
          accessibilityLanguage={locale}
          style={[panelStyles.hintText, { color: theme.colors.foregroundMuted }]}
        >
          {t("checkin.unavailableHint")}
        </Text>
      ) : (
        <>
          <View style={panelStyles.summaryRow}>
            <MetaChip
              icon="Server"
              text={
                totalHostCount > 1
                  ? t("checkin.fleetSupportedSummary", {
                      count: totalAgents,
                      online: onlineHostCount,
                      hosts: totalHostCount,
                    })
                  : t("checkin.supportedAccountsCount", { count: totalAgents })
              }
              theme={theme}
            />
            {totalAgents > 0 ? (
              <MetaChip
                icon="CheckCircle2"
                text={t("checkin.checkedTodaySummary", {
                  done: doneAgents,
                  total: totalAgents,
                })}
                theme={theme}
              />
            ) : null}
            {pendingAgents > 0 ? (
              <MetaChip
                icon="Gift"
                text={
                  pendingRewardSummary
                    ? t("checkin.fleetPendingWithReward", {
                        count: pendingAgents,
                        reward: pendingRewardSummary,
                      })
                    : t("checkin.pendingSummary", { count: pendingAgents })
                }
                tone="accent"
                theme={theme}
              />
            ) : null}
            {claimedRewardSummary ? (
              <MetaChip
                icon="Sparkles"
                text={t("checkin.pointsGainedToday", { reward: claimedRewardSummary })}
                tone="success"
                theme={theme}
              />
            ) : null}
            {totalBalanceSummary ? (
              <MetaChip
                icon="Activity"
                text={t("checkin.fleetTotalBalance", { balance: totalBalanceSummary })}
                theme={theme}
              />
            ) : null}
            {nextRunText && state?.enabled ? (
              <MetaChip
                icon="Clock"
                text={t("checkin.nextRun", { time: nextRunText })}
                theme={theme}
              />
            ) : null}
            {lastRunText ? (
              <MetaChip
                icon="RefreshCw"
                text={t("checkin.lastSweep", { time: lastRunText })}
                theme={theme}
              />
            ) : null}
          </View>

          {!isLocalHost ? (
            <Text
              accessibilityLanguage={locale}
              style={[panelStyles.hintText, { color: theme.colors.foregroundMuted }]}
            >
              {t("checkin.remoteHint", { host: activeHostLabel, pluginHost: pluginHostLabel })}
            </Text>
          ) : null}

          {totalAgents === 0 && totalUnconfiguredRelays > 0 ? (
            <Text
              accessibilityLanguage={locale}
              style={[panelStyles.hintText, { color: theme.colors.foregroundMuted }]}
            >
              {t("checkin.configureRelayHint")}
            </Text>
          ) : null}

          <View style={compact ? panelStyles.controlsRowCompact : panelStyles.controlsRow}>
            {isLocalHost && state ? (
              <View style={panelStyles.scheduleGroup}>
                <Text
                  accessibilityLanguage={locale}
                  style={[panelStyles.scheduleLabel, { color: theme.colors.foreground }]}
                >
                  {t("checkin.dailyTimeLabel")}
                </Text>
                <TextInput
                  value={timeDraft}
                  onChangeText={setTimeDraft}
                  placeholder="10:05"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  maxLength={5}
                  editable={!anyBusy}
                  style={[
                    panelStyles.timeInput,
                    {
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface0,
                      borderColor: showTimeError
                        ? theme.colors.statusDanger
                        : theme.colors.border,
                    },
                  ]}
                />
                <MetaChip icon="Clock" text={state.timezone} theme={theme} />
                {timeModified ? (
                  <ActionButton
                    label={t("checkin.saveTime")}
                    icon="Check"
                    variant="secondary"
                    size="sm"
                    disabled={!timeValid || inspectingFleet || runningFleet}
                    loading={savingSettings}
                    theme={theme}
                    onPress={() => {
                      if (timeValid) onSaveScheduleTime(trimmedTime);
                    }}
                  />
                ) : null}
              </View>
            ) : null}

            <View style={panelStyles.runActionWrap}>
              <ActionButton
                label={totalHostCount > 1 ? t("checkin.fleetInspectAll") : t("checkin.inspectAll")}
                icon="RefreshCw"
                variant="outline"
                size="sm"
                loading={inspectingFleet}
                disabled={anyBusy || onlineHostCount === 0}
                theme={theme}
                onPress={onInspectFleet}
              />
              <ActionButton
                label={t("checkin.runFleetAll")}
                icon="Play"
                variant="primary"
                size="sm"
                loading={runningFleet}
                disabled={anyBusy || onlineHostCount === 0}
                theme={theme}
                onPress={onRunFleetAll}
              />
            </View>
          </View>

          {isLocalHost && showTimeError ? (
            <Text
              accessibilityLanguage={locale}
              style={[panelStyles.errorText, { color: theme.colors.statusDanger }]}
            >
              {t("checkin.invalidTimeFormat")}
            </Text>
          ) : null}

          {hostRows.length > 0 ? (
            <View
              style={[
                panelStyles.fleetBox,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: detailsExpanded }}
                onPress={() => setDetailsExpanded((expanded) => !expanded)}
                style={({ pressed }) => [
                  panelStyles.fleetHeader,
                  compact && { minHeight: 36 },
                  { opacity: pressed ? 0.78 : 1 },
                ]}
              >
                <Text
                  accessibilityLanguage={locale}
                  style={[panelStyles.fleetTitle, { color: theme.colors.foreground }]}
                >
                  {t("checkin.fleetAgentsTitle")}
                </Text>
                <View style={panelStyles.fleetHeaderRight}>
                  <Text
                    accessibilityLanguage={locale}
                    style={[panelStyles.fleetToggleLabel, { color: theme.colors.accent }]}
                  >
                    {detailsExpanded ? t("checkin.collapseDetails") : t("checkin.expandDetails")}
                  </Text>
                  <Icon
                    name={detailsExpanded ? "ChevronUp" : "ChevronDown"}
                    size={14}
                    color={theme.colors.accent}
                  />
                </View>
              </Pressable>

              {detailsExpanded ? (
                <View style={panelStyles.hostList}>
                {hostRows.map((row) => {
                  const selected = row.serverId === activeHostId;
                  const isOffline = row.hostStatus !== "online";
                  const hasError = !isOffline && row.snapshotStatus === "error";
                  const dotColor = isOffline
                    ? theme.colors.foregroundMuted
                    : hasError
                      ? theme.colors.statusDanger
                      : theme.colors.statusSuccess;

                  const summaryParts: string[] = [];
                  if (isOffline) {
                    summaryParts.push(t("checkin.fleetHostOffline"));
                  } else if (hasError) {
                    summaryParts.push(t("checkin.fleetHostError"));
                  }
                  if (row.agents.length > 0) {
                    summaryParts.push(
                      t("checkin.fleetHostSummary", {
                        done: row.doneCount,
                        total: row.agents.length,
                      }),
                    );
                    if (row.pendingCount > 0) {
                      summaryParts.push(t("checkin.pendingSummary", { count: row.pendingCount }));
                    }
                    if (row.rewardSummary) {
                      summaryParts.push(row.rewardSummary);
                    }
                  } else if (!isOffline && !hasError) {
                    summaryParts.push(t("checkin.fleetNoAgentsOnHost"));
                  }

                  return (
                    <View
                      key={row.serverId}
                      style={[
                        panelStyles.hostCard,
                        {
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => onSelectHost?.(row.serverId)}
                        style={({ pressed }) => [
                          panelStyles.hostHeaderRow,
                          { opacity: pressed ? 0.78 : 1 },
                        ]}
                      >
                        <View style={panelStyles.hostTitleWrap}>
                          <View style={[panelStyles.fleetDot, { backgroundColor: dotColor }]} />
                          <Text
                            accessibilityLanguage={locale}
                            style={[panelStyles.hostName, { color: theme.colors.foreground }]}
                          >
                            {row.hostLabel}
                          </Text>
                        </View>
                        <Text
                          accessibilityLanguage={locale}
                          style={[
                            panelStyles.hostMeta,
                            {
                              color: hasError
                                ? theme.colors.statusDanger
                                : theme.colors.foregroundMuted,
                            },
                          ]}
                        >
                          {summaryParts.join(" · ")}
                        </Text>
                      </Pressable>

                      {hasError && row.snapshotError ? (
                        <Text
                          accessibilityLanguage={locale}
                          numberOfLines={3}
                          style={[panelStyles.emptyHostText, { color: theme.colors.statusDanger }]}
                        >
                          {row.snapshotError}
                        </Text>
                      ) : null}

                      {row.agents.length > 0 ? (
                        <View style={panelStyles.agentList}>
                          {row.agents.map((agent) => {
                            const visual = resolveAgentVisual(agent.record, locale, t);
                            return (
                              <View
                                key={`${row.serverId}:${agent.providerId}`}
                                style={[
                                  panelStyles.agentRow,
                                  { borderTopColor: theme.colors.border },
                                ]}
                              >
                                <View style={panelStyles.agentLeft}>
                                  <Text
                                    accessibilityLanguage={locale}
                                    style={[
                                      panelStyles.agentLabel,
                                      { color: theme.colors.foreground },
                                    ]}
                                  >
                                    {agent.label}
                                  </Text>
                                  <StatusPill
                                    label={visual.label}
                                    tone={visual.tone}
                                    theme={theme}
                                  />
                                </View>
                                {visual.detail ? (
                                  <Text
                                    accessibilityLanguage={locale}
                                    numberOfLines={2}
                                    style={[
                                      panelStyles.agentDetail,
                                      {
                                        color:
                                          visual.tone === "danger"
                                            ? theme.colors.statusDanger
                                            : visual.tone === "warning"
                                              ? theme.colors.statusWarning
                                              : theme.colors.foregroundMuted,
                                      },
                                    ]}
                                  >
                                    {visual.detail}
                                  </Text>
                                ) : null}
                              </View>
                            );
                          })}
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </View>
              ) : null}
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}
