import { Linking } from "react-native";
import { getPaseoClient } from "@getpaseo/plugin/client";
import type { PluginHostSummary, PluginSidebarItemProps } from "@getpaseo/plugin/client";

const LOCAL_DAEMON_ORIGIN = "http://127.0.0.1:6767";
const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

export async function findBrowserHost(
  platform: PluginSidebarItemProps["layout"]["platform"],
  hosts: readonly PluginHostSummary[],
): Promise<string | null> {
  const { location } = globalThis as {
    location?: { protocol: string; hostname: string; origin: string };
  };
  if (platform !== "web" || !location || !["http:", "https:"].includes(location.protocol)) {
    return null;
  }

  const origin = LOOPBACK_NAMES.has(location.hostname) ? location.origin : LOCAL_DAEMON_ORIGIN;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2000);
  try {
    const options = {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal: controller.signal,
    } as const;
    const response = await fetch(`${origin}/api/status`, options);
    if (!response.ok) return null;
    const status: { status?: unknown; serverId?: unknown } | null = await response.json();
    return status?.status === "server_info"
      ? (hosts.find((host) => host.serverId === status.serverId)?.serverId ?? null)
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export function detectRemoteBrowserAccess(): boolean {
  const loc = (globalThis as { location?: { hostname?: string } }).location;
  const hostname = loc?.hostname?.toLowerCase() ?? "";
  if (!hostname) return false;
  return !LOOPBACK_NAMES.has(hostname) && hostname !== "::1";
}

export async function openBrowserHostAccounts(serverId: string, quotaProvider?: string): Promise<boolean> {
  const { location } = globalThis as { location?: { assign(path: string): void } };
  if (!location?.assign && !quotaProvider) return false;
  try {
    const { config } = await getPaseoClient(serverId).config.get();
    const plugin = config.plugins?.["provider-accounts"];
    if (!config.pluginsEnabled || !plugin || plugin.enabled === false) return false;
    // A plugin RPC belongs to its installation. Open the target account's own screen to run it there.
    const params = quotaProvider ? `?param.quotaProvider=${encodeURIComponent(quotaProvider)}` : "";
    const path = `/h/${encodeURIComponent(serverId)}/plugin/provider-accounts/surface/accounts${params}`;
    if (location?.assign) location.assign(path);
    else await Linking.openURL(`paseo://${path}`);
    return true;
  } catch {
    return false;
  }
}
