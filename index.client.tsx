import {
  useHosts,
  useTranslation,
  type PluginClientContext,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useCallback, useRef } from "react";
import { findBrowserHost, openBrowserHostAccounts } from "./client/web";
import { messages } from "./client/messages";
import { AccountsScreen, AccountsSettingsScreen } from "./client/manager-screen";

function AccountsSidebarItem({ currentScreen, host, layout, openScreen }: PluginSidebarItemProps) {
  const { t } = useTranslation(messages);
  const hosts = useHosts();
  const opening = useRef(false);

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
