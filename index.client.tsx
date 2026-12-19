import {
  useHosts,
  useRpc,
  useTranslation,
  type PluginClientContext,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef } from "react";
import { findBrowserHost, openBrowserHostAccounts } from "./client/web";
import { messages } from "./client/messages";
import { AccountsScreen, AccountsSettingsScreen } from "./client/manager-screen";

import {
  beginFleetRunRpc,
  endFleetRunRpc,
  getRuntimeBundleRpc,
  reserveRemoteCheckinRpc,
  saveFleetCheckinRpc,
} from "./shared/contracts";
import { runScheduledRemoteCheckin } from "./client/remote-checkin";
import { stageRuntimeBundleViaPaseoClient } from "./client/remote-exec";

function AccountsSidebarItem({ currentScreen, host, layout, openScreen }: PluginSidebarItemProps) {
  const { t } = useTranslation(messages);
  const hosts = useHosts();
  const opening = useRef(false);
  const beginFleetRun = useRpc(beginFleetRunRpc);
  const endFleetRun = useRpc(endFleetRunRpc);
  const reserve = useRpc(reserveRemoteCheckinRpc);
  const save = useRpc(saveFleetCheckinRpc);
  const getBundle = useRpc(getRuntimeBundleRpc);
  const currentHosts = useRef(hosts);
  currentHosts.current = hosts;

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const sweep = async () => {
      let bundle: Awaited<ReturnType<typeof getBundle>> | undefined;
      for (const target of currentHosts.current) {
        if (stopped) return;
        if (target.serverId === host.id || target.status !== "online") continue;
        try {
          const state = await reserve({ serverId: target.serverId });
          if (!state || stopped) continue;
          const result = await runScheduledRemoteCheckin(
            target,
            { id: host.id, label: host.label },
            state,
            async () => {
              bundle ??= await getBundle({});
              await stageRuntimeBundleViaPaseoClient(target.serverId, bundle);
            },
          );
          if (result) await save({ hosts: [result], checkedAt: result.checkedAt });
        } catch {
          // The scheduling host may have disconnected. Retry on the next tick.
        }
      }
    };
    const tick = async () => {
      const runId = await beginFleetRun({}).catch(() => null);
      try {
        if (runId && !stopped) await sweep();
      } finally {
        if (runId) await endFleetRun({ runId }).catch(() => undefined);
        if (!stopped) timer = setTimeout(tick, 5 * 60 * 1000);
      }
    };
    timer = setTimeout(tick, 45_000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [host.id, host.label, reserve, save, getBundle, beginFleetRun, endFleetRun]);

  const openAccounts = useCallback(async () => {
    if (opening.current) return;
    opening.current = true;
    try {
      const serverId = await findBrowserHost(layout.platform, hosts);
      if (serverId && serverId !== host.id && (await openBrowserHostAccounts(serverId))) return;
      openScreen({
        screenId: "accounts",
        ...(serverId && serverId !== host.id
          ? { params: { sourceHostId: host.id, targetHostId: serverId } }
          : {}),
      });
    } finally {
      opening.current = false;
    }
  }, [host.id, hosts, layout.platform, openScreen]);

  return (
    <SidebarRow
      icon="KeyRound"
      label={t("navigation.accounts")}
      active={currentScreen?.screenId === "accounts"}
      onPress={openAccounts}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "accounts",
    title: messages.message("navigation.title"),
    Component: AccountsScreen,
  });

  client.addSidebarHeaderItem({
    id: "accounts",
    title: messages.message("navigation.accounts"),
    Component: AccountsSidebarItem,
  });

  client.addSettingsScreen({
    id: "accounts",
    title: messages.message("navigation.title"),
    icon: "KeyRound",
    Component: AccountsSettingsScreen,
  });

  client.addCommandCenterItem({
    id: "open-accounts",
    title: messages.message("navigation.command"),
    icon: "KeyRound",
    keywords: [
      "codex",
      "claude",
      "antigravity",
      "account",
      "provider",
      "relay",
      "login",
      "账号",
      "中转",
      "登录",
    ],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "accounts" });
    },
  });

  return () => {};
}
