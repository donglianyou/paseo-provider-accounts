import vendorEndpoints from "../shared/vendor-endpoints.json";
import { translateDiagnostic } from "./diagnostics";
import {
  CODEX_PLUGIN_SOURCE,
  CodexPairingRequired,
  checkCodexBridgePlugins,
  type CodexPluginIssue,
  checkCodexPairing,
  suggestCodexSourceOrigin,
  type CodexPairing,
} from "./codex-paseo-link";
import { messages, type Translate } from "./messages";
import { useTranslation } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Switch, Text, View } from "react-native";
import {
  DOMESTIC_ACP_PRESETS,
  domesticAccountDirectory,
  enrichModelsWithThinkingOptions,
  formatPlanExpiresAt,
  inferModelThinkingOptions,
  isCodexModelId,
  isMiniMaxPreset,
  isQoderPreset,
  isRelayAccountKind,
  isWorkBuddyPreset,
  normalizePlanExpiresAt,
  normalizeRelayCheckinPath,
  resolveAcpEnvironment,
  tokenizeCommandString,
  summarizeThinkingOptions,
  type AntigravitySubmode,
  type CodeBuddyRegion,
  type DiscoverModelsInput,
  type DiscoverModelsOutput,
  type DomesticAcpPreset,
  type EditableAccountKind,
  type LoginMethod,
  type ManagedAccount,
  type ModelEntry,
  type ProxySourceBinding,
  type SaveAccountInput,
  type ThinkingInferenceContext,
} from "../shared/contracts";
import { accountModalLayout, ActionButton } from "./ui-kit";

const modalStyles = StyleSheet.create({
  form: {
    gap: 16,
  },
  typeGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  typeTile: {
    flexGrow: 1,
    flexBasis: "30%",
    minWidth: 148,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    gap: 4,
  },
  typeHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  typeTitle: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  typeDesc: {
    fontSize: 11,
    lineHeight: 15,
  },
  field: {
    gap: 6,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: "500",
  },
  fieldHint: {
    fontSize: 11,
    lineHeight: 16,
  },
  input: {
    minHeight: 44,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 13,
  },
  quickChips: {
    maxWidth: "100%",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginTop: 2,
  },
  quickChip: {
    justifyContent: "center",
    maxWidth: "100%",
    minHeight: 44,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingVertical: 4,
  },
  advancedToggle: {
    flexWrap: "wrap",
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 4,
  },
  advancedBox: {
    gap: 12,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
  },
  radioRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  radioLabel: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: 12,
  },
  radioPill: {
    maxWidth: "100%",
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
  },
  errorBox: {
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  savingBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  modelBox: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 10,
    gap: 10,
  },
  wrappingHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  modelListScroll: {
    maxHeight: 200,
  },
  modelOptionGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  modelOptionPill: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    maxWidth: "100%",
  },
  modelChoice: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minWidth: 0,
    flexShrink: 1,
  },
  inlineInput: {
    flexGrow: 1,
    flexBasis: 200,
    minWidth: 0,
    maxWidth: "100%",
  },
  inlineAddRow: {
    flexWrap: "wrap",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  footer: {
    flexWrap: "wrap",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 10,
    marginTop: 4,
  },
});

const CREATE_KINDS: readonly {
  kind: EditableAccountKind;
  icon: string;
  title: keyof typeof messages.resources.en.editor;
  desc: keyof typeof messages.resources.en.editor;
}[] = [
  {
    kind: "codex-official",
    icon: "Sparkles",
    title: "officialCodexAccount",
    desc: "createsASeparateDirectoryAndSupportsBrowser",
  },
  {
    kind: "claude-official",
    icon: "Bot",
    title: "officialClaudeAccount",
    desc: "usesASeparateClaudeConfigDirSo",
  },
  {
    kind: "antigravity",
    icon: "Orbit",
    title: "antigravityAccount",
    desc: "useGoogleCliSignInAGemini",
  },
  {
    kind: "domestic-acp",
    icon: "Cpu",
    title: "regionalAndAcpAgents",
    desc: "isolateAccountsForTraeQoderWorkbuddyCodebuddy",
  },
  {
    kind: "claude-relay",
    icon: "Waypoints",
    title: "claudeRelay",
    desc: "setABaseUrlTokenAndModels",
  },
  {
    kind: "codex-relay",
    icon: "Waypoints",
    title: "gptCodexRelay",
    desc: "useAResponsesApiCompatibleRelayAnd",
  },
];

const DOMESTIC_PRESET_ORDER: readonly DomesticAcpPreset[] = [
  "trae",
  "qoder",
  "qoder-cn",
  "minimax-code",
  "workbuddy",
  "codebuddy",
  "zcode",
  "kimi",
  "qwen-code",
  "custom-acp",
];

type PostCreateLogin = "browser" | "device" | "none";

export class DeploymentError extends Error {
  constructor(
    message: string,
    readonly failedIds: string[],
    readonly needsCodexPairing = false,
  ) {
    super(message);
  }
}

export interface SaveAccountSubmitOptions {
  postCreateLogin: LoginMethod | null;
  targetServerIds: string[];
  codexPairing?: CodexPairing;
  deployModelKey?: boolean;
  deployProxySource?: ProxySourceBinding | null;
  syncAntigravityAuth?: boolean;
}

export interface EditAccountModalProps {
  open: boolean;
  editing: ManagedAccount | null;
  deployMode?: boolean;
  initialKind?: EditableAccountKind;
  initialAntigravityMode?: AntigravitySubmode;
  initialDomesticPreset?: DomesticAcpPreset;
  existingAccountIds?: ReadonlySet<string
>;
  hosts: readonly PluginHostSummary[];
  activeHostId: string;
  targetHostLabel: string;
  supportsDirectLogin: boolean;
  preferDeviceLogin?: boolean;
  detectedProxy: string | null;
  savedLanProxy?: string | null;
  suggestedNextCodexId: string;
  suggestedNextClaudeId: string;
  suggestedNextAntigravityId?: string;
  hostHome: string;
  saving: boolean;
  theme: PluginTheme;
  onDiscoverModels?: (input: DiscoverModelsInput) => Promise<DiscoverModelsOutput>;
  onClose: () => void;
  onSubmit: (input: SaveAccountInput, options: SaveAccountSubmitOptions) => Promise<void
>;
}

const DEFAULT_CLAUDE_RELAY_MODELS: readonly ModelEntry[] = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", isDefault: true },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
];

const DEFAULT_ANTIGRAVITY_RELAY_MODELS: readonly ModelEntry[] = enrichModelsWithThinkingOptions(
  [
    { id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true },
    { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  ],
  "antigravity-relay",
);

const DEFAULT_CODEX_RELAY_MODELS: readonly ModelEntry[] = enrichModelsWithThinkingOptions(
  [
    { id: "gpt-6.2-sol", label: "GPT 6.2 Sol", isDefault: true },
    { id: "gpt-6.2-astra", label: "GPT 6.2 Astra" },
  ],
  "codex-relay",
);

function isRecommendedRelayModel(
  modelId: string,
  relayKind: "claude-relay" | "codex-relay" | "antigravity-relay",
): boolean {
  const lower = modelId.toLowerCase();
  if (relayKind === "antigravity-relay") {
    return lower.includes("gemini") || lower.includes("claude");
  }
  if (relayKind === "claude-relay") {
    return (
      lower.includes("claude") ||
      lower.includes("sonnet") ||
      lower.includes("opus") ||
      lower.includes("fable") ||
      lower.includes("haiku")
    );
  }
  return isCodexModelId(modelId);
}

function normalizeModelSelection(
  models: readonly ModelEntry[],
  context?: ThinkingInferenceContext,
): ModelEntry[] {
  const seen = new Set<string
>();
  const out: ModelEntry[] = [];
  for (const model of models) {
    const id = model.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const thinkingOptions =
      model.thinkingOptions !== undefined
        ? model.thinkingOptions
        : context
          ? inferModelThinkingOptions(id, context)
          : undefined;
    out.push({
      id,
      label: model.label.trim() || id,
      ...(model.description ? { description: model.description } : {}),
      ...(out.length === 0 ? { isDefault: true } : {}),
      ...(thinkingOptions !== undefined ? { thinkingOptions } : {}),
    });
  }
  return out;
}

function suggestDomesticNextId(existing: ReadonlySet<string
>, prefix: string): string {
  if (!existing.has(prefix)) return prefix;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${prefix}-${i}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${prefix}-new`;
}

function defaultLabelForState(
  kind: EditableAccountKind,
  antigravityMode: AntigravitySubmode,
  domesticPreset: DomesticAcpPreset,
  suggestedCodexId: string,
  suggestedClaudeId: string,
  existingIds: ReadonlySet<string
>,
  t: Translate,
): string {
  if (kind === "codex-official") {
    const suffix = suggestedCodexId.match(/-(\d+)$/)?.[1];
    return suffix ? t("editor.codexOfficial", { suffix }) : t("editor.codexIsolatedOfficial");
  }
  if (kind === "claude-official") {
    const suffix = suggestedClaudeId.match(/-(\d+)$/)?.[1];
    return suffix ? t("editor.claudeOfficial", { suffix }) : t("editor.claudeIsolatedOfficial");
  }
  if (kind === "antigravity") {
    if (antigravityMode === "google-oauth") {
      const nextId = suggestDomesticNextId(existingIds, "antigravity-official");
      const suffix = nextId.match(/-(\d+)$/)?.[1];
      return suffix
        ? t("editor.numberedAccount", { defaultLabel: "Antigravity", suffix })
        : t("editor.antigravityIsolatedOfficial");
    }
    if (antigravityMode === "api-key") {
      const nextId = suggestDomesticNextId(existingIds, "antigravity-key");
      const suffix = nextId.match(/-(\d+)$/)?.[1];
      return suffix ? t("editor.antigravityIsolatedKey", { suffix }) : t("editor.antigravityIsolatedKey2");
    }
    return t("editor.antigravityAccountPoolProxy");
  }
  if (kind === "domestic-acp") {
    const meta = DOMESTIC_ACP_PRESETS[domesticPreset];
    const nextId = suggestDomesticNextId(existingIds, meta.idPrefix);
    const suffix = nextId.match(/-(\d+)$/)?.[1];
    return suffix ? t("editor.numberedAccount", { defaultLabel: meta.defaultLabel, suffix }) : meta.defaultLabel;
  }
  if (kind === "claude-relay") return t("editor.claudeRelay2");
  return t("editor.gptRelay");
}

export function EditAccountModal({
  open,
  editing,
  deployMode = false,
  initialKind = "codex-official",
  initialAntigravityMode = "google-oauth",
  initialDomesticPreset = "trae",
  existingAccountIds,
  hosts,
  activeHostId,
  targetHostLabel,
  supportsDirectLogin,
  preferDeviceLogin = true,
  detectedProxy,
  savedLanProxy,
  suggestedNextCodexId,
  suggestedNextClaudeId,
  suggestedNextAntigravityId,
  hostHome,
  saving,
  theme,
  onDiscoverModels,
  onClose,
  onSubmit,
}: EditAccountModalProps) {
  const { t } = useTranslation(messages);
  const isEdit = editing !== null;
  const isEditingBuiltin = Boolean(editing?.isBuiltin);
  const existingIds = useMemo(() => existingAccountIds ?? new Set<string
>(), [existingAccountIds]);

  const [kind, setKind] = useState<EditableAccountKind>(initialKind);
  const [antigravityMode, setAntigravityMode] =
    useState<AntigravitySubmode>(initialAntigravityMode);
  const [domesticPreset, setDomesticPreset] =
    useState<DomesticAcpPreset>(initialDomesticPreset);
  const [codebuddyRegion, setCodebuddyRegion] = useState<CodeBuddyRegion>("internal");
  const [reuseDesktopDir, setReuseDesktopDir] = useState(false);
  const [customCommand, setCustomCommand] = useState("");
  const [customTokenEnv, setCustomTokenEnv] = useState("");
  const [customDirEnv, setCustomDirEnv] = useState("");
  const [label, setLabel] = useState("");
  const [planExpiresAtInput, setPlanExpiresAtInput] = useState("");
  const [providerId, setProviderId] = useState("");
  const [isolatedDir, setIsolatedDir] = useState("");
  const [proxyUrl, setProxyUrl] = useState("");
  const [noProxy, setNoProxy] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [relayCheckinToken, setRelayCheckinToken] = useState("");
  const [clearRelayCheckinToken, setClearRelayCheckinToken] = useState(false);
  const [relayCheckinUser, setRelayCheckinUser] = useState("");
  const [relayCheckinPath, setRelayCheckinPath] = useState("");
  const [showRelayCheckin, setShowRelayCheckin] = useState(false);
  const [claudeOauthToken, setClaudeOauthToken] = useState("");
  const [selectedModels, setSelectedModels] = useState<ModelEntry[]>([]);
  const [discoveredModels, setDiscoveredModels] = useState<ModelEntry[]>([]);
  const [discoveringModels, setDiscoveringModels] = useState(false);
  const [discoverNote, setDiscoverNote] = useState<null | string>(null);
  const [discoverError, setDiscoverError] = useState<null | string>(null);
  const [modelSearch, setModelSearch] = useState("");
  const [onlyRecommended, setOnlyRecommended] = useState(true);
  const [customModelId, setCustomModelId] = useState("");
  const [disableWebSearch, setDisableWebSearch] = useState(true);
  const [postLogin, setPostLogin] = useState<PostCreateLogin>("browser");
  const [shareModelKey, setShareModelKey] = useState(false);
  const [targetServerIds, setTargetServerIds] = useState<string[]>([activeHostId]);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [error, setError] = useState<null | string>(null);
  const [localSubmitting, setLocalSubmitting] = useState(false);
  const isSaving = saving || localSubmitting;
  const initializedSessionKeyRef = useRef<string | null>(null);
  const discoveryRevision = useRef(0);
  const onDiscoverModelsRef = useRef(onDiscoverModels);
  onDiscoverModelsRef.current = onDiscoverModels;

  // Built-in & cross-host zero-VPN options
  const [useLocalProxySource, setUseLocalProxySource] = useState(false);
  const [localProxySourceServerId, setLocalProxySourceServerId] = useState("");
  const [localProxySourceFixedUrl, setLocalProxySourceFixedUrl] = useState("");
  const [deployViaSourceSshProxy, setDeployViaSourceSshProxy] = useState(true);
  const [deployFixedTunnelUrl, setDeployFixedTunnelUrl] = useState("");
  const [syncAntigravityAuth, setSyncAntigravityAuth] = useState(true);
  const [codexCapacityFallback, setCodexCapacityFallback] = useState(true);
  const [checkingRoute, setCheckingRoute] = useState(false);
  const [pluginIssues, setPluginIssues] = useState<CodexPluginIssue[]>([]);
  const [pluginCheck, setPluginCheck] = useState(0);
  const suggestedOrigin = useRef("");
  const pairingPrompt = useRef<string[] | null>(null);
  const [codexPairing, setCodexPairing] = useState<CodexPairing | undefined>(undefined);
  const changePairingLink = useCallback((link: string) => {
    setCodexPairing({ link, password: "" });
  }, []);
  const changePairingPassword = useCallback((password: string) => {
    setCodexPairing((current) => current && { ...current, password });
  }, []);
  const [overwriteTargetBuiltin, setOverwriteTargetBuiltin] = useState(false);

  const onlineHosts = useMemo(() => hosts.filter((h) => h.status === "online"), [hosts]);
  const otherHosts = useMemo(
    () => hosts.filter((h) => h.serverId !== activeHostId),
    [hosts, activeHostId],
  );
  const otherOnlineHosts = useMemo(
    () => onlineHosts.filter((h) => h.serverId !== activeHostId),
    [onlineHosts, activeHostId],
  );

  const runDiscoverModels = useCallback(
    async (opts: {
      relayKind: "claude-relay" | "codex-relay" | "antigravity-relay";
      url: string;
      key: string;
      existingId?: string;
      proxy?: string;
      silent?: boolean;
    }) => {
      const discoverModels = onDiscoverModelsRef.current;
      if (!discoverModels) {
        if (!opts.silent) {
          setDiscoverError(t("editor.thisHostCannotDiscoverModelsAutomaticallyAdd"));
        }
        return;
      }
      const trimmedUrl = opts.url.trim();
      if (!trimmedUrl) {
        if (!opts.silent) setDiscoverError(t("editor.enterARelayOrReverseProxyBase"));
        return;
      }
      const revision = ++discoveryRevision.current;
      setDiscoveringModels(true);
      setDiscoverError(null);
      if (!opts.silent) setDiscoverNote(null);
      try {
        const res = await discoverModels({
          kind: opts.relayKind,
          baseUrl: trimmedUrl,
          apiKey: opts.key.trim() || undefined,
          existingProviderId: opts.existingId,
          proxyUrl: opts.proxy?.trim() || undefined,
        });
        if (revision !== discoveryRevision.current) return;
        setDiscoveredModels(res.models);
        setDiscoverNote(res.note);
        const hasRec = res.models.some((m) => isRecommendedRelayModel(m.id, opts.relayKind));
        setOnlyRecommended(hasRec);
      } catch (err) {
        if (revision === discoveryRevision.current && !opts.silent) {
          setDiscoverError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (revision === discoveryRevision.current) setDiscoveringModels(false);
      }
    },
    [t],
  );

  useEffect(() => {
    if (!open) {
      discoveryRevision.current++;
      initializedSessionKeyRef.current = null;
      setLocalSubmitting(false);
      return;
    }
    const sessionKey = editing
      ? `edit:${editing.id}:${deployMode ? "deploy" : "edit"}:${activeHostId}`
      : `create:${initialKind}:${initialAntigravityMode}:${initialDomesticPreset}:${activeHostId}`;
    if (initializedSessionKeyRef.current === sessionKey) return;
    discoveryRevision.current++;
    setDiscoveringModels(false);
    initializedSessionKeyRef.current = sessionKey;
    setError(null);
    setShowAdvanced(false);
    setDiscoveredModels([]);
    setDiscoverNote(null);
    setDiscoverError(null);
    setModelSearch("");
    setCustomModelId("");
    setOnlyRecommended(true);
    setClaudeOauthToken("");
    setDeployViaSourceSshProxy(true);
    setDeployFixedTunnelUrl("");
    setSyncAntigravityAuth(
      Boolean(
        editing?.kind === "antigravity" &&
          (editing.antigravityMode ?? (editing.id === "antigravity" ? "google-oauth" : "api-key")) === "google-oauth" &&
          (editing.hasPortableLogin ||
            editing.authState === "logged_in" ||
            editing.providerStatus === "ready"),
      ),
    );
    setCodexCapacityFallback(true);
    setOverwriteTargetBuiltin(deployMode && editing?.id === "codex");
    const sourceCommand = tokenizeCommandString(editing?.commandPreview ?? "");
    const sourceUsesDsh = editing?.domesticPreset === "custom-acp" &&
      resolveAcpEnvironment("custom-acp", sourceCommand, {}).tokenEnv === "DEEPSEEK_API_KEY";
    const sourceHasSessionSync =
      editing !== null &&
      editing.kind === "domestic-acp" &&
      (isQoderPreset(editing.domesticPreset) ||
        isWorkBuddyPreset(editing.domesticPreset) ||
        isMiniMaxPreset(editing.domesticPreset)) &&
      (editing.hasApiKey || editing.authState === "logged_in" || editing.providerStatus === "ready");
    setShareModelKey(
      Boolean(
        editing?.kind === "domestic-acp" &&
          (editing.hasApiKey || editing.hasPortableLogin || sourceHasSessionSync || sourceUsesDsh),
      ),
    );

    if (editing) {
      const editKind: EditableAccountKind =
        editing.kind === "other-custom" ? "codex-official" : editing.kind;
      const editAgyMode: AntigravitySubmode =
        editing.antigravityMode ?? (editing.id === "antigravity" ? "google-oauth" : "api-key");
      const editPreset: DomesticAcpPreset = editing.domesticPreset ?? "trae";
      const editPresetMeta = DOMESTIC_ACP_PRESETS[editPreset];
      const matchesDefaultDesktopDir =
        !editing.isolatedDir ||
        (editPresetMeta.supportsReuseDesktopDir &&
          (editing.isolatedDir.endsWith(`/${editPresetMeta.defaultDesktopDir}`) ||
            editing.isolatedDir.endsWith(`\\${editPresetMeta.defaultDesktopDir}`)));

      setKind(editKind);
      setAntigravityMode(editAgyMode);
      setDomesticPreset(editPreset);
      setCodebuddyRegion(editing.codebuddyRegion ?? "internal");
      setReuseDesktopDir(matchesDefaultDesktopDir);
      setCustomTokenEnv(editing.customTokenEnv ?? "");
      setCustomDirEnv(editing.customDirEnv ?? "");
      setCustomCommand(editing.commandPreview ?? "");
      setLabel(editing.label);
      setPlanExpiresAtInput(
        editing.planExpiresAtSource === "auto"
          ? ""
          : formatPlanExpiresAt(editing.planExpiresAt) ?? "",
      );
      setProviderId(editing.id);
      setIsolatedDir(editing.isolatedDir ?? "");
      setProxyUrl(editing.proxyUrl ?? "");
      setNoProxy(editing.noProxy ?? "");
      setBaseUrl(editing.baseUrl ?? "");
      setApiKey("");
      setRelayCheckinToken("");
      setClearRelayCheckinToken(false);
      setRelayCheckinUser(editing.relayCheckinUser ?? "");
      setRelayCheckinPath(editing.relayCheckinPath ?? "");
      setShowRelayCheckin(
        Boolean(
          editing.hasRelayCheckinConfig || editing.relayCheckinUser || editing.relayCheckinPath,
        ),
      );
      const shouldLoadConfiguredModels =
        editing.hasConfiguredModels ??
        (editKind === "claude-relay" ||
          editKind === "codex-relay" ||
          (editKind === "antigravity" && (editAgyMode === "relay" || editAgyMode === "api-key")));
      setSelectedModels(shouldLoadConfiguredModels ? normalizeModelSelection(editing.models) : []);
      setDisableWebSearch(editing.disableWebSearch);
      setPostLogin("none");

      const existingProxySrc = editing.proxySource ?? null;
      setUseLocalProxySource(Boolean(existingProxySrc));
      setLocalProxySourceServerId(
        existingProxySrc?.serverId ?? otherHosts[0]?.serverId ?? "",
      );
      setLocalProxySourceFixedUrl(existingProxySrc?.fixedProxyUrl ?? "");
      setDeployFixedTunnelUrl(existingProxySrc?.fixedProxyUrl ?? "");

      if (deployMode) {
        setTargetServerIds(otherOnlineHosts.map((h) => h.serverId));
      } else {
        setTargetServerIds([activeHostId]);
      }

      const relayKindForDiscover =
        editKind === "claude-relay"
          ? "claude-relay"
          : editKind === "codex-relay"
            ? "codex-relay"
            : editKind === "antigravity" && editAgyMode === "relay"
              ? "antigravity-relay"
              : null;

      if (relayKindForDiscover && editing.baseUrl && supportsDirectLogin) {
        void runDiscoverModels({
          relayKind: relayKindForDiscover,
          url: editing.baseUrl,
          key: "",
          existingId: editing.id,
          proxy: editing.proxyUrl ?? undefined,
          silent: true,
        });
      }
    } else {
      setTargetServerIds([activeHostId]);
      setUseLocalProxySource(false);
      setLocalProxySourceServerId(otherHosts[0]?.serverId ?? "");
      setLocalProxySourceFixedUrl("");
      setKind(initialKind);
      setAntigravityMode(initialAntigravityMode);
      setDomesticPreset(initialDomesticPreset);
      setCodebuddyRegion("internal");
      const presetMeta = DOMESTIC_ACP_PRESETS[initialDomesticPreset];
      const nextDomId = suggestDomesticNextId(existingIds, presetMeta.idPrefix);
      const isFirstWorkbuddyOrZcode =
        (["minimax-code", "trae", "workbuddy", "zcode"].includes(initialDomesticPreset)) &&
        nextDomId === presetMeta.idPrefix;
      setReuseDesktopDir(isFirstWorkbuddyOrZcode || initialDomesticPreset === "custom-acp");
      setCustomTokenEnv("");
      setCustomDirEnv("");
      setCustomCommand(
        initialDomesticPreset === "custom-acp" ? presetMeta.defaultCommand.join(" ") : "",
      );
      setLabel(
        defaultLabelForState(
          initialKind,
          initialAntigravityMode,
          initialDomesticPreset,
          suggestedNextCodexId,
          suggestedNextClaudeId,
          existingIds,
          t,
        ),
      );
      setProviderId(
        initialKind === "codex-official"
          ? suggestedNextCodexId
          : initialKind === "claude-official"
            ? suggestedNextClaudeId
            : initialKind === "domestic-acp"
              ? nextDomId
              : initialKind === "antigravity"
                ? suggestDomesticNextId(
                    existingIds,
                    initialAntigravityMode === "relay"
                      ? "antigravity-pool"
                      : initialAntigravityMode === "api-key"
                        ? "antigravity-key"
                        : "antigravity-official",
                  )
                : "",
      );
      setIsolatedDir("");
      setPlanExpiresAtInput("");
      setProxyUrl(
        initialKind === "codex-official" ||
          initialKind === "claude-official" ||
          (initialKind === "antigravity" && initialAntigravityMode !== "relay")
          ? (savedLanProxy || detectedProxy || "")
          : "",
      );
      setNoProxy("");
      setBaseUrl("");
      setApiKey("");
      setRelayCheckinToken("");
      setClearRelayCheckinToken(false);
      setRelayCheckinUser("");
      setRelayCheckinPath("");
      setShowRelayCheckin(false);
      setSelectedModels(
        initialKind === "claude-relay"
          ? [...DEFAULT_CLAUDE_RELAY_MODELS]
          : initialKind === "codex-relay"
            ? [...DEFAULT_CODEX_RELAY_MODELS]
            : initialKind === "antigravity" && initialAntigravityMode === "relay"
              ? [...DEFAULT_ANTIGRAVITY_RELAY_MODELS]
              : [],
      );
      setDisableWebSearch(true);
      setPostLogin(
        initialKind === "codex-official" && supportsDirectLogin
          ? preferDeviceLogin
            ? "device"
            : "browser"
          : initialKind === "antigravity" &&
              initialAntigravityMode === "google-oauth" &&
              supportsDirectLogin
            ? "browser"
            : "none",
      );
    }
  }, [
    open,
    editing,
    deployMode,
    initialKind,
    initialAntigravityMode,
    initialDomesticPreset,
    existingIds,
    activeHostId,
    otherHosts,
    otherOnlineHosts,
    supportsDirectLogin,
    preferDeviceLogin,
    detectedProxy,
    savedLanProxy,
    suggestedNextCodexId,
    suggestedNextClaudeId,
    runDiscoverModels,
  ]);

  const handleSelectKind = (nextKind: EditableAccountKind) => {
    if (isSaving) return;
    setKind(nextKind);
    setError(null);
    setDiscoveredModels([]);
    setDiscoverNote(null);
    setDiscoverError(null);
    setModelSearch("");
    setRelayCheckinToken("");
    setClearRelayCheckinToken(false);
    setRelayCheckinUser("");
    setRelayCheckinPath("");
    setShowRelayCheckin(false);

    const nextAgyMode: AntigravitySubmode = "google-oauth";
    setAntigravityMode(nextAgyMode);

    const presetMeta = DOMESTIC_ACP_PRESETS[domesticPreset];
    const nextDomId = suggestDomesticNextId(existingIds, presetMeta.idPrefix);

    setLabel(
      defaultLabelForState(
        nextKind,
        nextAgyMode,
        domesticPreset,
        suggestedNextCodexId,
        suggestedNextClaudeId,
        existingIds,
        t,
      ),
    );
    setProviderId(
      nextKind === "codex-official"
        ? suggestedNextCodexId
        : nextKind === "claude-official"
          ? suggestedNextClaudeId
          : nextKind === "domestic-acp"
            ? nextDomId
            : nextKind === "antigravity"
              ? suggestDomesticNextId(existingIds, "antigravity-official")
              : "",
    );
    setProxyUrl(
      nextKind === "codex-official" ||
        nextKind === "claude-official" ||
        nextKind === "antigravity"
        ? (savedLanProxy || detectedProxy || "")
        : "",
    );
    setPostLogin(
      nextKind === "codex-official" && supportsDirectLogin
        ? preferDeviceLogin
          ? "device"
          : "browser"
        : nextKind === "antigravity" && nextAgyMode === "google-oauth" && supportsDirectLogin
          ? "browser"
          : "none",
    );
    if (nextKind === "claude-relay") {
      setSelectedModels([...DEFAULT_CLAUDE_RELAY_MODELS]);
    } else if (nextKind === "codex-relay") {
      setSelectedModels([...DEFAULT_CODEX_RELAY_MODELS]);
    } else {
      setSelectedModels([]);
    }
  };

  const handleSelectAntigravityMode = (nextMode: AntigravitySubmode) => {
    if (isSaving) return;
    setAntigravityMode(nextMode);
    setError(null);
    setDiscoveredModels([]);
    setDiscoverNote(null);
    setDiscoverError(null);
    if (!isEditingBuiltin) {
      setLabel(
        defaultLabelForState(
          "antigravity",
          nextMode,
          domesticPreset,
          suggestedNextCodexId,
          suggestedNextClaudeId,
          existingIds,
          t,
        ),
      );
    } else if (nextMode === "relay") {
      setLabel(t("editor.antigravityAccountPoolProxy"));
    } else {
      setLabel(t("editor.antigravityBuiltIn"));
    }

    if (nextMode === "google-oauth") {
      setProviderId(
        isEditingBuiltin ? "antigravity" : suggestDomesticNextId(existingIds, "antigravity-official"),
      );
      setProxyUrl(savedLanProxy || detectedProxy || "");
      setSelectedModels([]);
      setPostLogin(supportsDirectLogin && !isEditingBuiltin ? "browser" : "none");
    } else if (nextMode === "api-key") {
      setProviderId(
        isEditingBuiltin ? "antigravity" : suggestDomesticNextId(existingIds, "antigravity-key"),
      );
      setProxyUrl(savedLanProxy || detectedProxy || "");
      setSelectedModels([]);
      setPostLogin("none");
    } else {
      setUseLocalProxySource(false);
      setProviderId(suggestDomesticNextId(existingIds, "antigravity-pool"));
      setProxyUrl("");
      setSelectedModels([...DEFAULT_ANTIGRAVITY_RELAY_MODELS]);
      setPostLogin("none");
    }
  };

  const handleSelectBuiltinCodexMode = (mode: "official" | "relay" | "ssh-proxy") => {
    if (isSaving) return;
    setError(null);
    setDiscoveredModels([]);
    setDiscoverNote(null);
    setDiscoverError(null);
    if (mode === "relay") {
      setKind("codex-relay");
      setUseLocalProxySource(false);
      if (selectedModels.length === 0) setSelectedModels([...DEFAULT_CODEX_RELAY_MODELS]);
    } else if (mode === "ssh-proxy") {
      setKind("codex-official");
      setUseLocalProxySource(true);
      if (!localProxySourceServerId && otherHosts[0]) {
        setLocalProxySourceServerId(otherHosts[0].serverId);
      }
      setSelectedModels([]);
    } else {
      setKind("codex-official");
      setUseLocalProxySource(false);
      setSelectedModels([]);
    }
  };

  const handleSelectBuiltinClaudeMode = (mode: "official" | "relay" | "ssh-proxy") => {
    if (isSaving) return;
    setError(null);
    setDiscoveredModels([]);
    setDiscoverNote(null);
    setDiscoverError(null);
    if (mode === "relay") {
      setKind("claude-relay");
      setUseLocalProxySource(false);
      if (selectedModels.length === 0) setSelectedModels([...DEFAULT_CLAUDE_RELAY_MODELS]);
    } else if (mode === "ssh-proxy") {
      setKind("claude-official");
      setUseLocalProxySource(true);
      if (!localProxySourceServerId && otherHosts[0]) {
        setLocalProxySourceServerId(otherHosts[0].serverId);
      }
      setSelectedModels([]);
    } else {
      setKind("claude-official");
      setUseLocalProxySource(false);
      setSelectedModels([]);
    }
  };

  const handleSelectDomesticPreset = (nextPreset: DomesticAcpPreset) => {
    if (isSaving) return;
    setDomesticPreset(nextPreset);
    setError(null);
    const meta = DOMESTIC_ACP_PRESETS[nextPreset];
    const nextId = suggestDomesticNextId(existingIds, meta.idPrefix);
    setProviderId(nextId);
    setLabel(
      defaultLabelForState(
        "domestic-acp",
        antigravityMode,
        nextPreset,
        suggestedNextCodexId,
        suggestedNextClaudeId,
        existingIds,
        t,
      ),
    );
    setReuseDesktopDir(
      nextPreset === "custom-acp" || ((["minimax-code", "trae", "workbuddy", "zcode"].includes(nextPreset)) && nextId === meta.idPrefix),
    );
    setCustomTokenEnv("");
    setCustomDirEnv("");
    setCustomCommand(nextPreset === "custom-acp" ? meta.defaultCommand.join(" ") : "");
    setBaseUrl("");
    setApiKey("");
    setPostLogin(meta.supportsCliLogin && supportsDirectLogin ? "browser" : "none");
  };

  const toggleModelSelection = (model: ModelEntry) => {
    if (isSaving) return;
    setSelectedModels((prev) => {
      const exists = prev.some((m) => m.id === model.id);
      if (exists) {
        return normalizeModelSelection(prev.filter((m) => m.id !== model.id));
      }
      return normalizeModelSelection([...prev, model]);
    });
  };

  const makeModelDefault = (modelId: string) => {
    if (isSaving) return;
    setSelectedModels((prev) => {
      const target = prev.find((m) => m.id === modelId);
      if (!target) return prev;
      return normalizeModelSelection([target, ...prev.filter((m) => m.id !== modelId)]);
    });
  };

  const handleAddCustomModel = () => {
    if (isSaving) return;
    const raw = customModelId.trim();
    if (!raw) return;
    const [rawId, rawLabel] = raw.split("|").map((p) => p.trim());
    if (!rawId) return;
    const entry: ModelEntry = { id: rawId, label: rawLabel || rawId };
    setSelectedModels((prev) => normalizeModelSelection([...prev, entry]));
    setDiscoveredModels((prev) => (prev.some((m) => m.id === rawId) ? prev : [entry, ...prev]));
    setCustomModelId("");
  };

  useEffect(() => {
    if (!open) return;
    setTargetServerIds((prev) => {
      const next = prev.filter((id) => onlineHosts.some((h) => h.serverId === id));
      return next.length === prev.length ? prev : next;
    });
  }, [open, onlineHosts]);

  const toggleHostSelection = (serverId: string) => {
    if (isSaving) return;
    setTargetServerIds((prev) =>
      prev.includes(serverId) ? prev.filter((id) => id !== serverId) : [...prev, serverId],
    );
  };

  const inputStyle = useMemo(
    () => [
      modalStyles.input,
      {
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface0,
        borderColor: theme.colors.border,
      },
    ],
    [theme],
  );

  const isAntigravity = kind === "antigravity";
  const isBuiltinAntigravityForm = isAntigravity && antigravityMode !== "relay" && isEditingBuiltin;
  const isAntigravityOAuth = isAntigravity && antigravityMode === "google-oauth";
  const isAntigravityRelay = isAntigravity && antigravityMode === "relay";
  const isAntigravityApiKey = isAntigravity && antigravityMode === "api-key";
  const isRelay = isRelayAccountKind({ kind, antigravityMode });
  const isOfficial = kind === "codex-official" || kind === "claude-official";
  const isDomestic = kind === "domestic-acp";
  const sourceCanShareModelKey = useMemo(() => {
    if (!editing || editing.kind !== "domestic-acp") return false;
    if (editing.hasApiKey || editing.hasPortableLogin) return true;
    // A failed model probe says nothing about whether the source can export a login.
    if (
      (isQoderPreset(editing.domesticPreset) ||
        isWorkBuddyPreset(editing.domesticPreset) ||
        isMiniMaxPreset(editing.domesticPreset)) &&
      (deployMode || editing.authState === "logged_in" || editing.providerStatus === "ready")
    ) {
      return true;
    }
    const sourceCommand = tokenizeCommandString(editing.commandPreview ?? "");
    return (
      editing.domesticPreset === "custom-acp" &&
      resolveAcpEnvironment("custom-acp", sourceCommand, {}).tokenEnv === "DEEPSEEK_API_KEY"
    );
  }, [deployMode, editing]);
  const isQoderForm = isDomestic && isQoderPreset(domesticPreset);
  const isWorkBuddyForm = isDomestic && isWorkBuddyPreset(domesticPreset);
  const isMiniMaxForm = isDomestic && isMiniMaxPreset(domesticPreset);
  const isSessionSyncForm = isQoderForm || isWorkBuddyForm || isMiniMaxForm;
  const qoderPatGuideUrl =
    domesticPreset === "qoder-cn"
      ? vendorEndpoints.qoder.integrationsCn
      : domesticPreset === "qoder"
        ? vendorEndpoints.qoder.integrations
        : null;
  const activeDomesticMeta = DOMESTIC_ACP_PRESETS[domesticPreset];
  const isCustomAcp = isDomestic && domesticPreset === "custom-acp";
  const defaultNames = resolveAcpEnvironment(domesticPreset, tokenizeCommandString(customCommand), {});
  const activeDirEnv = isCustomAcp ? customDirEnv.trim() || defaultNames.isolatedDirEnv : activeDomesticMeta.isolatedDirEnv;

  const canMultiHost = deployMode || hosts.length > 1;
  const targetHosts = deployMode ? otherHosts : hosts;
  const availableTargets = deployMode ? otherOnlineHosts : onlineHosts;
  const effectiveTargetIds = targetServerIds.filter((id) =>
    availableTargets.some((host) => host.serverId === id),
  );
  const allSelected = effectiveTargetIds.length === availableTargets.length;
  const isMultiTarget = effectiveTargetIds.length > 1;
  const pushesToOtherHosts = effectiveTargetIds.some((id) => id !== activeHostId);

  const supportsCrossHostSshProxyDeploy =
    pushesToOtherHosts &&
    ((isAntigravity &&
      (isEditingBuiltin ? antigravityMode !== "relay" : antigravityMode === "google-oauth")) ||
      (kind === "claude-official" && isEditingBuiltin));
  const supportsCrossHostAntigravityAuthSync =
    isEdit && pushesToOtherHosts && isAntigravity && antigravityMode === "google-oauth";

  const supportsCrossHostCodexSourceDeploy =
    pushesToOtherHosts &&
    kind === "codex-official" &&
    !useLocalProxySource &&
    (isEdit || effectiveTargetIds.includes(activeHostId));
  // A bystander going offline must not reset an explicit choice or a typed password.
  const routeHosts = useRef(onlineHosts);
  routeHosts.current = onlineHosts;
  // Pairing grants host access. A different selection requires fresh consent.
  useEffect(() => {
    const prompt =
      open && supportsCrossHostCodexSourceDeploy && pairingPrompt.current === targetServerIds;
    pairingPrompt.current = null;
    suggestedOrigin.current = "";
    setCodexPairing(prompt ? { link: "", password: "" } : undefined);
    const check = open && deployMode && supportsCrossHostCodexSourceDeploy && !prompt;
    setCheckingRoute(Boolean(check));
    setPluginIssues([]);
    if (!check) return;

    let cancelled = false;
    const onlineIds = routeHosts.current.map((host) => host.serverId);
    async function checkRoutes() {
      // Deployment rechecks the directories and reports any persistent failure.
      const [missing, issues] = await Promise.all([
        checkCodexPairing(activeHostId, targetServerIds, onlineIds).catch(() => false),
        checkCodexBridgePlugins(activeHostId, targetServerIds),
      ]);
      if (cancelled) return;
      const link = missing ? await suggestCodexSourceOrigin(activeHostId) : "";
      if (cancelled) return;
      setPluginIssues(issues);
      suggestedOrigin.current = link;
      if (missing) setCodexPairing({ link, password: "" });
      setCheckingRoute(false);
    }
    void checkRoutes();
    return () => {
      cancelled = true;
    };
  }, [
    open,
    deployMode,
    activeHostId,
    editing?.id,
    targetServerIds,
    supportsCrossHostCodexSourceDeploy,
    pluginCheck,
  ]);
  // Keep the SSH option and the ready members of a mixed selection usable.
  const blocked = (id: string) =>
    pluginIssues.some((issue) => issue.id === id && issue.problem !== "unknown");
  const cannotPair =
    Boolean(codexPairing) &&
    supportsCrossHostCodexSourceDeploy &&
    (blocked(activeHostId) ||
      effectiveTargetIds.filter((id) => id !== activeHostId).every(blocked));
  const supportsBuiltinRelayCrossHostToggle =
    pushesToOtherHosts &&
    isEditingBuiltin &&
    (kind === "codex-relay" || kind === "claude-relay");

  const previewDir = useMemo(() => {
    if (isolatedDir.trim()) return isolatedDir.trim();
    if (!hostHome) return t("editor.leaveBlankToCreateASeparateHidden");
    const sep = hostHome.includes("\\") ? "\\" : "/";
    if (isDomestic) {
      if (reuseDesktopDir) {
        return `${hostHome}${sep}${activeDomesticMeta.defaultDesktopDir}`;
      }
      const idForDir = providerId.trim() || activeDomesticMeta.idPrefix;
      return `${hostHome}${sep}${domesticAccountDirectory(idForDir)}`;
    }
    const idForDir =
      providerId.trim() ||
      (kind === "codex-official"
        ? suggestedNextCodexId
        : kind === "claude-official"
          ? suggestedNextClaudeId
          : isAntigravityOAuth
            ? (suggestedNextAntigravityId || "antigravity-official")
            : suggestedNextClaudeId);
    return `${hostHome}${sep}.${idForDir}`;
  }, [
    isolatedDir,
    providerId,
    kind,
    isDomestic,
    isAntigravityOAuth,
    reuseDesktopDir,
    activeDomesticMeta,
    hostHome,
    suggestedNextCodexId,
    suggestedNextClaudeId,
    suggestedNextAntigravityId,
  ]);

  function handleDeploymentFailure(err: unknown) {
    if (err instanceof CodexPairingRequired && supportsCrossHostCodexSourceDeploy) {
      setCodexPairing({ link: "", password: "" });
      return;
    }
    if (!(err instanceof DeploymentError)) return;

    // A partial deployment must never expand pairing to successful targets.
    // Keep typed values when the same selection needs a password correction.
    const unchanged = err.failedIds.length === targetServerIds.length &&
      err.failedIds.every((id, i) => id === targetServerIds[i]);
    if (unchanged && !err.needsCodexPairing) return;
    pairingPrompt.current = err.needsCodexPairing ? err.failedIds : null;
    setTargetServerIds(err.failedIds);
  }

  const handleSave = async () => {
    if (isSaving || checkingRoute || cannotPair) return;
    setError(null);
    if (effectiveTargetIds.length === 0 || effectiveTargetIds.length !== targetServerIds.length) {
      setError(t("editor.selectAtLeastOneOnlineTargetHost"));
      return;
    }
    const trimmedLabel = isEditingBuiltin && !isAntigravityRelay
      ? editing?.label || label.trim() || providerId
      : isBuiltinAntigravityForm
        ? t("editor.antigravityBuiltIn")
        : label.trim();
    if (!trimmedLabel) {
      setError(t("editor.enterADisplayName"));
      return;
    }
    const inferenceCtx: ThinkingInferenceContext | undefined = isAntigravityRelay
      ? "antigravity-relay"
      : isAntigravity
        ? "antigravity"
        : kind === "claude-relay"
          ? "claude-relay"
          : kind === "codex-relay"
            ? "codex-relay"
            : undefined;
    const normalizedModels = normalizeModelSelection(selectedModels, inferenceCtx);
    if (kind === "codex-relay" && normalizedModels.length === 0) {
      setError(t("editor.selectOrAddAtLeastOneModel"));
      return;
    }
    if (isAntigravityApiKey && (!isEdit || !editing?.hasApiKey) && !apiKey.trim()) {
      setError(t("editor.enterAGeminiApiKey"));
      return;
    }

    let normalizedCheckinPath: string | undefined;
    if (isRelay && !deployMode) {
      try {
        normalizedCheckinPath = normalizeRelayCheckinPath(relayCheckinPath) ?? "";
      } catch (err) {
        setError(err instanceof Error ? err.message : t("editor.relayCheckinInvalidPath"));
        return;
      }
    }

    let normalizedPlanExpiresAt: string | undefined;
    if (!deployMode) {
      const trimmedExpiry = planExpiresAtInput.trim();
      if (trimmedExpiry) {
        try {
          normalizedPlanExpiresAt = normalizePlanExpiresAt(trimmedExpiry) ?? undefined;
        } catch {
          setError(t("editor.planExpiresAtInvalid"));
          return;
        }
      } else if (isEdit && editing?.planExpiresAt && editing.planExpiresAtSource !== "auto") {
        normalizedPlanExpiresAt = "";
      }
    }

    let resolvedLocalProxySource: ProxySourceBinding | null = null;
    if (useLocalProxySource) {
      const pickedHost = hosts.find((h) => h.serverId === localProxySourceServerId);
      if (!localProxySourceServerId.trim()) {
        setError(t("editor.selectTheSshSourceHost"));
        return;
      }
      resolvedLocalProxySource = {
        serverId: localProxySourceServerId.trim(),
        hostLabel: pickedHost?.label ?? localProxySourceServerId.trim(),
        ...(localProxySourceFixedUrl.trim()
          ? { fixedProxyUrl: localProxySourceFixedUrl.trim() }
          : {}),
      };
    }

    const creatingRelayFromBuiltinAgy = isEditingBuiltin && editing?.id === "antigravity" && isAntigravityRelay;

    const payload: SaveAccountInput = {
      mode: creatingRelayFromBuiltinAgy ? "create" : isEdit ? "edit" : "create",
      id: creatingRelayFromBuiltinAgy
        ? providerId.trim() || undefined
        : isEditingBuiltin
          ? editing?.id
          : isBuiltinAntigravityForm
            ? "antigravity"
            : providerId.trim() || undefined,
      kind,
      isBuiltinEdit: isEditingBuiltin && !creatingRelayFromBuiltinAgy ? true : undefined,
      antigravityMode: isAntigravity ? antigravityMode : undefined,
      domesticPreset: isDomestic ? domesticPreset : undefined,
      customTokenEnv: isCustomAcp ? customTokenEnv.trim() : undefined,
      customDirEnv: isCustomAcp ? customDirEnv.trim() : undefined,
      codebuddyRegion:
        isDomestic && activeDomesticMeta.supportsRegionSelect ? codebuddyRegion : undefined,
      reuseDesktopDir: isDomestic ? reuseDesktopDir : undefined,
      customCommand: isDomestic && customCommand.trim() ? customCommand.trim() : undefined,
      label: trimmedLabel,
      planExpiresAt: normalizedPlanExpiresAt,
      isolatedDir: !isEditingBuiltin && isolatedDir.trim() ? isolatedDir.trim() : undefined,
      proxyUrl: useLocalProxySource ? "" : proxyUrl.trim(),
      noProxy: noProxy.trim() || undefined,
      baseUrl:
        isRelay ||
        (isDomestic &&
          (activeDomesticMeta.hostEnv ||
            (activeDomesticMeta.supportsRegionSelect && codebuddyRegion === "self_hosted")))
          ? baseUrl.trim()
          : undefined,
      apiKey: apiKey.trim() || undefined,
      relayCheckinToken:
        isRelay && !deployMode && !clearRelayCheckinToken && relayCheckinToken.trim()
          ? relayCheckinToken.trim()
          : undefined,
      clearRelayCheckinToken: isRelay && !deployMode && clearRelayCheckinToken ? true : undefined,
      relayCheckinUser: isRelay && !deployMode ? relayCheckinUser.trim() : undefined,
      relayCheckinPath: isRelay && !deployMode ? normalizedCheckinPath : undefined,
      claudeOauthToken:
        kind === "claude-official" && claudeOauthToken.trim()
          ? claudeOauthToken.trim()
          : undefined,
      proxySource: deployMode ? null : resolvedLocalProxySource,
      clearSourceBinding:
        !deployMode && (isEditingBuiltin || isAntigravityOAuth) && !useLocalProxySource
          ? true
          : undefined,
      codexCapacityFallback: supportsCrossHostCodexSourceDeploy ? codexCapacityFallback : undefined,
      overwriteTargetBuiltin: overwriteTargetBuiltin || undefined,
      disableWebSearch:
        kind === "claude-relay" || isAntigravityRelay ? disableWebSearch : undefined,
      models: isDomestic
        ? normalizedModels
        : normalizedModels.length > 0
          ? normalizedModels
          : undefined,
    };

    const nextLogin: LoginMethod | null =
      !isEdit &&
      supportsDirectLogin &&
      effectiveTargetIds.includes(activeHostId) &&
      postLogin !== "none" &&
      (kind === "codex-official" ||
        kind === "claude-official" ||
        isAntigravityOAuth ||
        (isDomestic && activeDomesticMeta.supportsCliLogin && !apiKey.trim()))
        ? postLogin
        : null;

    const deployProxyOrigin =
      editing?.proxySource && editing.proxySource.serverId
        ? editing.proxySource
        : { serverId: activeHostId, hostLabel: targetHostLabel };

    const deployProxySource: ProxySourceBinding | null =
      supportsCrossHostSshProxyDeploy && deployViaSourceSshProxy
        ? {
            serverId: deployProxyOrigin.serverId,
            hostLabel: deployProxyOrigin.hostLabel,
            ...(deployFixedTunnelUrl.trim()
              ? { fixedProxyUrl: deployFixedTunnelUrl.trim() }
              : {}),
          }
        : null;

    setLocalSubmitting(true);
    try {
      await onSubmit(payload, {
        postCreateLogin: nextLogin,
        targetServerIds: effectiveTargetIds,
        ...(supportsCrossHostCodexSourceDeploy && codexPairing ? { codexPairing } : {}),
        deployProxySource,
        syncAntigravityAuth: Boolean(
          supportsCrossHostAntigravityAuthSync && (deployMode || syncAntigravityAuth),
        ),
        deployModelKey: Boolean(
          isEdit &&
          isDomestic &&
          pushesToOtherHosts &&
          sourceCanShareModelKey &&
          (deployMode || shareModelKey) &&
          !apiKey.trim(),
        ),
      });
    } catch (err) {
      handleDeploymentFailure(err);
      // A route can disappear after the read-only check. The new button requires
      // another explicit press, while real pairing and partial failures stay visible.
      if (deployMode && supportsCrossHostCodexSourceDeploy && err instanceof CodexPairingRequired) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalSubmitting(false);
    }
  };

  const title = deployMode && editing
    ? t("editor.sendToOtherHosts", { label: editing.label })
    : isEdit
      ? isEditingBuiltin
        ? t("editor.manageBuiltInOn", { id: editing?.id, targetHostLabel })
        : t("editor.edit", { value: editing?.label ?? "" })
      : t("editor.addAnAccountOrRelayOn", { targetHostLabel });

  const primaryLabel =
    deployMode || (pushesToOtherHosts && isMultiTarget)
      ? t("editor.sendToSelectedHosts", { count: effectiveTargetIds.length })
      : pushesToOtherHosts
        ? t("editor.sendToTargetHost")
        : !isEdit && supportsDirectLogin && postLogin !== "none" && kind === "codex-official"
          ? postLogin === "device"
            ? t("editor.saveAndGetDeviceCode")
            : t("editor.saveAndOpenBrowserSignIn")
          : !isEdit && supportsDirectLogin && postLogin === "browser" && isAntigravityOAuth
            ? t("editor.saveAndStartGoogleSignIn")
            : isEdit
              ? t("editor.saveChanges")
              : t("editor.saveAndAdd");

  const targetSummaryNames = useMemo(
    () =>
      effectiveTargetIds
        .map((id) => hosts.find((h) => h.serverId === id)?.label ?? targetHostLabel)
        .join("、"),
    [effectiveTargetIds, hosts, targetHostLabel],
  );

  const activeRelayKind: "claude-relay" | "codex-relay" | "antigravity-relay" =
    isAntigravityRelay
      ? "antigravity-relay"
      : kind === "claude-relay"
        ? "claude-relay"
        : "codex-relay";

  const switchStyles = useMemo(() => ({
    copy: { flex: 1, gap: 2 },
    title: { color: theme.colors.foreground, fontSize: 12, fontWeight: "500" as const },
    hint: [modalStyles.fieldHint, { color: theme.colors.foregroundMuted }],
    warning: [modalStyles.fieldHint, { color: theme.colors.statusWarning }],
    track: { false: theme.colors.border, true: theme.colors.accent },
  }), [theme.colors]);

  function submitLabel() {
    if (!supportsCrossHostCodexSourceDeploy || !codexPairing) return primaryLabel;
    const count = effectiveTargetIds.filter((id) => id !== activeHostId).length;
    return t("editor.codexPairSubmit", { count });
  }

  const recheckCodexPlugins = useCallback(() => {
    if (isSaving || checkingRoute) return;
    setError(null);
    setPluginCheck((previous) => previous + 1);
  }, [isSaving, checkingRoute]);

  function renderCodexPluginIssues() {
    if (!pluginIssues.length) return null;
    return (
      <View style={modalStyles.field}>
        {pluginIssues.map(({ id, message }) => (
          <Text key={id} style={switchStyles.warning}>
            {hosts.find((entry) => entry.serverId === id)?.label || id} ·{" "}
            {translateDiagnostic(t, message)}
          </Text>
        ))}
        {pluginIssues.some((issue) => issue.problem === "missing") ? (
          <View style={modalStyles.field}>
            <Text style={switchStyles.hint}>{t("editor.codexPluginInstall")}</Text>
            <Text selectable style={switchStyles.title}>
              {CODEX_PLUGIN_SOURCE}
            </Text>
          </View>
        ) : null}
        <ActionButton
          label={t("editor.codexPluginRecheck")}
          variant="outline"
          size="md"
          theme={theme}
          disabled={isSaving || checkingRoute}
          onPress={recheckCodexPlugins}
        />
      </View>
    );
  }

  function renderPairingFields() {
    if (!codexPairing) return null;
    return (
      <View style={modalStyles.field}>
        <TextInput
          value={codexPairing.link}
          onChangeText={changePairingLink}
          accessibilityLabel={t("editor.codexPairLink")}
          placeholder={t("editor.codexPairLink")}
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry={!codexPairing.link || codexPairing.link !== suggestedOrigin.current}
          style={inputStyle}
          editable={!isSaving}
        />
        <TextInput
          value={codexPairing.password}
          onChangeText={changePairingPassword}
          accessibilityLabel={t("editor.codexPairPassword")}
          placeholder={t("editor.codexPairPassword")}
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          style={inputStyle}
          editable={!isSaving}
        />
      </View>
    );
  }

  function renderCodexSwitch(
    caption: string,
    hint: string,
    value: boolean,
    onChange: (value: boolean) => void,
    disabled = false,
  ) {
    return (
      <View style={modalStyles.switchRow}>
        <View style={switchStyles.copy}>
          <Text style={switchStyles.title}>{caption}</Text>
          <Text style={switchStyles.hint}>{hint}</Text>
        </View>
        <Switch
          accessibilityLabel={caption}
          value={value}
          trackColor={switchStyles.track}
          thumbColor="#ffffff"
          onValueChange={onChange}
          disabled={isSaving || disabled}
        />
      </View>
    );
  }

  return (
    <Modal
      title={title}
      open={open}
      onOpenChange={(next) => (!next && !isSaving ? onClose() : undefined)}
    >
      <Modal.Content {...accountModalLayout} style={{ backgroundColor: theme.colors.surface1 }}>
        <View style={modalStyles.form}>
          <View
            pointerEvents={isSaving ? "none" : "auto"}
            style={[modalStyles.form, isSaving ? { opacity: 0.55 } : null]}
          >
          <View
            style={[
              modalStyles.errorBox,
              {
                borderColor: theme.colors.accent,
                backgroundColor: theme.colors.surface0,
                gap: 4,
              },
            ]}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon name="Server" size={13} color={theme.colors.accent} />
              <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                {t("editor.targetHosts", { targetSummaryNames })}
              </Text>
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}>
              {deployMode || pushesToOtherHosts
                ? isDomestic && !apiKey.trim() && (!sourceCanShareModelKey || (!deployMode && !shareModelKey))
                  ? t("editor.settingsAndIsolatedCredentialDirectoriesAreCreated")
                  : t("editor.sendToOtherHostsUsesCurrentHostLogin", { targetHostLabel })
                : isEditingBuiltin
                  ? t("editor.builtInCodexAndClaudeStoreRelay")
                  : t("editor.settingsAndIsolatedCredentialDirectoriesAreCreated")}
            </Text>
          </View>

          {isEditingBuiltin && editing?.codexSource ? (
            <View
              style={[
                modalStyles.errorBox,
                {
                  borderColor: theme.colors.statusWarning,
                  backgroundColor: theme.colors.surface0,
                  gap: 4,
                },
              ]}
            >
              <Text style={{ color: theme.colors.statusWarning, fontSize: 12, fontWeight: "600" }}>
                {t("editor.builtInCodexIsUsingTheSource", { hostLabel: editing.codexSource.hostLabel })}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}>
                {t("editor.savingInOfficialOrRelayModeUnlinks")}
              </Text>
            </View>
          ) : null}

          {isEditingBuiltin && editing?.id === "codex" && !deployMode ? (
            <View style={modalStyles.field}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("editor.builtInCodexMode")}
              </Text>
              <View style={modalStyles.radioRow}>
                {(
                  [
                    { value: "official", icon: "Sparkles", label: t("editor.officialSignInChatgpt") },
                    { value: "relay", icon: "Waypoints", label: t("editor.relayApiKey") },
                    ...(otherHosts.length > 0
                      ? [{ value: "ssh-proxy" as const, icon: "Shield", label: t("editor.routeThroughSsh") }]
                      : []),
                  ] as const
                ).map((opt) => {
                  const active =
                    (opt.value === "relay" && kind === "codex-relay") ||
                    (opt.value === "ssh-proxy" && kind === "codex-official" && useLocalProxySource) ||
                    (opt.value === "official" && kind === "codex-official" && !useLocalProxySource);
                  return (
                    <Pressable
                      key={opt.value}
                      accessibilityRole="button"
                      disabled={isSaving}
                      onPress={() => handleSelectBuiltinCodexMode(opt.value)}
                      style={[
                        modalStyles.radioPill,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Icon
                        name={opt.icon}
                        size={13}
                        color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text
                        style={[
                          modalStyles.radioLabel,
                          { color: active ? theme.colors.foreground : theme.colors.foregroundMuted },
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                {kind === "codex-relay"
                  ? t("editor.savesTheRelayUrlAndKeyIn")
                  : useLocalProxySource
                    ? t("editor.routesProviderTrafficThroughTheSelectedSource")
                    : t("editor.clearsTheRelayUrlFromCodexConfig")}
              </Text>
            </View>
          ) : null}

          {isEditingBuiltin && editing?.id === "claude" && !deployMode ? (
            <View style={modalStyles.field}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("editor.builtInClaudeMode")}
              </Text>
              <View style={modalStyles.radioRow}>
                {(
                  [
                    { value: "official", icon: "Bot", label: t("editor.officialSignInOrSubscriptionToken") },
                    { value: "relay", icon: "Waypoints", label: t("editor.relayAnthropic") },
                    ...(otherHosts.length > 0
                      ? [{ value: "ssh-proxy" as const, icon: "Shield", label: t("editor.routeThroughSsh") }]
                      : []),
                  ] as const
                ).map((opt) => {
                  const active =
                    (opt.value === "relay" && kind === "claude-relay") ||
                    (opt.value === "ssh-proxy" && kind === "claude-official" && useLocalProxySource) ||
                    (opt.value === "official" && kind === "claude-official" && !useLocalProxySource);
                  return (
                    <Pressable
                      key={opt.value}
                      accessibilityRole="button"
                      disabled={isSaving}
                      onPress={() => handleSelectBuiltinClaudeMode(opt.value)}
                      style={[
                        modalStyles.radioPill,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Icon
                        name={opt.icon}
                        size={13}
                        color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text
                        style={[
                          modalStyles.radioLabel,
                          { color: active ? theme.colors.foreground : theme.colors.foregroundMuted },
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                {kind === "claude-relay"
                  ? t("editor.writesRelaySettingsToClaudeSettingsJson")
                  : useLocalProxySource
                    ? t("editor.startsAnSshSocks5TunnelForClaude")
                    : t("editor.clearsRelayVariablesAndRestoresAnthropicOauth")}
              </Text>
            </View>
          ) : null}

          {isEditingBuiltin && editing?.id === "antigravity" && !deployMode ? (
            <View style={modalStyles.field}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("editor.builtInAntigravityMode")}
              </Text>
              <View style={modalStyles.radioRow}>
                {(
                  [
                    { value: "google-oauth", icon: "Orbit", label: t("editor.officialGoogleCli") },
                    { value: "api-key", icon: "KeyRound", label: "Gemini API Key" },
                    ...(otherHosts.length > 0
                      ? [{ value: "ssh-proxy" as const, icon: "Shield", label: t("editor.routeThroughSsh") }]
                      : []),
                    { value: "relay", icon: "Waypoints", label: t("editor.addAnAccountPoolRelaySub2api") },
                  ] as const
                ).map((opt) => {
                  const active =
                    (opt.value === "ssh-proxy" &&
                      antigravityMode === "google-oauth" &&
                      useLocalProxySource) ||
                    (opt.value === "google-oauth" &&
                      antigravityMode === "google-oauth" &&
                      !useLocalProxySource) ||
                    (opt.value === "api-key" && antigravityMode === "api-key") ||
                    (opt.value === "relay" && antigravityMode === "relay");
                  return (
                    <Pressable
                      key={opt.value}
                      accessibilityRole="button"
                      disabled={isSaving}
                      onPress={() => {
                        if (isSaving) return;
                        if (opt.value === "ssh-proxy") {
                          handleSelectAntigravityMode("google-oauth");
                          setUseLocalProxySource(true);
                          if (!localProxySourceServerId && otherHosts[0]) {
                            setLocalProxySourceServerId(otherHosts[0].serverId);
                          }
                        } else {
                          setUseLocalProxySource(false);
                          handleSelectAntigravityMode(opt.value);
                        }
                      }}
                      style={[
                        modalStyles.radioPill,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Icon
                        name={opt.icon}
                        size={13}
                        color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text
                        style={[
                          modalStyles.radioLabel,
                          { color: active ? theme.colors.foreground : theme.colors.foregroundMuted },
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                {antigravityMode === "relay"
                  ? t("editor.savingCreatesASeparateAntigravityPoolProvider")
                  : useLocalProxySource
                    ? t("editor.usesAnSshSocks5TunnelThroughThe")
                    : antigravityMode === "api-key"
                      ? t("editor.setsGeminiApiKeyForBuiltIn")
                      : t("editor.signInWithGoogleOauthYouCan")}
              </Text>
            </View>
          ) : null}

          {!isEdit ? (
            <View style={modalStyles.field}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("editor.accountType")}
              </Text>
              <View style={modalStyles.typeGrid}>
                {CREATE_KINDS.map((item) => {
                  const selected = kind === item.kind;
                  return (
                    <Pressable
                      key={item.kind}
                      accessibilityRole="button"
                      disabled={isSaving}
                      onPress={() => handleSelectKind(item.kind)}
                      style={[
                        modalStyles.typeTile,
                        {
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <View style={modalStyles.typeHeader}>
                        <Icon
                          name={item.icon}
                          size={15}
                          color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
                        />
                        <Text style={[modalStyles.typeTitle, { color: theme.colors.foreground }]}>
                          {t(`editor.${item.title}`)}
                        </Text>
                      </View>
                      <Text style={[modalStyles.typeDesc, { color: theme.colors.foregroundMuted }]}>
                        {t(`editor.${item.desc}`)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {isAntigravity && !isEdit ? (
            <View style={modalStyles.field}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("editor.antigravityConnectionMethod")}
              </Text>
              <View style={modalStyles.radioRow}>
                {(
                  [
                    {
                      value: "google-oauth",
                      icon: "Orbit",
                      label: t("editor.officialGoogleCliSignIn"),
                    },
                    {
                      value: "api-key",
                      icon: "KeyRound",
                      label: t("editor.isolatedAccountWithGeminiApiKey"),
                    },
                    {
                      value: "relay",
                      icon: "Waypoints",
                      label: t("editor.antigravityAccountPoolProxy2"),
                    },
                  ] as const
                ).map((opt) => {
                  const active = antigravityMode === opt.value;
                  return (
                    <Pressable
                      key={opt.value}
                      accessibilityRole="button"
                      disabled={isSaving}
                      onPress={() => handleSelectAntigravityMode(opt.value)}
                      style={[
                        modalStyles.radioPill,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Icon
                        name={opt.icon}
                        size={13}
                        color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text
                        style={[
                          modalStyles.radioLabel,
                          { color: active ? theme.colors.foreground : theme.colors.foregroundMuted },
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                {antigravityMode === "google-oauth"
                  ? t("editor.usesTheInstalledAgyCliAndStores")
                  : antigravityMode === "api-key"
                    ? t("editor.runsAgyAcpWithASeparateGemini")
                    : t("editor.connectToAReverseProxyForGoogle")}
              </Text>
            </View>
          ) : null}

          {useLocalProxySource && !deployMode ? (
            <View
              style={[
                modalStyles.advancedBox,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.accent },
              ]}
            >
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("editor.selectAnSshSocks5SourceHost")}
              </Text>
              <View style={modalStyles.radioRow}>
                {otherHosts.map((h) => {
                  const active = localProxySourceServerId === h.serverId;
                  return (
                    <Pressable
                      key={`src-${h.serverId}`}
                      accessibilityRole="button"
                      disabled={isSaving}
                      onPress={() => setLocalProxySourceServerId(h.serverId)}
                      style={[
                        modalStyles.radioPill,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Icon
                        name="Server"
                        size={12}
                        color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text
                        style={[
                          modalStyles.radioLabel,
                          { color: active ? theme.colors.foreground : theme.colors.foregroundMuted },
                        ]}
                      >
                        {h.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <View style={modalStyles.field}>
                <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                  {t("editor.existingLocalTunnelToUseFirstOptional")}
                </Text>
                <TextInput
                  value={localProxySourceFixedUrl}
                  onChangeText={setLocalProxySourceFixedUrl}
                  placeholder={t("editor.exampleSocks512700117891")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={inputStyle}
                  editable={!isSaving}
                />
                <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                  {t("editor.setTheSshHostAliasForThis")}
                </Text>
              </View>
            </View>
          ) : null}

          {isDomestic && !isEdit ? (
            <View style={modalStyles.field}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("editor.chooseARegionalOrAcpAgent")}
              </Text>
              <View style={modalStyles.radioRow}>
                {DOMESTIC_PRESET_ORDER.map((presetKey) => {
                  const meta = DOMESTIC_ACP_PRESETS[presetKey];
                  const active = domesticPreset === presetKey;
                  return (
                    <Pressable
                      key={presetKey}
                      accessibilityRole="button"
                      disabled={isSaving}
                      onPress={() => handleSelectDomesticPreset(presetKey)}
                      style={[
                        modalStyles.radioPill,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: active ? "600" : "400",
                          color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        }}
                      >
                        {translateDiagnostic(t, meta.title)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                {translateDiagnostic(t, activeDomesticMeta.guide)}
              </Text>
            </View>
          ) : null}

          {!isBuiltinAntigravityForm && !(isEditingBuiltin && !isAntigravityRelay) ? (
            <View style={modalStyles.field}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("editor.displayName")}
              </Text>
              <TextInput
                value={label}
                onChangeText={setLabel}
                placeholder={t("editor.exampleTrae2OrAntigravityIsolatedKey")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={inputStyle}
                editable={!isSaving}
              />
            </View>
          ) : null}

          {isAntigravityApiKey && !deployMode ? (
            <View style={modalStyles.field}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                Gemini API Key (GEMINI_API_KEY)
              </Text>
              <TextInput
                value={apiKey}
                onChangeText={setApiKey}
                placeholder={
                  isEdit && editing?.maskedApiKey
                    ? t("editor.leaveBlankToKeepTheCurrentKey", { maskedApiKey: editing.maskedApiKey })
                    : "AIzaSy..."
                }
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                style={inputStyle}
                editable={!isSaving}
              />
            </View>
          ) : null}

          {kind === "claude-official" && !deployMode ? (
            <View style={modalStyles.field}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("editor.claudeSubscriptionTokenClaudeCodeOauthToken")}
              </Text>
              <TextInput
                value={claudeOauthToken}
                onChangeText={setClaudeOauthToken}
                placeholder={
                  editing?.oauthTokenConfigured
                    ? t("editor.tokenConfiguredLeaveBlankToKeepIt")
                    : t("editor.leaveBlankForBrowserOauthSignIn")
                }
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                style={inputStyle}
                editable={!isSaving}
              />
            </View>
          ) : null}

          {isDomestic && !deployMode ? (
            <>
              {isCustomAcp ? (
                <>
                  <View style={modalStyles.field}>
                    <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>{t("editor.apiKeyEnvironmentVariableName")}</Text>
                    <TextInput value={customTokenEnv} onChangeText={setCustomTokenEnv}
                      placeholder={defaultNames.tokenEnv ?? t("editor.exampleExampleApiKey")}
                      placeholderTextColor={theme.colors.foregroundMuted} autoCapitalize="none"
                      autoCorrect={false} style={inputStyle} editable={!isSaving} />
                  </View>
                  <View style={modalStyles.field}>
                    <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>{t("editor.accountDirectoryEnvironmentVariableNameOptional")}</Text>
                    <TextInput value={customDirEnv} onChangeText={setCustomDirEnv}
                      placeholder={defaultNames.isolatedDirEnv ?? t("editor.exampleExampleHome")}
                      placeholderTextColor={theme.colors.foregroundMuted} autoCapitalize="none"
                      autoCorrect={false} style={inputStyle} editable={!isSaving} />
                  </View>
                </>
              ) : null}
              {(!isEdit || isCustomAcp) && activeDirEnv && activeDomesticMeta.supportsReuseDesktopDir ? (
                <View style={modalStyles.switchRow}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                      {t("editor.createASeparateDirectoryForThisAccount")}
                    </Text>
                    <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                      {reuseDesktopDir
                        ? isCustomAcp ? t("editor.useTheCliSDefaultAccountDirectory") : t("editor.reusesTheDesktopAccountSignedInUnder", { defaultDesktopDir: activeDomesticMeta.defaultDesktopDir })
                        : t("editor.createsASeparateDirectoryOnTheTarget", { previewDir })}
                    </Text>
                  </View>
                  <Switch
                    value={!reuseDesktopDir}
                    trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                    thumbColor="#ffffff"
                    onValueChange={(isolated) => setReuseDesktopDir(!isolated)}
                    disabled={isSaving}
                  />
                </View>
              ) : null}

              {activeDomesticMeta.tokenEnv ? (
                <View style={modalStyles.field}>
                  <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                    {isCustomAcp ? `API Key (${customTokenEnv.trim() || defaultNames.tokenEnv})` : translateDiagnostic(t, activeDomesticMeta.tokenLabel)}
                  </Text>
                  <TextInput
                    value={apiKey}
                    onChangeText={setApiKey}
                    placeholder={
                      isEdit && editing?.maskedApiKey
                        ? t("editor.leaveBlankToKeepTheCurrentCredential", { maskedApiKey: editing.maskedApiKey })
                        : translateDiagnostic(t, activeDomesticMeta.tokenPlaceholder)
                    }
                    placeholderTextColor={theme.colors.foregroundMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    secureTextEntry
                    style={inputStyle}
                    editable={!isSaving}
                  />
                </View>
              ) : null}

              {activeDomesticMeta.supportsRegionSelect ? (
                <View style={modalStyles.field}>
                  <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                    {t("editor.serviceRegionSelectChinaForTheCn")}
                  </Text>
                  <View style={modalStyles.radioRow}>
                    {(
                      [
                        { value: "internal", label: t("editor.chinaInternal") },
                        { value: "ioa", label: t("editor.tencentIoa") },
                        { value: "overseas", label: t("editor.international") },
                        { value: "self_hosted", label: t("editor.selfHostedEnterprise") },
                      ] as const
                    ).map((opt) => {
                      const active = codebuddyRegion === opt.value;
                      return (
                        <Pressable
                          key={opt.value}
                          accessibilityRole="button"
                          disabled={isSaving}
                          onPress={() => setCodebuddyRegion(opt.value)}
                          style={[
                            modalStyles.radioPill,
                            {
                              backgroundColor: active
                                ? theme.colors.surface2
                                : theme.colors.surface0,
                              borderColor: active ? theme.colors.accent : theme.colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                          modalStyles.radioLabel,
                          { color: active ? theme.colors.foreground : theme.colors.foregroundMuted },
                        ]}
                          >
                            {opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              {(activeDomesticMeta.hostEnv && !activeDomesticMeta.supportsRegionSelect) ||
              (activeDomesticMeta.supportsRegionSelect && codebuddyRegion === "self_hosted") ? (
                <View style={modalStyles.field}>
                  <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                    {translateDiagnostic(t, activeDomesticMeta.hostLabel)}
                  </Text>
                  <TextInput
                    value={baseUrl}
                    onChangeText={setBaseUrl}
                    placeholder={translateDiagnostic(t, activeDomesticMeta.hostPlaceholder)}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={inputStyle}
                    editable={!isSaving}
                  />
                </View>
              ) : null}

              {domesticPreset === "custom-acp" ? (
                <View style={modalStyles.field}>
                  <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                    {t("editor.acpLaunchCommandSpaceSeparatedArguments")}
                  </Text>
                  <TextInput
                    value={customCommand}
                    onChangeText={setCustomCommand}
                    placeholder={t("editor.exampleMyAgentAcp")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={inputStyle}
                    editable={!isSaving}
                  />
                </View>
              ) : null}

              <View style={modalStyles.field}>
                <View style={modalStyles.wrappingHeader}>
                  <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                    {t("editor.customModelListOptionalLeaveBlankFor")}
                  </Text>
                  {selectedModels.length > 0 ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={isSaving}
                      onPress={() => setSelectedModels([])}
                      style={[
                        modalStyles.quickChip,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                        {t("editor.clearAndRestoreAutomaticDiscovery")}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
                <View
                  style={[
                    modalStyles.modelBox,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  {selectedModels.length > 0 ? (
                    <View style={modalStyles.field}>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                        {t("editor.pinnedModelsSelectAModelToMake", { count: selectedModels.length })}
                      </Text>
                      <View style={modalStyles.modelOptionGrid}>
                        {selectedModels.map((model, idx) => (
                          <View
                            key={`acp-sel-${model.id}`}
                            style={[
                              modalStyles.modelOptionPill,
                              {
                                backgroundColor: theme.colors.surface2,
                                borderColor:
                                  idx === 0 ? theme.colors.accent : theme.colors.border,
                              },
                            ]}
                          >
                            <Pressable
                              accessibilityRole="button"
                              disabled={isSaving}
                              onPress={() => makeModelDefault(model.id)}
                              style={modalStyles.modelChoice}
                            >
                              <Text
                                numberOfLines={1}
                                style={{
                                  flexShrink: 1,
                                  fontSize: 12,
                                  fontWeight: idx === 0 ? "600" : "400",
                                  color: theme.colors.foreground,
                                }}
                              >
                                {idx === 0 ? "★ " : ""}
                                {model.label !== model.id ? `${model.id} (${model.label})` : model.id}
                              </Text>
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              disabled={isSaving}
                              hitSlop={6}
                              onPress={() => toggleModelSelection(model)}
                            >
                              <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                            </Pressable>
                          </View>
                        ))}
                      </View>
                    </View>
                  ) : (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}>
                      {isEdit && !editing?.hasConfiguredModels && (editing?.models.length ?? 0) > 0
                        ? t("editor.discoveredModelsLeaveTheFieldBelowBlank", { length: editing?.models.length })
                        : t("editor.leaveBlankToDiscoverModelsAutomaticallyOn")}
                    </Text>
                  )}
                  <View style={modalStyles.inlineAddRow}>
                    <TextInput
                      value={customModelId}
                      onChangeText={setCustomModelId}
                      placeholder={t("editor.enterAModelIdOrAnId")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      autoCapitalize="none"
                      autoCorrect={false}
                      editable={!isSaving}
                      style={[...inputStyle, modalStyles.inlineInput]}
                    />
                    <ActionButton
                      label={t("editor.add")}
                      icon="Plus"
                      variant="outline"
                      size="sm"
                      disabled={isSaving || !customModelId.trim()}
                      theme={theme}
                      onPress={handleAddCustomModel}
                    />
                  </View>
                </View>
              </View>
            </>
          ) : null}

          {isRelay ? (
            <>
              <View style={modalStyles.field}>
                <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                  {isAntigravityRelay ? t("editor.antigravityAccountPoolOrReverseProxyBase") : t("editor.relayBaseUrl")}
                </Text>
                <TextInput
                  value={baseUrl}
                  onChangeText={setBaseUrl}
                  placeholder={
                    isAntigravityRelay
                      ? t("editor.exampleHttp1270018045")
                      : "https://your-relay.example.com"
                  }
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={inputStyle}
                  editable={!isSaving}
                />
                {kind === "codex-relay" ? (
                  <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                    {t("editor.useAnOpenaiResponsesApiCompatibleRelay")}
                  </Text>
                ) : null}
              </View>

              <View style={modalStyles.field}>
                <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                  API Key / Token
                </Text>
                <TextInput
                  value={apiKey}
                  onChangeText={setApiKey}
                  placeholder={
                    isEdit && editing?.maskedApiKey
                      ? pushesToOtherHosts
                        ? t("editor.enterTheFullKeyToSendTo", { maskedApiKey: editing.maskedApiKey })
                        : t("editor.leaveBlankToKeepTheCurrentKey2", { maskedApiKey: editing.maskedApiKey })
                      : "sk-..."
                  }
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  secureTextEntry
                  style={inputStyle}
                  editable={!isSaving}
                />
                {isEdit && pushesToOtherHosts && !apiKey.trim() ? (
                  <Text style={[modalStyles.fieldHint, { color: theme.colors.statusWarning }]}>
                    {t("editor.ifTheTargetHostHasNoExisting")}
                  </Text>
                ) : null}
              </View>

              <View style={modalStyles.field}>
                <View style={modalStyles.wrappingHeader}>
                  <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                    {t("editor.availableModelsSelectedFirstIsTheDefault", { count: selectedModels.length })}
                  </Text>
                  <ActionButton
                    label={discoveredModels.length > 0 ? t("editor.discoverAgain") : t("editor.discoverAvailableModels")}
                    icon="Sparkles"
                    variant="secondary"
                    size="sm"
                    loading={discoveringModels}
                    disabled={isSaving || !baseUrl.trim()}
                    theme={theme}
                    onPress={() => {
                      void runDiscoverModels({
                        relayKind: activeRelayKind,
                        url: baseUrl,
                        key: apiKey,
                        existingId: isEdit ? editing?.id : undefined,
                        proxy: proxyUrl,
                      });
                    }}
                  />
                </View>

                <View
                  style={[
                    modalStyles.modelBox,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  {discoverNote ? (
                    <Text style={{ color: theme.colors.statusSuccess, fontSize: 11 }}>
                      ✓ {translateDiagnostic(t, discoverNote)}
                    </Text>
                  ) : null}
                  {discoverError ? (
                    <Text
                      style={{ color: theme.colors.statusWarning, fontSize: 11, lineHeight: 16 }}
                    >
                      {translateDiagnostic(t, discoverError)}
                    </Text>
                  ) : null}

                  {selectedModels.length > 0 ? (
                    <View style={modalStyles.field}>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                        {t("editor.selectedModelsSelectAModelToMake")}
                      </Text>
                      <View style={modalStyles.modelOptionGrid}>
                        {selectedModels.map((model, idx) => {
                          const thinkingSummary = summarizeThinkingOptions(
                            model.thinkingOptions ??
                              inferModelThinkingOptions(model.id, activeRelayKind),
                          );
                          return (
                            <View
                              key={`sel-${model.id}`}
                              style={[
                                modalStyles.modelOptionPill,
                                {
                                  backgroundColor: theme.colors.surface2,
                                  borderColor:
                                    idx === 0 ? theme.colors.accent : theme.colors.border,
                                },
                              ]}
                            >
                              <Pressable
                                accessibilityRole="button"
                                disabled={isSaving}
                                onPress={() => makeModelDefault(model.id)}
                                style={modalStyles.modelChoice}
                              >
                                <Text
                                  numberOfLines={1}
                                  style={{
                                    flexShrink: 1,
                                    fontSize: 12,
                                    fontWeight: idx === 0 ? "600" : "400",
                                    color: theme.colors.foreground,
                                  }}
                                >
                                  {idx === 0 ? "★ " : ""}
                                  {model.id}
                                </Text>
                                {thinkingSummary ? (
                                  <Text
                                    numberOfLines={1}
                                    style={{
                                      flexShrink: 1,
                                      fontSize: 10,
                                      color: theme.colors.foregroundMuted,
                                    }}
                                  >
                                    · {thinkingSummary}
                                  </Text>
                                ) : null}
                              </Pressable>
                              <Pressable
                                accessibilityRole="button"
                                disabled={isSaving}
                                hitSlop={6}
                                onPress={() => toggleModelSelection(model)}
                              >
                                <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                              </Pressable>
                            </View>
                          );
                        })}
                      </View>
                    </View>
                  ) : (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                      {t("editor.noModelsSelectedDiscoverAvailableModelsOr")}
                    </Text>
                  )}

                  {discoveredModels.length > 0 ? (
                    (() => {
                      const recommendedCount = discoveredModels.filter((m) =>
                        isRecommendedRelayModel(m.id, activeRelayKind),
                      ).length;
                      const query = modelSearch.trim().toLowerCase();
                      const filtered = discoveredModels.filter((m) => {
                        if (onlyRecommended && recommendedCount > 0 && !query) {
                          if (!isRecommendedRelayModel(m.id, activeRelayKind)) return false;
                        }
                        if (!query) return true;
                        return (
                          m.id.toLowerCase().includes(query) ||
                          m.label.toLowerCase().includes(query)
                        );
                      });
                      const selectedSet = new Set(selectedModels.map((m) => m.id));
                      return (
                        <View style={modalStyles.field}>
                          {discoveredModels.length > 6 ? (
                            <TextInput
                              value={modelSearch}
                              onChangeText={setModelSearch}
                              placeholder={t("editor.searchDiscoveredModels", { count: discoveredModels.length })}
                              placeholderTextColor={theme.colors.foregroundMuted}
                              autoCapitalize="none"
                              autoCorrect={false}
                              editable={!isSaving}
                              style={inputStyle}
                            />
                          ) : null}
                          <View style={modalStyles.quickChips}>
                            {recommendedCount > 0 && recommendedCount < discoveredModels.length ? (
                              <>
                                <Pressable
                                  accessibilityRole="button"
                                  disabled={isSaving}
                                  onPress={() => setOnlyRecommended(true)}
                                  style={[
                                    modalStyles.quickChip,
                                    {
                                      backgroundColor: onlyRecommended
                                        ? theme.colors.surface2
                                        : theme.colors.surface0,
                                      borderColor: onlyRecommended
                                        ? theme.colors.accent
                                        : theme.colors.border,
                                    },
                                  ]}
                                >
                                  <Text
                                    style={{
                                      fontSize: 11,
                                      color: onlyRecommended
                                        ? theme.colors.foreground
                                        : theme.colors.foregroundMuted,
                                    }}
                                  >
                                    {t("editor.recommendedOnly", { recommendedCount })}
                                  </Text>
                                </Pressable>
                                <Pressable
                                  accessibilityRole="button"
                                  disabled={isSaving}
                                  onPress={() => setOnlyRecommended(false)}
                                  style={[
                                    modalStyles.quickChip,
                                    {
                                      backgroundColor: !onlyRecommended
                                        ? theme.colors.surface2
                                        : theme.colors.surface0,
                                      borderColor: !onlyRecommended
                                        ? theme.colors.accent
                                        : theme.colors.border,
                                    },
                                  ]}
                                >
                                  <Text
                                    style={{
                                      fontSize: 11,
                                      color: !onlyRecommended
                                        ? theme.colors.foreground
                                        : theme.colors.foregroundMuted,
                                    }}
                                  >
                                    {t("editor.allModels", { count: discoveredModels.length })}
                                  </Text>
                                </Pressable>
                              </>
                            ) : null}
                            <Pressable
                              accessibilityRole="button"
                              disabled={isSaving}
                              onPress={() =>
                                setSelectedModels((prev) =>
                                  normalizeModelSelection([...prev, ...filtered]),
                                )
                              }
                              style={[
                                modalStyles.quickChip,
                                {
                                  backgroundColor: theme.colors.surface0,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                                {t("editor.selectAllShown", { count: filtered.length })}
                              </Text>
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              disabled={isSaving}
                              onPress={() => setSelectedModels([])}
                              style={[
                                modalStyles.quickChip,
                                {
                                  backgroundColor: theme.colors.surface0,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                                {t("editor.clear")}
                              </Text>
                            </Pressable>
                          </View>

                          <ScrollView style={modalStyles.modelListScroll}>
                            <View style={modalStyles.modelOptionGrid}>
                              {filtered.map((model) => {
                                const checked = selectedSet.has(model.id);
                                const thinkingSummary = summarizeThinkingOptions(
                                  model.thinkingOptions ??
                                    inferModelThinkingOptions(model.id, activeRelayKind),
                                );
                                return (
                                  <Pressable
                                    key={`opt-${model.id}`}
                                    accessibilityRole="button"
                                    disabled={isSaving}
                                    onPress={() => toggleModelSelection(model)}
                                    style={[
                                      modalStyles.modelOptionPill,
                                      {
                                        backgroundColor: checked
                                          ? theme.colors.surface2
                                          : theme.colors.surface1,
                                        borderColor: checked
                                          ? theme.colors.accent
                                          : theme.colors.border,
                                      },
                                    ]}
                                  >
                                    <Icon
                                      name={checked ? "CheckCircle2" : "Circle"}
                                      size={12}
                                      color={
                                        checked ? theme.colors.accent : theme.colors.foregroundMuted
                                      }
                                    />
                                    <Text
                                      numberOfLines={1}
                                      style={{
                                        flexShrink: 1,
                                        fontSize: 12,
                                        color: checked
                                          ? theme.colors.foreground
                                          : theme.colors.foregroundMuted,
                                      }}
                                    >
                                      {model.id}
                                    </Text>
                                    {thinkingSummary ? (
                                      <Text
                                        numberOfLines={1}
                                        style={{
                                          flexShrink: 1,
                                          fontSize: 10,
                                          color: theme.colors.foregroundMuted,
                                        }}
                                      >
                                        · {thinkingSummary}
                                      </Text>
                                    ) : null}
                                  </Pressable>
                                );
                              })}
                            </View>
                          </ScrollView>
                        </View>
                      );
                    })()
                  ) : null}

                  <View style={modalStyles.inlineAddRow}>
                    <TextInput
                      value={customModelId}
                      onChangeText={setCustomModelId}
                      placeholder={t("editor.enterAModelIdSuchAsGpt")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      autoCapitalize="none"
                      autoCorrect={false}
                      editable={!isSaving}
                      style={[...inputStyle, modalStyles.inlineInput]}
                    />
                    <ActionButton
                      label={t("editor.add")}
                      icon="Plus"
                      variant="outline"
                      size="sm"
                      disabled={isSaving || !customModelId.trim()}
                      theme={theme}
                      onPress={handleAddCustomModel}
                    />
                  </View>
                </View>
              </View>

              {kind === "claude-relay" || isAntigravityRelay ? (
                <View style={modalStyles.switchRow}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                      {t("editor.disableAnthropicServerSideWebsearch")}
                    </Text>
                    <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                      {t("editor.enableThisSettingIfTheRelayOr")}
                    </Text>
                  </View>
                  <Switch
                    value={disableWebSearch}
                    trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                    thumbColor="#ffffff"
                    onValueChange={setDisableWebSearch}
                    disabled={isSaving}
                  />
                </View>
              ) : null}

              {!deployMode ? (
                <View style={modalStyles.field}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={isSaving}
                    onPress={() => setShowRelayCheckin((prev) => !prev)}
                    style={modalStyles.advancedToggle}
                  >
                    <Icon
                      name={showRelayCheckin ? "ChevronDown" : "ChevronRight"}
                      size={15}
                      color={theme.colors.foregroundMuted}
                    />
                    <Icon name="CalendarCheck" size={14} color={theme.colors.accent} />
                    <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                      {t("editor.relayCheckinTitle")}
                    </Text>
                    {isEdit && editing?.hasRelayCheckinConfig && !clearRelayCheckinToken ? (
                      <Text style={{ fontSize: 11, color: theme.colors.statusSuccess }}>
                        · {t("editor.relayCheckinConfiguredBadge")}
                      </Text>
                    ) : null}
                  </Pressable>
                  {showRelayCheckin ? (
                    <View
                      style={[
                        modalStyles.advancedBox,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                        {t("editor.relayCheckinHint")}
                      </Text>

                      <View style={modalStyles.field}>
                        <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                          {t("editor.relayCheckinTokenLabel")}
                        </Text>
                        <TextInput
                          value={relayCheckinToken}
                          onChangeText={(next) => {
                            setRelayCheckinToken(next);
                            if (next.trim()) setClearRelayCheckinToken(false);
                          }}
                          placeholder={
                            isEdit && editing?.maskedRelayCheckinToken && !clearRelayCheckinToken
                              ? t("editor.relayCheckinTokenKeepPlaceholder", {
                                  maskedToken: editing.maskedRelayCheckinToken,
                                })
                              : t("editor.relayCheckinTokenPlaceholder")
                          }
                          placeholderTextColor={theme.colors.foregroundMuted}
                          autoCapitalize="none"
                          autoCorrect={false}
                          secureTextEntry
                          style={inputStyle}
                          editable={!isSaving}
                        />
                      </View>

                      {isEdit && editing?.hasRelayCheckinConfig ? (
                        <Pressable
                          accessibilityRole="checkbox"
                          disabled={isSaving}
                          onPress={() => {
                            setClearRelayCheckinToken((prev) => {
                              const next = !prev;
                              if (next) setRelayCheckinToken("");
                              return next;
                            });
                          }}
                          style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
                        >
                          <Icon
                            name={clearRelayCheckinToken ? "CheckSquare" : "Square"}
                            size={16}
                            color={
                              clearRelayCheckinToken
                                ? theme.colors.statusDanger
                                : theme.colors.foregroundMuted
                            }
                          />
                          <Text
                            style={{
                              fontSize: 12,
                              color: clearRelayCheckinToken
                                ? theme.colors.statusDanger
                                : theme.colors.foregroundMuted,
                            }}
                          >
                            {t("editor.clearRelayCheckinToken")}
                          </Text>
                        </Pressable>
                      ) : null}

                      <View style={modalStyles.field}>
                        <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                          {t("editor.relayCheckinUserLabel")}
                        </Text>
                        <TextInput
                          value={relayCheckinUser}
                          onChangeText={setRelayCheckinUser}
                          placeholder={t("editor.relayCheckinUserPlaceholder")}
                          placeholderTextColor={theme.colors.foregroundMuted}
                          autoCapitalize="none"
                          autoCorrect={false}
                          style={inputStyle}
                          editable={!isSaving}
                        />
                      </View>

                      <View style={modalStyles.field}>
                        <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                          {t("editor.relayCheckinPathLabel")}
                        </Text>
                        <TextInput
                          value={relayCheckinPath}
                          onChangeText={setRelayCheckinPath}
                          placeholder="/api/user/checkin"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          autoCapitalize="none"
                          autoCorrect={false}
                          style={inputStyle}
                          editable={!isSaving}
                        />
                        <Text
                          style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}
                        >
                          {t("editor.relayCheckinPathHint")}
                        </Text>
                      </View>
                    </View>
                  ) : null}
                </View>
              ) : null}
            </>
          ) : null}

          {!useLocalProxySource && !deployMode ? (
            <View style={modalStyles.field}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("editor.proxyUrlOptionalSupportsHttpAndSocks5")}
              </Text>
              <TextInput
                value={proxyUrl}
                onChangeText={setProxyUrl}
                placeholder={t("editor.exampleHttp192168197897")}
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                style={inputStyle}
                editable={!isSaving}
              />
              <View style={modalStyles.quickChips}>
                {savedLanProxy ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={isSaving}
                    onPress={() => setProxyUrl(savedLanProxy)}
                    style={[
                      modalStyles.quickChip,
                      {
                        backgroundColor: theme.colors.surface2,
                        borderColor: theme.colors.accent,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                      {t("editor.usePrimaryProxy", { value: savedLanProxy.replace(/^(?:https?|socks(?:4a?|5h?)):\/\//i, "") })}
                    </Text>
                  </Pressable>
                ) : null}
                {detectedProxy && detectedProxy !== savedLanProxy ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={isSaving}
                    onPress={() => setProxyUrl(detectedProxy)}
                    style={[
                      modalStyles.quickChip,
                      {
                        backgroundColor: theme.colors.surface2,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                      {t("editor.useDetectedProxy", { value: detectedProxy.replace(/^(?:https?|socks(?:4a?|5h?)):\/\//i, "") })}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  disabled={isSaving}
                  onPress={() => setProxyUrl("")}
                  style={[
                    modalStyles.quickChip,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {t("editor.clearAndConnectDirectly")}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {!deployMode ? (
            <View style={modalStyles.field}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("editor.planExpiresAtLabel")}
              </Text>
              <TextInput
                value={planExpiresAtInput}
                onChangeText={setPlanExpiresAtInput}
                placeholder={
                  isEdit && editing?.planExpiresAtSource === "auto" && editing.planExpiresAt
                    ? formatPlanExpiresAt(editing.planExpiresAt) ?? t("editor.planExpiresAtPlaceholder")
                    : t("editor.planExpiresAtPlaceholder")
                }
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                style={inputStyle}
                editable={!isSaving}
              />
              <View style={modalStyles.quickChips}>
                {[
                  {
                    key: "30d",
                    label: t("editor.planExpiresAtPlus30d"),
                    compute: () => {
                      const d = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
                      d.setHours(23, 59, 0, 0);
                      return formatPlanExpiresAt(d.toISOString()) ?? "";
                    },
                  },
                  {
                    key: "1m",
                    label: t("editor.planExpiresAtPlus1m"),
                    compute: () => {
                      const d = new Date();
                      d.setMonth(d.getMonth() + 1);
                      return formatPlanExpiresAt(d.toISOString()) ?? "";
                    },
                  },
                  {
                    key: "1y",
                    label: t("editor.planExpiresAtPlus1y"),
                    compute: () => {
                      const d = new Date();
                      d.setFullYear(d.getFullYear() + 1);
                      d.setHours(23, 59, 0, 0);
                      return formatPlanExpiresAt(d.toISOString()) ?? "";
                    },
                  },
                ].map((preset) => (
                  <Pressable
                    key={preset.key}
                    accessibilityRole="button"
                    disabled={isSaving}
                    onPress={() => setPlanExpiresAtInput(preset.compute())}
                    style={[
                      modalStyles.quickChip,
                      {
                        backgroundColor: theme.colors.surface2,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                      {preset.label}
                    </Text>
                  </Pressable>
                ))}
                {planExpiresAtInput.trim() ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={isSaving}
                    onPress={() => setPlanExpiresAtInput("")}
                    style={[
                      modalStyles.quickChip,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {t("editor.planExpiresAtClear")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                {isEdit && editing?.planExpiresAtSource === "auto" && editing.planExpiresAt
                  ? t("editor.planExpiresAtAutoHint", {
                      time: formatPlanExpiresAt(editing.planExpiresAt) ?? editing.planExpiresAt,
                    })
                  : t("editor.planExpiresAtHint")}
              </Text>
            </View>
          ) : null}

          {canMultiHost ? (
            <View style={modalStyles.field}>
              <View style={modalStyles.wrappingHeader}>
                <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                  {t("editor.targetHostsOnlineHostsSelected", { count: effectiveTargetIds.length, count2: availableTargets.length })}
                </Text>
                <View style={modalStyles.quickChips}>
                  {!deployMode && otherOnlineHosts.length > 0 ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={isSaving}
                      onPress={() =>
                        setTargetServerIds(otherOnlineHosts.map((h) => h.serverId))
                      }
                      style={[
                        modalStyles.quickChip,
                        {
                          backgroundColor: theme.colors.surface2,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                        {t("editor.otherOnlineHostsOnly", { count: otherOnlineHosts.length })}
                      </Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    disabled={isSaving}
                    onPress={() =>
                      setTargetServerIds(
                        allSelected
                          ? deployMode ? [] : [activeHostId]
                          : availableTargets.map((h) => h.serverId),
                      )
                    }
                    style={[
                      modalStyles.quickChip,
                      {
                        backgroundColor: theme.colors.surface2,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                      {allSelected
                        ? deployMode ? t("lanProxy.deselectAll") : t("editor.currentHostOnly")
                        : t("editor.selectAll", { count: availableTargets.length })}
                    </Text>
                  </Pressable>
                </View>
              </View>
              <View style={modalStyles.radioRow}>
                {targetHosts.map((item) => {
                  const online = item.status === "online";
                  const active = effectiveTargetIds.includes(item.serverId);
                  return (
                    <Pressable
                      key={item.serverId}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      disabled={!online || isSaving}
                      onPress={() => toggleHostSelection(item.serverId)}
                      style={[
                        modalStyles.radioPill,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                          opacity: online ? 1 : 0.45,
                        },
                      ]}
                    >
                      <Icon
                        name={active ? "CheckCircle2" : "Server"}
                        size={13}
                        color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text
                        style={[
                          modalStyles.radioLabel,
                          { color: active ? theme.colors.foreground : theme.colors.foregroundMuted },
                        ]}
                      >
                        {item.label}
                        {online ? "" : t("editor.offline")}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {!deployMode && isEdit && isDomestic && pushesToOtherHosts && sourceCanShareModelKey && !apiKey.trim() ? (
                <View style={modalStyles.switchRow}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={{ color: theme.colors.foreground }}>
                      {isSessionSyncForm
                        ? t("editor.alsoSyncTheSourceHostSSign")
                        : t("editor.alsoSendTheSourceAccountSApi")}
                    </Text>
                    <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                      {isSessionSyncForm
                        ? t("editor.whenEnabledSyncsTheSourceHostS", { defaultLabel: activeDomesticMeta.defaultLabel })
                        : t("editor.theSelectedTargetsStoreTheAccountS", { value: activeDomesticMeta.tokenEnv ?? "API Key" })}
                    </Text>
                  </View>
                  <Switch value={shareModelKey} onValueChange={setShareModelKey} disabled={isSaving} />
                </View>
              ) : null}

              {deployMode && isDomestic && (activeDomesticMeta.tokenEnv || (isCustomAcp && (customTokenEnv.trim() || defaultNames.tokenEnv))) ? (
                <View
                  style={[
                    modalStyles.advancedBox,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  {!sourceCanShareModelKey && !apiKey.trim() ? (
                    <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                      {isSessionSyncForm
                        ? t("editor.theSourceHostIsSignedOutSign", { value: qoderPatGuideUrl ? t("editor.createOneAt", { qoderPatGuideUrl }) : "" })
                        : t("editor.thisSourceHostSBrowserSessionCannot", { value: qoderPatGuideUrl ? t("editor.createOneAt", { qoderPatGuideUrl }) : "" })}
                    </Text>
                  ) : isSessionSyncForm && sourceCanShareModelKey && !apiKey.trim() ? (
                    <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                      {t("editor.leaveBlankToSyncTheAccountSigned", { value: qoderPatGuideUrl ? `（${qoderPatGuideUrl}）` : "" })}
                    </Text>
                  ) : null}
                  <View style={modalStyles.field}>
                    <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                      {isCustomAcp
                        ? `API Key (${customTokenEnv.trim() || defaultNames.tokenEnv})`
                        : translateDiagnostic(t, activeDomesticMeta.tokenLabel)}
                    </Text>
                    <TextInput
                      value={apiKey}
                      onChangeText={setApiKey}
                      placeholder={
                        editing?.maskedApiKey
                          ? t("editor.leaveBlankToReuseTheSourceCredential", { maskedApiKey: editing.maskedApiKey })
                          : translateDiagnostic(t, activeDomesticMeta.tokenPlaceholder)
                      }
                      placeholderTextColor={theme.colors.foregroundMuted}
                      autoCapitalize="none"
                      autoCorrect={false}
                      secureTextEntry
                      style={inputStyle}
                      editable={!isSaving}
                    />
                  </View>
                </View>
              ) : null}

              {supportsCrossHostCodexSourceDeploy ? (
                <View
                  style={[
                    modalStyles.advancedBox,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.accent },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                    {t("editor.shareTheCodexAccountAcrossHostsModel", { targetHostLabel })}
                  </Text>
                  <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                    {t("editor.handlesModelRequestsAndSessionRenewalFiles", { targetHostLabel })}
                  </Text>
                  {renderCodexSwitch(
                    t("editor.capacityFallback"),
                    t("editor.capacityFallbackHint"),
                    codexCapacityFallback,
                    setCodexCapacityFallback,
                  )}
                  {renderCodexSwitch(
                    t("editor.replaceBuiltInCodexOnTheTarget"),
                    t("editor.offCreatesAsASeparateProviderOn", { value: label || "Codex", targetHostLabel }),
                    overwriteTargetBuiltin,
                    setOverwriteTargetBuiltin,
                  )}
                  {renderCodexSwitch(
                    t("editor.codexPair"),
                    t("editor.codexPairHint", { targetHostLabel }),
                    Boolean(codexPairing),
                    (enabled) => setCodexPairing(enabled ? { link: suggestedOrigin.current, password: "" } : undefined),
                    checkingRoute,
                  )}
                  {renderCodexPluginIssues()}
                  {cannotPair ? null : renderPairingFields()}
                </View>
              ) : null}

              {supportsBuiltinRelayCrossHostToggle ? (
                <View
                  style={[
                    modalStyles.advancedBox,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.accent },
                  ]}
                >
                  <View style={modalStyles.switchRow}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                        {t("editor.overwriteBuiltInOnTheTarget", { id: editing?.id })}
                      </Text>
                      <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                        {t("editor.offCreatesASeparateRelayProviderOn", { id: editing?.id })}
                      </Text>
                    </View>
                    <Switch
                      value={overwriteTargetBuiltin}
                      trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                      thumbColor="#ffffff"
                      onValueChange={setOverwriteTargetBuiltin}
                      disabled={isSaving}
                    />
                  </View>
                </View>
              ) : null}

              {supportsCrossHostSshProxyDeploy ? (
                <View
                  style={[
                    modalStyles.advancedBox,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.accent },
                  ]}
                >
                  <View style={modalStyles.switchRow}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                        {t("editor.routeTargetHostTrafficThroughOverSsh", { value: editing?.proxySource?.hostLabel ?? targetHostLabel })}
                      </Text>
                      <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                        {!isEditingBuiltin && isAntigravityOAuth
                          ? t("editor.theTargetSIsolatedUsesThe", {
                              value: label.trim() || editing?.label || "Antigravity",
                              value2: editing?.proxySource?.hostLabel ?? targetHostLabel,
                            })
                          : t("editor.theTargetSBuiltInUsesThe", {
                              value: isAntigravity ? "Antigravity" : "Claude",
                              value2: editing?.proxySource?.hostLabel ?? targetHostLabel,
                            })}
                      </Text>
                    </View>
                    <Switch
                      value={deployViaSourceSshProxy}
                      trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                      thumbColor="#ffffff"
                      onValueChange={setDeployViaSourceSshProxy}
                      disabled={isSaving}
                    />
                  </View>
                  {deployViaSourceSshProxy ? (
                    <View style={modalStyles.field}>
                      <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                        {t("editor.existingLocalTunnelOnTheTargetOptional")}
                      </Text>
                      <TextInput
                        value={deployFixedTunnelUrl}
                        onChangeText={setDeployFixedTunnelUrl}
                        placeholder={t("editor.exampleSocks5127001178912")}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={inputStyle}
                        editable={!isSaving}
                      />
                    </View>
                  ) : null}
                </View>
              ) : null}

              {!deployMode && supportsCrossHostAntigravityAuthSync ? (
                <View
                  style={[
                    modalStyles.advancedBox,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.accent },
                  ]}
                >
                  <View style={modalStyles.switchRow}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                        {t("editor.syncAntigravitySignIn", { value: targetHostLabel })}
                      </Text>
                      <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                        {t("editor.syncAntigravitySignInHint")}
                      </Text>
                    </View>
                    <Switch
                      value={syncAntigravityAuth}
                      trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                      thumbColor="#ffffff"
                      onValueChange={setSyncAntigravityAuth}
                      disabled={isSaving}
                    />
                  </View>
                </View>
              ) : null}
            </View>
          ) : null}

          {!isEdit && kind === "codex-official" && supportsDirectLogin ? (
            <View style={modalStyles.field}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("editor.signInAfterSavingTo", { targetHostLabel })}
              </Text>
              <View style={modalStyles.radioRow}>
                {(
                  [
                    { value: "device", icon: "Smartphone", text: t("editor.deviceCodeRecommendedForRemoteHostsAnd") },
                    { value: "browser", icon: "LogIn", text: t("editor.signInInABrowserOn", { targetHostLabel }) },
                    { value: "none", icon: "Clock", text: t("editor.signInLater") },
                  ] as const
                ).map((opt) => {
                  const active = postLogin === opt.value;
                  return (
                    <Pressable
                      key={opt.value}
                      accessibilityRole="button"
                      disabled={isSaving}
                      onPress={() => setPostLogin(opt.value)}
                      style={[
                        modalStyles.radioPill,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Icon
                        name={opt.icon}
                        size={13}
                        color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text
                        style={[
                          modalStyles.radioLabel,
                          { color: active ? theme.colors.foreground : theme.colors.foregroundMuted },
                        ]}
                      >
                        {opt.text}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {!isEdit && isAntigravityOAuth && supportsDirectLogin ? (
            <View style={modalStyles.field}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("editor.signInAfterSavingTo", { targetHostLabel })}
              </Text>
              <View style={modalStyles.radioRow}>
                {(
                  [
                    { value: "browser", icon: "LogIn", text: t("editor.signInInABrowserOn", { targetHostLabel }) },
                    { value: "none", icon: "Clock", text: t("editor.signInLater") },
                  ] as const
                ).map((opt) => {
                  const active = postLogin === opt.value;
                  return (
                    <Pressable
                      key={opt.value}
                      accessibilityRole="button"
                      disabled={isSaving}
                      onPress={() => setPostLogin(opt.value)}
                      style={[
                        modalStyles.radioPill,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Icon
                        name={opt.icon}
                        size={13}
                        color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text
                        style={[
                          modalStyles.radioLabel,
                          { color: active ? theme.colors.foreground : theme.colors.foregroundMuted },
                        ]}
                      >
                        {opt.text}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {!isBuiltinAntigravityForm && !deployMode ? (
            <View style={modalStyles.field}>
              <Pressable
                accessibilityRole="button"
                disabled={isSaving}
                onPress={() => setShowAdvanced((prev) => !prev)}
                style={modalStyles.advancedToggle}
              >
                <Icon
                  name={showAdvanced ? "ChevronDown" : "ChevronRight"}
                  size={15}
                  color={theme.colors.foregroundMuted}
                />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {t("editor.advancedOptions", { value: !isEditingBuiltin ? t("editor.providerIdPrefix") : "", value2: !isEditingBuiltin && (isOfficial || isAntigravityOAuth || isDomestic) ? t("editor.isolatedDirectory") : "", value3: isDomestic && domesticPreset !== "custom-acp" ? t("editor.customLaunchCommand") : "", value4: kind === "claude-official" ? t("editor.officialApiKey") : "" })}
                </Text>
              </Pressable>
              {showAdvanced ? (
                <View
                  style={[
                    modalStyles.advancedBox,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  {!isEditingBuiltin ? (
                    <View style={modalStyles.field}>
                      <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                        {t("editor.providerIdLowercaseLettersDigitsAndHyphens")}
                      </Text>
                      <TextInput
                        value={providerId}
                        onChangeText={setProviderId}
                        placeholder={t("editor.leaveBlankToGenerateAnIdSuch")}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        editable={!isEdit && !isSaving}
                        style={[...inputStyle, isEdit ? { opacity: 0.6 } : null]}
                      />
                    </View>
                  ) : null}

                  {!isEditingBuiltin && (isOfficial || isAntigravityOAuth || (isDomestic && activeDirEnv && !reuseDesktopDir)) ? (
                    <View style={modalStyles.field}>
                      <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                        {t("editor.isolatedCredentialsDirectory", { value: kind === "codex-official"
                          ? "CODEX_HOME"
                          : kind === "claude-official"
                            ? "CLAUDE_CONFIG_DIR"
                            : isAntigravityOAuth
                              ? "ANTIGRAVITY_HOME"
                              : activeDirEnv })}
                      </Text>
                      <TextInput
                        value={isolatedDir}
                        onChangeText={setIsolatedDir}
                        placeholder={previewDir}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        editable={!isSaving}
                        style={inputStyle}
                      />
                      <Text style={[modalStyles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                        {t("editor.defaultDirectoryWhenLeftBlank", { previewDir })}
                      </Text>
                    </View>
                  ) : null}

                  {isDomestic && domesticPreset !== "custom-acp" ? (
                    <View style={modalStyles.field}>
                      <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                        {t("editor.customCliLaunchCommandOptionalDetectedAutomatically")}
                      </Text>
                      <TextInput
                        value={customCommand}
                        onChangeText={setCustomCommand}
                        placeholder={activeDomesticMeta.defaultCommand.join(" ")}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        editable={!isSaving}
                        style={inputStyle}
                      />
                    </View>
                  ) : null}

                  {kind === "claude-official" ? (
                    <View style={modalStyles.field}>
                      <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                        {t("editor.officialApiKeyOptionalLeaveBlankFor")}
                      </Text>
                      <TextInput
                        value={apiKey}
                        onChangeText={setApiKey}
                        placeholder="sk-ant-..."
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        secureTextEntry
                        editable={!isSaving}
                        style={inputStyle}
                      />
                    </View>
                  ) : null}

                  <View style={modalStyles.field}>
                    <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                      {t("editor.noProxyDirectConnectionListFilledAutomatically")}
                    </Text>
                    <TextInput
                      value={noProxy}
                      onChangeText={setNoProxy}
                      placeholder="localhost,127.0.0.1,::1"
                      placeholderTextColor={theme.colors.foregroundMuted}
                      autoCapitalize="none"
                      autoCorrect={false}
                      editable={!isSaving}
                      style={inputStyle}
                    />
                  </View>
                </View>
              ) : null}
            </View>
          ) : null}

          </View>

          {isSaving ? (
            <View
              style={[
                modalStyles.savingBox,
                {
                  borderColor: theme.colors.accent,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            >
              <ActivityIndicator size="small" color={theme.colors.accent} />
              <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500", flex: 1 }}>
                {t("editor.savingNotice")}
              </Text>
            </View>
          ) : null}

          {error ? (
            <View
              style={[
                modalStyles.errorBox,
                {
                  borderColor: theme.colors.statusDanger,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            >
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{translateDiagnostic(t, error)}</Text>
            </View>
          ) : null}

          <View style={modalStyles.footer}>
            <ActionButton
              label={t("account.cancel")}
              variant="outline"
              size="md"
              disabled={isSaving}
              theme={theme}
              onPress={() => {
                if (!isSaving) onClose();
              }}
            />
            <ActionButton
              label={submitLabel()}
              loadingLabel={checkingRoute ? t("account.checking") : t("editor.saving")}
              icon="Check"
              variant="primary"
              size="md"
              loading={isSaving || checkingRoute}
              disabled={isSaving || checkingRoute || cannotPair}
              theme={theme}
              onPress={() => void handleSave()}
            />
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
