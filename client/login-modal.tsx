import { translateDiagnostic } from "./diagnostics";
import { messages } from "./messages";
import { useTranslation } from "@getpaseo/plugin/client";
import { useState } from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { StyleSheet, Text, View } from "react-native";
import type { LoginJobSnapshot } from "../shared/contracts";
import { accountModalLayout, ActionButton, StatusPill } from "./ui-kit";

const loginStyles = StyleSheet.create({
  container: {
    gap: 16,
  },
  statusHeader: {
    flexWrap: "wrap",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  message: {
    fontSize: 13,
    lineHeight: 20,
  },
  codeCard: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 16,
    alignItems: "center",
    gap: 10,
  },
  codeText: {
    fontSize: 24,
    fontWeight: "700",
    letterSpacing: 3,
  },
  urlBox: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  urlText: {
    fontSize: 12,
    lineHeight: 17,
  },
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  logBox: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 10,
  },
  logText: {
    fontSize: 11,
    lineHeight: 16,
  },
  footer: {
    flexWrap: "wrap",
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
  },
});

export interface LoginModalProps {
  open: boolean;
  accountLabel: string;
  targetHostLabel: string;
  isolatedDir?: string | null;
  isRemoteAccess: boolean;
  loginMethod: "browser" | "device" | "relogin" | "relogin-device";
  job: LoginJobSnapshot | null;
  theme: PluginTheme;
  onSubmitAuthCode?: (code: string) => Promise<void
>;
  onRetry?: () => void;
  onSwitchToDevice?: () => void;
  onCancel: () => void;
  onClose: () => void;
}

export function LoginModal({
  open,
  accountLabel,
  targetHostLabel,
  isolatedDir,
  isRemoteAccess,
  loginMethod,
  job,
  theme,
  onRetry,
  onSubmitAuthCode,
  onSwitchToDevice,
  onCancel,
  onClose,
}: LoginModalProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const isDeviceFlow =
    loginMethod === "device" || loginMethod === "relogin-device" || Boolean(job?.deviceCode);

  const [code, setCode] = useState("");
  const [showManualInput, setShowManualInput] = useState(false);
  const [showOutput, setShowOutput] = useState(false);
  const [submittingAuthCode, setSubmittingAuthCode] = useState(false);
  const isAuthCodeFlow =
    !isDeviceFlow && Boolean(job?.awaitingAuthCode || job?.authCodeSubmitted || showManualInput);
  const inputVisible = isAuthCodeFlow && job?.status === "running";
  const busy = Boolean(submittingAuthCode || job?.authCodeSubmitted);
  const submit = async () => {
    if (!inputVisible || !code.trim() || busy || !onSubmitAuthCode) return;
    setSubmittingAuthCode(true);
    try {
      await onSubmitAuthCode(code);
      setCode("");
    } catch (err) {
      toast.error(err instanceof Error ? translateDiagnostic(t, err.message) : t("login.couldNotSubmitAuthorizationCode"));
    } finally {
      setSubmittingAuthCode(false);
    }
  };

  const handleCopy = async (text: string, label: string) => {
    try {
      await copyText(text);
      toast.show(t("login.copied", { label }), { variant: "success" });
    } catch {
      toast.error(t("login.couldNotCopySelectAndCopyIt", { label }));
    }
  };

  const handleOpenUrl = async (url: string) => {
    try {
      await openExternalUrl(url);
    } catch {
      toast.error(t("login.couldNotOpenTheBrowserCopyAnd"));
    }
  };

  const pill =
    job?.status === "succeeded"
      ? { label: t("login.signedInSuccessfully"), tone: "success" as const }
      : job?.status === "failed"
        ? { label: t("login.signInFailed"), tone: "danger" as const }
        : job?.status === "canceled"
          ? { label: t("login.canceled"), tone: "muted" as const }
          : { label: t("login.waitingForAuthorization"), tone: "accent" as const };

  return (
    <Modal
      title={t("login.signInOn", { targetHostLabel, accountLabel })}
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          if (job?.status === "running") onCancel();
          else onClose();
        }
      }}
    >
      <Modal.Content {...accountModalLayout} style={{ backgroundColor: theme.colors.surface1 }}>
        <View style={loginStyles.container}>
          <View
            style={[
              loginStyles.urlBox,
              {
                backgroundColor: theme.colors.surface0,
                borderColor:
                  !isAuthCodeFlow && !isDeviceFlow && isRemoteAccess
                    ? theme.colors.statusWarning
                    : theme.colors.accent,
              },
            ]}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon
                name={!isAuthCodeFlow && !isDeviceFlow && isRemoteAccess ? "AlertTriangle" : "Server"}
                size={14}
                color={
                  !isAuthCodeFlow && !isDeviceFlow && isRemoteAccess
                    ? theme.colors.statusWarning
                    : theme.colors.accent
                }
              />
              <Text
                style={{
                  flexShrink: 1,
                  color: theme.colors.foreground,
                  fontSize: 13,
                  fontWeight: "600",
                }}
              >
                {t("login.credentialsAreSavedOn", {
                  targetHostLabel,
                  value: isolatedDir ? ` (${isolatedDir})` : "",
                })}
              </Text>
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              {isDeviceFlow
                ? t("login.completeAuthorizationInABrowserOnAny", { targetHostLabel })
                : isAuthCodeFlow
                  ? t("login.completeVerificationInYourBrowserCredentialsAre")
                  : isRemoteAccess
                    ? t("login.browserSignInUsesALocalhostCallback", { targetHostLabel })
                    : t("login.openTheLinkInABrowserOn", { targetHostLabel })}
            </Text>
            {!isAuthCodeFlow && !isDeviceFlow && onSwitchToDevice && job?.status === "running" ? (
              <View style={loginStyles.row}>
                <ActionButton
                  label={t("login.useDeviceCodeSignIn")}
                  icon="Smartphone"
                  variant="primary"
                  size="sm"
                  theme={theme}
                  onPress={onSwitchToDevice}
                />
              </View>
            ) : null}
          </View>

          <View style={loginStyles.statusHeader}>
            <StatusPill label={pill.label} tone={pill.tone} theme={theme} />
            {job?.status === "running" ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t("login.statusUpdatesWhenAuthorizationCompletes")}
              </Text>
            ) : null}
          </View>

          <Text style={[loginStyles.message, { color: theme.colors.foreground }]}>
            {job ? translateDiagnostic(t, job.message) : t("login.startingSignIn")}
          </Text>

          {job?.deviceCode ? (
            <View
              style={[
                loginStyles.codeCard,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.accent,
                },
              ]}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t("login.oneTimeDeviceCode")}
              </Text>
              <Text selectable style={[loginStyles.codeText, { color: theme.colors.foreground }]}>
                {job.deviceCode}
              </Text>
              <ActionButton
                label={t("login.copyDeviceCode")}
                icon="Copy"
                variant="primary"
                size="md"
                theme={theme}
                onPress={() => void handleCopy(job.deviceCode ?? "", t("login.deviceCode"))}
              />
            </View>
          ) : null}

          {job?.authUrl ? (
            <View
              style={[
                loginStyles.urlBox,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t("login.authorizationLink")}
              </Text>
              <Text
                selectable
                numberOfLines={isAuthCodeFlow ? 3 : undefined}
                ellipsizeMode="middle"
                style={[loginStyles.urlText, { color: theme.colors.foreground }]}
              >
                {job.authUrl}
              </Text>
              <View style={loginStyles.row}>
                <ActionButton
                  label={t("login.openInBrowser")}
                  icon="ExternalLink"
                  variant={job.deviceCode ? "secondary" : "primary"}
                  theme={theme}
                  onPress={() => void handleOpenUrl(job.authUrl ?? "")}
                />
                <ActionButton
                  label={t("login.copyLink")}
                  icon="Copy"
                  variant="outline"
                  theme={theme}
                  onPress={() => void handleCopy(job.authUrl ?? "", t("login.link"))}
                />
                {job.status === "running" && !isDeviceFlow && !isAuthCodeFlow && onSubmitAuthCode ? (
                  <ActionButton
                    label={t("login.enterAuthorizationCode")}
                    variant="ghost"
                    size="sm"
                    theme={theme}
                    onPress={() => setShowManualInput(true)}
                  />
                ) : null}
              </View>
            </View>
          ) : null}

          {inputVisible && onSubmitAuthCode ? (
            <View
              style={[
                loginStyles.urlBox,
                { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <View style={loginStyles.row}>
                <Icon name="KeyRound" size={16} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>
                  {t("login.completeSignInWithAnAuthorizationCode")}
                </Text>
              </View>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
                {t("login.afterVerifyingInTheBrowserPasteThe")}
              </Text>
              <TextInput
                value={code}
                onChangeText={setCode}
                editable={!busy}
                placeholder={t("login.pasteTheAuthorizationCodeFromYourBrowser")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={{
                  color: theme.colors.foreground,
                  borderWidth: 1,
                  minHeight: 44,
                  borderRadius: 6,
                  padding: 8,
                  borderColor: theme.colors.border,
                }}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="done"
                onSubmitEditing={() => void submit()}
              />
              <View style={loginStyles.row}>
                <ActionButton
                  label={t("login.confirmAuthorization")}
                  variant="primary"
                  theme={theme}
                  loading={busy}
                  disabled={!code.trim()}
                  onPress={() => void submit()}
                />
                {code && !busy ? (
                  <ActionButton
                    label={t("editor.clear")}
                    variant="ghost"
                    theme={theme}
                    onPress={() => setCode("")}
                  />
                ) : null}
              </View>
            </View>
          ) : null}

          {inputVisible && job?.outputTail ? (
            <ActionButton
              label={showOutput ? t("login.hideCliOutput") : t("login.showRawCliOutput")}
              variant="ghost"
              size="sm"
              theme={theme}
              onPress={() => setShowOutput(!showOutput)}
            />
          ) : null}

          {job?.outputTail && (!inputVisible || showOutput) ? (
            <View
              style={[
                loginStyles.logBox,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 6 }}>
                <Icon name="Terminal" size={12} color={theme.colors.foregroundMuted} />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {t("login.cliSignInOutput")}
                </Text>
              </View>
              <Text
                selectable
                style={[loginStyles.logText, { color: theme.colors.foregroundMuted }]}
              >
                {job.outputTail.trim()}
              </Text>
            </View>
          ) : null}

          <View style={loginStyles.footer}>
            {(job?.status === "failed" || job?.status === "canceled") && onRetry ? (
              <ActionButton label={t("account.signInAgain")} variant="outline" theme={theme} onPress={onRetry} />
            ) : null}
            {job?.status === "running" ? (
              <ActionButton
                label={t("login.cancelSignIn")}
                icon="X"
                variant="outline"
                size="md"
                theme={theme}
                onPress={onCancel}
              />
            ) : (
              <ActionButton
                label={t("login.done")}
                icon="Check"
                variant="primary"
                size="md"
                theme={theme}
                onPress={onClose}
              />
            )}
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
