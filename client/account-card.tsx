import { checkinNotice } from "./checkin-summary";
import { needsConfirmation } from "../shared/checkin-schedule";
import { ResetControls } from "./reset-controls";
import { translateDiagnostic } from "./diagnostics";
import sizing from "./manager-layout.json";
import { messages, type Translate } from "./messages";
import { openExternalUrl, useTranslation } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import {
  DOMESTIC_ACP_PRESETS,
  classifyPlanExpiration,
  formatPlanExpiresAt,
  getAccountCheckinCapability,
  isAccountQuotaEligible,
  resolveDisplayPlanExpiration,
  type AccountCheckinRecord,
  type AccountQuotaResult,
  type CheckinStateOutput,
  type FleetAccountCheckinEntry,
  type LoginMethod,
  type ManagedAccount,
} from "../shared/contracts";
import { isHostLivenessTimeout, isTransientHostError } from "../shared/remote-exec";
import { isEmptyQoderCatalog, quotaRows, safeUsageUrl } from "./quota-display";
import {
  ActionButton,
  CompactLayout,
  MetaChip,
  StatusPill,
  SurfaceCard,
  shortenHomePath,
  type PillTone,
} from "./ui-kit";

const cardStyles = StyleSheet.create({
  // Flex wrapping preserves card state and keyboard order across resizes.
  tile: {
    flexBasis: sizing.accounts.minWidth,
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
  },
  fullRow: {
    width: "100%",
  },
  compactGroup: {
    width: "100%",
    alignItems: "stretch",
  },
  body: {
    flexGrow: 1,
    padding: 16,
    gap: 12,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 12,
  },
  identity: {
    flex: 1,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
    minWidth: 0,
  },
  iconBox: {
    width: 38,
    height: 38,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  titleCol: {
    flex: 1,
    gap: 4,
    minWidth: 0,
  },
  titleLine: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  title: {
    minWidth: 0,
    maxWidth: "100%",
    flexShrink: 1,
    fontSize: 15,
    fontWeight: "600",
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 18,
  },
  errorText: {
    fontSize: 12,
    lineHeight: 16,
  },
  quotaPanel: {
    padding: 12,
    gap: 10,
    borderWidth: 1,
    borderRadius: 10,
  },
  quotaList: { gap: 12 },
  quotaItem: { gap: 6 },
  quotaLine: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    columnGap: 12,
    rowGap: 3,
  },
  quotaValue: {
    maxWidth: "100%",
    fontWeight: "600",
    fontSize: 13,
    lineHeight: 19,
  },
  quotaTrack: {
    height: 5,
    borderRadius: 3,
    overflow: "hidden",
  },
  metaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  modelList: {
    fontSize: 12,
    lineHeight: 18,
  },
  actionsBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderTopWidth: 1,
  },
  actionGroup: {
    maxWidth: "100%",
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  confirmBox: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: 1,
    gap: 10,
  },
  confirmRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  checkboxRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  checkinRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  checkinDetail: {
    fontSize: 12,
    lineHeight: 16,
    flexShrink: 1,
  },
  checkinSwitchWrap: {
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
  },
  checkinSwitchLabel: {
    flexShrink: 1,
    fontSize: 11,
    fontWeight: "500",
  },
});

function formatCheckinValue(
  amount: number,
  unit: string | undefined,
  locale: string,
): string {
  const formatted = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(amount);
  if (unit === "USD") return `$${formatted}`;
  return `${formatted}${unit ? ` ${unit}` : ""}`;
}

function formatCheckinRewardAmount(record: AccountCheckinRecord, locale: string): string | null {
  if (record.rewardAmount === undefined) return null;
  return formatCheckinValue(record.rewardAmount, record.rewardUnit, locale);
}

function formatCheckinBalance(
  record: AccountCheckinRecord,
  locale: string,
  t: Translate,
): string | null {
  const unit = record.balanceUnit;
  if (
    record.balanceBefore !== undefined &&
    record.balanceAfter !== undefined &&
    record.balanceAfter !== record.balanceBefore
  ) {
    return `${formatCheckinValue(record.balanceBefore, unit, locale)} → ${formatCheckinValue(record.balanceAfter, unit, locale)}`;
  }
  const current = record.balanceAfter ?? record.balanceBefore;
  if (current !== undefined) {
    return t("checkin.balanceLabel", { balance: formatCheckinValue(current, unit, locale) });
  }
  return null;
}

function resolveCheckinVisual(
  record: FleetAccountCheckinEntry | null,
  autoPaused: boolean,
  locale: string,
  t: Translate,
): { label: string; tone: PillTone; detail: string | null } {
  if (!record) {
    return autoPaused
      ? { label: t("checkin.statusAutoPaused"), tone: "muted", detail: null }
      : { label: t("checkin.statusNotCheckedToday"), tone: "muted", detail: null };
  }
  const notice = checkinNotice(record, t);
  if (notice) return notice;
  const reward = formatCheckinRewardAmount(record, locale);
  const balance = formatCheckinBalance(record, locale, t);
  const streak =
    record.streakDays !== undefined && record.streakDays > 0
      ? t("checkin.streakDays", { days: record.streakDays })
      : null;
  const shared = record.sharedWithHostLabel
    ? t("checkin.sharedWithHost", { host: record.sharedWithHostLabel })
    : null;

  switch (record.status) {
    case "pending": {
      const extras = [reward ? `+${reward}` : null, balance, streak].filter(Boolean).join(" · ");
      return {
        label: t("checkin.statusPending"),
        tone: "accent",
        detail: extras || null,
      };
    }
    case "claimed": {
      const extras = [balance, streak, shared].filter(Boolean).join(" · ");
      return {
        label: reward ? t("checkin.statusClaimedReward", { reward }) : t("checkin.statusClaimed"),
        tone: "success",
        detail: extras || null,
      };
    }
    case "already_checked_in": {
      const extras = [reward ? `+${reward}` : null, balance, streak, shared]
        .filter(Boolean)
        .join(" · ");
      return {
        label: t("checkin.statusAlreadyCheckedIn"),
        tone: "success",
        detail: extras || null,
      };
    }
    case "no_campaign":
      return {
        label: t("checkin.statusNoCampaign"),
        tone: "muted",
        detail: balance,
      };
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

function kindVisual(account: ManagedAccount, t: Translate): { icon: string; badge: string } {
  const prefix = account.isBuiltin ? t("account.builtInPrefix") : "";
  switch (account.kind) {
    case "codex-official":
      return { icon: "Sparkles", badge: t("account.officialCodex", { prefix }) };
    case "claude-official":
      return { icon: "Bot", badge: t("account.officialClaude", { prefix }) };
    case "claude-relay":
      return { icon: "Waypoints", badge: t("account.claudeRelay", { prefix }) };
    case "codex-relay":
      return { icon: "Waypoints", badge: t("account.gptRelay", { prefix }) };
    case "antigravity":
      if (account.antigravityMode === "relay") {
        return { icon: "Orbit", badge: t("account.antigravityAccountPool") };
      }
      if (account.antigravityMode === "api-key") {
        return { icon: "Orbit", badge: `${prefix}Antigravity Key` };
      }
      return { icon: "Orbit", badge: `${prefix}Antigravity` };
    case "domestic-acp":
      return {
        icon: "Cpu",
        badge: account.domesticPreset ? DOMESTIC_ACP_PRESETS[account.domesticPreset].badge : "ACP",
      };
    default:
      return { icon: "Plug", badge: t("account.custom", { prefix }) };
  }
}

function resolveStatusPill(account: ManagedAccount, t: Translate): { label: string; tone: PillTone } {
  if (!account.enabled) {
    return { label: t("account.disabled"), tone: "muted" };
  }
  if (account.authState === "logged_out" && account.providerStatus === "error") {
    return { label: t("account.signedOut"), tone: "warning" };
  }
  if (isEmptyQoderCatalog(account)) {
    return { label: t("account.noModelsAvailable"), tone: "danger" };
  }
  if (account.providerStatus === "error") {
    return { label: t("account.configurationError"), tone: "danger" };
  }
  if (account.codexSource) {
    return { label: t("account.sourceHost", { hostLabel: account.codexSource.hostLabel }), tone: "accent" };
  }
  if (account.authState === "unknown" && account.providerStatus === "unavailable") {
    return { label: t("account.signInStatusUnverified"), tone: "muted" };
  }
  if (account.proxySource) {
    return {
      label:
        account.authState === "logged_in" || account.authState === "api_key"
          ? t("account.viaReady", { hostLabel: account.proxySource.hostLabel })
          : t("account.viaSignInRequired", { hostLabel: account.proxySource.hostLabel }),
      tone:
        account.authState === "logged_in" || account.authState === "api_key"
          ? "success"
          : "accent",
    };
  }
  if (account.kind === "codex-official") {
    if (account.authState === "unknown") {
      return { label: t("account.signInStatusUnverified"), tone: "muted" };
    }
    if (account.authState === "api_key") {
      return { label: "API Key", tone: "accent" };
    }
    return account.authState === "logged_in"
      ? { label: account.planType ? t("account.signedIn", { planType: account.planType }) : t("account.signedIn2"), tone: "success" }
      : { label: t("account.signedOut"), tone: "warning" };
  }
  if (account.kind === "claude-official") {
    if (account.authState === "logged_in") {
      return { label: account.planType ? t("account.signedIn", { planType: account.planType }) : t("account.signedIn2"), tone: "success" };
    }
    if (account.authState === "api_key") {
      return { label: t("account.apiKeyConfigured"), tone: "success" };
    }
    return account.authState === "logged_out"
      ? { label: t("account.signedOut"), tone: "warning" }
      : { label: account.isBuiltin ? t("account.unverified") : t("account.isolated"), tone: "accent" };
  }
  if (
    account.kind === "claude-relay" ||
    account.kind === "codex-relay" ||
    (account.kind === "antigravity" &&
      (account.antigravityMode === "relay" || account.antigravityMode === "api-key"))
  ) {
    return account.hasApiKey
      ? { label: account.isBuiltin ? t("account.relayReady") : t("account.ready"), tone: "success" }
      : { label: t("account.apiKeyRequired"), tone: "warning" };
  }
  if (account.kind === "domestic-acp") {
    if (account.providerStatus === "ready" || account.hasApiKey) {
      return { label: t("account.ready"), tone: "success" };
    }
    if (account.providerStatus === "loading") {
      return { label: t("account.checking"), tone: "muted" };
    }
    return { label: t("account.signInOrInstallationRequired"), tone: "warning" };
  }
  if (account.authState === "logged_in" || account.providerStatus === "ready") {
    return { label: t("account.ready"), tone: "success" };
  }
  if (account.providerStatus === "loading") {
    return { label: t("account.checking"), tone: "muted" };
  }
  return { label: t("account.unavailable"), tone: "warning" };
}

export interface AccountCardProps {
  account: ManagedAccount;
  hostHome: string;
  pluginHostId: string;
  activeHostId: string;
  ensureRuntime: (id: string) => Promise<void>;
  targetHostLabel: string;
  readQuota: (input: { provider: string }) => Promise<AccountQuotaResult>;
  openQuotaOnHost?: (provider: string) => Promise<void>;
  initialQuota?: boolean;
  onInitialQuotaStarted?: () => void;
  preferDeviceLogin?: boolean;
  canDeployToOtherHosts?: boolean;
  busy: boolean;
  theme: PluginTheme;
  checkinState?: CheckinStateOutput | null;
  checkinRecord?: FleetAccountCheckinEntry | null;
  checkinSupportedHost?: boolean;
  checkinCanToggleAuto?: boolean;
  checkinBusy?: boolean;
  onToggleCheckin?: (account: ManagedAccount, enabled: boolean) => void;
  onRunCheckin?: (account: ManagedAccount) => void;
  onToggle: (account: ManagedAccount, enabled: boolean) => void;
  onModels: (account: ManagedAccount) => void;
  onEdit: (account: ManagedAccount) => void;
  onDeploy?: (account: ManagedAccount) => void;
  onCloneNew?: (account: ManagedAccount) => void;
  onLogin: (account: ManagedAccount, method: LoginMethod) => void;
  onLogout: (account: ManagedAccount) => void;
  onDelete: (account: ManagedAccount, deleteCredentialsDir: boolean) => void;
}

export function AccountCard({
  account,
  hostHome,
  pluginHostId,
  activeHostId,
  ensureRuntime,
  targetHostLabel,
  readQuota,
  openQuotaOnHost,
  initialQuota,
  onInitialQuotaStarted,
  preferDeviceLogin = false,
  canDeployToOtherHosts = false,
  busy,
  theme,
  checkinState,
  checkinRecord,
  checkinSupportedHost = false,
  checkinCanToggleAuto = false,
  checkinBusy = false,
  onToggleCheckin,
  onRunCheckin,
  onToggle,
  onModels,
  onEdit,
  onDeploy,
  onCloneNew,
  onLogin,
  onLogout,
  onDelete,
}: AccountCardProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const compact = useContext(CompactLayout);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteDir, setDeleteDir] = useState(false);
  const manageModels = useCallback(() => onModels(account), [onModels, account]);
  const [modelsExpanded, setModelsExpanded] = useState(false);

  const [quota, setQuota] = useState<AccountQuotaResult | null>(null);
  const [quotaRevision, setQuotaRevision] = useState(0);
  const [checkingQuota, setCheckingQuota] = useState(false);
  const requestPending = useRef(false);
  const initialRequested = useRef(false);
  const emptyCatalog = isEmptyQoderCatalog(account);
  // Some ACP versions reject session/new on an empty catalog. The SDK quota query still works.
  const eligible =
    isAccountQuotaEligible(account) ||
    (emptyCatalog && account.enabled && account.authState === "unknown");
  const checkQuota = useCallback(async () => {
    if (!eligible || requestPending.current) return;
    requestPending.current = true;
    setCheckingQuota(true);
    try {
      if (openQuotaOnHost) await openQuotaOnHost(account.id);
      else {
        const result = await readQuota({ provider: account.id });
        if (account.kind === "codex-official" && result.status === "unknown" && !result.failure) {
          setQuota({ ...result, failure: "codexMissing" });
        } else {
          setQuota(result);
        }
      }
    } catch (error) {
      if (openQuotaOnHost) {
        toast.error(t("account.quotaRemoteUnavailable", { host: targetHostLabel }));
      } else {
        const disconnected = isTransientHostError(error) || isHostLivenessTimeout(error);
        setQuota({
          status: "unknown",
          remainingPct: null,
          resetsAt: null,
          failure: disconnected ? "connection" : "execution",
        });
      }
    } finally {
      requestPending.current = false;
      setCheckingQuota(false);
      setQuotaRevision((n) => n + 1);
    }
  }, [eligible, openQuotaOnHost, account.id, account.kind, readQuota, toast, t, targetHostLabel]);

  useEffect(() => {
    if (!initialQuota) initialRequested.current = false;
    if (initialQuota && eligible && !openQuotaOnHost && !initialRequested.current) {
      initialRequested.current = true;
      onInitialQuotaStarted?.();
      void checkQuota();
    }
  }, [initialQuota, eligible, openQuotaOnHost, onInitialQuotaStarted, checkQuota]);

  const usageUrl = safeUsageUrl(quota?.usageUrl);
  const openUsagePage = useCallback(async () => {
    if (!usageUrl) return;
    try {
      await openExternalUrl(usageUrl);
    } catch {
      toast.error(t("account.quotaPageFailed"));
    }
  }, [usageUrl, toast, t]);
  const visual = kindVisual(account, t);
  const exhausted =
    account.enabled && account.kind === "domestic-acp" && quota?.status === "exhausted";
  const pill = exhausted
    ? { label: t("account.quotaExhausted"), tone: "danger" as const }
    : resolveStatusPill(account, t);
  const quotaDetails = quota && eligible ? quotaRows(quota, locale, t, exhausted) : [];
  const quotaStyles = useMemo(
    () =>
      StyleSheet.create({
        panel: {
          ...cardStyles.quotaPanel,
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
        },
        text: { ...cardStyles.quotaValue, color: theme.colors.foreground },
        warning: { ...cardStyles.quotaValue, color: theme.colors.statusDanger },
        time: { ...cardStyles.modelList, color: theme.colors.foregroundMuted },
        track: { ...cardStyles.quotaTrack, backgroundColor: theme.colors.border },
      }),
    [theme.colors],
  );
  const summary = emptyCatalog
    ? [account.accountEmail, account.planType].filter(Boolean).join(" · ")
    : translateDiagnostic(t, account.authSummary, account.accountEmail);
  let diagnostic = account.providerError ? translateDiagnostic(t, account.providerError) : null;
  if (emptyCatalog && eligible) {
    diagnostic = null;
    if (!quota || quota.status === "unknown") diagnostic = t("account.checkModelQuota");
    if (quota?.status === "available") diagnostic = t("account.refreshModelCatalog");
    if (exhausted) diagnostic = t("account.waitForQuota");
  }
  const diagnosticStyle = [
    cardStyles.errorText,
    { color: emptyCatalog ? theme.colors.foregroundMuted : theme.colors.statusDanger },
  ];
  const trackColor = useMemo(
    () => ({ false: theme.colors.border, true: theme.colors.accent }),
    [theme.colors.border, theme.colors.accent],
  );
  const checkinCapability = getAccountCheckinCapability(account);
  const autoCheckinEnabled = checkinState
    ? !checkinState.disabledAccountIds.includes(account.id)
    : true;
  const rawCheckinRecord: FleetAccountCheckinEntry | null =
    checkinRecord !== undefined ? checkinRecord : (checkinState?.records[account.id] ?? null);
  const todayCheckinRecord =
    rawCheckinRecord && (!checkinState || rawCheckinRecord.dayKey === checkinState.todayKey)
      ? rawCheckinRecord
      : null;
  const checkinVisual =
    checkinCapability.supported && (checkinState || todayCheckinRecord)
      ? resolveCheckinVisual(
          todayCheckinRecord,
          Boolean(checkinCanToggleAuto && checkinState && (!checkinState.enabled || !autoCheckinEnabled)),
          locale,
          t,
        )
      : null;
  const isOfficialCodex = account.kind === "codex-official";
  const isOfficialClaude = account.kind === "claude-official";
  const isAntigravity = account.kind === "antigravity";
  const isBuiltinAntigravity = isAntigravity && account.id === "antigravity";
  const isDomesticAcp = account.kind === "domestic-acp";
  const isEditable =
    account.kind !== "other-custom" && (!account.codexSource || account.isBuiltin);
  const showDeploy =
    canDeployToOtherHosts &&
    Boolean(onDeploy) &&
    account.kind !== "other-custom" &&
    !account.codexSource &&
    !account.proxySource;

  const proxyLabel = account.proxyUrl
    ? t("account.proxy", { proxyUrl: account.proxyUrl.replace(/^(?:https?|socks(?:4a?|5h?)):\/\//i, "") })
    : t("account.directConnection");
  const connectionLabel = account.codexSource
    ? t("account.modelSource", { hostLabel: account.codexSource.hostLabel })
    : account.proxySource
      ? t("account.sshRouteVia", { hostLabel: account.proxySource.hostLabel, value: account.proxySource.fixedProxyUrl ? ` (${account.proxySource.fixedProxyUrl.replace(/^(?:https?|socks(?:4a?|5h?)):\/\//i, "")})` : "" })
      : proxyLabel;

  const handleCopyCommand = async (cmd: string) => {
    try {
      await copyText(cmd);
      toast.show(t("account.terminalSignInCommandCopiedRunIt"), { variant: "success" });
    } catch {
      toast.error(t("account.copyFailedOpenEditToViewThe"));
    }
  };

  return (
    <SurfaceCard theme={theme} style={compact ? cardStyles.fullRow : cardStyles.tile}>
      <View style={[cardStyles.body, compact && { padding: 12 }]}>
        <View style={cardStyles.topRow}>
          <View style={cardStyles.identity}>
            <View
              style={[
                cardStyles.iconBox,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: account.isBuiltin ? theme.colors.accent : theme.colors.border,
                },
              ]}
            >
              <Icon
                name={visual.icon}
                size={18}
                color={
                  account.enabled
                    ? account.isBuiltin
                      ? theme.colors.accent
                      : theme.colors.foreground
                    : theme.colors.foregroundMuted
                }
              />
            </View>
            <View style={cardStyles.titleCol}>
              <View style={cardStyles.titleLine}>
                <Text
                  numberOfLines={compact ? 2 : 1}
                  style={[
                    cardStyles.title,
                    {
                      color: account.enabled
                        ? theme.colors.foreground
                        : theme.colors.foregroundMuted,
                    },
                  ]}
                >
                  {account.isBuiltin ? translateDiagnostic(t, account.label) : account.label}
                </Text>
                <StatusPill label={pill.label} tone={pill.tone} theme={theme} />
              </View>
              {summary && summary !== pill.label && summary !== diagnostic ? (
                <Text
                  numberOfLines={2}
                  style={[cardStyles.subtitle, { color: theme.colors.foregroundMuted }]}
                >
                  {summary}
                </Text>
              ) : null}
              {diagnostic && account.enabled ? (
                <Text numberOfLines={emptyCatalog ? undefined : 3} style={diagnosticStyle}>
                  {diagnostic}
                </Text>
              ) : null}
            </View>
          </View>
          {account.kind !== "other-custom" || account.extendsProvider ? (
            <Switch
              value={account.enabled}
              disabled={busy}
              trackColor={trackColor}
              thumbColor="#ffffff"
              onValueChange={(next) => onToggle(account, next)}
            />
          ) : null}
        </View>

        <View style={cardStyles.metaRow}>
          <MetaChip icon="Tag" text={`${visual.badge} · ${account.id}`} theme={theme} />
          {account.planType &&
          (isAntigravity || Boolean(account.codexSource) || Boolean(account.proxySource)) ? (
            <MetaChip
              icon="Sparkles"
              text={translateDiagnostic(t, account.planType)}
              theme={theme}
            />
          ) : null}
          {(() => {
            const resolvedExpiry = resolveDisplayPlanExpiration(account, quota?.planExpiresAt);
            const effectiveExpiry = resolvedExpiry.planExpiresAt;
            const formattedExpiry = formatPlanExpiresAt(effectiveExpiry);
            if (!formattedExpiry) return null;
            const expiryState = classifyPlanExpiration(effectiveExpiry);
            const expiryTone: PillTone =
              expiryState === "expired"
                ? "danger"
                : expiryState === "soon"
                  ? "warning"
                  : "muted";
            const expiryText =
              expiryState === "expired"
                ? t("account.planExpiredAt", { time: formattedExpiry })
                : expiryState === "soon"
                  ? t("account.planExpiringSoonAt", { time: formattedExpiry })
                  : t("account.planExpiresAt", { time: formattedExpiry });
            const chip = <MetaChip icon="Clock" text={expiryText} tone={expiryTone} theme={theme} />;
            if (expiryState !== "expired" && expiryState !== "soon") {
              return chip;
            }
            const shouldRecheckQuota =
              expiryState === "expired" &&
              resolvedExpiry.planExpiresAtSource === "auto" &&
              eligible &&
              !quota;
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={expiryText}
                disabled={busy || checkingQuota}
                style={{ maxWidth: "100%", justifyContent: "center", minHeight: compact ? 44 : 0 }}
                onPress={() => {
                  if (shouldRecheckQuota) {
                    void checkQuota();
                  } else {
                    onEdit(account);
                  }
                }}
              >
                {chip}
              </Pressable>
            );
          })()}
          {account.isolatedDir ? (
            <MetaChip
              icon="FolderLock"
              text={shortenHomePath(account.isolatedDir, hostHome)}
              theme={theme}
            />
          ) : null}
          {account.baseUrl ? <MetaChip icon="Globe" text={account.baseUrl} theme={theme} /> : null}
          {account.maskedApiKey ? (
            <MetaChip icon="KeyRound" text={account.maskedApiKey} theme={theme} />
          ) : null}
          <MetaChip
            icon={account.proxyUrl || account.proxySource ? "Shield" : "Zap"}
            text={connectionLabel}
            theme={theme}
          />
          {account.models.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: modelsExpanded }}
              style={{ maxWidth: "100%", justifyContent: "center", minHeight: compact ? 44 : 0 }}
              onPress={() => setModelsExpanded((expanded) => !expanded)}
            >
              <MetaChip
                icon={modelsExpanded ? "ChevronUp" : "ChevronDown"}
                text={account.hasConfiguredModels
                  ? t("account.pinnedModels", { length: account.models.length })
                  : t("account.modelCount", { length: account.models.length })}
                theme={theme}
              />
            </Pressable>
          ) : null}
        </View>
        {account.newModelIds?.length ? (
          <Text style={[cardStyles.modelList, { color: theme.colors.accent }]}>
            {t("account.newModels", { models: account.newModelIds.join(", ") })}
          </Text>
        ) : null}
        {modelsExpanded && account.models.length > 0 ? (
          <Text style={[cardStyles.modelList, { color: theme.colors.foregroundMuted }]}>
            {account.models.map((model) => model.id).join("\n")}
          </Text>
        ) : null}
        {checkinVisual ? (
          <View style={cardStyles.checkinRow}>
            <StatusPill label={checkinVisual.label} tone={checkinVisual.tone} theme={theme} />
            {checkinVisual.detail ? (
              <Text
                accessibilityLanguage={locale}
                numberOfLines={2}
                style={[
                  cardStyles.checkinDetail,
                  {
                    color:
                      checkinVisual.tone === "danger"
                        ? theme.colors.statusDanger
                        : checkinVisual.tone === "warning"
                          ? theme.colors.statusWarning
                          : theme.colors.foregroundMuted,
                  },
                ]}
              >
                {checkinVisual.detail}
              </Text>
            ) : null}
          </View>
        ) : null}
        {quotaDetails.length > 0 ? (
          <View style={quotaStyles.panel}>
            <View accessibilityLiveRegion="polite" style={cardStyles.quotaList}>
              {quotaDetails.map(({ text, percent, reset, danger }) => {
                const fill = {
                  width: `${percent ?? 0}%` as const,
                  height: "100%" as const,
                  backgroundColor: theme.colors.accent,
                };
                return (
                  <View key={JSON.stringify([text, reset])} style={cardStyles.quotaItem}>
                    <View style={cardStyles.quotaLine}>
                      <Text style={danger ? quotaStyles.warning : quotaStyles.text}>{text}</Text>
                      {reset ? <Text style={quotaStyles.time}>{reset}</Text> : null}
                    </View>
                    {percent !== undefined ? (
                      <View style={quotaStyles.track}>
                        <View style={fill} />
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
            {quotaRevision > 0 &&
            (isOfficialCodex || isOfficialClaude) &&
            account.authState !== "api_key" ? (
              <ResetControls
                key={quotaRevision}
                theme={theme}
                target={{
                  provider: account.codexSource?.providerId ?? account.id,
                  serverId:
                    (account.codexSource?.serverId ?? activeHostId) === pluginHostId
                      ? null
                      : (account.codexSource?.serverId ?? activeHostId),
                }}
                label={account.label + " · " + (account.codexSource?.hostLabel ?? targetHostLabel)}
                ensureRuntime={ensureRuntime}
                refresh={checkQuota}
                disabled={checkingQuota || busy}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      <View
        style={[
          cardStyles.actionsBar,
          compact && { paddingHorizontal: 12 },
          {
            backgroundColor: theme.colors.surface0,
            borderTopColor: theme.colors.border,
          },
        ]}
      >
        <View style={[cardStyles.actionGroup, compact && cardStyles.compactGroup]}>
          {eligible ? (
            <ActionButton
              grid
              label={t("account.checkQuota")}
              icon="Activity"
              loading={checkingQuota}
              theme={theme}
              onPress={checkQuota}
            />
          ) : null}
          {eligible && usageUrl ? (
            <ActionButton
              grid
              label={t("account.quotaUsagePage")}
              icon="ExternalLink"
              theme={theme}
              onPress={openUsagePage}
            />
          ) : null}
          {checkinCapability.supported && checkinSupportedHost ? (
            <>
              {onRunCheckin ? (
                <ActionButton
                  grid
                  label={
                    todayCheckinRecord?.status === "pending"
                      ? t("checkin.claimPointsNow")
                      : t("checkin.checkInNow")
                  }
                  icon="CalendarCheck"
                  variant={todayCheckinRecord?.status === "pending" ? "secondary" : "outline"}
                  loading={checkinBusy}
                  disabled={
                    busy ||
                    checkinBusy ||
                    Boolean(todayCheckinRecord && needsConfirmation(todayCheckinRecord))
                  }
                  theme={theme}
                  onPress={() => onRunCheckin(account)}
                />
              ) : null}
              {checkinCanToggleAuto && checkinState && onToggleCheckin ? (
                <View
                  style={[
                    cardStyles.checkinSwitchWrap,
                    compact && { flexBasis: "47%", flexGrow: 1, minHeight: 44 },
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    accessibilityLanguage={locale}
                    style={[
                      cardStyles.checkinSwitchLabel,
                      { color: theme.colors.foregroundMuted },
                    ]}
                  >
                    {t("checkin.autoCheckin")}
                  </Text>
                  <Switch
                    value={autoCheckinEnabled}
                    disabled={busy || checkinBusy}
                    trackColor={trackColor}
                    thumbColor="#ffffff"
                    onValueChange={(next) => onToggleCheckin(account, next)}
                  />
                </View>
              ) : null}
            </>
          ) : null}
          {isOfficialCodex && !account.codexSource ? (
            !account.canLogin ? (
              <ActionButton
                grid
                label={t("account.selectInTheHostMenuToSign", { targetHostLabel })}
                icon="Smartphone"
                variant="outline"
                disabled={busy}
                theme={theme}
                onPress={() => onLogin(account, "device")}
              />
            ) : account.authState === "logged_in" ? (
              <>
                <ActionButton
                  grid
                  label={t("account.switchAccountsWithADeviceCode")}
                  icon="Smartphone"
                  variant={preferDeviceLogin ? "secondary" : "outline"}
                  disabled={busy}
                  theme={theme}
                  onPress={() => onLogin(account, "relogin-device")}
                />
                <ActionButton
                  grid
                  label={t("account.switchAccountsInABrowser")}
                  icon="RefreshCw"
                  variant={preferDeviceLogin ? "outline" : "secondary"}
                  disabled={busy}
                  theme={theme}
                  onPress={() => onLogin(account, "relogin")}
                />
                <ActionButton
                  grid
                  label={t("account.signOut")}
                  icon="LogOut"
                  variant="ghost"
                  disabled={busy}
                  theme={theme}
                  onPress={() => onLogout(account)}
                />
              </>
            ) : (
              <>
                <ActionButton
                  grid
                  label={t("account.signInWithADeviceCode")}
                  icon="Smartphone"
                  variant={preferDeviceLogin ? "primary" : "secondary"}
                  disabled={busy}
                  theme={theme}
                  onPress={() => onLogin(account, "device")}
                />
                <ActionButton
                  grid
                  label={t("account.signInInABrowser")}
                  icon="LogIn"
                  variant={preferDeviceLogin ? "outline" : "primary"}
                  disabled={busy}
                  theme={theme}
                  onPress={() => onLogin(account, "browser")}
                />
              </>
            )
          ) : null}

          {isOfficialClaude ? (
            !account.canLogin ? (
              <ActionButton
                grid
                label={t("account.switchToToSignIn", { targetHostLabel })}
                icon="LogIn"
                variant="outline"
                disabled={busy}
                theme={theme}
                onPress={() => onLogin(account, "browser")}
              />
            ) : (
              <>
                <ActionButton
                  grid
                  label={account.authState === "logged_in" ? t("account.signInAgainOrSwitchAccounts") : t("account.signInInABrowser")}
                  icon="LogIn"
                  variant={account.authState === "logged_in" ? "secondary" : "primary"}
                  disabled={busy}
                  theme={theme}
                  onPress={() => onLogin(account, "browser")}
                />
                {account.authState === "logged_in" ? (
                  <ActionButton
                    grid
                    label={t("account.signOut")}
                    icon="LogOut"
                    variant="ghost"
                    disabled={busy}
                    theme={theme}
                    onPress={() => onLogout(account)}
                  />
                ) : null}
              </>
            )
          ) : null}

          {isAntigravity ? (
            <>
              {account.antigravityMode === "google-oauth" && account.canLogin ? (
                <ActionButton
                  grid
                  label={account.authState === "logged_in" ? t("account.switchAccountsOrSignInAgain") : t("account.signInWithGoogle")}
                  icon="LogIn"
                  variant={account.authState === "logged_in" ? "secondary" : "primary"}
                  disabled={busy}
                  theme={theme}
                  onPress={() => onLogin(account, "browser")}
                />
              ) : null}
              {account.antigravityMode === "google-oauth" &&
              account.canLogout &&
              account.authState === "logged_in" ? (
                <ActionButton
                  grid
                  label={t("account.signOut")}
                  icon="LogOut"
                  variant="ghost"
                  disabled={busy}
                  theme={theme}
                  onPress={() => onLogout(account)}
                />
              ) : null}
            </>
          ) : null}

          {isDomesticAcp ? (
            <>
              {account.canLogin ? (
                <ActionButton
                  grid
                  label={
                    account.domesticPreset === "trae" && account.hasApiKey
                      ? t("account.signInWithAPat")
                      : account.authState === "logged_in"
                        ? t("account.signInAgain")
                        : t("account.signInInABrowser")
                  }
                  icon="LogIn"
                  variant={
                    account.authState === "logged_in" || account.hasApiKey ? "secondary" : "primary"
                  }
                  disabled={busy}
                  theme={theme}
                  onPress={() =>
                    onLogin(
                      account,
                      account.domesticPreset === "trae" && account.hasApiKey ? "device" : "browser",
                    )
                  }
                />
              ) : null}
              {account.terminalLoginCommand ? (
                <ActionButton
                  grid
                  label={t("account.copyTerminalSignInCommand")}
                  icon="Terminal"
                  variant="outline"
                  disabled={busy}
                  theme={theme}
                  onPress={() => void handleCopyCommand(account.terminalLoginCommand ?? "")}
                />
              ) : null}
              {account.canLogout &&
              (account.authState === "logged_in" ||
                ((account.domesticPreset === "qoder" || account.domesticPreset === "qoder-cn") &&
                  Boolean(account.accountEmail))) ? (
                <ActionButton
                  grid
                  label={t("account.signOut")}
                  icon="LogOut"
                  variant="ghost"
                  disabled={busy}
                  theme={theme}
                  onPress={() => onLogout(account)}
                />
              ) : null}
            </>
          ) : null}

          {showDeploy && onDeploy ? (
            <ActionButton
              grid
              label={t("account.sendToOtherHosts")}
              icon="Send"
              variant="secondary"
              disabled={busy}
              theme={theme}
              onPress={() => onDeploy(account)}
            />
          ) : null}

          <ActionButton
            grid
            label={t("account.manageModels")}
            icon="Cpu"
            variant="outline"
            disabled={busy}
            theme={theme}
            onPress={manageModels}
          />
          {isEditable ? (
            <ActionButton
              grid
              label={
                account.isBuiltin
                  ? account.codexSource || account.proxySource
                    ? t("account.editOrUnlink")
                    : t("account.changeModeRelayOrProxy")
                  : t("account.edit")
              }
              icon="SlidersHorizontal"
              variant="outline"
              disabled={busy}
              theme={theme}
              onPress={() => onEdit(account)}
            />
          ) : null}

          {onCloneNew &&
          ((account.isBuiltin && isEditable) || isDomesticAcp) ? (
            <ActionButton
              grid
              label={isBuiltinAntigravity ? t("account.addIsolatedAccountOrPool") : t("account.addAnotherIsolatedAccount")}
              icon="Plus"
              variant="ghost"
              disabled={busy}
              theme={theme}
              onPress={() => onCloneNew(account)}
            />
          ) : null}
        </View>

        {account.canDelete ? (
          <ActionButton
            label={t("account.delete")}
            icon="Trash2"
            variant="ghost"
            disabled={busy}
            theme={theme}
            onPress={() => setConfirmDelete((prev) => !prev)}
          />
        ) : null}
      </View>

      {confirmDelete ? (
        <View
          style={[
            cardStyles.confirmBox,
            {
              backgroundColor: theme.colors.surface2,
              borderTopColor: theme.colors.border,
            },
          ]}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>
            {t("account.removeFromPaseo", { label: account.label, id: account.id })}
          </Text>
          {activeHostId === pluginHostId && account.isolatedDir ? (
            <Pressable
              accessibilityRole="checkbox"
              onPress={() => setDeleteDir((prev) => !prev)}
              accessibilityState={{ checked: deleteDir }}
              style={[cardStyles.checkboxRow, compact && { minHeight: 44 }]}
            >
              <Icon
                name={deleteDir ? "CheckSquare" : "Square"}
                size={16}
                color={deleteDir ? theme.colors.statusDanger : theme.colors.foregroundMuted}
              />
              <Text style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t("account.alsoDeleteTheIsolatedCredentialsDirectoryThe", { path: shortenHomePath(account.isolatedDir, hostHome) })}
              </Text>
            </Pressable>
          ) : null}
          <View style={cardStyles.confirmRow}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("account.yourDefaultDesktopAccountAndOtherIsolated")}
            </Text>
            <View style={[cardStyles.actionGroup, compact && cardStyles.compactGroup]}>
              <ActionButton
                grid
                label={t("account.cancel")}
                variant="outline"
                theme={theme}
                onPress={() => {
                  setConfirmDelete(false);
                  setDeleteDir(false);
                }}
              />
              <ActionButton
                grid
                label={t("account.confirmDeletion")}
                icon="Trash2"
                variant="danger"
                loading={busy}
                theme={theme}
                onPress={() => {
                  setConfirmDelete(false);
                  setDeleteDir(false);
                  onDelete(account, deleteDir);
                }}
              />
            </View>
          </View>
        </View>
      ) : null}
    </SurfaceCard>
  );
}
