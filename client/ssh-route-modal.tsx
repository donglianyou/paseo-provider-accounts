import { translateDiagnostic } from "./diagnostics";
import { messages } from "./messages";
import { useTranslation } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { SshRouteTestResult, SshSourceRoute } from "../shared/contracts";
import { accountModalLayout, ActionButton, StatusPill } from "./ui-kit";

const styles = StyleSheet.create({
  form: {
    gap: 14,
  },
  banner: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 6,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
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
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  routeCard: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  field: {
    gap: 5,
  },
  fieldLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  fieldHint: {
    fontSize: 11,
    lineHeight: 16,
  },
  input: {
    minHeight: 44,
    minWidth: 0,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 11,
    paddingVertical: 8,
    fontSize: 13,
  },
  grid2: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
  },
  halfField: {
    flexGrow: 1,
    minWidth: 0,
    flexBasis: 180,
    maxWidth: "100%",
    gap: 5,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: 8,
  },
});

export interface SshRouteModalProps {
  open: boolean;
  currentHostId: string;
  currentHostLabel: string;
  hosts: readonly PluginHostSummary[];
  canManageLocally: boolean;
  theme: PluginTheme;
  onListRoutes: () => Promise<{ filePath: string; routes: SshSourceRoute[] }>;
  onSaveRoute: (route: SshSourceRoute) => Promise<{ ok: true; route: SshSourceRoute }>;
  onDeleteRoute: (serverId: string) => Promise<{ ok: true }>;
  onTestRoute: (route: SshSourceRoute) => Promise<SshRouteTestResult>;
  onClose: () => void;
}

export function SshRouteModal({
  open,
  currentHostId,
  currentHostLabel,
  hosts,
  canManageLocally,
  theme,
  onListRoutes,
  onSaveRoute,
  onDeleteRoute,
  onTestRoute,
  onClose,
}: SshRouteModalProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const [loading, setLoading] = useState(false);
  const [filePath, setFilePath] = useState("");
  const [routes, setRoutes] = useState<SshSourceRoute[]>([]);

  const [serverId, setServerId] = useState("");
  const [sshHost, setSshHost] = useState("");
  const [socksProxy, setSocksProxy] = useState("");
  const [container, setContainer] = useState("");
  const [containerUser, setContainerUser] = useState("paseo");
  const [containerHome, setContainerHome] = useState("/home/paseo");
  const [volumeHome, setVolumeHome] = useState("");
  const [owner, setOwner] = useState("1000:1000");
  const [executor, setExecutor] = useState("");
  const [showCodexFields, setShowCodexFields] = useState(false);

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<SshRouteTestResult | null>(null);
  const [error, setError] = useState<null | string>(null);

  const loadRoutes = useCallback(async () => {
    if (!canManageLocally) return;
    setLoading(true);
    setError(null);
    try {
      const res = await onListRoutes();
      setFilePath(res.filePath);
      setRoutes(res.routes);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [canManageLocally, onListRoutes]);

  useEffect(() => {
    if (!open) return;
    setTestResult(null);
    setError(null);
    void loadRoutes();
  }, [open, loadRoutes]);

  const fillForm = (route: SshSourceRoute) => {
    setServerId(route.serverId);
    setSshHost(route.sshHost);
    setSocksProxy(route.socksProxy ?? "");
    setContainer(route.container ?? "");
    setContainerUser(route.containerUser ?? "paseo");
    setContainerHome(route.containerHome ?? "/home/paseo");
    setVolumeHome(route.volumeHome ?? "");
    setOwner(route.owner ?? "1000:1000");
    setExecutor(route.executor ?? "");
    setShowCodexFields(Boolean(route.container || route.volumeHome));
    setTestResult(null);
    setError(null);
  };

  const resetForm = () => {
    setServerId("");
    setSshHost("");
    setSocksProxy("");
    setContainer("");
    setContainerUser("paseo");
    setContainerHome("/home/paseo");
    setVolumeHome("");
    setOwner("1000:1000");
    setExecutor("");
    setShowCodexFields(false);
    setTestResult(null);
    setError(null);
  };

  const buildPayload = (): SshSourceRoute => ({
    serverId: serverId.trim(),
    sshHost: sshHost.trim(),
    ...(socksProxy.trim() ? { socksProxy: socksProxy.trim() } : {}),
    ...(container.trim() ? { container: container.trim() } : {}),
    ...(container.trim() && containerUser.trim() ? { containerUser: containerUser.trim() } : {}),
    ...(container.trim() && containerHome.trim() ? { containerHome: containerHome.trim() } : {}),
    ...(container.trim() && volumeHome.trim() ? { volumeHome: volumeHome.trim() } : {}),
    ...(container.trim() && owner.trim() ? { owner: owner.trim() } : {}),
    ...(executor.trim() ? { executor: executor.trim() } : {}),
  });

  const handleSave = async () => {
    setError(null);
    if (!serverId.trim() || !sshHost.trim()) {
      setError(t("sshRoutes.enterTheSourceServerIdAndSsh"));
      return;
    }
    setSaving(true);
    try {
      await onSaveRoute(buildPayload());
      toast.show(t("sshRoutes.savedSshRouteFor", { serverId: serverId.trim() }), {
        variant: "success",
      });
      await loadRoutes();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setError(null);
    setTestResult(null);
    if (!serverId.trim() || !sshHost.trim()) {
      setError(t("sshRoutes.enterTheSourceServerIdAndSsh2"));
      return;
    }
    setTesting(true);
    try {
      const res = await onTestRoute(buildPayload());
      setTestResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const handleDelete = async (targetServerId: string) => {
    setSaving(true);
    try {
      await onDeleteRoute(targetServerId);
      toast.show(t("sshRoutes.deletedRoute", { targetServerId }), { variant: "info" });
      if (serverId === targetServerId) resetForm();
      await loadRoutes();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const otherHosts = hosts.filter((h) => h.serverId !== currentHostId);
  const inputStyle = [
    styles.input,
    {
      backgroundColor: theme.colors.surface0,
      borderColor: theme.colors.border,
      color: theme.colors.foreground,
    },
  ];

  return (
    <Modal
      title={t("sshRoutes.sshRoutes", { currentHostLabel })}
      open={open}
      onOpenChange={(next) => (!next && !saving ? onClose() : undefined)}
    >
      <Modal.Content {...accountModalLayout} style={{ backgroundColor: theme.colors.surface1 }}>
        <View style={styles.form}>
          <View
            style={[
              styles.banner,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
            ]}
          >
            <View style={styles.rowBetween}>
              <View
                style={{ flexDirection: "row", alignItems: "center", maxWidth: "100%", gap: 6 }}
              >
                <Icon name="Terminal" size={14} color={theme.colors.accent} />
                <Text
                  style={{
                    flexShrink: 1,
                    color: theme.colors.foreground,
                    fontSize: 13,
                    fontWeight: "600",
                  }}
                >
                  {t("sshRoutes.crossHostSshRoutesSavedOn", { currentHostLabel })}
                </Text>
              </View>
              <StatusPill
                label={
                  canManageLocally
                    ? t("sshRoutes.configuredRoutes", { count: routes.length })
                    : t("sshRoutes.switchToTheTargetHostToEdit")
                }
                tone={canManageLocally ? "accent" : "warning"}
                theme={theme}
              />
            </View>
            <Text style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}>
              {t("sshRoutes.setAServerIdAndSshAlias")}
            </Text>
            {filePath ? (
              <Text style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                {t("sshRoutes.configurationFile", { filePath })}
              </Text>
            ) : null}
          </View>

          {!canManageLocally ? (
            <View
              style={[
                styles.banner,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.statusWarning },
              ]}
            >
              <Text style={{ color: theme.colors.statusWarning, fontSize: 12, lineHeight: 18 }}>
                {t("sshRoutes.eachTargetHostStoresItsOwnSsh", { currentHostLabel })}
              </Text>
            </View>
          ) : (
            <>
              {routes.length > 0 ? (
                <View style={styles.field}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                    {t("sshRoutes.savedSourceRoutesOnThisHost")}
                  </Text>
                  {routes.map((r) => {
                    const hostLabel =
                      hosts.find((h) => h.serverId === r.serverId)?.label ?? r.serverId;
                    return (
                      <View
                        key={r.serverId}
                        style={[
                          styles.routeCard,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor:
                              serverId === r.serverId ? theme.colors.accent : theme.colors.border,
                          },
                        ]}
                      >
                        <View style={styles.rowBetween}>
                          <View style={{ flex: 1, gap: 2 }}>
                            <Text
                              style={{
                                color: theme.colors.foreground,
                                fontSize: 13,
                                fontWeight: "600",
                              }}
                            >
                              {hostLabel} ({r.serverId})
                            </Text>
                            <Text
                              style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}
                            >
                              SSH: {r.sshHost}
                              {r.socksProxy
                                ? t("sshRoutes.existingProxy", { socksProxy: r.socksProxy })
                                : t("sshRoutes.automaticSshSocks5")}
                              {r.container ? ` · Docker: ${r.container}` : ""}
                            </Text>
                          </View>
                          <View style={styles.chipsRow}>
                            <ActionButton
                              label={t("account.edit")}
                              variant="outline"
                              size="sm"
                              theme={theme}
                              onPress={() => fillForm(r)}
                            />
                            <ActionButton
                              label={t("account.delete")}
                              variant="ghost"
                              size="sm"
                              disabled={saving}
                              theme={theme}
                              onPress={() => void handleDelete(r.serverId)}
                            />
                          </View>
                        </View>
                      </View>
                    );
                  })}
                </View>
              ) : null}

              {otherHosts.length > 0 ? (
                <View style={styles.field}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                    {t("sshRoutes.chooseASourceHostForExampleA")}
                  </Text>
                  <View style={styles.chipsRow}>
                    {otherHosts.map((h) => {
                      const active = serverId === h.serverId;
                      return (
                        <Pressable
                          key={h.serverId}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => {
                            const existing = routes.find((r) => r.serverId === h.serverId);
                            if (existing) fillForm(existing);
                            else setServerId(h.serverId);
                          }}
                          style={[
                            styles.chip,
                            {
                              backgroundColor: active
                                ? theme.colors.surface2
                                : theme.colors.surface0,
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
                            style={{
                              minWidth: 0,
                              flexShrink: 1,
                              fontSize: 12,
                              color: active
                                ? theme.colors.foreground
                                : theme.colors.foregroundMuted,
                            }}
                          >
                            {h.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              <View style={styles.grid2}>
                <View style={styles.halfField}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                    {t("sshRoutes.sourceHostServerId")}
                  </Text>
                  <TextInput
                    value={serverId}
                    onChangeText={setServerId}
                    placeholder={t("sshRoutes.exampleSrvExampleSource")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={inputStyle}
                  />
                </View>
                <View style={styles.halfField}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                    {t("sshRoutes.sshHostAliasSshhost")}
                  </Text>
                  <TextInput
                    value={sshHost}
                    onChangeText={setSshHost}
                    placeholder={t("sshRoutes.aliasFromSshConfigSuchAsRelay")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={inputStyle}
                  />
                </View>
              </View>

              <View style={styles.field}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  {t("sshRoutes.existingLocalSocks5OrHttpTunnelOptional")}
                </Text>
                <TextInput
                  value={socksProxy}
                  onChangeText={setSocksProxy}
                  placeholder={t("sshRoutes.exampleSocks512700117891")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={inputStyle}
                />
              </View>

              <Pressable
                accessibilityRole="button"
                onPress={() => setShowCodexFields((prev) => !prev)}
                style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 4 }}
              >
                <Icon
                  name={showCodexFields ? "ChevronDown" : "ChevronRight"}
                  size={15}
                  color={theme.colors.foregroundMuted}
                />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {t("sshRoutes.codexSourceContainerSettingsOnlyForSharing")}
                </Text>
              </Pressable>

              {showCodexFields ? (
                <View
                  style={[
                    styles.routeCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <View style={styles.grid2}>
                    <View style={styles.halfField}>
                      <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                        {t("sshRoutes.sourceDockerContainerNameContainer")}
                      </Text>
                      <TextInput
                        value={container}
                        onChangeText={setContainer}
                        placeholder={t("sshRoutes.examplePaseoDaemon")}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={inputStyle}
                      />
                    </View>
                    <View style={styles.halfField}>
                      <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                        {t("sshRoutes.containerUserContaineruser")}
                      </Text>
                      <TextInput
                        value={containerUser}
                        onChangeText={setContainerUser}
                        placeholder="paseo"
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={inputStyle}
                      />
                    </View>
                    <View style={styles.halfField}>
                      <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                        {t("sshRoutes.containerHomeDirectoryContainerhome")}
                      </Text>
                      <TextInput
                        value={containerHome}
                        onChangeText={setContainerHome}
                        placeholder="/home/paseo"
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={inputStyle}
                      />
                    </View>
                    <View style={styles.halfField}>
                      <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                        {t("sshRoutes.hostMountDirectoryVolumehome")}
                      </Text>
                      <TextInput
                        value={volumeHome}
                        onChangeText={setVolumeHome}
                        placeholder={t("sshRoutes.exampleOptPaseoHome")}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={inputStyle}
                      />
                    </View>
                    <View style={styles.halfField}>
                      <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                        {t("sshRoutes.containerUidGidOwner")}
                      </Text>
                      <TextInput
                        value={owner}
                        onChangeText={setOwner}
                        placeholder="1000:1000"
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={inputStyle}
                      />
                    </View>
                    <View style={styles.halfField}>
                      <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                        {t("sshRoutes.localCodexPathExecutorOptional")}
                      </Text>
                      <TextInput
                        value={executor}
                        onChangeText={setExecutor}
                        placeholder={t("sshRoutes.leaveBlankToDetectAutomatically")}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={inputStyle}
                      />
                    </View>
                  </View>
                </View>
              ) : null}

              {testResult ? (
                <View
                  style={[
                    styles.banner,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: testResult.ok
                        ? theme.colors.statusSuccess
                        : theme.colors.statusWarning,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: testResult.ok
                        ? theme.colors.statusSuccess
                        : theme.colors.statusWarning,
                      fontSize: 12,
                      lineHeight: 18,
                    }}
                  >
                    {translateDiagnostic(t, testResult.message)}
                  </Text>
                </View>
              ) : null}

              {error ? (
                <View
                  style={[
                    styles.banner,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.statusDanger,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                    {translateDiagnostic(t, error)}
                  </Text>
                </View>
              ) : null}

              <View style={styles.footer}>
                <ActionButton
                  label={t("sshRoutes.clearForm")}
                  variant="ghost"
                  size="sm"
                  disabled={saving || testing || loading}
                  theme={theme}
                  onPress={resetForm}
                />
                <ActionButton
                  label={t("sshRoutes.testSshRoute")}
                  icon="Activity"
                  variant="outline"
                  size="md"
                  loading={testing}
                  disabled={saving || loading}
                  theme={theme}
                  onPress={() => void handleTest()}
                />
                <ActionButton
                  label={t("sshRoutes.saveRoute")}
                  icon="Check"
                  variant="primary"
                  size="md"
                  loading={saving}
                  disabled={testing || loading}
                  theme={theme}
                  onPress={() => void handleSave()}
                />
              </View>
            </>
          )}
        </View>
      </Modal.Content>
    </Modal>
  );
}
