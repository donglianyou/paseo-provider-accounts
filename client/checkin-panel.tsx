import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import {
  CHECKIN_TIME_REGEX,
  type CheckinStateOutput,
  type FleetAccountCheckinEntry,
} from "../shared/contracts";
import {
  buildFleetCheckinOverview,
  desktopAttempt,
  checkinNotice,
  type UnifiedCheckinAccountRow,
} from "./checkin-summary";
import { messages, type Translate } from "./messages";
import type { DesktopProgress, FleetCheckinHostCatalog, FleetHostEntryLike } from "./remote-checkin";
import {
  desktopTargets,
  formatDesktopInstall,
  installDesktopCheckin,
  type DesktopInstallResult,
} from "./trae-checkin-install";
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
  hostStrip: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  hostChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 9,
    paddingVertical: 4,
    maxWidth: "100%",
  },
  hostCard: {
    borderRadius: 9,
    borderWidth: 1,
    padding: 9,
    gap: 7,
  },
  fleetDot: {
    width: 7,
    height: 7,
    borderRadius: 999,
    flexShrink: 0,
  },
  hostName: {
    fontSize: 11,
    fontWeight: "600",
    flexShrink: 1,
  },
  agentList: {
    gap: 6,
  },
  agentRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  agentRowFirst: {
    paddingTop: 0,
    borderTopWidth: 0,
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
  agentHint: {
    fontSize: 11,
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

function resolveAgentVisual(
  record: FleetAccountCheckinEntry | null,
  locale: string,
  t: Translate,
): { label: string; tone: PillTone; detail: string | null } {
  if (!record) {
    return { label: t("checkin.statusNotCheckedToday"), tone: "muted", detail: null };
  }
  const notice = checkinNotice(record, t, locale);
  if (notice) return notice;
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
  desktopProgress: Record<string, DesktopProgress>;
  ensureRuntime: (serverId: string) => Promise<void>;
  compact: boolean;
  theme: PluginTheme;
  onToggleGlobal: (enabled: boolean) => void;
  onSaveScheduleTime: (scheduleTime: string) => void;
  onInspectFleet: () => void;
  onRunFleetAll: () => void;
  runningAccount: boolean;
  onClaim: (serverId: string, providerId: string, label: string) => void;
  onSelectHost?: (serverId: string) => void;
}

function AgentCheckinRow({
  accountRow,
  first,
  multipleOfKind,
  showHosts,
  anyBusy,
  onClaim,
  theme,
}: Pick<CheckinPanelProps, "onClaim" | "theme"> & {
  accountRow: UnifiedCheckinAccountRow;
  first: boolean;
  multipleOfKind: boolean;
  showHosts: boolean;
  anyBusy: boolean;
}) {
  const { t, locale } = useTranslation(messages);
  const target = accountRow.claimTarget;
  const visual = resolveAgentVisual(accountRow.record, locale, t);
  const displayLabel =
    accountRow.aliasLabels.length > 0
      ? `${accountRow.label} / ${accountRow.aliasLabels.join(" / ")}`
      : accountRow.label;
  const handleClaim = useCallback(() => {
    if (target) onClaim(target.serverId, target.providerId, displayLabel);
  }, [target, onClaim, displayLabel]);
  const showHint =
    multipleOfKind &&
    Boolean(accountRow.accountHint) &&
    !displayLabel.toLowerCase().includes(accountRow.accountHint!.toLowerCase());
  const hostTag =
    showHosts && accountRow.hostLabels.length > 0 ? accountRow.hostLabels.join(" / ") : null;
  const detailText = [visual.detail, hostTag].filter(Boolean).join(" · ") || null;

  return (
    <View
      style={[
        panelStyles.agentRow,
        first && panelStyles.agentRowFirst,
        { borderTopColor: theme.colors.border },
      ]}
    >
      <View style={panelStyles.agentLeft}>
        <Text
          accessibilityLanguage={locale}
          style={[panelStyles.agentLabel, { color: theme.colors.foreground }]}
        >
          {displayLabel}
        </Text>
        {showHint ? (
          <Text
            accessibilityLanguage={locale}
            style={[panelStyles.agentHint, { color: theme.colors.foregroundMuted }]}
          >
            {accountRow.accountHint}
          </Text>
        ) : null}
        <StatusPill label={visual.label} tone={visual.tone} theme={theme} />
      </View>
      {detailText ? (
        <Text
          accessibilityLanguage={locale}
          numberOfLines={accountRow.providerKind === "minimax" && target ? undefined : 2}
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
          {detailText}
        </Text>
      ) : null}
      {target ? (
        <ActionButton
          label={
            !accountRow.record || accountRow.record.status === "pending"
              ? t("checkin.claimPointsNow")
              : t("manager.retry")
          }
          icon="CalendarCheck"
          variant="outline"
          size="sm"
          disabled={anyBusy}
          theme={theme}
          onPress={handleClaim}
        />
      ) : null}
    </View>
  );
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
  desktopProgress,
  ensureRuntime,
  compact,
  theme,
  onToggleGlobal,
  onSaveScheduleTime,
  onInspectFleet,
  onRunFleetAll,
  runningAccount,
  onClaim,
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
    hostStatuses,
    uniqueAccounts,
    kindCounts,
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
    const overview = buildFleetCheckinOverview({
      hosts,
      fleetCatalog,
      state,
      pluginHostId,
      todayKey,
    });
    const countsByKind = new Map<string, number>();
    for (const acc of overview.accounts) {
      if (acc.providerKind) {
        countsByKind.set(acc.providerKind, (countsByKind.get(acc.providerKind) ?? 0) + 1);
      }
    }
    return {
      hostStatuses: overview.hostStatuses,
      uniqueAccounts: overview.accounts,
      kindCounts: countsByKind,
      onlineHostCount: overview.onlineHostCount,
      totalHostCount: overview.totalHostCount,
      totalAgents: overview.totalAgents,
      doneAgents: overview.doneAgents,
      pendingAgents: overview.pendingAgents,
      pendingRewardSummary: formatUnitTotals(overview.pendingTotals, locale, "+"),
      claimedRewardSummary: formatUnitTotals(overview.claimedTotals, locale, "+"),
      totalBalanceSummary: formatUnitTotals(overview.balanceTotals, locale),
      totalUnconfiguredRelays: overview.totalUnconfiguredRelays,
    };
  }, [hosts, fleetCatalog, state, pluginHostId, todayKey, locale]);

  const hostErrors = useMemo(
    () =>
      hostStatuses.filter(
        (h) => h.hostStatus === "online" && h.snapshotStatus === "error" && Boolean(h.snapshotError),
      ),
    [hostStatuses],
  );
  const showHostStrip =
    hostStatuses.length > 1 ||
    hostStatuses.some((h) => h.hostStatus !== "online" || h.snapshotStatus === "error");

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
  const desktops = useMemo(() => desktopTargets(fleetCatalog), [fleetCatalog]);
  const resultStyle = useMemo(() => ({ color: theme.colors.foreground }), [theme.colors.foreground]);
  const desktopColors = useMemo(() => ({
    normal: resultStyle,
    warning: { color: theme.colors.statusWarning },
    success: { color: theme.colors.statusSuccess },
  }), [resultStyle, theme.colors.statusWarning, theme.colors.statusSuccess]);
  const progressLabels = {
    sending: t("checkin.traeSending"),
    waiting: t("checkin.traeWaiting"),
    connected: t("checkin.traeConnected"),
    retrying: t("checkin.traeRetrying"),
    unconfirmed: t("checkin.traeUnconfirmed"),
  };
  const [installing, setInstalling] = useState(false);
  const [installResults, setInstallResults] = useState<Record<string, DesktopInstallResult>>({});
  const runAll = useCallback(() => {
    setInstallResults({});
    onRunFleetAll();
  }, [onRunFleetAll]);
  const installDesktops = useCallback(async () => {
    setInstalling(true);
    setInstallResults({});
    try {
      await Promise.all(desktops.map(async (host) => {
        const result = await installDesktopCheckin(host, ensureRuntime);
        setInstallResults((prev) => ({ ...prev, [host.serverId]: result }));
      }));
    } finally {
      setInstalling(false);
    }
  }, [desktops, ensureRuntime]);
  const anyBusy = installing || savingSettings || inspectingFleet || runningFleet || runningAccount;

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
              {desktops.length > 0 ? (
                <ActionButton
                  label={t("checkin.installTrae")}
                  variant="outline"
                  size="sm"
                  disabled={anyBusy}
                  loading={installing}
                  theme={theme}
                  onPress={installDesktops}
                />
              ) : null}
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
                onPress={runAll}
              />
            </View>
          </View>

          {hosts.map((host) => {
            if (installing || installResults[host.serverId]) return null;
            const progress = desktopAttempt(state, host.serverId, desktopProgress[host.serverId], runningFleet);
            if (!progress) return null;
            let tone: keyof typeof desktopColors = "normal";
            let label: string;
            if (typeof progress === "string") {
              label = progressLabels[progress];
            } else if ("error" in progress) {
              tone = "warning";
              label = progress.error;
            } else {
              const visual = resolveAgentVisual(progress.record, locale, t);
              const done = visual.tone === "success";
              tone = done ? "success" : "warning";
              label = [visual.label, visual.detail, done ? t("checkin.traeCanClose") : null]
                .filter(Boolean).join(" · ");
            }
            return (
              <Text key={host.serverId} accessibilityLanguage={locale} style={desktopColors[tone]}>
                {host.label} · TRAE CN · {label}
              </Text>
            );
          })}
          {desktops.map((host) => {
            const result = installResults[host.serverId];
            if (!result && !installing) return null;
            return (
              <Text key={host.serverId} accessibilityLanguage={locale} style={resultStyle}>
                {formatDesktopInstall(host.hostLabel, result, t)}
              </Text>
            );
          })}
          {isLocalHost && showTimeError ? (
            <Text
              accessibilityLanguage={locale}
              style={[panelStyles.errorText, { color: theme.colors.statusDanger }]}
            >
              {t("checkin.invalidTimeFormat")}
            </Text>
          ) : null}

          {hostStatuses.length > 0 || uniqueAccounts.length > 0 ? (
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
                  {showHostStrip ? (
                    <View style={panelStyles.hostStrip}>
                      {hostStatuses.map((hostItem) => {
                        const selected = hostItem.serverId === activeHostId;
                        const isOffline = hostItem.hostStatus !== "online";
                        const hasError = !isOffline && hostItem.snapshotStatus === "error";
                        const dotColor = isOffline
                          ? theme.colors.foregroundMuted
                          : hasError
                            ? theme.colors.statusDanger
                            : theme.colors.statusSuccess;
                        const chipSuffix = isOffline
                          ? ` · ${t("checkin.fleetHostOffline")}`
                          : hasError
                            ? ` · ${t("checkin.fleetHostError")}`
                            : "";
                        return (
                          <Pressable
                            key={hostItem.serverId}
                            accessibilityRole="button"
                            onPress={() => onSelectHost?.(hostItem.serverId)}
                            style={({ pressed }) => [
                              panelStyles.hostChip,
                              compact && { minHeight: 34 },
                              {
                                backgroundColor: selected
                                  ? theme.colors.surface2
                                  : theme.colors.surface1,
                                borderColor: selected
                                  ? theme.colors.accent
                                  : hasError
                                    ? theme.colors.statusDanger
                                    : theme.colors.border,
                                opacity: pressed ? 0.78 : 1,
                              },
                            ]}
                          >
                            <View style={[panelStyles.fleetDot, { backgroundColor: dotColor }]} />
                            <Text
                              accessibilityLanguage={locale}
                              style={[
                                panelStyles.hostName,
                                {
                                  color: hasError
                                    ? theme.colors.statusDanger
                                    : isOffline
                                      ? theme.colors.foregroundMuted
                                      : theme.colors.foreground,
                                },
                              ]}
                            >
                              {`${hostItem.hostLabel}${chipSuffix}`}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}

                  {hostErrors.map((errHost) => (
                    <Text
                      key={`err:${errHost.serverId}`}
                      accessibilityLanguage={locale}
                      numberOfLines={3}
                      style={[panelStyles.emptyHostText, { color: theme.colors.statusDanger }]}
                    >
                      {`${errHost.hostLabel}: ${errHost.snapshotError}`}
                    </Text>
                  ))}

                  {uniqueAccounts.length > 0 ? (
                    <View
                      style={[
                        panelStyles.hostCard,
                        {
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <View style={panelStyles.agentList}>
                        {uniqueAccounts.map((accountRow, index) => (
                          <AgentCheckinRow
                            key={accountRow.key}
                            accountRow={accountRow}
                            first={index === 0}
                            multipleOfKind={Boolean(
                              accountRow.providerKind &&
                              (kindCounts.get(accountRow.providerKind) ?? 0) > 1,
                            )}
                            showHosts={totalHostCount > 1}
                            anyBusy={anyBusy}
                            onClaim={onClaim}
                            theme={theme}
                          />
                        ))}
                      </View>
                    </View>
                  ) : (
                    <Text
                      accessibilityLanguage={locale}
                      style={[panelStyles.emptyHostText, { color: theme.colors.foregroundMuted }]}
                    >
                      {t("checkin.fleetNoAgentsOnHost")}
                    </Text>
                  )}
                </View>
              ) : null}
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}
