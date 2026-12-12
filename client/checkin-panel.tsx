import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { StyleSheet, Switch, Text, View } from "react-native";
import {
  CHECKIN_TIME_REGEX,
  getAccountCheckinCapability,
  isRelayAccountKind,
  type CheckinStateOutput,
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
    alignItems: "center",
    gap: 8,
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

export interface CheckinPanelProps {
  accounts: readonly ManagedAccount[];
  state: CheckinStateOutput | null;
  supportedHost: boolean;
  targetHostLabel: string;
  loading: boolean;
  savingSettings: boolean;
  runningAll: boolean;
  compact: boolean;
  theme: PluginTheme;
  onToggleGlobal: (enabled: boolean) => void;
  onSaveScheduleTime: (scheduleTime: string) => void;
  onRunAll: () => void;
}

export function CheckinPanel({
  accounts,
  state,
  supportedHost,
  targetHostLabel,
  loading,
  savingSettings,
  runningAll,
  compact,
  theme,
  onToggleGlobal,
  onSaveScheduleTime,
  onRunAll,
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

  const checkedTodayCount = useMemo(() => {
    if (!state) return 0;
    let count = 0;
    for (const account of capableAccounts) {
      const record = state.records[account.id];
      if (
        record &&
        record.dayKey === state.todayKey &&
        (record.status === "claimed" || record.status === "already_checked_in")
      ) {
        count += 1;
      }
    }
    return count;
  }, [capableAccounts, state]);

  const nextRunText = useMemo(
    () => formatCheckinDateTime(state?.nextRunAt, locale, state?.timezone),
    [state?.nextRunAt, locale, state?.timezone],
  );
  const lastSweepText = useMemo(
    () => formatCheckinDateTime(state?.lastSweepAt, locale, state?.timezone),
    [state?.lastSweepAt, locale, state?.timezone],
  );

  const trimmedTime = timeDraft.trim();
  const timeValid = CHECKIN_TIME_REGEX.test(trimmedTime);
  const timeModified = Boolean(state && trimmedTime !== state.scheduleTime);
  const showTimeError = timeDraft.length > 0 && !timeValid;

  let pillLabel = t("checkin.paused");
  let pillTone: PillTone = "muted";
  if (!supportedHost) {
    pillLabel = t("checkin.localHostOnly");
    pillTone = "muted";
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
            supportedHost && state?.enabled ? theme.colors.accent : theme.colors.border,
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
        {supportedHost && state ? (
          <Switch
            value={state.enabled}
            disabled={savingSettings || runningAll}
            trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
            thumbColor="#ffffff"
            onValueChange={onToggleGlobal}
          />
        ) : null}
      </View>

      {!supportedHost ? (
        <>
          <Text
            accessibilityLanguage={locale}
            style={[panelStyles.hintText, { color: theme.colors.foregroundMuted }]}
          >
            {t("checkin.switchHostHint", { host: targetHostLabel })}
          </Text>
          {capableAccounts.length > 0 ? (
            <View style={panelStyles.summaryRow}>
              <MetaChip
                icon="Sparkles"
                text={t("checkin.supportedAccountsCount", { count: capableAccounts.length })}
                theme={theme}
              />
            </View>
          ) : null}
        </>
      ) : loading && !state ? (
        <Text
          accessibilityLanguage={locale}
          style={[panelStyles.hintText, { color: theme.colors.foregroundMuted }]}
        >
          {t("checkin.loadingState")}
        </Text>
      ) : !state ? (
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
            {nextRunText && state.enabled ? (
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

          {capableAccounts.length === 0 && relayWithoutConfigCount > 0 ? (
            <Text
              accessibilityLanguage={locale}
              style={[panelStyles.hintText, { color: theme.colors.foregroundMuted }]}
            >
              {t("checkin.configureRelayHint")}
            </Text>
          ) : null}

          <View style={compact ? panelStyles.controlsRowCompact : panelStyles.controlsRow}>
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
                editable={!savingSettings && !runningAll}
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
                  disabled={!timeValid || runningAll}
                  loading={savingSettings}
                  theme={theme}
                  onPress={() => {
                    if (timeValid) onSaveScheduleTime(trimmedTime);
                  }}
                />
              ) : null}
            </View>

            <View style={panelStyles.runActionWrap}>
              <ActionButton
                label={t("checkin.runAllNow")}
                icon="Play"
                variant="primary"
                size="sm"
                loading={runningAll}
                disabled={savingSettings || capableAccounts.length === 0}
                theme={theme}
                onPress={onRunAll}
              />
            </View>
          </View>

          {showTimeError ? (
            <Text
              accessibilityLanguage={locale}
              style={[panelStyles.errorText, { color: theme.colors.statusDanger }]}
            >
              {t("checkin.invalidTimeFormat")}
            </Text>
          ) : null}
        </>
      )}
    </View>
  );
}
