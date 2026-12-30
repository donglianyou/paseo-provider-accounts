import type { PluginTheme } from "@getpaseo/plugin";
import { getPaseoClient, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  resetCardsRpc,
  resetScheduleRpc,
  type ResetTarget,
  type ResetView,
} from "../shared/contracts";
import operations from "../shared/operations.json";
import { remoteReset } from "../shared/remote-node";
import { messages } from "./messages";
import { ActionButton } from "./ui-kit";

interface Props {
  target: ResetTarget;
  label: string;
  theme: PluginTheme;
  ensureRuntime: (serverId: string) => Promise<void>;
  refresh: () => Promise<void>;
  disabled: boolean;
}

export function ResetControls({ target, label, theme, ensureRuntime, refresh, disabled }: Props) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const local = useRpc(resetCardsRpc);
  const schedule = useRpc(resetScheduleRpc);
  const [view, setView] = useState<ResetView | null>(null);
  const [minutes, setMinutes] = useState(operations.timers.resetMinutes.initial);
  const [auto, setAuto] = useState(false);
  const [confirm, setConfirm] = useState<"use" | "enable" | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const pending = useRef(false);
  const { provider, serverId } = target;

  const execute = useCallback(
    async (input: Parameters<typeof local>[0]) => {
      if (!serverId) return local(input);
      await ensureRuntime(serverId);
      return remoteReset(getPaseoClient(serverId), input);
    },
    [serverId, local, ensureRuntime],
  );

  useEffect(() => {
    let active = true;
    async function load() {
      const [cards, settings] = await Promise.allSettled([
        execute({ provider, action: "read" }),
        schedule({ provider, serverId }),
      ]);
      if (!active) return;
      if (cards.status === "fulfilled") setView(cards.value);
      if (settings.status === "fulfilled") {
        setMinutes(settings.value.intervalMinutes ?? operations.timers.resetMinutes.initial);
        setAuto(Boolean(settings.value.identity));
        if (
          settings.value.failed ||
          (settings.value.identity &&
            (cards.status !== "fulfilled" || cards.value?.identity !== settings.value.identity))
        )
          setError(t("account.resetAutoFailed"));
      }
      if (cards.status === "rejected" || settings.status === "rejected")
        setError(t("account.resetUnavailable"));
      setLoading(false);
    }
    void load();
    return () => {
      active = false;
    };
  }, [provider, serverId, execute, schedule, t]);

  async function submit(action: "use" | "enable" | "disable") {
    if (pending.current || disabled) return;
    pending.current = true;
    setLoading(true);
    setConfirm(null);
    setError("");
    try {
      if (action === "use") {
        if (!view?.card) return;
        const result = await execute({
          provider,
          action,
          card: view.card,
          identity: view.identity,
        });
        if (!result?.used) throw new Error();
        setView(result);
        toast.show(t("account.resetDone"), { variant: "success" });
        await refresh();
      } else {
        const settings = await schedule({
          ...target,
          enabled: action === "enable",
          identity: view?.identity,
        });
        setAuto(Boolean(settings.identity));
      }
    } catch {
      if (action === "use") setView(null);
      setError(t(action === "use" ? "account.resetUnconfirmed" : "account.resetAutoFailed"));
    } finally {
      setLoading(false);
      pending.current = false;
    }
  }

  if (!loading && !view && !auto && !error) return null;
  const muted = { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18, maxWidth: "100%" as const };
  const confirmation = { ...muted, width: "100%" as const };
  const failure = { width: "100%" as const, color: theme.colors.statusDanger };
  return (
    <View style={{
      flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between",
      gap: 8, paddingTop: 10, borderTopWidth: 1, borderTopColor: theme.colors.border,
    }}>
      {loading ? <Text style={muted}>{t("account.checking")}</Text> : null}
      {view ? (
        <Text style={muted}>
          {t("account.resetCards", { count: view.count })}
          {view.expiresAt
            ? " · " +
              t("account.resetExpiry", { time: new Date(view.expiresAt).toLocaleString(locale) })
            : ""}
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityLiveRegion="polite" style={failure}>
          {error}
        </Text>
      ) : null}
      {confirm ? (
        <Text style={confirmation}>
          {t(confirm === "use" ? "account.resetConfirm" : "account.resetAutoConfirm", { label, minutes })}
        </Text>
      ) : null}
      <View style={{ maxWidth: "100%", flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {confirm ? (
          <>
            <ActionButton
              theme={theme}
              disabled={disabled || loading}
              variant="primary"
              label={t(confirm === "use" ? "account.resetUse" : "account.resetEnable")}
              onPress={() => void submit(confirm)}
            />
            <ActionButton
              theme={theme}
              label={t("account.cancel")}
              onPress={() => setConfirm(null)}
            />
          </>
        ) : (
          <>
            {view?.card ? (
              <ActionButton
                theme={theme}
                disabled={disabled || loading}
                label={t("account.resetUse")}
                onPress={() => setConfirm("use")}
              />
            ) : null}
            {view || auto ? (
              <ActionButton
                theme={theme}
                disabled={disabled || loading}
                label={t(auto ? "account.resetDisable" : "account.resetEnable")}
                onPress={() => (auto ? void submit("disable") : setConfirm("enable"))}
              />
            ) : null}
          </>
        )}
      </View>
    </View>
  );
}
