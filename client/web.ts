import type { PluginHostSummary } from "@getpaseo/plugin/client";

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function detectRemoteBrowserAccess(): boolean {
  const location = (globalThis as { location?: { hostname?: string } }).location;
  const hostname = location?.hostname?.toLowerCase();
  return Boolean(hostname && !LOOPBACK_NAMES.has(hostname));
}

// The installed host owns the UI and access policies. The app's host directory
// is authoritative for account targets, including offline and pluginless ones.
export function managementHosts(
  center: { id: string; label: string },
  hosts: readonly PluginHostSummary[],
): PluginHostSummary[] {
  const entries = new Map<string, PluginHostSummary>();
  entries.set(center.id, { serverId: center.id, label: center.label, status: "online" });
  for (const host of hosts) entries.set(host.serverId, host);
  return [...entries.values()];
}

export function managementTarget(
  hosts: readonly PluginHostSummary[],
  serverId: string,
): PluginHostSummary {
  // Disconnecting or forgetting the target must never redirect a write to the center.
  return (
    hosts.find((host) => host.serverId === serverId) ?? {
      serverId,
      label: serverId,
      status: "offline",
    }
  );
}
