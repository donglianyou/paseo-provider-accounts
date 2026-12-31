import { translateDiagnostic } from "./diagnostics";
import { messages } from "./messages";
import { useTranslation } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import {
  DEFAULT_LAN_NO_PROXY,
  normalizeProxyAddress,
  toLoopbackProxyUrl,
  type HostNetworkInfo,
  type LanProxyProfile,
  type ProxyTestResult,
} from "../shared/contracts";
import { accountModalLayout, ActionButton, StatusPill } from "./ui-kit";

const styles = StyleSheet.create({
  form: {
    gap: 16,
  },
  banner: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  bannerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  bannerTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  bannerTitle: {
    flexShrink: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  bannerText: {
    fontSize: 12,
    lineHeight: 18,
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
  inputRow: {
    flexWrap: "wrap",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  addressInput: {
    flexGrow: 1,
    flexBasis: 210,
    maxWidth: "100%",
  },
  input: {
    minHeight: 44,
    minWidth: 0,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 13,
  },
  chipsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chip: {
    minHeight: 44,
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  chipDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
  },
  chipText: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: 12,
    fontWeight: "500",
  },
  switchGroup: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  switchLabelWrap: {
    flex: 1,
    gap: 2,
  },
  testFeedback: {
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: 8,
    paddingTop: 4,
  },
});

export interface LanProxyApplyRequest {
  profile: LanProxyProfile;
  slot: "primary" | "backup" | "direct";
  targetServerIds: string[];
}

export interface LanProxyModalProps {
  open: boolean;
  profile: LanProxyProfile;
  hosts: readonly PluginHostSummary[];
  currentHostId: string;
  currentHostLabel: string;
  network?: HostNetworkInfo;
  canTestConnectivity: boolean;
  applying: boolean;
  theme: PluginTheme;
  onClose: () => void;
  onTestProxy: (proxyUrl: string) => Promise<ProxyTestResult>;
  onApply: (req: LanProxyApplyRequest) => Promise<void
>;
}

export function LanProxyModal({
  open,
  profile,
  hosts,
  currentHostId,
  currentHostLabel,
  network,
  canTestConnectivity,
  applying,
  theme,
  onClose,
  onTestProxy,
  onApply,
}: LanProxyModalProps) {
  const { t } = useTranslation(messages);
  const [primaryProxy, setPrimaryProxy] = useState(profile.primaryProxy);
  const [primaryHostId, setPrimaryHostId] = useState(profile.primaryHostId);
  const [backupProxy, setBackupProxy] = useState(profile.backupProxy);
  const [backupHostId, setBackupHostId] = useState(profile.backupHostId);
  const [noProxy, setNoProxy] = useState(profile.noProxy || DEFAULT_LAN_NO_PROXY);
  const [includeAntigravity, setIncludeAntigravity] = useState(profile.includeAntigravity);
  const [includeOfficialCustom, setIncludeOfficialCustom] = useState(profile.includeOfficialCustom);
  const [includeBuiltinCli, setIncludeBuiltinCli] = useState(profile.includeBuiltinCli);
  const [selectedHostIds, setSelectedHostIds] = useState<string[]>([]);

  const [testingSlot, setTestingSlot] = useState<"primary" | "backup" | null>(null);
  const [testResult, setTestResult] = useState<{
    slot: "primary" | "backup";
    result: ProxyTestResult;
  } | null>(null);
  const [error, setError] = useState<null | string>(null);

  const detectedLanIp = network?.proxyProbe?.lanIp ?? network?.lanIps?.[0] ?? null;
  const detectedPort = network?.proxyProbe?.port ?? 7897;
  const suggestedLocalLanProxy = detectedLanIp ? `http://${detectedLanIp}:${detectedPort}` : null;

  useEffect(() => {
    if (!open) return;
    setPrimaryProxy(profile.primaryProxy || suggestedLocalLanProxy || "");
    setPrimaryHostId(profile.primaryHostId || (suggestedLocalLanProxy && !profile.primaryProxy ? currentHostId : ""));
    setBackupProxy(profile.backupProxy);
    setBackupHostId(profile.backupHostId);
    setNoProxy(profile.noProxy || DEFAULT_LAN_NO_PROXY);
    setIncludeAntigravity(profile.includeAntigravity);
    setIncludeOfficialCustom(profile.includeOfficialCustom);
    setIncludeBuiltinCli(profile.includeBuiltinCli);
    setSelectedHostIds(hosts.filter((h) => h.status === "online").map((h) => h.serverId));
    setTestResult(null);
    setError(null);
  }, [open, profile, hosts, currentHostId, suggestedLocalLanProxy]);

  const inputStyle = [
    styles.input,
    {
      backgroundColor: theme.colors.surface0,
      borderColor: theme.colors.border,
      color: theme.colors.foreground,
    },
  ];

  const toggleTargetHost = (serverId: string) => {
    setSelectedHostIds((prev) =>
      prev.includes(serverId) ? prev.filter((id) => id !== serverId) : [...prev, serverId],
    );
  };

  const handleTest = async (slot: "primary" | "backup") => {
    const raw = slot === "primary" ? primaryProxy : backupProxy;
    if (!raw.trim()) {
      setError(slot === "primary" ? t("lanProxy.enterThePrimaryProxyAddressBeforeTesting") : t("lanProxy.enterTheBackupProxyAddressBeforeTesting"));
      return;
    }
    setError(null);
    setTestingSlot(slot);
    try {
      const result = await onTestProxy(raw.trim());
      setTestResult({ slot, result });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTestingSlot(null);
    }
  };

  const handleSubmit = async (slot: "primary" | "backup" | "direct") => {
    setError(null);
    if (selectedHostIds.length === 0) {
      setError(t("editor.selectAtLeastOneOnlineTargetHost"));
      return;
    }
    if (!includeAntigravity && !includeOfficialCustom && !includeBuiltinCli) {
      setError(t("lanProxy.selectAtLeastOneGroupOfOfficial"));
      return;
    }
    const normalizedPrimary = normalizeProxyAddress(primaryProxy) ?? "";
    const normalizedBackup = normalizeProxyAddress(backupProxy) ?? "";

    if (slot === "primary" && !normalizedPrimary) {
      setError(t("lanProxy.enterAPrimaryProxyUrlSuchAs"));
      return;
    }
    if (slot === "backup" && !normalizedBackup) {
      setError(t("lanProxy.enterTheBackupProxyAddress"));
      return;
    }

    const nextProfile: LanProxyProfile = {
      primaryProxy: normalizedPrimary,
      primaryHostId,
      backupProxy: normalizedBackup,
      backupHostId,
      activeSlot: slot,
      noProxy: noProxy.trim() || DEFAULT_LAN_NO_PROXY,
      includeAntigravity,
      includeOfficialCustom,
      includeBuiltinCli,
    };

    try {
      await onApply({
        profile: nextProfile,
        slot,
        targetServerIds: selectedHostIds,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const probe = network?.proxyProbe ?? null;
  const onlineHosts = hosts.filter((h) => h.status === "online");

  return (
    <Modal
      title={t("lanProxy.lanProxySettings")}
      open={open}
      onOpenChange={(next) => (!next && !applying ? onClose() : undefined)}
    >
      <Modal.Content {...accountModalLayout} style={{ backgroundColor: theme.colors.surface1 }}>
        <View style={styles.form}>
          <View
            style={[
              styles.banner,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: probe?.lanOpen
                  ? theme.colors.statusSuccess
                  : probe?.loopbackOpen
                    ? theme.colors.statusWarning
                    : theme.colors.border,
              },
            ]}
          >
            <View style={styles.bannerRow}>
              <View style={styles.bannerTitleRow}>
                <Icon
                  name="Network"
                  size={15}
                  color={
                    probe?.lanOpen
                      ? theme.colors.statusSuccess
                      : probe?.loopbackOpen
                        ? theme.colors.statusWarning
                        : theme.colors.accent
                  }
                />
                <Text style={[styles.bannerTitle, { color: theme.colors.foreground }]}>
                  {t("lanProxy.networkCheckFor", { currentHostLabel })}
                </Text>
              </View>
              {probe ? (
                <StatusPill
                  label={
                    probe.lanOpen
                      ? t("lanProxy.lanProxyAvailableOnPort", { port: probe.port })
                      : probe.loopbackOpen
                        ? t("lanProxy.loopbackOnlyPort", { port: probe.port })
                        : t("lanProxy.noLocalProxyDetected")
                  }
                  tone={probe.lanOpen ? "success" : probe.loopbackOpen ? "warning" : "muted"}
                  theme={theme}
                />
              ) : null}
            </View>

            <Text style={[styles.bannerText, { color: theme.colors.foregroundMuted }]}>
              {probe?.lanOpen && suggestedLocalLanProxy
                ? t("lanProxy.otherHostsCanRouteProviderTrafficThrough", { suggestedLocalLanProxy })
                : probe?.loopbackOpen && suggestedLocalLanProxy
                  ? t("lanProxy.localProxy127001Is", { port: probe.port, suggestedLocalLanProxy, currentHostLabel })
                  : t("lanProxy.officialCodexClaudeAndAntigravityCanRoute")}
            </Text>

            {suggestedLocalLanProxy ? (
              <View style={styles.chipsRow}>
                <ActionButton
                  label={t("lanProxy.useAsPrimaryProxy", { suggestedLocalLanProxy })}
                  icon="ArrowDownToLine"
                  variant="outline"
                  size="sm"
                  disabled={applying}
                  theme={theme}
                  onPress={() => {
                    setPrimaryProxy(suggestedLocalLanProxy);
                    setPrimaryHostId(currentHostId);
                  }}
                />
                <ActionButton
                  label={t("lanProxy.useAsBackupProxy")}
                  variant="ghost"
                  size="sm"
                  disabled={applying}
                  theme={theme}
                  onPress={() => {
                    setBackupProxy(suggestedLocalLanProxy);
                    setBackupHostId(currentHostId);
                  }}
                />
              </View>
            ) : null}
          </View>

          <View style={styles.field}>
            <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
              {t("lanProxy.primaryProxyUrl")}
            </Text>
            <View style={styles.inputRow}>
              <TextInput
                value={primaryProxy}
                onChangeText={setPrimaryProxy}
                placeholder={t("lanProxy.http192168197897Or")}
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!applying}
                style={[...inputStyle, styles.addressInput]}
              />
              {canTestConnectivity ? (
                <ActionButton
                  label={t("lanProxy.testConnection")}
                  icon="Activity"
                  variant="outline"
                  size="md"
                  loading={testingSlot === "primary"}
                  disabled={applying}
                  theme={theme}
                  onPress={() => void handleTest("primary")}
                />
              ) : null}
            </View>
            {hosts.length > 1 ? (
              <View style={styles.field}>
                <Text style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                  {t("lanProxy.selectThePrimaryProxyHostSoIt", { proxy: toLoopbackProxyUrl(primaryProxy || "http://127.0.0.1:7897") })}
                </Text>
                <View style={styles.chipsRow}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: !primaryHostId }}
                    onPress={() => setPrimaryHostId("")}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: !primaryHostId ? theme.colors.surface2 : theme.colors.surface0,
                        borderColor: !primaryHostId ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.chipText,
                        { color: !primaryHostId ? theme.colors.foreground : theme.colors.foregroundMuted },
                      ]}
                    >
                      {t("lanProxy.useTheSameAddressForAllHosts")}
                    </Text>
                  </Pressable>
                  {hosts.map((h) => {
                    const selected = primaryHostId === h.serverId;
                    return (
                      <Pressable
                        key={`p-${h.serverId}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        onPress={() => setPrimaryHostId(h.serverId)}
                        style={[
                          styles.chip,
                          {
                            backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                            borderColor: selected ? theme.colors.accent : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            { color: selected ? theme.colors.foreground : theme.colors.foregroundMuted },
                          ]}
                        >
                          {h.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}
          </View>

          <View style={styles.field}>
            <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
              {t("lanProxy.backupProxyUrlOptionalForWhenThe")}
            </Text>
            <View style={styles.inputRow}>
              <TextInput
                value={backupProxy}
                onChangeText={setBackupProxy}
                placeholder={t("lanProxy.exampleHttp1921681207897")}
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!applying}
                style={[...inputStyle, styles.addressInput]}
              />
              {canTestConnectivity && backupProxy.trim().length > 0 ? (
                <ActionButton
                  label={t("lanProxy.testConnection")}
                  icon="Activity"
                  variant="outline"
                  size="md"
                  loading={testingSlot === "backup"}
                  disabled={applying}
                  theme={theme}
                  onPress={() => void handleTest("backup")}
                />
              ) : null}
            </View>
          </View>

          {testResult ? (
            <View
              style={[
                styles.testFeedback,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: testResult.result.ok
                    ? theme.colors.statusSuccess
                    : theme.colors.statusWarning,
                },
              ]}
            >
              <Icon
                name={testResult.result.ok ? "CheckCircle2" : "AlertTriangle"}
                size={14}
                color={
                  testResult.result.ok ? theme.colors.statusSuccess : theme.colors.statusWarning
                }
              />
              <Text
                style={{
                  flex: 1,
                  fontSize: 12,
                  lineHeight: 17,
                  color: testResult.result.ok
                    ? theme.colors.statusSuccess
                    : theme.colors.statusWarning,
                }}
              >
                {translateDiagnostic(t, testResult.result.message)}
              </Text>
            </View>
          ) : null}

          <View style={styles.field}>
            <View style={styles.bannerRow}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("lanProxy.targetHostsOnlineHostsSelected", { count: selectedHostIds.length, count2: onlineHosts.length })}
              </Text>
              {onlineHosts.length > 1 ? (
                <ActionButton
                  label={selectedHostIds.length === onlineHosts.length ? t("lanProxy.deselectAll") : t("lanProxy.selectAllOnline")}
                  variant="ghost"
                  size="sm"
                  disabled={applying}
                  theme={theme}
                  onPress={() =>
                    setSelectedHostIds(
                      selectedHostIds.length === onlineHosts.length
                        ? []
                        : onlineHosts.map((h) => h.serverId),
                    )
                  }
                />
              ) : null}
            </View>
            <View style={styles.chipsRow}>
              {hosts.map((h) => {
                const online = h.status === "online";
                const checked = selectedHostIds.includes(h.serverId);
                return (
                  <Pressable
                    key={`t-${h.serverId}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: checked }}
                    disabled={!online || applying}
                    onPress={() => toggleTargetHost(h.serverId)}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: checked ? theme.colors.surface2 : theme.colors.surface0,
                        borderColor: checked ? theme.colors.accent : theme.colors.border,
                        opacity: online ? 1 : 0.45,
                      },
                    ]}
                  >
                    <View
                      style={[
                        styles.chipDot,
                        {
                          backgroundColor: online
                            ? checked
                              ? theme.colors.accent
                              : theme.colors.statusSuccess
                            : theme.colors.foregroundMuted,
                        },
                      ]}
                    />
                    <Text
                      style={[
                        styles.chipText,
                        { color: checked ? theme.colors.foreground : theme.colors.foregroundMuted },
                      ]}
                    >
                      {checked ? "✓ " : ""}
                      {h.label}
                      {online ? "" : t("editor.offline")}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View
            style={[
              styles.switchGroup,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
              {t("lanProxy.officialProvidersToConfigureRelayProvidersKeep")}
            </Text>

            <View style={styles.switchRow}>
              <View style={styles.switchLabelWrap}>
                <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{t("lanProxy.antigravityBuiltIn")}</Text>
                <Text style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                  {t("lanProxy.setsHttpProxyHttpsProxyAndThe")}
                </Text>
              </View>
              <Switch
                value={includeAntigravity}
                onValueChange={setIncludeAntigravity}
                disabled={applying}
                trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                thumbColor="#ffffff"
              />
            </View>

            <View style={styles.switchRow}>
              <View style={styles.switchLabelWrap}>
                <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>
                  {t("lanProxy.isolatedOfficialCodexAndClaudeAccounts")}
                </Text>
                <Text style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                  {t("lanProxy.allIsolatedAccountsWithCodexOfficialOr")}
                </Text>
              </View>
              <Switch
                value={includeOfficialCustom}
                onValueChange={setIncludeOfficialCustom}
                disabled={applying}
                trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                thumbColor="#ffffff"
              />
            </View>

            <View style={styles.switchRow}>
              <View style={styles.switchLabelWrap}>
                <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>
                  {t("lanProxy.builtInCodexAndClaudeClis")}
                </Text>
                <Text style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                  {t("lanProxy.allowsHostsToUseTheLanProxy")}
                </Text>
              </View>
              <Switch
                value={includeBuiltinCli}
                onValueChange={setIncludeBuiltinCli}
                disabled={applying}
                trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                thumbColor="#ffffff"
              />
            </View>
          </View>

          <View style={styles.field}>
            <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
              {t("lanProxy.noProxyAddressesThatBypassTheProxy")}
            </Text>
            <TextInput
              value={noProxy}
              onChangeText={setNoProxy}
              placeholder={DEFAULT_LAN_NO_PROXY}
              placeholderTextColor={theme.colors.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!applying}
              style={inputStyle}
            />
          </View>

          {error ? (
            <View
              style={[
                styles.testFeedback,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.statusDanger,
                },
              ]}
            >
              <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
              <Text style={{ flex: 1, color: theme.colors.statusDanger, fontSize: 12 }}>
                {translateDiagnostic(t, error)}
              </Text>
            </View>
          ) : null}

          <View style={styles.footer}>
            <ActionButton
              label={t("lanProxy.restoreDirectConnection")}
              variant="outline"
              size="md"
              disabled={applying}
              theme={theme}
              onPress={() => void handleSubmit("direct")}
            />
            {backupProxy.trim().length > 0 ? (
              <ActionButton
                label={t("lanProxy.switchToBackupProxy")}
                icon="ShieldAlert"
                variant="secondary"
                size="md"
                disabled={applying}
                theme={theme}
                onPress={() => void handleSubmit("backup")}
              />
            ) : null}
            <ActionButton
              label={t("lanProxy.saveAndSendPrimaryProxy")}
              icon="Zap"
              variant="primary"
              size="md"
              loading={applying}
              theme={theme}
              onPress={() => void handleSubmit("primary")}
            />
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
