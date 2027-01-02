import { prepareWorkBuddyDeploy } from "./workbuddy-deploy";
import { workBuddyDeadline, workBuddyRejected } from "../shared/workbuddy-session";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { accountListOptions, accountLoadErrorKey, accountPageNotice, type LoadReason } from "./account-loading";
import { exportClaudeAuthRpc, importClaudeAuthRpc, type ClaudeSyncedAuth } from "../shared/contracts";
import { portableDeploymentPreset, portableHostRetry, verifyPortableProvider } from "./portable-deploy";
import { portableLoginEntry } from "../shared/portable-login.mjs";
import { detectRemoteBrowserAccess, managementHosts, managementTarget } from "./web";
import { codexSyncFeedback, translateDiagnostic } from "./diagnostics";
import { CodexPairingRequired, prepareCodexPaseoLink } from "./codex-paseo-link";
import { messages, type Translate } from "./messages";
import { GatewayLauncher } from "./gateway-modal";
import sizing from "./manager-layout.json";
import { useTranslation } from "@getpaseo/plugin/client";
import type { PluginScreenProps, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useHosts, useRpc, useSettings } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
import {
  ACCOUNT_EMAIL_ENV,
  ACCOUNT_PLAN_ENV,
  ACCOUNT_PLAN_EXPIRES_AT_ENV,
  CODEX_MODEL_CHECK_INTERVAL_MS,
  classifyProviderMeta,
  LanProxyProfileSchema,
  cancelLoginRpc,
  accountQuotaRpc,
  deleteAccountRpc,
  deployAcpKeyRpc,
  deleteSshRouteRpc,
  discoverModelsRpc,
  exportAntigravityAuthRpc,
  exportMiniMaxAuthRpc,
  exportQoderAuthRpc,
  exportWorkBuddyAuthRpc,
  formatAntigravityPlanType,
  getCheckinStateRpc,
  connectedCheckinHostsRpc,
  pollFleetJobRpc,
  type FleetJobInput,
  beginFleetRunRpc,
  renewFleetRunRpc,
  endFleetRunRpc,
  getRuntimeBundleRpc,
  importAntigravityAuthRpc,
  importMiniMaxAuthRpc,
  importQoderAuthRpc,
  importWorkBuddyAuthRpc,
  isMiniMaxPreset,
  isQoderPreset,
  isWorkBuddyPreset,
  isManagedBuiltinId,
  isManagedDomesticPreset,
  lanProxySettings,
  listAccountsRpc,
  listSshRoutesRpc,
  logoutAccountRpc,
  pollLoginRpc,
  remoteRelayQuotaRpc,
  resolveDisplayPlanExpiration,
  runCheckinRpc,
  saveAccountRpc,
  saveFleetCheckinRpc,
  saveSshRouteRpc,
  slugifyProviderId,
  startLoginRpc,
  submitLoginCodeRpc,
  testProxyRpc,
  testSshRouteRpc,
  toLoopbackProxyUrl,
  toggleAccountRpc,
  updateCheckinSettingsRpc,
  type AccountCheckinRecord,
  type AntigravityExportedAuth,
  type AntigravitySubmode,
  type CheckinMode,
  type CheckinStateOutput,
  type DomesticAcpPreset,
  type EditableAccountKind,
  type FleetAccountCheckinEntry,
  type FleetHostCheckinSnapshot,
  type LanProxyProfile,
  type LoginJobSnapshot,
  type LoginMethod,
  type ManagedAccount,
  type MiniMaxExportedAuth,
  type MiniMaxSyncedAuth,
  type QoderBrowserAuth,
  type QoderExportedAuth,
  type RuntimeBundleOutput,
  type SaveAccountInput,
  type WorkBuddyExportedAuth,
  type WorkBuddySyncedAuth,
} from "../shared/contracts";
import { ModelModal } from "./model-modal";
import { discoverOnHost } from "./model-management";
import { AccountCard } from "./account-card";
import { CheckinPanel } from "./checkin-panel";
import {
  confirmationNotice,
  deduplicateCheckinResults,
  withBuddyReceipts,
} from "./checkin-summary";
import {
  DeploymentError,
  EditAccountModal,
  type SaveAccountSubmitOptions,
} from "./edit-account-modal";
import { LanProxyModal, type LanProxyApplyRequest } from "./lan-proxy-modal";
import { LoginModal } from "./login-modal";
import {
  applyLanProxyToHost,
  deleteAccountViaPaseoClient,
  exportAntigravityAuthViaPaseoClient,
  exportMiniMaxAuthViaPaseoClient,
  exportQoderAuthViaPaseoClient,
  exportWorkBuddyAuthViaPaseoClient,
  exportClaudeAuthViaPaseoClient,
  listAccountsViaPaseoClient,
  readSourceAccountSecretsViaPaseoClient,
  replaceProvidersForHost,
  type SourceAccountSecrets,
  saveAccountViaPaseoClient,
  saveCodexSourceViaPaseoClient,
  saveProxySourceViaPaseoClient,
  syncCodexSourceDependentsViaPaseoClient,
  toggleAccountViaPaseoClient,
  type SyncedAccountMetadata,
} from "./remote-host-adapter";
import {
  detectRemoteIsWindows,
  isHostLivenessTimeout,
  stageRuntimeBundleViaPaseoClient,
  withFreshPaseoClient,
  withTransientHostRetry,
} from "./remote-exec";
import {
  cancelRemoteLogin,
  isRemoteLoginJobId,
  logoutAccountViaPaseoClient,
  pollRemoteLogin,
  startRemoteLoginViaPaseoClient,
  submitRemoteLoginCode,
} from "./remote-login";
import { readRemoteAccountQuotaViaPaseoClient } from "./remote-quota";
import {
  type DesktopProgress,
  type FleetRun,
  acquireFleetRun,
  buildDedupSeedFromState,
  discoverFleetCheckinCatalog,
  fleetCheckinHosts,
  extractHostCheckinCatalogFromAccounts,
  mergeHostCheckinRecords,
  readRemoteCheckinAccounts,
  runFleetCheckin,
  runRemoteHostCheckinViaPaseoClient,
} from "./remote-checkin";
import {
  deleteSshRouteViaPaseoClient,
  listSshRoutesViaPaseoClient,
  saveSshRouteViaPaseoClient,
  testProxyViaPaseoClient,
  testSshRouteViaPaseoClient,
} from "./remote-routes";
import { HelpGuideModal, type HelpGuideTab } from "./help-guide-modal";
import { SshRouteModal } from "./ssh-route-modal";
import { ActionButton, CompactLayout, EmptyCard, FilterTabs, StatusPill } from "./ui-kit";

const DEFAULT_LAN_PROXY_PROFILE: LanProxyProfile = LanProxyProfileSchema.parse({});
const SELECTED_HOST_STATE = { selected: true };

type FilterTab = "all" | "builtin" | "codex" | "claude" | "antigravity" | "domestic" | "relay";

const screenStyles = StyleSheet.create({
  root: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    alignItems: "center",
  },
  column: {
    width: "100%",
    maxWidth: sizing.maxWidth,
    gap: sizing.sections.gap,
  },
  embeddedColumn: {
    width: "100%",
    gap: sizing.sections.gap,
  },
  hostBarCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  hostBarHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  hostBarMeta: {
    flexWrap: "wrap",
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  hostBarHelpButton: {
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
  },
  hostBarHelpText: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: 11,
    fontWeight: "500",
  },
  hostBarHint: {
    fontSize: 11,
    lineHeight: 16,
  },
  hostPills: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  hostPill: {
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
  },
  hostDot: {
    width: 7,
    height: 7,
    borderRadius: 999,
  },
  hostPillText: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: 12,
    fontWeight: "500",
  },
  touchTarget: {
    minHeight: 44,
    justifyContent: "center",
  },
  stacked: {
    flexDirection: "column",
    alignItems: "stretch",
    flexWrap: "nowrap",
  },
  heroCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  heroTop: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  heroText: {
    flex: 1,
    minWidth: 220,
    gap: 4,
  },
  heroTitleRow: {
    flexWrap: "wrap",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  heroTitle: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: 16,
    fontWeight: "600",
  },
  heroSubtitle: {
    fontSize: 12,
    lineHeight: 18,
  },
  heroActions: {
    maxWidth: "100%",
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  statsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  statPill: {
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: 1,
  },
  statText: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: 12,
  },
  noticeCard: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  lanCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  lanTop: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  lanTitleRow: {
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    flexWrap: "wrap",
  },
  lanTitle: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  lanActions: {
    maxWidth: "100%",
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  section: {
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: sizing.accounts.columnGap,
    rowGap: sizing.accounts.rowGap,
  },
  tipCard: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  tipText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 18,
  },
});

function LoadNotice({
  message,
  theme,
  retry,
  pending = false,
}: {
  message: string;
  theme: PluginSurfaceProps["theme"];
  retry?: () => void;
  pending?: boolean;
}) {
  const { t } = useTranslation(messages);
  const noticeStyle = useMemo(
    () => [
      screenStyles.noticeCard,
      {
        alignItems: "center" as const,
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
      },
    ],
    [theme],
  );
  const textStyle = useMemo(
    () => [screenStyles.tipText, { color: theme.colors.foreground }],
    [theme],
  );
  return (
    <View style={noticeStyle}>
      <Icon
        name={retry ? "AlertTriangle" : "Info"}
        size={15}
        color={retry ? theme.colors.statusWarning : theme.colors.foregroundMuted}
      />
      <Text accessibilityLiveRegion="polite" style={textStyle}>
        {message}
      </Text>
      {retry ? (
        <ActionButton
          label={t("manager.retry")}
          icon="RefreshCw"
          theme={theme}
          loading={pending}
          onPress={retry}
        />
      ) : null}
    </View>
  );
}

function selectCodexSourceAccount(
  accounts: ManagedAccount[],
  input: SaveAccountInput,
  sourceLabel: string,
  t: Translate,
): ManagedAccount {
  const eligible = accounts.filter(
    (account) => account.kind === "codex-official" && !account.codexSource && account.enabled,
  );
  const selected = eligible.find((account) => account.id === input.id);
  if (!selected || selected.authState !== "logged_in") {
    throw new Error(
      t("manager.signInToTheCodexAccountWith", { sourceLabel }),
    );
  }
  return selected;
}

export function AccountsManagerView({
  theme,
  host,
  layout,
  initialServerId,
  initialQuotaProvider,
  embeddedInSettings = false,
}: PluginSurfaceProps & { initialServerId: string; initialQuotaProvider?: string; embeddedInSettings?: boolean }) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const allHosts = useHosts();
  const lanProxySettingsState = useSettings(lanProxySettings);
  const listAccounts = useRpc(listAccountsRpc);
  const beginFleetRun = useRpc(beginFleetRunRpc);
  const endFleetRun = useRpc(endFleetRunRpc);
  const renewFleetRun = useRpc(renewFleetRunRpc);
  const startManualRun = useCallback(
    () =>
      acquireFleetRun(
        { begin: beginFleetRun, renew: renewFleetRun, end: endFleetRun },
        {
          onWaiting: () => toast.show(t("checkin.queued"), { variant: "info" }),
          timeoutMessage: t("checkin.queueTimeout"),
        },
      ),
    [beginFleetRun, renewFleetRun, endFleetRun, toast, t],
  );
  const getCheckinState = useRpc(getCheckinStateRpc);
  const connectedCheckinHosts = useRpc(connectedCheckinHostsRpc);
  const pollFleetJob = useRpc(pollFleetJobRpc);
  const runFleetJob = useCallback(
    async (job: FleetJobInput) => {
      for (;;) {
        const result = await withTransientHostRetry(() => pollFleetJob(job));
        if (result) return result;
      }
    },
    [pollFleetJob],
  );
  const updateCheckinSettings = useRpc(updateCheckinSettingsRpc);
  const runCheckin = useRpc(runCheckinRpc);
  const saveFleetCheckin = useRpc(saveFleetCheckinRpc);
  const readQuota = useRpc(accountQuotaRpc);
  const readRemoteRelayQuota = useRpc(remoteRelayQuotaRpc);
  const getRuntimeBundle = useRpc(getRuntimeBundleRpc);
  const saveAccount = useRpc(saveAccountRpc);
  const deployKey = useRpc(deployAcpKeyRpc);
  const exportQoderAuth = useRpc(exportQoderAuthRpc);
  const importQoderAuth = useRpc(importQoderAuthRpc);
  const exportWorkBuddyAuth = useRpc(exportWorkBuddyAuthRpc);
  const importWorkBuddyAuth = useRpc(importWorkBuddyAuthRpc);
  const exportMiniMaxAuth = useRpc(exportMiniMaxAuthRpc);
  const importMiniMaxAuth = useRpc(importMiniMaxAuthRpc);
  const exportClaudeAuth = useRpc(exportClaudeAuthRpc);
  const importClaudeAuth = useRpc(importClaudeAuthRpc);
  const exportAntigravityAuth = useRpc(exportAntigravityAuthRpc);
  const importAntigravityAuth = useRpc(importAntigravityAuthRpc);
  const toggleAccount = useRpc(toggleAccountRpc);
  const deleteAccount = useRpc(deleteAccountRpc);
  const logoutAccount = useRpc(logoutAccountRpc);
  const testProxy = useRpc(testProxyRpc);
  const discoverModels = useRpc(discoverModelsRpc);
  const startLogin = useRpc(startLoginRpc);
  const submitLoginCode = useRpc(submitLoginCodeRpc);
  const pollLogin = useRpc(pollLoginRpc);
  const cancelLogin = useRpc(cancelLoginRpc);
  const listSshRoutes = useRpc(listSshRoutesRpc);
  const saveSshRoute = useRpc(saveSshRouteRpc);
  const deleteSshRoute = useRpc(deleteSshRouteRpc);
  const testSshRoute = useRpc(testSshRouteRpc);

  const [selectedServerId, setSelectedServerId] = useState(initialServerId);
  const [pendingQuotaProvider, setPendingQuotaProvider] = useState(initialQuotaProvider);
  const clearPendingQuota = useCallback(() => setPendingQuotaProvider(undefined), []);
  const [livePlanExpiryByKey, setLivePlanExpiryByKey] = useState<Record<string, string>>({});
  const clearLivePlanExpiry = useCallback((serverId: string, accountId: string) => {
    const key = `${serverId}:${accountId}`;
    setLivePlanExpiryByKey((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);
  const [filter, setFilter] = useState<FilterTab>("all");
  const [busyAccounts, setBusyAccounts] = useState<ReadonlySet<string>>(new Set());

  const [savingCheckinSettings, setSavingCheckinSettings] = useState(false);
  const [inspectingFleetCheckin, setInspectingFleetCheckin] = useState(false);
  const [runningFleetCheckin, setRunningFleetCheckin] = useState(false);
  const [desktopProgress, setDesktopProgress] = useState<Record<string, DesktopProgress>>({});
  const [runningCheckinIds, setRunningCheckinIds] = useState<Record<string, boolean>>({});

  const [modalOpen, setModalOpen] = useState(false);
  const [modelTarget, setModelTarget] = useState<{ serverId: string; account: ManagedAccount } | null>(null);
  const [editing, setEditing] = useState<ManagedAccount | null>(null);
  const [deployMode, setDeployMode] = useState(false);
  const [initialKind, setInitialKind] = useState<EditableAccountKind>("codex-official");
  const [initialAntigravityMode, setInitialAntigravityMode] =
    useState<AntigravitySubmode>("google-oauth");
  const [initialDomesticPreset, setInitialDomesticPreset] = useState<DomesticAcpPreset>("trae");
  const [saving, setSaving] = useState(false);

  const [lanModalOpen, setLanModalOpen] = useState(false);
  const [sshRouteModalOpen, setSshRouteModalOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideTab, setGuideTab] = useState<HelpGuideTab>("hosts");
  const openGuide = useCallback((tab: HelpGuideTab) => {
    setGuideTab(tab);
    setGuideOpen(true);
  }, []);
  const openHostGuide = useCallback(() => openGuide("hosts"), [openGuide]);
  const openQuickStart = useCallback(() => openGuide("workflow"), [openGuide]);
  const [applyingLanProxy, setApplyingLanProxy] = useState(false);
  const [localProfileOverride, setLocalProfileOverride] = useState<LanProxyProfile | null>(null);

  const [loginTarget, setLoginTarget] = useState<{
    id: string;
    label: string;
    isolatedDir?: string | null;
    supportsDeviceLogin?: boolean;
  } | null>(null);
  const [loginMethod, setLoginMethod] = useState<LoginMethod>("device");
  const [loginJob, setLoginJob] = useState<LoginJobSnapshot | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const isRemoteBrowser = useMemo(() => detectRemoteBrowserAccess(), []);

  const lanProxyProfile = useMemo<LanProxyProfile>(() => {
    if (localProfileOverride) return localProfileOverride;
    if (lanProxySettingsState.status === "ready") return lanProxySettingsState.values;
    return DEFAULT_LAN_PROXY_PROFILE;
  }, [localProfileOverride, lanProxySettingsState]);

  const hostEntries = useMemo(
    () => managementHosts({ id: host.id, label: host.label }, allHosts),
    [allHosts, host.id, host.label],
  );

  const onlineHosts = useMemo(
    () => hostEntries.filter((h) => h.status === "online"),
    [hostEntries],
  );

  const activeHost = managementTarget(hostEntries, selectedServerId);
  const switchingLocked =
    saving || applyingLanProxy || busyAccounts.size > 0 || loginJob?.status === "running";
  const selectHost = useCallback(
    (serverId: string) => {
      if (switchingLocked || serverId === selectedServerId) return;
      setLoginJob(null);
      setLoginTarget(null);
      setModelTarget(null);
      setModalOpen(false);
      setEditing(null);
      setLanModalOpen(false);
      setSshRouteModalOpen(false);
      setPendingQuotaProvider(undefined);
      setFilter("all");
      setSelectedServerId(serverId);
    },
    [switchingLocked, selectedServerId],
  );

  const hostActions = useMemo(
    () => new Map(hostEntries.map(({ serverId }) => [serverId, () => selectHost(serverId)])),
    [hostEntries, selectHost],
  );
  const accountKey = useCallback(
    (id: string) => JSON.stringify([activeHost.serverId, id]),
    [activeHost.serverId],
  );
  const setAccountBusy = useCallback(
    (id: string, busy: boolean) => {
      setBusyAccounts((current) => {
        const next = new Set(current);
        if (busy) next.add(accountKey(id));
        else next.delete(accountKey(id));
        return next;
      });
    },
    [accountKey],
  );
  const isLocalPluginHost = activeHost.serverId === host.id;
  const isTargetOnline = activeHost.status === "online";
  const canDeployToOtherHosts = onlineHosts.some((h) => h.serverId !== activeHost.serverId);

  const runtimeBundleRef = useRef<Promise<RuntimeBundleOutput> | null>(null);
  const ensureRemoteRuntime = useCallback(
    async (targetServerId: string, options?: { forceWhenPluginEnabled?: boolean }) => {
      if (targetServerId === host.id) return;
      if (!runtimeBundleRef.current) {
        runtimeBundleRef.current = getRuntimeBundle({}).catch((error) => {
          runtimeBundleRef.current = null;
          throw error;
        });
      }
      await stageRuntimeBundleViaPaseoClient(
        targetServerId,
        await runtimeBundleRef.current,
        options,
      );
    },
    [host.id, getRuntimeBundle],
  );

  const ensureHostRuntime = useCallback(
    (id: string) => ensureRemoteRuntime(id, { forceWhenPluginEnabled: true }),
    [ensureRemoteRuntime],
  );
  const queryClient = useQueryClient();
  const accountSource = useMemo(
    () => ({
      pluginHostId: host.id,
      serverId: activeHost.serverId,
      listLocal: listAccounts,
      ensureRuntime: () => ensureRemoteRuntime(activeHost.serverId),
    }),
    [host.id, activeHost.serverId, listAccounts, ensureRemoteRuntime],
  );
  const accountQuery = useQuery({
    ...accountListOptions(accountSource),
    enabled: isTargetOnline,
  });
  const data = isTargetOnline ? accountQuery.data?.list : undefined;
  const loading = isTargetOnline && accountQuery.isPending;
  const refreshing = isTargetOnline && accountQuery.isFetching && !!data;
  const loadErrorKey =
    isTargetOnline && accountQuery.isError ? accountLoadErrorKey(accountQuery.error) : null;
  const pageNotice = accountPageNotice(accountQuery.data, refreshing);
  const accountsReadOnly = pageNotice === "manager.localFallback" || loadErrorKey === "manager.configDenied";
  const disableHostActions = !isTargetOnline || accountsReadOnly;
  const loadError = loadErrorKey ? t(loadErrorKey, { label: activeHost.label }) : null;

  // Check-in settings belong to the installation, independent of the selected account host.
  const checkinKey = useMemo(() => ["checkin", host.id] as const, [host.id]);
  const checkinQuery = useQuery({
    queryKey: checkinKey,
    queryFn: () => getCheckinState({}),
    refetchInterval: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const checkinState = checkinQuery.data ?? null;
  const { data: savedCheckinHosts, refetch: refreshConnected } = useQuery({
    queryKey: ["checkin-hosts", host.id],
    queryFn: () => connectedCheckinHosts({}),
    refetchInterval: 60_000,
    retry: false,
  });
  const checkinHosts = useMemo(
    () => fleetCheckinHosts(hostEntries, savedCheckinHosts ?? [], host.id),
    [hostEntries, savedCheckinHosts, host.id],
  );
  const setCheckinState = useCallback(
    (next: CheckinStateOutput) => {
      void queryClient.cancelQueries({ queryKey: checkinKey });
      queryClient.setQueryData(checkinKey, next);
    },
    [queryClient, checkinKey],
  );

  const load = useCallback(
    async (reason: Exclude<LoadReason, "open"> = "changed") => {
      if (!isTargetOnline) return;
      const options = accountListOptions(accountSource, reason);
      if (reason === "changed") {
        await queryClient.cancelQueries({ queryKey: options.queryKey });
        // A deployment or proxy change can also affect hosts outside the current view.
        void queryClient.invalidateQueries({
          queryKey: ["accounts", host.id],
          refetchType: "none",
        });
        void queryClient.invalidateQueries({
          queryKey: ["checkin-catalog", host.id],
          refetchType: "none",
        });
      }
      if (reason === "manual") {
        void queryClient.invalidateQueries({ queryKey: checkinKey });
      }
      // The observer keeps the last successful result and displays any fetch error.
      await queryClient.fetchQuery(options).catch(() => undefined);
    },
    [isTargetOnline, accountSource, queryClient, checkinKey, host.id],
  );

  const retryRead = useCallback(() => void load("retry"), [load]);
  const refresh = useCallback(() => void load("manual"), [load]);
  const retryCheckin = checkinQuery.refetch;

  useEffect(() => {
    setModelTarget(null);
  }, [activeHost.serverId]);

  useEffect(() => {
    if (!isTargetOnline || !data || loading || refreshing) return;
    const timer = setTimeout(() => {
      void load("scheduled");
    }, data.modelCheckInMs ?? CODEX_MODEL_CHECK_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [data, isTargetOnline, loading, refreshing, load]);

  const readQuotaForActiveHost = useCallback(
    async ({ provider }: { provider: string }) => {
      const targetServerId = activeHost.serverId;
      const result = isLocalPluginHost
        ? await readQuota({ provider })
        : await (async () => {
            const targetAccount = data?.accounts.find((a) => a.id === provider);
            if (!targetAccount) {
              return { status: "unavailable" as const, remainingPct: null, resetsAt: null };
            }
            return readRemoteAccountQuotaViaPaseoClient({
              serverId: targetServerId,
              pluginHostId: host.id,
              account: targetAccount,
              readLocalQuota: readQuota,
              readRemoteRelayQuota,
              ensureRuntime: () => ensureRemoteRuntime(targetServerId, { forceWhenPluginEnabled: true }),
            });
          })();
      if (result.planExpiresAt) {
        const key = `${targetServerId}:${provider}`;
        const nextExpiry = result.planExpiresAt;
        setLivePlanExpiryByKey((prev) =>
          prev[key] === nextExpiry ? prev : { ...prev, [key]: nextExpiry },
        );
      }
      return result;
    },
    [
      isLocalPluginHost,
      readQuota,
      data,
      activeHost.serverId,
      host.id,
      readRemoteRelayQuota,
      ensureRemoteRuntime,
    ],
  );

  const currentLogin = useRef<LoginJobSnapshot | null>(null);
  const loginContextRef = useRef<{ serverId: string; accountId: string } | null>(null);

  const refreshCodexDependentsAfterLogin = useCallback(
    async (originServerId: string, originProviderId: string) => {
      const otherOnlineIds = hostEntries
        .filter((h) => h.status === "online" && h.serverId !== originServerId)
        .map((h) => h.serverId);
      if (otherOnlineIds.length === 0) return;

      let meta: SyncedAccountMetadata | null = null;
      let isOfficialCodexOrigin =
        originProviderId === "codex" || originProviderId.startsWith("codex-");
      try {
        const listed =
          originServerId === host.id
            ? await listAccounts({})
            : await listAccountsViaPaseoClient(originServerId);
        const acc = listed.accounts.find((a) => a.id === originProviderId);
        if (acc) {
          isOfficialCodexOrigin = acc.kind === "codex-official" && !acc.codexSource;
          if (acc.accountEmail || acc.planType) {
            meta = { email: acc.accountEmail, planType: acc.planType };
          }
        }
      } catch {
        // Still refresh remote dependents even if reading fresh metadata fails.
      }
      if (!isOfficialCodexOrigin) return;

      try {
        const result = await syncCodexSourceDependentsViaPaseoClient(
          originServerId,
          originProviderId,
          otherOnlineIds,
          { meta },
        );
        const feedback = codexSyncFeedback(t, hostEntries, result);
        if (feedback?.variant === "error") toast.error(feedback.message);
        else if (feedback) toast.show(feedback.message, { variant: feedback.variant });
      } catch {
        toast.error(t("manager.codexSyncCheckFailed"));
      }
    },
    [hostEntries, host.id, listAccounts, toast, t],
  );

  const acceptLoginUpdate = useCallback(
    (next: LoginJobSnapshot) => {
      const current = currentLogin.current;
      if (!current || current.jobId !== next.jobId || current.status !== "running") return;
      if (current.authCodeSubmitted && !next.authCodeSubmitted && next.status === "running") return;
      currentLogin.current = next;
      setLoginJob(next);
      if (next.status === "succeeded") {
        toast.show(t("manager.accountSignedIn"), { variant: "success" });
        void load();
        const ctx = loginContextRef.current;
        if (ctx) {
          void refreshCodexDependentsAfterLogin(ctx.serverId, ctx.accountId);
        }
      }
    },
    [toast, load, t, refreshCodexDependentsAfterLogin],
  );

  useEffect(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    const jobId = loginJob?.jobId;
    if (!jobId || loginJob?.status !== "running") return;
    pollTimerRef.current = setInterval(() => {
      const pollPromise = isRemoteLoginJobId(jobId)
        ? pollRemoteLogin(jobId)
        : pollLogin({ jobId });
      void pollPromise
        .then(acceptLoginUpdate)
        .catch(() => undefined);
    }, 1200);

    return () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [loginJob?.jobId, loginJob?.status, pollLogin, acceptLoginUpdate]);

  const accounts = useMemo(() => {
    const raw = data?.accounts ?? [];
    if (!Object.keys(livePlanExpiryByKey).length) return raw;
    return raw.map((acc) => {
      const liveExpiry = livePlanExpiryByKey[`${activeHost.serverId}:${acc.id}`];
      if (!liveExpiry) return acc;
      const resolved = resolveDisplayPlanExpiration(acc, liveExpiry);
      if (
        resolved.planExpiresAt === acc.planExpiresAt &&
        resolved.planExpiresAtSource === (acc.planExpiresAtSource ?? null)
      ) {
        return acc;
      }
      return {
        ...acc,
        planExpiresAt: resolved.planExpiresAt,
        planExpiresAtSource: resolved.planExpiresAtSource,
      };
    });
  }, [data?.accounts, livePlanExpiryByKey, activeHost.serverId]);
  const existingAccountIds = useMemo(() => new Set(accounts.map((a) => a.id)), [accounts]);

  // Discover each other host independently. The active host already has a list request.
  const catalogs = useQueries({
    queries: hostEntries.map((entry) => ({
      queryKey: ["checkin-catalog", host.id, entry.serverId, entry.status],
      enabled: entry.serverId !== activeHost.serverId && !checkinQuery.isPending,
      staleTime: 60_000,
      retry: false,
      refetchOnWindowFocus: false,
      queryFn: async () => {
        const [catalog] = await discoverFleetCheckinCatalog({
          hosts: [entry],
          activeHostId: activeHost.serverId,
          activeHostAccounts: null,
          currentState: checkinState,
        });
        return catalog;
      },
    })),
  });
  const fleetCatalog = hostEntries.flatMap((entry, index) => {
    if (checkinHosts[index]?.viaDaemon) return [];
    if (entry.serverId === activeHost.serverId && data) {
      return [
        extractHostCheckinCatalogFromAccounts(
          entry.serverId,
          entry.label,
          entry.status,
          data.accounts,
        ),
      ];
    }
    const catalog = catalogs[index]?.data;
    return catalog ? [{ ...catalog, hostLabel: entry.label }] : [];
  });

  // Standalone logins have no catalog entry until the first check-in.
  const showCheckinPanel = checkinHosts.length > 0;

  const activeHostRecords = useMemo<Record<string, FleetAccountCheckinEntry>>(() => {
    const out: Record<string, FleetAccountCheckinEntry> = {};
    if (!checkinState) return out;
    if (isLocalPluginHost) {
      for (const [id, rec] of Object.entries(checkinState.records)) {
        out[id] = rec;
      }
      const fleetLocal = checkinState.fleetHosts?.[host.id];
      if (fleetLocal && fleetLocal.dayKey === checkinState.todayKey) {
        for (const rec of fleetLocal.records) {
          if (out[rec.providerId] && rec.sharedWithHostLabel && !out[rec.providerId]!.sharedWithHostLabel) {
            out[rec.providerId] = {
              ...out[rec.providerId]!,
              sharedWithHostLabel: rec.sharedWithHostLabel,
            };
          }
        }
      }
      return withBuddyReceipts(out, checkinState, activeHost.serverId);
    }
    const remoteSnap = checkinState.fleetHosts?.[activeHost.serverId];
    if (remoteSnap) {
      for (const rec of remoteSnap.records) {
        out[rec.providerId] = rec;
      }
    }
    return withBuddyReceipts(out, checkinState, activeHost.serverId);
  }, [checkinState, isLocalPluginHost, host.id, activeHost.serverId]);

  const counts = useMemo(() => {
    let builtin = 0;
    let codex = 0;
    let claude = 0;
    let antigravity = 0;
    let domestic = 0;
    let relay = 0;
    let loggedIn = 0;
    for (const acc of accounts) {
      if (acc.isBuiltin) builtin += 1;
      if (acc.id === "codex" || acc.kind === "codex-official") codex += 1;
      if (acc.id === "claude" || acc.kind === "claude-official") claude += 1;
      if (acc.kind === "antigravity") antigravity += 1;
      if (acc.kind === "domestic-acp" || acc.kind === "other-custom") domestic += 1;
      if (
        acc.kind === "claude-relay" ||
        acc.kind === "codex-relay" ||
        (acc.kind === "antigravity" && acc.antigravityMode === "relay")
      ) {
        relay += 1;
      }

      if (acc.authState === "logged_in" || acc.authState === "api_key") loggedIn += 1;
    }
    return { all: accounts.length, builtin, codex, claude, antigravity, domestic, relay, loggedIn };
  }, [accounts]);

  const visibleAccounts = useMemo(() => {
    if (filter === "all") {
      if (initialQuotaProvider && isLocalPluginHost) {
        return [...accounts].sort((a, b) => Number(b.id === initialQuotaProvider) - Number(a.id === initialQuotaProvider));
      }
      return accounts;
    }
    if (filter === "builtin") return accounts.filter((a) => a.isBuiltin);
    if (filter === "codex") return accounts.filter((a) => a.id === "codex" || a.kind === "codex-official");
    if (filter === "claude") return accounts.filter((a) => a.id === "claude" || a.kind === "claude-official");
    if (filter === "antigravity") return accounts.filter((a) => a.kind === "antigravity");
    if (filter === "domestic") {
      return accounts.filter((a) => a.kind === "domestic-acp" || a.kind === "other-custom");
    }
    return accounts.filter(
      (a) =>
        a.kind === "claude-relay" ||
        a.kind === "codex-relay" ||
        (a.kind === "antigravity" && a.antigravityMode === "relay"),
    );
  }, [accounts, filter, initialQuotaProvider, isLocalPluginHost]);

  const openCreate = (
    kind: EditableAccountKind = "codex-official",
    opts?: {
      antigravityMode?: AntigravitySubmode;
      domesticPreset?: DomesticAcpPreset;
    },
  ) => {
    if (!isTargetOnline) {
      toast.error(t("manager.isOffline", { label: activeHost.label }));
      return;
    }
    setEditing(null);
    setDeployMode(false);
    setInitialKind(kind);
    setInitialAntigravityMode(opts?.antigravityMode ?? "google-oauth");
    setInitialDomesticPreset(opts?.domesticPreset ?? "trae");
    setModalOpen(true);
  };

  const openEdit = (account: ManagedAccount) => {
    setEditing(account);
    setDeployMode(false);
    setModalOpen(true);
  };

  useEffect(() => {
    if (modalOpen && (!isTargetOnline || activeHost.serverId !== selectedServerId)) {
      setModalOpen(false);
      setEditing(null);
    }
  }, [modalOpen, isTargetOnline, activeHost.serverId, selectedServerId]);

  const openDeploy = (account: ManagedAccount) => {
    setEditing(account);
    setDeployMode(true);
    setModalOpen(true);
  };

  const handleCloneNew = (account: ManagedAccount) => {
    if (account.id === "codex") {
      openCreate("codex-official");
    } else if (account.id === "claude") {
      openCreate("claude-official");
    } else if (account.kind === "antigravity") {
      openCreate("antigravity", { antigravityMode: "google-oauth" });
    } else if (account.kind === "domestic-acp") {
      openCreate("domestic-acp", { domesticPreset: account.domesticPreset ?? "trae" });
    }
  };

  const handleTriggerLogin = useCallback(
    async (
      account: {
        id: string;
        label: string;
        isolatedDir?: string | null;
        supportsDeviceLogin?: boolean;
      },
      method: LoginMethod,
    ) => {
      setAccountBusy(account.id, true);
      setLoginTarget(account);
      setLoginMethod(method);
      loginContextRef.current = { serverId: activeHost.serverId, accountId: account.id };
      try {
        const snapshot = isLocalPluginHost
          ? await startLogin({ id: account.id, method })
          : await startRemoteLoginViaPaseoClient(activeHost.serverId, account.id, method, {
              ensureRuntime: () => ensureRemoteRuntime(activeHost.serverId, { forceWhenPluginEnabled: true }),
            });
        currentLogin.current = snapshot;
        setLoginJob(snapshot);
        if (snapshot.status === "succeeded") {
          toast.show(t("manager.accountSignedIn"), { variant: "success" });
          await load();
          void refreshCodexDependentsAfterLogin(activeHost.serverId, account.id);
        }
      } catch (err) {
        toast.error(translateDiagnostic(t, err instanceof Error ? err.message : String(err)));
      } finally {
        setAccountBusy(account.id, false);
      }
    },
    [
      isLocalPluginHost,
      activeHost.serverId,
      setAccountBusy,
      startLogin,
      ensureRemoteRuntime,
      toast,
      load,
      t,
      refreshCodexDependentsAfterLogin,
    ],
  );

  const handleSubmitLoginCode = async (code: string) => {
    if (!loginJob) return;
    const next = isRemoteLoginJobId(loginJob.jobId)
      ? await submitRemoteLoginCode(loginJob.jobId, code)
      : await submitLoginCode({ jobId: loginJob.jobId, code });
    acceptLoginUpdate(next);
  };
  const handleRetryLogin = () => {
    if (loginTarget) void handleTriggerLogin(loginTarget, loginMethod);
  };

  const handleSwitchLoginToDevice = useCallback(async () => {
    if (!loginTarget) return;
    if (loginJob?.status === "running") {
      try {
        if (isRemoteLoginJobId(loginJob.jobId)) {
          await cancelRemoteLogin(loginJob.jobId);
        } else {
          await cancelLogin({ jobId: loginJob.jobId });
        }
      } catch {
        // Ignore cancel errors.
      }
    }
    const nextMethod: LoginMethod =
      loginMethod === "relogin" || loginMethod === "relogin-device" ? "relogin-device" : "device";
    await handleTriggerLogin(loginTarget, nextMethod);
  }, [loginTarget, loginJob, loginMethod, cancelLogin, handleTriggerLogin]);

  const handleSave = async (input: SaveAccountInput, options: SaveAccountSubmitOptions) => {
    setSaving(true);
    try {
      const targets = [...new Set(options.targetServerIds)];
      if (
        !isTargetOnline ||
        !targets.length ||
        targets.some((id) => !onlineHosts.some((h) => h.serverId === id)) ||
        (deployMode && (targets.includes(activeHost.serverId) || editing?.id !== input.id))
      ) {
        throw new Error(t("editor.selectAtLeastOneOnlineTargetHost"));
      }
      const deployOriginId = activeHost.serverId;
      const deployOriginLabel = activeHost.label;
      const deployTargets = targets.filter((target) => target !== deployOriginId);

      const portablePreset = portableDeploymentPreset(input.id, input.domesticPreset);
      if (
        deployMode &&
        options.deployModelKey &&
        editing?.hasPortableLogin &&
        input.id &&
        portablePreset &&
        input.kind === "domestic-acp" &&
        deployTargets.length &&
        !input.apiKey?.trim()
      ) {
        const id = input.id;
        const { config: source } = await withFreshPaseoClient(
          deployOriginId,
          (c) => c.config.get(),
          portableHostRetry,
        );
        const saved = source.providers?.[id];
        const login = (saved?.env as Record<string, unknown> | undefined)?.PASEO_ACCOUNT_LOGIN;
        if (typeof login !== "string" || !login) {
          throw new Error("The source sign-in has changed. Reopen the account and retry.");
        }
        let selectedLogin = login;
        if (portablePreset === "workbuddy") {
          const result = await withFreshPaseoClient(
            deployOriginId, (source) => prepareWorkBuddyDeploy(source, id, login), portableHostRetry,
          );
          if (result.state === "changed") {
            throw new Error("The source sign-in has changed. Reopen the account and retry.");
          }
          if (
            result.state !== "ready" ||
            (editing.authSummary === workBuddyRejected && result.login === login)
          ) throw new Error(t("diagnostics.workBuddyLoginRejected"));
          selectedLogin = result.login;
          if ((workBuddyDeadline(selectedLogin) ?? Infinity) <= Date.now()) {
            throw new Error(t("diagnostics.workBuddyLoginExpired"));
          }
        }
        const results = await Promise.allSettled(
          deployTargets.map(async (targetId) => {
            const targetLabel = hostEntries.find((h) => h.serverId === targetId)?.label ?? targetId;
            try {
              const { targetConfig, isWindowsTarget } = await withFreshPaseoClient(
                targetId,
                async (target) => {
                  const { config } = await target.config.get();
                  const isWin = await detectRemoteIsWindows(target, config);
                  return { targetConfig: config, isWindowsTarget: isWin };
                },
                portableHostRetry,
              );
              const previous = targetConfig.providers?.[id];
              if (
                previous &&
                classifyProviderMeta(id, previous).domesticPreset !== input.domesticPreset
              ) {
                throw new Error(`Provider ID ${id} is already in use on the target host.`);
              }
              const baseEntry = portableLoginEntry(portablePreset, input.label, selectedLogin, {
                isWindows: isWindowsTarget,
              });
              const nextEnv: Record<string, string> = { ...baseEntry.env };
              if (editing.accountEmail?.trim()) {
                nextEnv[ACCOUNT_EMAIL_ENV] = editing.accountEmail.trim();
              }
              if (editing.planType?.trim()) {
                nextEnv[ACCOUNT_PLAN_ENV] = editing.planType.trim();
              }
              const portablePlanExpiresAt =
                input.planExpiresAt !== undefined
                  ? input.planExpiresAt
                  : editing.planExpiresAt;
              if (portablePlanExpiresAt?.trim()) {
                nextEnv[ACCOUNT_PLAN_EXPIRES_AT_ENV] = portablePlanExpiresAt.trim();
              }
              const entry = {
                ...baseEntry,
                env: nextEnv,
                ...(input.models && input.models.length > 0 ? { models: input.models } : {}),
              };
              await replaceProvidersForHost(
                targetId,
                targetConfig,
                targetConfig.providers?.[id] ? [id] : [],
                {
                  [id]: { ...entry, enabled: targetConfig.providers?.[id]?.enabled ?? true },
                },
                portableHostRetry,
              );
              if (targetConfig.providers?.[id]?.enabled === false) return;
              await verifyPortableProvider(targetId, id);
            } catch (error) {
              const detail = isHostLivenessTimeout(error)
                ? t("checkin.traeInstallTimeout")
                : error instanceof Error ? error.message : String(error);
              throw new Error(targetLabel + ": " + detail);
            }
          }),
        );
        const failures = results.flatMap((r) =>
          r.status === "rejected"
            ? [r.reason instanceof Error ? r.reason.message : String(r.reason)]
            : [],
        );
        if (failures.length)
          throw new DeploymentError(
            t("manager.hostsUpdatedFailed", {
              succeeded: results.length - failures.length,
              count: failures.length,
              value: failures.join("\n"),
            }),
            deployTargets.filter((_, index) => results[index].status === "rejected"),
          );
        setModalOpen(false);
        toast.show(t("manager.saved", { label: input.label }), { variant: "success" });
        await load();
        return;
      }

      const isQoderDeploy =
        input.kind === "domestic-acp" &&
        isQoderPreset(input.domesticPreset) &&
        deployTargets.length > 0;
      const isWorkBuddyDeploy =
        input.kind === "domestic-acp" &&
        isWorkBuddyPreset(input.domesticPreset) &&
        deployTargets.length > 0;
      const isMiniMaxDeploy =
        input.kind === "domestic-acp" &&
        isMiniMaxPreset(input.domesticPreset) &&
        deployTargets.length > 0;

      const effectiveAntigravityMode =
        input.kind === "antigravity"
          ? (input.antigravityMode ?? editing?.antigravityMode ?? "google-oauth")
          : null;
      const shouldInheritSourceSecrets =
        deployTargets.length > 0 &&
        Boolean(input.id) &&
        ((input.kind === "codex-relay" ||
          input.kind === "claude-relay" ||
          (input.kind === "antigravity" &&
            (effectiveAntigravityMode === "api-key" || effectiveAntigravityMode === "relay")))
          ? !input.apiKey?.trim() ||
            (!input.relayCheckinToken?.trim() && !input.clearRelayCheckinToken)
          : input.kind === "claude-official"
            ? !input.apiKey?.trim() && !input.claudeOauthToken?.trim()
            : input.kind === "domestic-acp" &&
                options.deployModelKey &&
                !isQoderDeploy &&
                !isWorkBuddyDeploy &&
                !isMiniMaxDeploy &&
                !input.apiKey?.trim());
      const inheritedSecrets: SourceAccountSecrets = shouldInheritSourceSecrets && input.id
        ? await readSourceAccountSecretsViaPaseoClient(deployOriginId, input.id, {
            kind: input.kind,
            antigravityMode: effectiveAntigravityMode,
            domesticPreset: input.domesticPreset,
            customTokenEnv: input.customTokenEnv,
          }).catch((error: unknown) => {
            if (deployMode) throw error;
            return {};
          })
        : {};
      const inheritedApiKey =
        !input.apiKey?.trim() &&
        !(input.kind === "claude-official" && input.claudeOauthToken?.trim())
          ? inheritedSecrets.apiKey
          : undefined;
      const inheritedClaudeOauthToken =
        input.kind === "claude-official" &&
        !input.claudeOauthToken?.trim() &&
        !input.apiKey?.trim()
          ? inheritedSecrets.claudeOauthToken
          : undefined;
      const inheritedRelayCheckinToken =
        !input.relayCheckinToken?.trim() && !input.clearRelayCheckinToken
          ? inheritedSecrets.relayCheckinToken
          : undefined;
      const inheritedRelayCheckinUser =
        input.relayCheckinUser === undefined ? inheritedSecrets.relayCheckinUser : undefined;
      const inheritedRelayCheckinPath =
        input.relayCheckinPath === undefined ? inheritedSecrets.relayCheckinPath : undefined;

      let claudeAuth: ClaudeSyncedAuth | undefined;
      if (input.kind === "claude-official" && deployTargets.length && input.id) {
        const explicitOauth = input.claudeOauthToken?.trim();
        const explicitKey = input.apiKey?.trim();
        if (explicitOauth) claudeAuth = { kind: "oauth-token", token: explicitOauth };
        else if (explicitKey) claudeAuth = { kind: "api-key", apiKey: explicitKey };
        else if (inheritedClaudeOauthToken) claudeAuth = { kind: "oauth-token", token: inheritedClaudeOauthToken };
        else if (inheritedApiKey) claudeAuth = { kind: "api-key", apiKey: inheritedApiKey };
        else if (deployMode || input.mode === "edit") {
          claudeAuth = deployOriginId === host.id
            ? await exportClaudeAuth({ id: input.id })
            : await exportClaudeAuthViaPaseoClient(deployOriginId, input.id);
        }
      }
      const claudeOptionsFor = (targetId: string) => claudeAuth ? {
        claudeAuth,
        hydrateClaudeAuth: targetId === host.id && input.id
          ? async (configDir?: string) => {
              await importClaudeAuth({ id: input.id!, configDir, auth: claudeAuth! });
            }
          : undefined,
      } : {};

      const requiresSourceKey =
        input.kind === "claude-relay" ||
        input.kind === "codex-relay" || effectiveAntigravityMode === "api-key" ||
        effectiveAntigravityMode === "relay";
      if (
        deployTargets.length &&
        requiresSourceKey &&
        !input.apiKey?.trim() &&
        !input.claudeOauthToken?.trim() &&
        !inheritedApiKey &&
        !inheritedClaudeOauthToken
      ) {
        throw new Error(t("manager.sourceCredentialRequired"));
      }

      if (
        options.deployModelKey &&
        !isQoderDeploy &&
        !isWorkBuddyDeploy &&
        !isMiniMaxDeploy &&
        !isManagedDomesticPreset(input.domesticPreset) &&
        !inheritedApiKey &&
        deployOriginId !== host.id
      ) {
        throw new Error(t("manager.openTheManagerOnTheSourceHost"));
      }

      let exportedQoderAuth: QoderExportedAuth | null = null;
      if (
        options.deployModelKey &&
        isQoderDeploy &&
        input.id &&
        isQoderPreset(input.domesticPreset) &&
        !input.apiKey?.trim()
      ) {
        if (deployOriginId === host.id) {
          exportedQoderAuth = await exportQoderAuth({
            id: input.id,
            sourceServerId: deployOriginId,
          });
        } else {
          try {
            exportedQoderAuth = await exportQoderAuthViaPaseoClient(
              deployOriginId,
              input.id,
              input.domesticPreset,
            );
          } catch (directErr) {
            try {
              exportedQoderAuth = await exportQoderAuth({
                id: input.id,
                sourceServerId: deployOriginId,
              });
            } catch {
              throw directErr;
            }
          }
        }
      }
      const qoderBrowserAuth: QoderBrowserAuth | undefined =
        exportedQoderAuth?.kind === "browser-auth"
          ? {
              preset: exportedQoderAuth.preset,
              user: exportedQoderAuth.user,
              machineId: exportedQoderAuth.machineId,
            }
          : undefined;
      const syncedQoderPat =
        exportedQoderAuth?.kind === "pat" ? exportedQoderAuth.token : undefined;

      let exportedWorkBuddyAuth: WorkBuddyExportedAuth | null = null;
      if (
        options.deployModelKey &&
        isWorkBuddyDeploy &&
        input.id &&
        isWorkBuddyPreset(input.domesticPreset) &&
        !input.apiKey?.trim()
      ) {
        if (deployOriginId === host.id) {
          exportedWorkBuddyAuth = await exportWorkBuddyAuth({
            id: input.id,
            sourceServerId: deployOriginId,
          });
        } else {
          try {
            exportedWorkBuddyAuth = await exportWorkBuddyAuthViaPaseoClient(
              deployOriginId,
              input.id,
            );
          } catch (directErr) {
            try {
              exportedWorkBuddyAuth = await exportWorkBuddyAuth({
                id: input.id,
                sourceServerId: deployOriginId,
              });
            } catch {
              throw directErr;
            }
          }
        }
      }
      const workbuddyAuth: WorkBuddySyncedAuth | undefined =
        exportedWorkBuddyAuth?.kind === "session"
          ? { kind: "session", sessionJson: exportedWorkBuddyAuth.sessionJson }
          : exportedWorkBuddyAuth?.kind === "auth-token"
            ? { kind: "auth-token", token: exportedWorkBuddyAuth.token }
            : undefined;
      if (workbuddyAuth?.kind === "session" &&
          (workBuddyDeadline(workbuddyAuth.sessionJson) ?? Infinity) <= Date.now()) {
        throw new Error(t("diagnostics.workBuddyLoginExpired"));
      }
      const syncedWorkBuddyApiKey =
        exportedWorkBuddyAuth?.kind === "api-key" ? exportedWorkBuddyAuth.token : undefined;

      let exportedMiniMaxAuth: MiniMaxExportedAuth | null = null;
      if (
        options.deployModelKey &&
        isMiniMaxDeploy &&
        input.id &&
        isMiniMaxPreset(input.domesticPreset) &&
        !input.apiKey?.trim()
      ) {
        if (deployOriginId === host.id) {
          exportedMiniMaxAuth = await exportMiniMaxAuth({
            id: input.id,
            sourceServerId: deployOriginId,
          });
        } else {
          try {
            exportedMiniMaxAuth = await exportMiniMaxAuthViaPaseoClient(
              deployOriginId,
              input.id,
            );
          } catch (directErr) {
            try {
              exportedMiniMaxAuth = await exportMiniMaxAuth({
                id: input.id,
                sourceServerId: deployOriginId,
              });
            } catch {
              throw directErr;
            }
          }
        }
      }
      const minimaxAuth: MiniMaxSyncedAuth | undefined =
        exportedMiniMaxAuth?.kind === "oauth"
          ? {
              kind: "oauth",
              region: exportedMiniMaxAuth.region,
              recordJson: exportedMiniMaxAuth.recordJson,
              ...(exportedMiniMaxAuth.stateJson ? { stateJson: exportedMiniMaxAuth.stateJson } : {}),
              ...(exportedMiniMaxAuth.sourceDataDir
                ? { sourceDataDir: exportedMiniMaxAuth.sourceDataDir }
                : {}),
            }
          : undefined;
      const minimaxAuthSource = minimaxAuth
        ? {
            serverId: deployOriginId,
            ...(minimaxAuth.sourceDataDir ? { dataDir: minimaxAuth.sourceDataDir } : {}),
          }
        : undefined;
      const syncedMiniMaxApiKey =
        exportedMiniMaxAuth?.kind === "api-key" ? exportedMiniMaxAuth.token : undefined;

      const deployKeyTo = (targetId: string) =>
        options.deployModelKey &&
        !isQoderDeploy &&
        !isWorkBuddyDeploy &&
        !isMiniMaxDeploy &&
        !inheritedApiKey &&
        targetId !== deployOriginId
          ? async (id: string) => {
              await deployKey({
                id,
                targetId: targetId === host.id ? null : targetId,
                ...(deployOriginId !== host.id ? { sourceServerId: deployOriginId } : {}),
              });
            }
          : undefined;

      const hydrateQoderFor = (targetId: string) =>
        qoderBrowserAuth && targetId === host.id && input.id
          ? async (configDir?: string) => {
              await importQoderAuth({
                id: input.id!,
                preset: qoderBrowserAuth.preset,
                ...(configDir ? { configDir } : {}),
                user: qoderBrowserAuth.user,
                machineId: qoderBrowserAuth.machineId,
              });
            }
          : undefined;

      const hydrateWorkBuddyFor = (targetId: string) =>
        workbuddyAuth && targetId === host.id && input.id
          ? async (configDir?: string) => {
              await importWorkBuddyAuth({
                id: input.id!,
                ...(configDir ? { configDir } : {}),
                auth: workbuddyAuth,
              });
            }
          : undefined;

      const hydrateMiniMaxFor = (targetId: string) =>
        minimaxAuth && targetId === host.id && input.id
          ? async (configDir?: string) => {
              await importMiniMaxAuth({
                id: input.id!,
                ...(configDir ? { configDir } : {}),
                auth: minimaxAuth,
              });
            }
          : undefined;

      let exportedAntigravityAuth: AntigravityExportedAuth | undefined;
      let antigravityAuthSkipWarning: string | undefined;
      if (
        options.syncAntigravityAuth &&
        input.kind === "antigravity" &&
        (input.antigravityMode ?? "google-oauth") === "google-oauth" &&
        deployTargets.length > 0
      ) {
        try {
          if (deployOriginId === host.id) {
            exportedAntigravityAuth = await exportAntigravityAuth({
              ...(input.id ? { id: input.id } : {}),
              sourceServerId: deployOriginId,
            });
          } else {
            try {
              exportedAntigravityAuth = await exportAntigravityAuthViaPaseoClient(
                deployOriginId,
                input.id,
              );
            } catch (directErr) {
              try {
                exportedAntigravityAuth = await exportAntigravityAuth({
                  ...(input.id ? { id: input.id } : {}),
                  sourceServerId: deployOriginId,
                });
              } catch {
                throw directErr;
              }
            }
          }
        } catch (authErr) {
          if (deployMode) throw authErr;
          antigravityAuthSkipWarning =
            authErr instanceof Error ? authErr.message : String(authErr);
        }
      }

      const hydrateAntigravityFor = (targetId: string) =>
        exportedAntigravityAuth && targetId === host.id
          ? async (antigravityHome?: string) => {
              await importAntigravityAuth({
                ...(input.id ? { id: input.id } : {}),
                ...(antigravityHome ? { antigravityHome } : {}),
                sourceServerId: deployOriginId,
                sourceHome: exportedAntigravityAuth!.sourceHome,
                tokenJson: exportedAntigravityAuth!.tokenJson,
              });
            }
          : undefined;

      let originSavedAccount: {
        id: string;
        label: string;
        isolatedDir?: string | null;
        supportsDeviceLogin?: boolean;
      } | null = null;
      let originPreSavedResult: { label: string; warning?: string } | null = null;

      let pushCodexSource:
        | ((target: string) => ReturnType<typeof saveCodexSourceViaPaseoClient>)
        | undefined;
      if (
        input.kind === "codex-official" &&
        input.mode === "edit" &&
        deployTargets.length > 0 &&
        !input.proxySource
      ) {
        const { accounts: sourceAccounts } =
          deployOriginId === host.id
            ? await listAccounts({})
            : await listAccountsViaPaseoClient(deployOriginId);
        const sourceAccount = selectCodexSourceAccount(sourceAccounts, input, deployOriginLabel, t);
        pushCodexSource = (target) =>
          saveCodexSourceViaPaseoClient(
            target,
            {
              serverId: deployOriginId,
              providerId: sourceAccount.id,
              hostLabel: deployOriginLabel,
            },
            sourceAccount,
            input,
            {
              targetLabel: hostEntries.find((entry) => entry.serverId === target)?.label,
              preparePaseoLink: (link) =>
                prepareCodexPaseoLink(link, hostEntries, options.codexPairing, () =>
                  ensureRemoteRuntime(target),
                ),
              ensureRuntime: () => ensureRemoteRuntime(target, { forceWhenPluginEnabled: true }),
            },
          );
      } else if (
        input.kind === "codex-official" &&
        input.mode === "create" &&
        deployTargets.length > 0 &&
        !input.proxySource &&
        targets.includes(deployOriginId)
      ) {
        let createdSourceAccount: ManagedAccount;
        if (deployOriginId === host.id) {
          try {
            const res = await saveAccount(input);
            createdSourceAccount = res.account;
          } catch (err) {
            if (input.id) {
              const res = await saveAccount({ ...input, mode: "edit" });
              createdSourceAccount = res.account;
            } else {
              throw err;
            }
          }
          originSavedAccount = createdSourceAccount;
          originPreSavedResult = { label: deployOriginLabel };
        } else {
          const savedOrigin = await saveAccountViaPaseoClient(deployOriginId, input, {
            allowUpsert: true,
            crossHostDeploy: false,
            ensureRuntime: () =>
              ensureRemoteRuntime(deployOriginId, { forceWhenPluginEnabled: true }),
          });
          originSavedAccount = {
            id: savedOrigin.id,
            label: savedOrigin.label,
            supportsDeviceLogin: true,
          };
          originPreSavedResult = {
            label: deployOriginLabel,
            ...(savedOrigin.warning
              ? { warning: translateDiagnostic(t, savedOrigin.warning) }
              : {}),
          };
          createdSourceAccount = {
            id: savedOrigin.id,
            label: savedOrigin.label,
            description: "",
            kind: "codex-official",
            extendsProvider: "codex",
            enabled: input.enabled ?? true,
            isBuiltin: savedOrigin.id === "codex",
            canDelete: savedOrigin.id !== "codex",
            canLogin: true,
            supportsDeviceLogin: true,
            canLogout: true,
            authState: "logged_out",
            authSummary: "",
            accountEmail: null,
            planType: null,
            isolatedDir: input.isolatedDir ?? null,
            baseUrl: null,
            hasApiKey: false,
            maskedApiKey: null,
            proxyUrl: input.proxyUrl ?? null,
            noProxy: input.noProxy ?? null,
            disableWebSearch: false,
            models: [],
            providerStatus: "loading",
            providerError: null,
          };
        }
        const skipPreLoginRefresh = Boolean(
          options.postCreateLogin && createdSourceAccount.authState !== "logged_in",
        );
        pushCodexSource = (target) =>
          saveCodexSourceViaPaseoClient(
            target,
            {
              serverId: deployOriginId,
              providerId: createdSourceAccount.id,
              hostLabel: deployOriginLabel,
            },
            createdSourceAccount,
            { ...input, id: createdSourceAccount.id },
            {
              ensureRuntime: () => ensureRemoteRuntime(target, { forceWhenPluginEnabled: true }),
              targetLabel: hostEntries.find((entry) => entry.serverId === target)?.label,
              preparePaseoLink: (link) =>
                prepareCodexPaseoLink(link, hostEntries, options.codexPairing, () =>
                  ensureRemoteRuntime(target),
                ),
              skipRefresh: skipPreLoginRefresh,
            },
          );
      }

      const buildRemotePayload = (): SaveAccountInput => {
        const mergedSecrets: Partial<SaveAccountInput> = {
          ...(inheritedApiKey ? { apiKey: inheritedApiKey } : {}),
          ...(inheritedClaudeOauthToken ? { claudeOauthToken: inheritedClaudeOauthToken } : {}),
          ...(inheritedRelayCheckinToken ? { relayCheckinToken: inheritedRelayCheckinToken } : {}),
          ...(inheritedRelayCheckinUser ? { relayCheckinUser: inheritedRelayCheckinUser } : {}),
          ...(inheritedRelayCheckinPath ? { relayCheckinPath: inheritedRelayCheckinPath } : {}),
        };
        if (
          input.isBuiltinEdit &&
          (input.kind === "codex-relay" || input.kind === "claude-relay") &&
          !input.overwriteTargetBuiltin
        ) {
          const relayPrefix = input.kind === "codex-relay" ? "codex-relay" : "claude-relay";
          return {
            ...input,
            ...mergedSecrets,
            mode: "create",
            id: slugifyProviderId(`${relayPrefix}-${deployOriginId}`, relayPrefix),
            isBuiltinEdit: undefined,
            label:
              input.kind === "codex-relay"
                ? t("manager.codexRelay", { deployOriginLabel })
                : t("manager.claudeRelay", { deployOriginLabel }),
          };
        }
        if (
          input.kind === "codex-official" ||
          input.kind === "claude-official" ||
          input.kind === "domestic-acp"
        ) {
          const syncedApiKey =
            syncedQoderPat ?? syncedWorkBuddyApiKey ?? syncedMiniMaxApiKey ?? inheritedApiKey;
          return {
            ...input,
            ...(syncedApiKey && !input.apiKey?.trim() ? { apiKey: syncedApiKey } : {}),
            ...(inheritedClaudeOauthToken ? { claudeOauthToken: inheritedClaudeOauthToken } : {}),
            isolatedDir: undefined,
            customCommand:
              input.kind === "domestic-acp" ? input.customCommand : undefined,
          };
        }
        if (input.kind === "antigravity") {
          return {
            ...input,
            ...mergedSecrets,
            isolatedDir: undefined,
          };
        }
        return {
          ...input,
          ...mergedSecrets,
        };
      };

      const deployPlanExpiresAt =
        input.planExpiresAt !== undefined
          ? input.planExpiresAt
          : editing?.planExpiresAt ?? undefined;
      const syncedAccountMeta: SyncedAccountMetadata | undefined = (() => {
        if (
          input.kind === "antigravity" &&
          (input.antigravityMode ?? "google-oauth") === "google-oauth"
        ) {
          if (!exportedAntigravityAuth) {
            return deployPlanExpiresAt ? { planExpiresAt: deployPlanExpiresAt } : undefined;
          }
          const email = exportedAntigravityAuth.email ?? editing?.accountEmail ?? null;
          const planType =
            formatAntigravityPlanType(exportedAntigravityAuth.authMethod) ??
            editing?.planType ??
            null;
          return email || planType || deployPlanExpiresAt
            ? { email, planType, ...(deployPlanExpiresAt ? { planExpiresAt: deployPlanExpiresAt } : {}) }
            : undefined;
        }
        if (
          input.kind === "domestic-acp" &&
          (qoderBrowserAuth ||
            workbuddyAuth ||
            minimaxAuth ||
            syncedQoderPat ||
            syncedWorkBuddyApiKey ||
            syncedMiniMaxApiKey)
        ) {
          const email = editing?.accountEmail ?? null;
          const planType = editing?.planType ?? null;
          return email || planType || deployPlanExpiresAt
            ? { email, planType, ...(deployPlanExpiresAt ? { planExpiresAt: deployPlanExpiresAt } : {}) }
            : undefined;
        }
        if (
          input.kind === "claude-official" &&
          (claudeAuth || input.claudeOauthToken?.trim() ||
            inheritedClaudeOauthToken ||
            input.apiKey?.trim() ||
            inheritedApiKey)
        ) {
          const email = editing?.accountEmail ?? null;
          const planType = editing?.planType ?? null;
          return email || planType || deployPlanExpiresAt
            ? { email, planType, ...(deployPlanExpiresAt ? { planExpiresAt: deployPlanExpiresAt } : {}) }
            : undefined;
        }
        return deployPlanExpiresAt ? { planExpiresAt: deployPlanExpiresAt } : undefined;
      })();

      const isBuiltinDeployTarget = Boolean(
        input.isBuiltinEdit || (input.id && isManagedBuiltinId(input.id)),
      );
      const isIsolatedAntigravityOAuthDeploy =
        !isBuiltinDeployTarget &&
        input.kind === "antigravity" &&
        (input.antigravityMode ?? "google-oauth") === "google-oauth";

      let pushProxySource:
        | ((target: string) => Promise<{ id: string; label: string; warning?: string }>)
        | undefined;
      if (options.deployProxySource && deployTargets.length > 0) {
        const proxySrc = options.deployProxySource;
        if (isIsolatedAntigravityOAuthDeploy) {
          pushProxySource = (target) =>
            saveAccountViaPaseoClient(
              target,
              {
                ...buildRemotePayload(),
                proxySource: target === proxySrc.serverId ? null : proxySrc,
                clearSourceBinding: undefined,
              },
              {
                allowUpsert: true,
                crossHostDeploy: true,
                ensureRuntime: () => ensureRemoteRuntime(target, { forceWhenPluginEnabled: true }),
                ...(exportedAntigravityAuth
                  ? {
                      antigravityAuth: exportedAntigravityAuth,
                      antigravityAuthSourceServerId: deployOriginId,
                      hydrateAntigravityAuth: hydrateAntigravityFor(target),
                    }
                  : {}),
                ...(antigravityAuthSkipWarning
                  ? { antigravityAuthWarning: antigravityAuthSkipWarning }
                  : {}),
                ...(syncedAccountMeta ? { syncedAccountMeta } : {}),
              },
            );
        } else if (isBuiltinDeployTarget) {
          const agentId: "antigravity" | "claude" | "codex" =
            input.kind === "antigravity"
              ? "antigravity"
              : input.kind === "claude-official"
                ? "claude"
                : "codex";
          pushProxySource = (target) =>
            target === proxySrc.serverId
              ? saveAccountViaPaseoClient(target, buildRemotePayload(), {
                  allowUpsert: true,
                  crossHostDeploy: true,
                  ...claudeOptionsFor(target),
                  ensureRuntime: () => ensureRemoteRuntime(target, { forceWhenPluginEnabled: true }),
                  ...(exportedAntigravityAuth
                    ? {
                        antigravityAuth: exportedAntigravityAuth,
                        antigravityAuthSourceServerId: deployOriginId,
                        hydrateAntigravityAuth: hydrateAntigravityFor(target),
                      }
                    : {}),
                  ...(antigravityAuthSkipWarning
                    ? { antigravityAuthWarning: antigravityAuthSkipWarning }
                    : {}),
                  ...(syncedAccountMeta ? { syncedAccountMeta } : {}),
                })
              : saveProxySourceViaPaseoClient(target, agentId, proxySrc, {
                  enabled: input.enabled,
                  crossHostDeploy: true,
                  ...claudeOptionsFor(target),
                  apiKey: input.apiKey?.trim() || inheritedApiKey,
                  claudeOauthToken: input.claudeOauthToken?.trim() || inheritedClaudeOauthToken,
                  noProxy: input.noProxy,
                  ensureRuntime: () => ensureRemoteRuntime(target, { forceWhenPluginEnabled: true }),
                  ...(agentId === "antigravity" && exportedAntigravityAuth
                    ? {
                        antigravityAuth: exportedAntigravityAuth,
                        antigravityAuthSourceServerId: deployOriginId,
                        hydrateAntigravityAuth: hydrateAntigravityFor(target),
                      }
                    : {}),
                  ...(agentId === "antigravity" && antigravityAuthSkipWarning
                    ? { antigravityAuthWarning: antigravityAuthSkipWarning }
                    : {}),
                  ...(syncedAccountMeta ? { syncedAccountMeta } : {}),
                });
        }
      }

      if (targets.length === 1) {
        const onlyTarget = targets[0] ?? activeHost.serverId;
        const isDeployToAnotherHost = onlyTarget !== deployOriginId;
        if (!isDeployToAnotherHost && onlyTarget === host.id) {
          const result = await saveAccount(input);
          setModalOpen(false);
          toast.show(
            result.created
              ? t("manager.addedTo", { label: host.label, label2: result.account.label })
              : t("manager.saved", { label: result.account.label }),
            { variant: "success" },
          );
          await load();
          if (options.postCreateLogin) {
            await handleTriggerLogin(result.account, options.postCreateLogin);
          }
        } else {
          const targetLabel =
            hostEntries.find((h) => h.serverId === onlyTarget)?.label ?? activeHost.label;
          const saved =
            isDeployToAnotherHost && pushCodexSource
              ? await pushCodexSource(onlyTarget)
              : isDeployToAnotherHost && pushProxySource
                ? await pushProxySource(onlyTarget)
                : await saveAccountViaPaseoClient(
                    onlyTarget,
                    isDeployToAnotherHost ? buildRemotePayload() : input,
                    {
                      allowUpsert: isDeployToAnotherHost,
                      crossHostDeploy: isDeployToAnotherHost,
                      ...(isDeployToAnotherHost ? claudeOptionsFor(onlyTarget) : {}),
                      deployModelKey: deployKeyTo(onlyTarget),
                      ensureRuntime: () => ensureRemoteRuntime(onlyTarget, { forceWhenPluginEnabled: true }),
                      ...(isDeployToAnotherHost && qoderBrowserAuth
                        ? {
                            qoderBrowserAuth,
                            hydrateQoderAuth: hydrateQoderFor(onlyTarget),
                          }
                        : {}),
                      ...(isDeployToAnotherHost && workbuddyAuth
                        ? {
                            workbuddyAuth,
                            hydrateWorkBuddyAuth: hydrateWorkBuddyFor(onlyTarget),
                          }
                        : {}),
                      ...(isDeployToAnotherHost && minimaxAuth
                        ? {
                            minimaxAuth,
                            minimaxAuthSource,
                            hydrateMiniMaxAuth: hydrateMiniMaxFor(onlyTarget),
                          }
                        : {}),
                      ...(isDeployToAnotherHost && exportedAntigravityAuth
                        ? {
                            antigravityAuth: exportedAntigravityAuth,
                            antigravityAuthSourceServerId: deployOriginId,
                            hydrateAntigravityAuth: hydrateAntigravityFor(onlyTarget),
                          }
                        : {}),
                      ...(isDeployToAnotherHost && antigravityAuthSkipWarning
                        ? { antigravityAuthWarning: antigravityAuthSkipWarning }
                        : {}),
                      ...(isDeployToAnotherHost && syncedAccountMeta ? { syncedAccountMeta } : {}),
                    },
                  );
          setModalOpen(false);
          const savedWarning =
            "warning" in saved && typeof saved.warning === "string" && saved.warning
              ? translateDiagnostic(t, saved.warning)
              : null;
          let message = t("manager.saved", { label: saved.label });
          if (isDeployToAnotherHost && savedWarning) {
            message = t("manager.sentTo", { targetLabel, label: saved.label, warning: savedWarning });
          } else if (isDeployToAnotherHost && pushCodexSource) {
            message = t("manager.sentToUsingTheCodexSignIn", { targetLabel, label: saved.label, deployOriginLabel });
          } else if (isDeployToAnotherHost && pushProxySource) {
            const proxyOriginLabel = options.deployProxySource?.hostLabel ?? deployOriginLabel;
            message = t("manager.sentToUsingTheSshRouteVia", { targetLabel, label: saved.label, proxyOriginLabel });
          } else if (isDeployToAnotherHost && (qoderBrowserAuth || syncedQoderPat || workbuddyAuth || syncedWorkBuddyApiKey || minimaxAuth || syncedMiniMaxApiKey || exportedAntigravityAuth)) {
            message = t("manager.sentToAndSyncedSignInFrom", { targetLabel, label: saved.label, deployOriginLabel });
          } else if (input.mode === "create") {
            message = t("manager.addedTo2", { targetLabel, label: saved.label });
          }
          if ("paseoVia" in saved && typeof saved.paseoVia === "string") {
            message += " " + t("manager.codexPaseoVia", { host: saved.paseoVia });
          }
          toast.show(message, { variant: savedWarning ? "warning" : "success" });
          await load();
          if (options.postCreateLogin && !isDeployToAnotherHost) {
            await handleTriggerLogin(
              {
                id: saved.id,
                label: saved.label,
                supportsDeviceLogin: input.kind === "codex-official",
              },
              options.postCreateLogin,
            );
          }
        }
        return;
      }

      interface DeployResult {
        label: string;
        warning?: string;
        paseoVia?: string;
      }
      const results = await Promise.allSettled(
        targets.map(async (serverId): Promise<DeployResult> => {
          const targetLabel = hostEntries.find((h) => h.serverId === serverId)?.label ?? serverId;
          const isDeployTarget = serverId !== deployOriginId;
          if (!isDeployTarget && originPreSavedResult) {
            return originPreSavedResult;
          }
          if (!isDeployTarget && serverId === host.id) {
            try {
              const res = await saveAccount(input);
              originSavedAccount = res.account;
              return { label: targetLabel };
            } catch (err) {
              if (input.mode === "create" && input.id) {
                const res = await saveAccount({ ...input, mode: "edit" });
                originSavedAccount = res.account;
                return { label: targetLabel };
              }
              throw err;
            }
          }
          if (isDeployTarget && pushCodexSource) {
            const codexRes = await pushCodexSource(serverId);
            return {
              label: targetLabel,
              paseoVia: codexRes.paseoVia,
              ...(codexRes.warning ? { warning: translateDiagnostic(t, codexRes.warning) } : {}),
            };
          }
          if (isDeployTarget && pushProxySource) {
            const proxyRes = await pushProxySource(serverId);
            return {
              label: targetLabel,
              ...(proxyRes.warning ? { warning: translateDiagnostic(t, proxyRes.warning) } : {}),
            };
          }
          const remoteInput = isDeployTarget ? buildRemotePayload() : input;
          const savedRemote = await saveAccountViaPaseoClient(serverId, remoteInput, {
            allowUpsert: true,
            crossHostDeploy: isDeployTarget,
            ...(isDeployTarget ? claudeOptionsFor(serverId) : {}),
            deployModelKey: deployKeyTo(serverId),
            ensureRuntime: () => ensureRemoteRuntime(serverId, { forceWhenPluginEnabled: true }),
            ...(isDeployTarget && qoderBrowserAuth
              ? {
                  qoderBrowserAuth,
                  hydrateQoderAuth: hydrateQoderFor(serverId),
                }
              : {}),
            ...(isDeployTarget && workbuddyAuth
              ? {
                  workbuddyAuth,
                  hydrateWorkBuddyAuth: hydrateWorkBuddyFor(serverId),
                }
              : {}),
            ...(isDeployTarget && minimaxAuth
              ? {
                  minimaxAuth,
                  minimaxAuthSource,
                  hydrateMiniMaxAuth: hydrateMiniMaxFor(serverId),
                }
              : {}),
            ...(isDeployTarget && exportedAntigravityAuth
              ? {
                  antigravityAuth: exportedAntigravityAuth,
                  antigravityAuthSourceServerId: deployOriginId,
                  hydrateAntigravityAuth: hydrateAntigravityFor(serverId),
                }
              : {}),
            ...(isDeployTarget && antigravityAuthSkipWarning
              ? { antigravityAuthWarning: antigravityAuthSkipWarning }
              : {}),
            ...(isDeployTarget && syncedAccountMeta ? { syncedAccountMeta } : {}),
          });
          if (!isDeployTarget) {
            originSavedAccount = {
              id: savedRemote.id,
              label: savedRemote.label,
              supportsDeviceLogin: input.kind === "codex-official",
            };
          }
          return { label: targetLabel, ...(savedRemote.warning ? { warning: translateDiagnostic(t, savedRemote.warning) } : {}) };
        }),
      );

      const fulfilled = results
        .filter((r): r is PromiseFulfilledResult<DeployResult> => r.status === "fulfilled")
        .map((r) => r.value);
      const succeeded = fulfilled.length;
      const via = [...new Set(fulfilled.flatMap((item) => (item.paseoVia ? [item.paseoVia] : [])))];
      const viaMessage = via.length
        ? " " + t("manager.codexPaseoVia", { host: via.join(", ") })
        : "";
      const warnedHosts = fulfilled.filter((item) => item.warning).map((item) => item.label);
      const warnedSummary = fulfilled
        .filter((item) => item.warning)
        .map((item) => `${item.label}: ${item.warning}`)
        .join("; ");
      const failed = results
        .map((r, idx) =>
          r.status === "rejected"
            ? `${hostEntries.find((h) => h.serverId === targets[idx])?.label ?? targets[idx]}: ${
                translateDiagnostic(t, r.reason instanceof Error ? r.reason.message : String(r.reason))
              }`
            : null,
        )
        .filter((msg): msg is string => msg !== null);

      if (deployMode && failed.length) {
        const connected = fulfilled.flatMap(({ label, paseoVia }) =>
          paseoVia ? [`✓ ${label} · ${t("manager.codexPaseoVia", { host: paseoVia })}`] : [],
        );
        throw new DeploymentError(
          t("manager.hostsUpdatedFailed", {
            succeeded,
            count: failed.length,
            value: [...failed, warnedSummary, ...connected].filter(Boolean).join("\n"),
          }),
          targets.filter((_, index) => results[index].status === "rejected"),
          results.every((result) => result.status === "fulfilled" || result.reason instanceof CodexPairingRequired),
        );
      }
      setModalOpen(false);
      if (failed.length === 0) {
        const proxyOriginLabel = options.deployProxySource?.hostLabel ?? deployOriginLabel;
        const message =
          warnedHosts.length > 0
            ? t("manager.hostsUpdatedWithWarnings", { succeeded, value: warnedSummary })
            : pushCodexSource
              ? t("manager.hostsUpdatedModelsUseTheCodexSign", { succeeded, deployOriginLabel })
              : pushProxySource
                ? t("manager.hostsUpdatedProviderTrafficUsesTheSsh", {
                    succeeded,
                    proxyOriginLabel,
                  })
                : qoderBrowserAuth ||
                    syncedQoderPat ||
                    workbuddyAuth ||
                    syncedWorkBuddyApiKey ||
                    minimaxAuth ||
                    syncedMiniMaxApiKey ||
                    exportedAntigravityAuth
                  ? t("manager.hostsUpdatedSignInSyncedFrom", { succeeded, deployOriginLabel })
                  : t("manager.syncedToAllSelectedHosts", { succeeded });
        toast.show(message + viaMessage, {
          variant: warnedHosts.length > 0 ? "warning" : "success",
        });
      } else {
        toast.show(t("manager.hostsUpdatedFailed", { succeeded, count: failed.length, value: failed[0] }) + viaMessage, {
          variant: "warning",
        });
      }
      if (input.planExpiresAt !== undefined) {
        const savedId = input.id || editing?.id;
        if (savedId) {
          for (const targetId of targets) {
            clearLivePlanExpiry(targetId, savedId);
          }
        }
      }
      await load();
      if (options.postCreateLogin && originSavedAccount) {
        await handleTriggerLogin(originSavedAccount, options.postCreateLogin);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleApplyLanProxy = async (req: LanProxyApplyRequest) => {
    setApplyingLanProxy(true);
    try {
      setLocalProfileOverride(req.profile);
      if (lanProxySettingsState.status === "ready") {
        await lanProxySettingsState.save(req.profile, lanProxySettingsState.revision);
      }

      const results = await Promise.allSettled(
        req.targetServerIds.map(async (serverId) => {
          let effectiveProxy: string | null = null;
          if (req.slot === "primary") {
            effectiveProxy =
              req.profile.primaryHostId === serverId
                ? toLoopbackProxyUrl(req.profile.primaryProxy)
                : req.profile.primaryProxy;
          } else if (req.slot === "backup") {
            effectiveProxy =
              req.profile.backupHostId === serverId
                ? toLoopbackProxyUrl(req.profile.backupProxy)
                : req.profile.backupProxy;
          }
          return applyLanProxyToHost(serverId, {
            proxyUrl: effectiveProxy,
            noProxy: req.profile.noProxy,
            includeAntigravity: req.profile.includeAntigravity,
            includeOfficialCustom: req.profile.includeOfficialCustom,
            includeBuiltinCli: req.profile.includeBuiltinCli,
          });
        }),
      );

      let hostSuccess = 0;
      let providerCount = 0;
      const errors: string[] = [];
      for (const item of results) {
        if (item.status === "fulfilled") {
          hostSuccess += 1;
          providerCount += item.value.updatedProviders.length;
        } else {
          errors.push(translateDiagnostic(t, item.reason instanceof Error ? item.reason.message : String(item.reason)));
        }
      }

      setLanModalOpen(false);
      const slotLabel =
        req.slot === "primary" ? t("manager.primaryProxy") : req.slot === "backup" ? t("manager.backupProxy") : t("lanProxy.restoreDirectConnection");
      if (errors.length === 0) {
        toast.show(
          t("manager.appliedToHostSOfficialProvidersUpdated", { slotLabel, hostSuccess, providerCount }),
          { variant: "success" },
        );
      } else {
        toast.show(t("manager.hostsUpdatedFailed2", { hostSuccess, count: errors.length, value: errors[0] }), {
          variant: "warning",
        });
      }
      await load();
    } finally {
      setApplyingLanProxy(false);
    }
  };

  const handleQuickSwitchLanSlot = async (slot: "primary" | "backup") => {
    const targetUrl =
      slot === "primary" ? lanProxyProfile.primaryProxy : lanProxyProfile.backupProxy;
    if (!targetUrl.trim()) {
      setLanModalOpen(true);
      return;
    }
    const targets = onlineHosts.map((h) => h.serverId);
    if (targets.length === 0) {
      toast.error(t("manager.noHostsAreOnline"));
      return;
    }
    await handleApplyLanProxy({
      profile: { ...lanProxyProfile, activeSlot: slot },
      slot,
      targetServerIds: targets,
    });
  };

  const openModels = useCallback((target: ManagedAccount) => {
    setModelTarget({ serverId: activeHost.serverId, account: target });
  }, [activeHost.serverId]);
  const closeModels = useCallback(() => setModelTarget(null), []);
  const modelsSaved = useCallback(() => {
    setModelTarget(null);
    void load();
  }, [load]);
  const discoverForHost = useCallback(
    (input: Parameters<typeof discoverModels>[0]) =>
      discoverOnHost(activeHost.serverId, host.id, discoverModels, input),
    [activeHost.serverId, host.id, discoverModels],
  );

  const handleToggle = async (account: ManagedAccount, enabled: boolean) => {
    setAccountBusy(account.id, true);
    try {
      if (isLocalPluginHost) {
        await toggleAccount({ id: account.id, enabled });
      } else {
        await toggleAccountViaPaseoClient(activeHost.serverId, account.id, enabled);
      }
      toast.show(enabled ? t("manager.enabled", { label: account.label }) : t("manager.disabled", { label: account.label }), {
        variant: "info",
      });
      await load();
    } catch (err) {
      toast.error(translateDiagnostic(t, err instanceof Error ? err.message : String(err)));
    } finally {
      setAccountBusy(account.id, false);
    }
  };

  const handleLogout = async (account: ManagedAccount) => {
    setAccountBusy(account.id, true);
    try {
      const res = isLocalPluginHost
        ? await logoutAccount({ id: account.id })
        : await logoutAccountViaPaseoClient(activeHost.serverId, account.id);
      toast.show(translateDiagnostic(t, res.message), { variant: "success" });
      clearLivePlanExpiry(activeHost.serverId, account.id);
      await load();
    } catch (err) {
      toast.error(translateDiagnostic(t, err instanceof Error ? err.message : String(err)));
    } finally {
      setAccountBusy(account.id, false);
    }
  };

  const handleDelete = async (account: ManagedAccount, deleteCredentialsDir: boolean) => {
    setAccountBusy(account.id, true);
    try {
      if (isLocalPluginHost) {
        await deleteAccount({ id: account.id, deleteCredentialsDir });
      } else {
        await deleteAccountViaPaseoClient(activeHost.serverId, account.id);
      }
      clearLivePlanExpiry(activeHost.serverId, account.id);
      toast.show(t("manager.removedFrom", { label: activeHost.label, label2: account.label }), { variant: "success" });
      await load();
    } catch (err) {
      toast.error(translateDiagnostic(t, err instanceof Error ? err.message : String(err)));
    } finally {
      setAccountBusy(account.id, false);
    }
  };

  const handleCancelLogin = async () => {
    if (!loginJob) return;
    try {
      if (isRemoteLoginJobId(loginJob.jobId)) {
        await cancelRemoteLogin(loginJob.jobId);
      } else {
        await cancelLogin({ jobId: loginJob.jobId });
      }
    } catch {
      // Ignore cancel errors if already stopped.
    }
    currentLogin.current = null;
    setLoginJob(null);
  };

  const formatRecordDetail = useCallback(
    (record: AccountCheckinRecord | undefined): string => {
      if (!record) return "";
      const fmtVal = (val: number, unit?: string) => {
        const formatted = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(val);
        return unit === "USD" ? `$${formatted}` : `${formatted}${unit ? ` ${unit}` : ""}`;
      };
      const parts: string[] = [];
      if (record.rewardAmount !== undefined) {
        parts.push(`+${fmtVal(record.rewardAmount, record.rewardUnit)}`);
      }
      if (
        record.balanceBefore !== undefined &&
        record.balanceAfter !== undefined &&
        record.balanceAfter !== record.balanceBefore
      ) {
        parts.push(
          `${fmtVal(record.balanceBefore, record.balanceUnit)} → ${fmtVal(record.balanceAfter, record.balanceUnit)}`,
        );
      } else if (record.balanceAfter !== undefined || record.balanceBefore !== undefined) {
        const cur = record.balanceAfter ?? record.balanceBefore!;
        parts.push(t("checkin.balanceLabel", { balance: fmtVal(cur, record.balanceUnit) }));
      }
      return parts.length > 0 ? ` (${parts.join(" · ")})` : "";
    },
    [locale, t],
  );

  const persistLocalHostFleetSnapshot = useCallback(
    async (nextState: CheckinStateOutput, localAccounts: readonly ManagedAccount[]) => {
      const checkedAt = new Date().toISOString();
      const labelById = new Map(localAccounts.map((a) => [a.id, a.label]));
      const entries: FleetAccountCheckinEntry[] = [];
      for (const rec of Object.values(nextState.records)) {
        if (rec.dayKey !== nextState.todayKey) continue;
        entries.push({
          ...rec,
          ...(labelById.get(rec.providerId) ? { label: labelById.get(rec.providerId) } : {}),
        });
      }
      const snapshot: FleetHostCheckinSnapshot = {
        serverId: host.id,
        hostLabel: host.label,
        status: "ok",
        checkedAt,
        dayKey: nextState.todayKey,
        records: entries,
      };
      try {
        return await saveFleetCheckin({ checkedAt, hosts: [snapshot] });
      } catch {
        return nextState;
      }
    },
    [host.id, host.label, saveFleetCheckin],
  );

  const handleUpdateCheckinSettings = useCallback(
    async (patch: {
      enabled?: boolean;
      scheduleTime?: string;
      accountId?: string;
      accountEnabled?: boolean;
      accountLabel?: string;
    }) => {
      if (!isLocalPluginHost) return;
      setSavingCheckinSettings(true);
      try {
        const next = await updateCheckinSettings({
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.scheduleTime !== undefined ? { scheduleTime: patch.scheduleTime } : {}),
          ...(patch.accountId !== undefined ? { accountId: patch.accountId } : {}),
          ...(patch.accountEnabled !== undefined ? { accountEnabled: patch.accountEnabled } : {}),
        });
        setCheckinState(next);
        if (patch.scheduleTime !== undefined) {
          toast.show(t("checkin.toastScheduleSaved", { time: next.scheduleTime }), {
            variant: "success",
          });
        } else if (patch.enabled !== undefined) {
          toast.show(
            patch.enabled ? t("checkin.toastGlobalEnabled") : t("checkin.toastGlobalPaused"),
            { variant: "info" },
          );
        } else if (patch.accountId !== undefined && patch.accountEnabled !== undefined) {
          const label = patch.accountLabel ?? patch.accountId;
          toast.show(
            patch.accountEnabled
              ? t("checkin.toastAccountEnabled", { label })
              : t("checkin.toastAccountPaused", { label }),
            { variant: "info" },
          );
        }
      } catch (err) {
        toast.error(translateDiagnostic(t, err instanceof Error ? err.message : String(err)));
      } finally {
        setSavingCheckinSettings(false);
      }
    },
    [isLocalPluginHost, updateCheckinSettings, setCheckinState, toast, t],
  );

  const handleRunFleetCheckin = useCallback(
    async (mode: CheckinMode) => {
      if (mode === "inspect") setInspectingFleetCheckin(true);
      else setRunningFleetCheckin(true);
      let run: FleetRun | null = null;
      try {
        run = await startManualRun();
        if (!run) {
          toast.show(t("checkin.running"), { variant: "info" });
          return;
        }
        setDesktopProgress({});
        const saveHost = async (snapshot: FleetHostCheckinSnapshot) => {
          if (mode !== "claim") return;
          const saved = await saveFleetCheckin({ checkedAt: snapshot.checkedAt, hosts: [snapshot] });
          setCheckinState(saved);
        };
        const fleetRunId = run.runId;
        const directory = await refreshConnected();
        if (directory.isError)
          toast.show(t("manager.configUnavailable", { label: host.label }), { variant: "warning" });
        const fleet = await runFleetCheckin({
          hosts: fleetCheckinHosts(hostEntries, directory.data ?? [], host.id),
          runConnectedHost: (serverId) => runFleetJob({ runId: fleetRunId, serverId, mode }),
          pluginHostId: host.id,
          pluginHostLabel: host.label,
          activeHostId: activeHost.serverId,
          activeHostAccounts: accounts,
          currentState: await getCheckinState({}),
          mode,
          onDesktopProgress: (id, progress) => {
            setDesktopProgress((prev) => ({ ...prev, [id]: progress }));
          },
          onDesktopComplete: saveHost,
          onHostComplete: saveHost,
          runLocalCheckin: async ({ skipDesktop }) => {
            const { results } = await runFleetJob({ runId: fleetRunId, mode, skipDesktop });
            return { results, state: await getCheckinState({}) };
          },
          listLocalAccounts: () => listAccounts({ quick: true }),
          ensureRuntime: (serverId) =>
            ensureRemoteRuntime(serverId, { forceWhenPluginEnabled: true }),
        });
        const saved = await saveFleetCheckin({
          checkedAt: fleet.checkedAt,
          hosts: fleet.hosts,
        });
        setCheckinState(saved);
        const okHosts = fleet.hosts.filter((h) => h.status === "ok").length;
        const uniqueResults = deduplicateCheckinResults(fleet.allResults);
        if (mode === "inspect") {
          const pending = uniqueResults.filter((r) => r.status === "pending").length;
          const done = uniqueResults.filter(
            (r) => r.status === "claimed" || r.status === "already_checked_in",
          ).length;
          const failed = uniqueResults.filter(
            (r) => r.status === "error" || r.status === "auth_expired" || r.status === "blocked",
          ).length;
          toast.show(
            t("checkin.toastFleetInspectSummary", {
              ok: okHosts,
              total: fleet.hosts.length,
              pending,
              done,
              failed,
            }),
            { variant: failed > 0 || okHosts < fleet.hosts.length ? "warning" : "info" },
          );
          return;
        }
        const claimed = uniqueResults.filter((r) => r.status === "claimed").length;
        const already = uniqueResults.filter((r) => r.status === "already_checked_in").length;
        const failed = uniqueResults.filter(
          (r) => r.status === "error" || r.status === "auth_expired" || r.status === "blocked",
        ).length;
        const confirmed = new Set(
          uniqueResults
            .filter((r) => r.status === "claimed" || r.status === "already_checked_in")
            .map((r) => r.dedupKey)
            .filter(Boolean),
        );
        const issues = fleet.hosts.flatMap((item) =>
          item.status !== "ok"
            ? []
            : item.records
                .filter(
                  (r) =>
                    r.message &&
                    ((r.providerId === "desktop-trae-cn" &&
                      r.status !== "claimed" &&
                      r.status !== "already_checked_in") ||
                      ((r.providerKind === "minimax" || r.providerKind === "codebuddy") &&
                        r.status === "error" &&
                        !confirmed.has(r.dedupKey))),
                )
                .map((r) => item.hostLabel + " · " + r.message),
        );
        toast.show(
          [t("checkin.toastFleetSummary", {
            ok: okHosts,
            total: fleet.hosts.length,
            claimed,
            already,
            failed,
          }), ...issues].join("\n"),
          { variant: failed > 0 || issues.length > 0 || okHosts < fleet.hosts.length ? "warning" : "success" },
        );
      } catch (err) {
        toast.error(translateDiagnostic(t, err instanceof Error ? err.message : String(err)));
      } finally {
        await run?.release();
        if (mode === "inspect") setInspectingFleetCheckin(false);
        else setRunningFleetCheckin(false);
      }
    },
    [
      startManualRun,
      hostEntries,
      host.id,
      host.label,
      activeHost.serverId,
      accounts,
      getCheckinState,
      setCheckinState,
      runFleetJob,
      refreshConnected,
      listAccounts,
      ensureRemoteRuntime,
      saveFleetCheckin,
      toast,
      t,
    ],
  );

  const handleRunAccountCheckin = useCallback(
    async (account: Pick<ManagedAccount, "id" | "label">, serverId = activeHost.serverId) => {
      const target = checkinHosts.find(
        (entry) => entry.serverId === serverId && entry.status === "online",
      );
      if (!target || Object.keys(runningCheckinIds).length > 0) return;
      const key = JSON.stringify([serverId, account.id]);
      setRunningCheckinIds({ [key]: true });
      let run: FleetRun | null = null;
      try {
        run = await startManualRun();
        if (!run) {
          toast.show(t("checkin.running"), { variant: "info" });
          return;
        }
        let rec: AccountCheckinRecord | undefined;
        if (serverId === host.id) {
          const res = await runCheckin({ provider: account.id, force: true, mode: "claim" });
          const saved = await persistLocalHostFleetSnapshot(
            res.state,
            isLocalPluginHost ? accounts : [],
          );
          setCheckinState(saved);
          rec = res.results.find((r) => r.providerId === account.id) ?? res.results[0];
        } else {
          const latest = await getCheckinState({});
          const timezone = latest.timezone;
          const dayKey = latest.todayKey;
          const remoteResults = target.viaDaemon
            ? (
                await runFleetJob({
                  runId: run.runId,
                  serverId,
                  mode: "claim",
                  provider: account.id,
                })
              ).results
            : await runRemoteHostCheckinViaPaseoClient({
            serverId,
            hostLabel: target.label,
            accounts: await readRemoteCheckinAccounts(serverId),
            providerId: account.id,
            mode: "claim",
            completedByDedupKey: buildDedupSeedFromState(latest, host.id, host.label),
            dayKey,
            timezone,
            ensureRuntime: () => ensureRemoteRuntime(serverId, { forceWhenPluginEnabled: true }),
          });
          rec = remoteResults.find((r) => r.providerId === account.id) ?? remoteResults[0];
          if (remoteResults.length > 0) {
            const checkedAt = new Date().toISOString();
            const existingSnap = latest.fleetHosts?.[serverId];
            const existingRecords =
              existingSnap && existingSnap.dayKey === dayKey ? existingSnap.records : [];
            const mergedRecords = mergeHostCheckinRecords(
              existingRecords,
              remoteResults,
              dayKey,
              "claim",
            );
            const snapshot: FleetHostCheckinSnapshot = {
              serverId,
              hostLabel: target.label,
              status: "ok",
              checkedAt,
              dayKey,
              records: mergedRecords,
            };
            const saved = await saveFleetCheckin({ checkedAt, hosts: [snapshot] });
            setCheckinState(saved);
          }
        }
        if (!rec) {
          toast.show(t("checkin.toastNothingToRun"), { variant: "info" });
          return;
        }
        if (rec.awaitingConfirmation) {
          const notice = confirmationNotice(rec, t, locale);
          toast.show([notice.label, notice.detail].filter(Boolean).join("\n"), {
            variant: "warning",
          });
          return;
        }
        const detail = formatRecordDetail(rec);
        const msg = rec.message?.trim() ?? "";
        switch (rec.status) {
          case "pending":
            toast.show(t("checkin.toastAccountPending", { label: account.label, detail }), {
              variant: "info",
            });
            break;
          case "claimed":
            toast.show(t("checkin.toastAccountClaimed", { label: account.label, detail }), {
              variant: "success",
            });
            break;
          case "already_checked_in":
            toast.show(t("checkin.toastAccountAlready", { label: account.label, detail }), {
              variant: "info",
            });
            break;
          case "no_campaign":
            toast.show(t("checkin.toastAccountNoCampaign", { label: account.label }), {
              variant: "info",
            });
            break;
          case "auth_expired":
            toast.show(t("checkin.toastAccountAuthExpired", { label: account.label, detail: msg }), {
              variant: "warning",
            });
            break;
          case "blocked":
            toast.show(t("checkin.toastAccountBlocked", { label: account.label, detail: msg }), {
              variant: "warning",
            });
            break;
          case "unsupported":
            toast.show(t("checkin.toastAccountUnsupported", { label: account.label, detail: msg }), {
              variant: "info",
            });
            break;
          default:
            toast.error(t("checkin.toastAccountError", { label: account.label, detail: msg }));
            break;
        }
      } catch (err) {
        toast.error(translateDiagnostic(t, err instanceof Error ? err.message : String(err)));
      } finally {
        await run?.release();
        setRunningCheckinIds((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    },
    [
      startManualRun,
      checkinHosts,
      runFleetJob,
      host.id,
      host.label,
      getCheckinState,
      runningCheckinIds,
      isLocalPluginHost,
      runCheckin,
      persistLocalHostFleetSnapshot,
      accounts,
      setCheckinState,
      activeHost.serverId,
      ensureRemoteRuntime,
      saveFleetCheckin,
      locale,
      formatRecordDetail,
      toast,
      t,
    ],
  );

  const claimFromFleet = useCallback(
    (serverId: string, id: string, label: string) => {
      void handleRunAccountCheckin({ id, label }, serverId);
    },
    [handleRunAccountCheckin],
  );

  const defaultCreateKindForFilter: EditableAccountKind =
    filter === "claude"
      ? "claude-official"
      : filter === "antigravity"
        ? "antigravity"
        : filter === "domestic"
          ? "domestic-acp"
          : filter === "relay"
            ? "claude-relay"
            : "codex-official";

  const [narrow, setNarrow] = useState(false);
  const measurePanel = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    setNarrow(nativeEvent.layout.width < sizing.compactBelow);
  }, []);
  const compact = layout.compact || narrow;
  let notice;
  if (data && loadError) {
    const message = `${t("manager.refreshFailed", { label: activeHost.label })} ${loadError}`;
    const retry = loadErrorKey === "diagnostics.remoteRepairFailed" ? refresh : retryRead;
    notice = <LoadNotice theme={theme} message={message} pending={refreshing} retry={retry} />;
  } else if (data && pageNotice) {
    const retry = pageNotice === "manager.modelsFailed" ? refresh : retryRead;
    notice = (
      <LoadNotice
        theme={theme}
        message={t(pageNotice)}
        pending={refreshing}
        retry={pageNotice === "manager.detailsPending" ? undefined : retry}
      />
    );
  }
  const empty =
    data && !accountsReadOnly && data.remoteCapability !== "config-only" && visibleAccounts.length === 0;
  const content = (
    <View
      onLayout={measurePanel}
      style={[
        embeddedInSettings ? screenStyles.embeddedColumn : screenStyles.column,
        compact && { gap: sizing.sections.compactGap },
        !embeddedInSettings
          ? {
              paddingHorizontal: compact ? sizing.padding.compact : sizing.padding.horizontal,
              paddingVertical: compact ? sizing.padding.compact : sizing.padding.vertical,
            }
          : null,
      ]}
    >
      {hostEntries.length > 1 || activeHost.serverId !== host.id ? (
        <View
          style={[
            screenStyles.hostBarCard,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <View style={screenStyles.hostBarHeader}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%" }}>
              <Icon name="Server" size={14} color={theme.colors.foregroundMuted} />
              <Text
                style={{
                  flexShrink: 1,
                  color: theme.colors.foreground,
                  fontSize: 13,
                  fontWeight: "600",
                }}
              >
                {t("manager.selectAHostToManage")}
              </Text>
            </View>
            <View style={screenStyles.hostBarMeta}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("manager.online", { count: onlineHosts.length, count2: hostEntries.length })}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={openHostGuide}
                style={({ pressed }) => [
                  screenStyles.hostBarHelpButton,
                  compact && screenStyles.touchTarget,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    opacity: pressed ? 0.78 : 1,
                  },
                ]}
              >
                <Icon name="CircleHelp" size={12} color={theme.colors.accent} />
                <Text style={[screenStyles.hostBarHelpText, { color: theme.colors.foregroundMuted }]}>
                  {t("manager.hostSelectorDifference")}
                </Text>
              </Pressable>
            </View>
          </View>
          <View style={screenStyles.hostPills}>
            {hostEntries.map((item) => {
              const selected = item.serverId === activeHost.serverId;
              const online = item.status === "online";
              const connecting = item.status === "connecting" || item.status === "idle";
              return (
                <Pressable
                  key={item.serverId}
                  accessibilityRole="button"
                  accessibilityState={selected ? SELECTED_HOST_STATE : undefined}
                  disabled={switchingLocked}
                  onPress={hostActions.get(item.serverId)}
                  style={({ pressed }) => [
                    screenStyles.hostPill,
                    compact && screenStyles.touchTarget,
                    {
                      backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                      opacity: pressed ? 0.8 : online ? 1 : 0.6,
                    },
                  ]}
                >
                  <View
                    style={[
                      screenStyles.hostDot,
                      {
                        backgroundColor: online
                          ? theme.colors.statusSuccess
                          : theme.colors.foregroundMuted,
                      },
                    ]}
                  />
                  {item.serverId === host.id ? (
                    <Icon name="Server" size={12} color={theme.colors.foregroundMuted} />
                  ) : null}
                  <Text
                    style={[
                      screenStyles.hostPillText,
                      { color: selected ? theme.colors.foreground : theme.colors.foregroundMuted },
                    ]}
                  >
                    {item.label}
                    {!online && (connecting ? "…" : t("editor.offline"))}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text style={[screenStyles.hostBarHint, { color: theme.colors.foregroundMuted }]}>
            {switchingLocked
              ? t("manager.finishBeforeSwitching")
              : t("manager.hostBarHint", { label: host.label })}
          </Text>
        </View>
      ) : null}

      <View
        style={[
          screenStyles.heroCard,
          compact && { padding: 12 },
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <View style={[screenStyles.heroTop, compact && screenStyles.stacked]}>
          <View style={[screenStyles.heroText, compact && { flex: 0, minWidth: 0 }]}>
            <View style={screenStyles.heroTitleRow}>
              <Icon name="KeyRound" size={18} color={theme.colors.accent} />
              <Text style={[screenStyles.heroTitle, { color: theme.colors.foreground }]}>
                {t("navigation.title")}
              </Text>
              <StatusPill
                label={
                  isLocalPluginHost
                    ? t("manager.targetHost", { label: activeHost.label })
                    : t("manager.managingRemotely", { label: activeHost.label })
                }
                tone="accent"
                theme={theme}
              />
            </View>
            <Text style={[screenStyles.heroSubtitle, { color: theme.colors.foregroundMuted }]}>
              {t("manager.manageAgentAccountsRelaysAndProxyRoutes")}
            </Text>
          </View>
          <View style={screenStyles.heroActions}>
            <ActionButton
              grid
              label={t("manager.refresh")}
              icon="RefreshCw"
              variant="outline"
              size="md"
              loading={refreshing}
              disabled={loading || !isTargetOnline}
              theme={theme}
              onPress={refresh}
            />
            <ActionButton
              grid
              label={t("manager.guide")}
              icon="BookOpen"
              variant="outline"
              size="md"
              theme={theme}
              onPress={openQuickStart}
            />
            <ActionButton
              grid
              label={t("manager.sshRoutes")}
              icon="Terminal"
              variant="secondary"
              size="md"
              disabled={disableHostActions}
              theme={theme}
              onPress={() => setSshRouteModalOpen(true)}
            />
            <GatewayLauncher
              hostId={host.id}
              theme={theme}
              host={host.label}
              disabled={!onlineHosts.some((entry) => entry.serverId === host.id)}
            />
            <ActionButton
              grid
              label={t("manager.lanProxy")}
              icon="Network"
              variant="secondary"
              size="md"
              disabled={disableHostActions}
              theme={theme}
              onPress={() => setLanModalOpen(true)}
            />
            <ActionButton
              grid
              label={t("manager.addAccountOrRelay")}
              icon="Plus"
              variant="primary"
              size="md"
              disabled={!data || loading || accountsReadOnly}
              theme={theme}
              onPress={() => openCreate(defaultCreateKindForFilter)}
            />
          </View>
        </View>

        {data ? (
          <View style={screenStyles.statsRow}>
            <View
              style={[
                screenStyles.statPill,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Layers" size={13} color={theme.colors.accent} />
              <Text style={[screenStyles.statText, { color: theme.colors.foreground }]}>
                {t("manager.builtInAgents", { builtin: counts.builtin })}
              </Text>
            </View>
            <View
              style={[
                screenStyles.statPill,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Sparkles" size={13} color={theme.colors.accent} />
              <Text style={[screenStyles.statText, { color: theme.colors.foreground }]}>
                Codex {counts.codex}
              </Text>
            </View>
            <View
              style={[
                screenStyles.statPill,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Bot" size={13} color={theme.colors.accent} />
              <Text style={[screenStyles.statText, { color: theme.colors.foreground }]}>
                Claude {counts.claude}
              </Text>
            </View>
            <View
              style={[
                screenStyles.statPill,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Orbit" size={13} color={theme.colors.accent} />
              <Text style={[screenStyles.statText, { color: theme.colors.foreground }]}>
                Antigravity {counts.antigravity}
              </Text>
            </View>
            <View
              style={[
                screenStyles.statPill,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Waypoints" size={13} color={theme.colors.statusSuccess} />
              <Text style={[screenStyles.statText, { color: theme.colors.foreground }]}>
                {t("manager.relays", { relay: counts.relay })}
              </Text>
            </View>
            <View
              style={[
                screenStyles.statPill,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="CheckCircle2" size={13} color={theme.colors.statusSuccess} />
              <Text style={[screenStyles.statText, { color: theme.colors.foreground }]}>
                {t("manager.ready", { loggedIn: counts.loggedIn, all: counts.all })}
              </Text>
            </View>
          </View>
        ) : null}
      </View>

      <View
        style={[
          screenStyles.lanCard,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: data?.network?.proxyProbe?.lanOpen
              ? theme.colors.statusSuccess
              : theme.colors.border,
          },
        ]}
      >
        <View style={screenStyles.lanTop}>
          <View style={screenStyles.lanTitleRow}>
            <Icon name="Network" size={15} color={theme.colors.accent} />
            <Text style={[screenStyles.lanTitle, { color: theme.colors.foreground }]}>
              {t("manager.providerProxyHttpSocks5")}
            </Text>
            {data?.network?.proxyProbe ? (
              <StatusPill
                label={
                  data.network.proxyProbe.lanOpen && data.network.proxyProbe.lanIp
                    ? t("manager.lanProxyOpenAt", { lanIp: data.network.proxyProbe.lanIp, port: data.network.proxyProbe.port })
                    : data.network.proxyProbe.loopbackOpen
                      ? t("manager.listeningLocallyOnPort", { port: data.network.proxyProbe.port })
                      : data.network.lanIps[0]
                        ? t("manager.localIp", { value: data.network.lanIps[0] })
                        : t("manager.lanProxy")
                }
                tone={
                  data.network.proxyProbe.lanOpen
                    ? "success"
                    : data.network.proxyProbe.loopbackOpen
                      ? "warning"
                      : "muted"
                }
                theme={theme}
              />
            ) : null}
          </View>
          <View style={screenStyles.lanActions}>
            {lanProxyProfile.primaryProxy && lanProxyProfile.backupProxy ? (
              <>
                <ActionButton
                  grid
                  label={t("manager.usePrimaryProxy")}
                  variant={lanProxyProfile.activeSlot === "primary" ? "secondary" : "outline"}
                  size="sm"
                  loading={applyingLanProxy}
                  disabled={disableHostActions}
                  theme={theme}
                  onPress={() => void handleQuickSwitchLanSlot("primary")}
                />
                <ActionButton
                  grid
                  label={t("manager.useBackupProxy")}
                  variant={lanProxyProfile.activeSlot === "backup" ? "secondary" : "outline"}
                  size="sm"
                  loading={applyingLanProxy}
                  disabled={disableHostActions}
                  theme={theme}
                  onPress={() => void handleQuickSwitchLanSlot("backup")}
                />
              </>
            ) : null}
            <ActionButton
              grid
              label={t("manager.configureAndSync")}
              icon="SlidersHorizontal"
              variant="outline"
              size="sm"
              disabled={disableHostActions}
              theme={theme}
              onPress={() => setLanModalOpen(true)}
            />
          </View>
        </View>
        <Text style={[screenStyles.tipText, { color: theme.colors.foregroundMuted }]}>
          {lanProxyProfile.primaryProxy
            ? t("manager.primaryProxySupportsHttpAndSocks5For", { primaryProxy: lanProxyProfile.primaryProxy, value: lanProxyProfile.backupProxy ? t("manager.backupProxy2", { backupProxy: lanProxyProfile.backupProxy }) : "" })
            : t("manager.sendAnAccountFromABuiltIn")}
        </Text>
      </View>

      {checkinQuery.isError ? (
        <LoadNotice
          theme={theme}
          message={t("manager.checkinUnavailable")}
          retry={retryCheckin}
          pending={checkinQuery.isFetching}
        />
      ) : null}
      {showCheckinPanel ? (
        <CheckinPanel
          hosts={checkinHosts}
          fleetCatalog={fleetCatalog}
          state={checkinState}
          pluginHostId={host.id}
          pluginHostLabel={host.label}
          isLocalHost={isLocalPluginHost}
          loading={checkinQuery.isPending}
          savingSettings={savingCheckinSettings}
          inspectingFleet={inspectingFleetCheckin}
          runningFleet={runningFleetCheckin}
          desktopProgress={desktopProgress}
          ensureRuntime={ensureHostRuntime}
          compact={compact}
          theme={theme}
          onToggleGlobal={(enabled) => void handleUpdateCheckinSettings({ enabled })}
          onSaveScheduleTime={(scheduleTime) => void handleUpdateCheckinSettings({ scheduleTime })}
          onInspectFleet={() => void handleRunFleetCheckin("inspect")}
          onRunFleetAll={() => void handleRunFleetCheckin("claim")}
          runningAccount={Object.keys(runningCheckinIds).length > 0}
          onClaim={claimFromFleet}
        />
      ) : null}

      {data ? (
        <FilterTabs
          value={filter}
          onChange={setFilter}
          theme={theme}
          options={[
            { value: "all", label: t("manager.all"), count: counts.all },
            { value: "builtin", label: t("manager.builtInAgents2"), count: counts.builtin },
            { value: "codex", label: "Codex", count: counts.codex },
            { value: "claude", label: "Claude", count: counts.claude },
            { value: "antigravity", label: "Antigravity", count: counts.antigravity },
            { value: "domestic", label: t("manager.regionalAcp"), count: counts.domestic },
            { value: "relay", label: t("manager.relays2"), count: counts.relay },
          ]}
        />
      ) : null}

      {notice}

      {!isTargetOnline ? (
        <LoadNotice
          theme={theme}
          message={
            activeHost.status === "connecting" || activeHost.status === "idle"
              ? t("manager.hostConnecting", { label: activeHost.label })
              : t("manager.isOfflineWaitForItToReconnect", { label: activeHost.label })
          }
        />
      ) : null}
      {loading ? (
        <View style={{ paddingVertical: 40, alignItems: "center" }}>
          <Loading />
        </View>
      ) : null}
      {!data && loadError ? (
        <EmptyCard
          icon="AlertTriangle"
          title={t("manager.couldNotReadThisHostSSettings")}
          hint={loadError}
          theme={theme}
          action={
            <ActionButton
              label={t("manager.retry")}
              icon="RefreshCw"
              variant="secondary"
              theme={theme}
              onPress={retryRead}
            />
          }
        />
      ) : null}
      {empty ? (
        <EmptyCard
          icon="KeyRound"
          title={t("manager.noAccountsInThisCategory")}
          hint={t("manager.addAnAccountOrRelayForThis")}
          theme={theme}
          action={
            <ActionButton
              label={
                filter === "claude"
                  ? t("manager.addOfficialClaudeAccount")
                  : filter === "antigravity"
                    ? t("manager.addAntigravityAccount")
                    : filter === "domestic"
                      ? t("manager.addRegionalOrAcpAccount")
                      : filter === "relay"
                        ? t("manager.addRelay")
                        : t("manager.addOfficialCodexAccount")
              }
              icon="Plus"
              variant="primary"
              size="md"
              theme={theme}
              onPress={() => openCreate(defaultCreateKindForFilter)}
            />
          }
        />
      ) : null}
      {visibleAccounts.length > 0 ? (
        <View style={screenStyles.section}>
          {visibleAccounts.map((account) => (
            <AccountCard
              key={`${activeHost.serverId}:${account.id}:${account.kind}:${account.accountEmail ?? ""}`}
              account={account}
              hostHome={data?.hostHome ?? ""}
              pluginHostId={host.id}
              activeHostId={activeHost.serverId}
              ensureRuntime={ensureHostRuntime}
              readQuota={readQuotaForActiveHost}
              openQuotaOnHost={undefined}
              initialQuota={!accountsReadOnly && isLocalPluginHost && account.id === pendingQuotaProvider}
              onInitialQuotaStarted={clearPendingQuota}
              targetHostLabel={activeHost.label}
              preferDeviceLogin={isRemoteBrowser || hostEntries.length > 1}
              canDeployToOtherHosts={canDeployToOtherHosts}
              busy={busyAccounts.has(accountKey(account.id)) || accountsReadOnly}
              theme={theme}
              checkinState={checkinState}
              checkinRecord={activeHostRecords[account.id] ?? null}
              checkinSupportedHost={isTargetOnline}
              checkinCanToggleAuto={isLocalPluginHost}
              checkinBusy={
                savingCheckinSettings ||
                Object.keys(runningCheckinIds).length > 0 ||
                inspectingFleetCheckin ||
                runningFleetCheckin
              }
              onToggleCheckin={(acc, enabled) =>
                void handleUpdateCheckinSettings({
                  accountId: acc.id,
                  accountEnabled: enabled,
                  accountLabel: acc.label,
                })
              }
              onRunCheckin={(acc) => void handleRunAccountCheckin(acc)}
              onToggle={(acc, enabled) => void handleToggle(acc, enabled)}
              onModels={openModels}
              onEdit={openEdit}
              onDeploy={openDeploy}
              onCloneNew={handleCloneNew}
              onLogin={(acc, method) => void handleTriggerLogin(acc, method)}
              onLogout={(acc) => void handleLogout(acc)}
              onDelete={(acc, removeDir) => void handleDelete(acc, removeDir)}
            />
          ))}
        </View>
      ) : null}

      <View
        style={[
          screenStyles.tipCard,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Icon name="Info" size={15} color={theme.colors.foregroundMuted} />
        <Text style={[screenStyles.tipText, { color: theme.colors.foregroundMuted }]}>
          {t("manager.useTheBuiltInCardsToSwitch")}
        </Text>
      </View>

      {modelTarget?.serverId === activeHost.serverId ? (
        <ModelModal
          account={modelTarget.account}
          serverId={activeHost.serverId}
          hostLabel={activeHost.label}
          pluginHostId={host.id}
          discover={discoverModels}
          theme={theme}
          onClose={closeModels}
          onSaved={modelsSaved}
        />
      ) : null}
      <EditAccountModal
        open={modalOpen}
        editing={editing}
        deployMode={deployMode}
        initialKind={initialKind}
        initialAntigravityMode={initialAntigravityMode}
        initialDomesticPreset={initialDomesticPreset}
        existingAccountIds={existingAccountIds}
        hosts={hostEntries}
        activeHostId={activeHost.serverId}
        targetHostLabel={activeHost.label}
        supportsDirectLogin={isTargetOnline}
        preferDeviceLogin={isRemoteBrowser || hostEntries.length > 1}
        detectedProxy={data?.detectedProxy ?? null}
        savedLanProxy={lanProxyProfile.primaryProxy || null}
        suggestedNextCodexId={data?.suggestedNextCodexId ?? "codex-official-2"}
        suggestedNextClaudeId={data?.suggestedNextClaudeId ?? "claude-official"}
        suggestedNextAntigravityId={data?.suggestedNextAntigravityId ?? "antigravity-official"}
        hostHome={data?.hostHome ?? ""}
        saving={saving}
        theme={theme}
        onDiscoverModels={discoverForHost}
        onClose={() => {
          if (saving) return;
          setModalOpen(false);
          setDeployMode(false);
        }}
        onSubmit={handleSave}
      />

      <LanProxyModal
        open={lanModalOpen}
        profile={lanProxyProfile}
        hosts={hostEntries}
        currentHostId={activeHost.serverId}
        currentHostLabel={activeHost.label}
        network={data?.network}
        canTestConnectivity={isTargetOnline}
        applying={applyingLanProxy}
        theme={theme}
        onClose={() => setLanModalOpen(false)}
        onTestProxy={(proxyUrl) =>
          isLocalPluginHost
            ? testProxy({ proxyUrl })
            : testProxyViaPaseoClient(activeHost.serverId, proxyUrl)
        }
        onApply={handleApplyLanProxy}
      />

      <SshRouteModal
        open={sshRouteModalOpen}
        currentHostId={activeHost.serverId}
        currentHostLabel={activeHost.label}
        hosts={hostEntries}
        canManageLocally={isTargetOnline}
        theme={theme}
        onListRoutes={() =>
          isLocalPluginHost
            ? listSshRoutes({})
            : listSshRoutesViaPaseoClient(activeHost.serverId)
        }
        onSaveRoute={(route) =>
          isLocalPluginHost
            ? saveSshRoute(route)
            : saveSshRouteViaPaseoClient(activeHost.serverId, route)
        }
        onDeleteRoute={(serverId) =>
          isLocalPluginHost
            ? deleteSshRoute({ serverId })
            : deleteSshRouteViaPaseoClient(activeHost.serverId, serverId)
        }
        onTestRoute={(route) =>
          isLocalPluginHost
            ? testSshRoute(route)
            : testSshRouteViaPaseoClient(activeHost.serverId, route)
        }
        onClose={() => setSshRouteModalOpen(false)}
      />

      <LoginModal
        key={loginJob?.jobId ?? "closed"}
        open={loginJob !== null}
        accountLabel={loginTarget?.label ?? ""}
        targetHostLabel={activeHost.label}
        isolatedDir={loginTarget?.isolatedDir ?? null}
        isRemoteAccess={isRemoteBrowser}
        loginMethod={loginMethod}
        job={loginJob}
        theme={theme}
        onSubmitAuthCode={handleSubmitLoginCode}
        onRetry={handleRetryLogin}
        onSwitchToDevice={
          loginTarget?.supportsDeviceLogin ? () => void handleSwitchLoginToDevice() : undefined
        }
        onCancel={() => void handleCancelLogin()}
        onClose={() => {
          currentLogin.current = null;
          setLoginJob(null);
          void load();
        }}
      />

      <HelpGuideModal
        open={guideOpen}
        initialTab={guideTab}
        pluginHostLabel={host.label}
        activeHostLabel={activeHost.label}
        isLocalPluginHost={isLocalPluginHost}
        hostCount={hostEntries.length}
        theme={theme}
        onClose={() => setGuideOpen(false)}
      />
    </View>
  );

  if (embeddedInSettings) {
    return <CompactLayout.Provider value={compact}>{content}</CompactLayout.Provider>;
  }

  return (
    <View style={[screenStyles.root, { backgroundColor: theme.colors.surface0 }]}>
      <ScrollView
        contentContainerStyle={screenStyles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        <CompactLayout.Provider value={compact}>{content}</CompactLayout.Provider>
      </ScrollView>
    </View>
  );
}

export function AccountsScreen({ params, ...props }: PluginScreenProps) {
  const initialServerId =
    params.sourceHostId === props.host.id ? (params.targetHostId ?? props.host.id) : props.host.id;
  return (
    <AccountsManagerView
      key={`${props.host.id}:${initialServerId}:${params.quotaProvider ?? ""}`}
      {...props}
      initialServerId={initialServerId}
      initialQuotaProvider={params.quotaProvider}
    />
  );
}

export function AccountsSettingsScreen(props: PluginSurfaceProps) {
  return (
    <AccountsManagerView
      key={props.host.id}
      {...props}
      initialServerId={props.host.id}
      embeddedInSettings
    />
  );
}
