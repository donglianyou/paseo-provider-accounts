import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import {
  CHECKIN_TIME_REGEX,
  getAccountCheckinCapability,
  isRelayAccountKind,
  type CheckinStateOutput,
  type FleetAccountCheckinEntry,
  type FleetHostCheckinSnapshot,
  type ManagedAccount,
} from "../shared/contracts";
import { messages } from "./messages";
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
  fleetTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  fleetTime: {
    fontSize: 11,
  },
  fleetGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  fleetPill: {
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  fleetDot: {
    width: 7,
    height: 7,
    borderRadius: 999,
  },
  fleetPillText: {
    fontSize: 11,
    fontWeight: "500",
    flexShrink: 1,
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

function summarizeRewardsByUnit(
  records: readonly FleetAccountCheckinEntry[],
  todayKey: string | undefined,
  locale: string,
): string | null {
  const totals = new Map<string, number>();
  const seenDedupKeys = new Set<string>();
  for (const rec of records) {
    if (todayKey && rec.dayKey !== todayKey) continue;
    if (rec.status !== "claimed" && rec.status !== "already_checked_in") continue;
    if (rec.rewardAmount === undefined || rec.rewardAmount <= 0) continue;
    if (rec.dedupKey) {
      if (seenDedupKeys.has(rec.dedupKey)) continue;
      seenDedupKeys.add(rec.dedupKey);
    }
    const unit = rec.rewardUnit || "credits";
    totals.set(unit, (totals.get(unit) ?? 0) + rec.rewardAmount);
  }
  if (totals.size === 0) return null;
  const parts: string[] = [];
  for (const [unit, amount] of totals) {
    const formatted = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(amount);
    parts.push(unit === "USD" ? `+$${formatted}` : `+${formatted} ${unit}`);
  }
  return parts.join(" · ");
}

export interface CheckinPanelProps {
  accounts: readonly ManagedAccount[];
  state: CheckinStateOutput | null;
  activeHostId: string;
  activeHostLabel: string;
  pluginHostLabel: string;
  isLocalHost: boolean;
  hostOnline: boolean;
  hostRecords: Readonly<Record<string, FleetAccountCheckinEntry>>;
  hostCount: number;
  loading: boolean;
  savingSettings: boolean;
  runningAll: boolean;
  inspectingAll: boolean;
  runningFleet: boolean;
  compact: boolean;
  theme: PluginTheme;
  onToggleGlobal: (enabled: boolean) => void;
  onSaveScheduleTime: (scheduleTime: string) => void;
  onRunAll: () => void;
  onInspectAll: () => void;
  onRunFleetAll?: () => void;
  onSelectHost?: (serverId: string) => void;
}

export function CheckinPanel({
  accounts,
  state,
  activeHostId,
  activeHostLabel,
  pluginHostLabel,
  isLocalHost,
  hostOnline,
  hostRecords,
  hostCount,
  loading,
  savingSettings,
  runningAll,
  inspectingAll,
  runningFleet,
  compact,
  theme,
  onToggleGlobal,
  onSaveScheduleTime,
  onRunAll,
  onInspectAll,
  onRunFleetAll,
  onSelectHost,
}: CheckinPanelProps) {
  const { t, locale } = useTranslation(messages);
  const [timeDraft, setTimeDraft] = useState(state?.scheduleTime ?? "10:05");

  useEffect(() => {
    if (state?.scheduleTime) {
      setTimeDraft(state.scheduleTime);
    }
  }, [state?.scheduleTime]);

  const capableAccounts = useMemo(
    () => accounts.filter((account) => getAccountCheckinCapability(account).supported),
    [accounts],
  );

  const relayWithoutConfigCount = useMemo(
    () =>
      accounts.filter((account) => isRelayAccountKind(account) && !account.hasRelayCheckinConfig)
        .length,
    [accounts],
  );

  const todayKey = state?.todayKey;

  const { checkedTodayCount, pendingCount, hostPointsSummary } = useMemo(() => {
    let done = 0;
    let pending = 0;
    const matchedRecords: FleetAccountCheckinEntry[] = [];
    for (const account of capableAccounts) {
      const record = hostRecords[account.id];
      if (!record) continue;
      if (todayKey && record.dayKey !== todayKey) continue;
      matchedRecords.push(record);
      if (record.status === "claimed" || record.status === "already_checked_in") {
        done += 1;
      } else if (record.status === "pending") {
        pending += 1;
      }
    }
    return {
      checkedTodayCount: done,
      pendingCount: pending,
      hostPointsSummary: summarizeRewardsByUnit(matchedRecords, todayKey, locale),
    };
  }, [capableAccounts, hostRecords, todayKey, locale]);

  const activeFleetSnapshot = state?.fleetHosts?.[activeHostId];
  const fleetSnapshots = useMemo<FleetHostCheckinSnapshot[]>(() => {
    if (!state?.fleetHosts) return [];
    return Object.values(state.fleetHosts);
  }, [state?.fleetHosts]);

  const nextRunText = useMemo(
    () => formatCheckinDateTime(state?.nextRunAt, locale, state?.timezone),
    [state?.nextRunAt, locale, state?.timezone],
  );
  const lastSweepText = useMemo(
    () =>
      formatCheckinDateTime(
        isLocalHost ? state?.lastSweepAt : activeFleetSnapshot?.checkedAt,
        locale,
        state?.timezone,
      ),
    [isLocalHost, state?.lastSweepAt, activeFleetSnapshot?.checkedAt, locale, state?.timezone],
  );
  const fleetLastRunText = useMemo(
    () => formatCheckinDateTime(state?.fleetLastRunAt, locale, state?.timezone),
    [state?.fleetLastRunAt, locale, state?.timezone],
  );

  const trimmedTime = timeDraft.trim();
  const timeValid = CHECKIN_TIME_REGEX.test(trimmedTime);
  const timeModified = Boolean(state && trimmedTime !== state.scheduleTime);
  const showTimeError = timeDraft.length > 0 && !timeValid;
  const anyBusy = savingSettings || runningAll || inspectingAll || runningFleet;

  let pillLabel = t("checkin.paused");
  let pillTone: PillTone = "muted";
  if (!hostOnline) {
    pillLabel = t("checkin.hostOffline");
    pillTone = "muted";
  } else if (!isLocalHost) {
    pillLabel = t("checkin.remoteReady");
    pillTone = "accent";
  } else if (loading && !state) {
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
            hostOnline && ((isLocalHost && state?.enabled) || !isLocalHost)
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

      {!hostOnline ? (
        <Text
          accessibilityLanguage={locale}
          style={[panelStyles.hintText, { color: theme.colors.foregroundMuted }]}
        >
          {t("checkin.hostOffline")}
        </Text>
      ) : isLocalHost && loading && !state ? (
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
              icon="Sparkles"
              text={t("checkin.supportedAccountsCount", { count: capableAccounts.length })}
              theme={theme}
            />
            {capableAccounts.length > 0 ? (
              <MetaChip
                icon="CheckCircle2"
                text={t("checkin.checkedTodaySummary", {
                  done: checkedTodayCount,
                  total: capableAccounts.length,
                })}
                theme={theme}
              />
            ) : null}
            {pendingCount > 0 ? (
              <MetaChip
                icon="Gift"
                text={t("checkin.pendingSummary", { count: pendingCount })}
                tone="accent"
                theme={theme}
              />
            ) : null}
            {hostPointsSummary ? (
              <MetaChip
                icon="Sparkles"
                text={t("checkin.pointsGainedToday", { reward: hostPointsSummary })}
                tone="success"
                theme={theme}
              />
            ) : null}
            {isLocalHost && nextRunText && state?.enabled ? (
              <MetaChip
                icon="Clock"
                text={t("checkin.nextRun", { time: nextRunText })}
                theme={theme}
              />
            ) : null}
            {lastSweepText ? (
              <MetaChip
                icon="RefreshCw"
                text={t("checkin.lastSweep", { time: lastSweepText })}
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

          {capableAccounts.length === 0 && relayWithoutConfigCount > 0 ? (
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
                    disabled={!timeValid || runningAll || inspectingAll || runningFleet}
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
                label={t("checkin.inspectAll")}
                icon="RefreshCw"
                variant="outline"
                size="sm"
                loading={inspectingAll}
                disabled={anyBusy || capableAccounts.length === 0}
                theme={theme}
                onPress={onInspectAll}
              />
              <ActionButton
                label={t("checkin.runAllNow")}
                icon="Play"
                variant="primary"
                size="sm"
                loading={runningAll}
                disabled={anyBusy || capableAccounts.length === 0}
                theme={theme}
                onPress={onRunAll}
              />
              {hostCount > 1 && onRunFleetAll ? (
                <ActionButton
                  label={t("checkin.runFleetAll")}
                  icon="Sparkles"
                  variant="secondary"
                  size="sm"
                  loading={runningFleet}
                  disabled={anyBusy}
                  theme={theme}
                  onPress={onRunFleetAll}
                />
              ) : null}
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

          {hostCount > 1 && fleetSnapshots.length > 0 ? (
            <View
              style={[
                panelStyles.fleetBox,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <View style={panelStyles.fleetHeader}>
                <Text
                  accessibilityLanguage={locale}
                  style={[panelStyles.fleetTitle, { color: theme.colors.foreground }]}
                >
                  {t("checkin.fleetTitle")}
                </Text>
                {fleetLastRunText ? (
                  <Text
                    accessibilityLanguage={locale}
                    style={[panelStyles.fleetTime, { color: theme.colors.foregroundMuted }]}
                  >
                    {t("checkin.lastSweep", { time: fleetLastRunText })}
                  </Text>
                ) : null}
              </View>
              <View style={panelStyles.fleetGrid}>
                {fleetSnapshots.map((snap) => {
                  const selected = snap.serverId === activeHostId;
                  const sameDay = !todayKey || snap.dayKey === todayKey;
                  const snapRecords = sameDay ? snap.records : [];
                  const doneCount = snapRecords.filter(
                    (r) => r.status === "claimed" || r.status === "already_checked_in",
                  ).length;
                  const rewardStr = summarizeRewardsByUnit(snapRecords, todayKey, locale);
                  const dotColor =
                    snap.status === "ok"
                      ? theme.colors.statusSuccess
                      : snap.status === "error"
                        ? theme.colors.statusDanger
                        : theme.colors.foregroundMuted;
                  const statusSummary =
                    snap.status === "offline"
                      ? t("checkin.fleetHostOffline")
                      : snap.status === "error"
                        ? t("checkin.fleetHostError")
                        : t("checkin.fleetHostSummary", {
                            done: doneCount,
                            total: snapRecords.length,
                          });
                  return (
                    <Pressable
                      key={snap.serverId}
                      accessibilityRole="button"
                      onPress={() => onSelectHost?.(snap.serverId)}
                      style={({ pressed }) => [
                        panelStyles.fleetPill,
                        {
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                          opacity: pressed ? 0.78 : 1,
                        },
                      ]}
                    >
                      <View style={[panelStyles.fleetDot, { backgroundColor: dotColor }]} />
                      <Text
                        accessibilityLanguage={locale}
                        style={[panelStyles.fleetPillText, { color: theme.colors.foreground }]}
                      >
                        {snap.hostLabel} · {statusSummary}
                        {rewardStr ? ` (${rewardStr})` : ""}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}
