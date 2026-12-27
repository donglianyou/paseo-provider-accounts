import { getPaseoClient } from "@getpaseo/plugin/client";
import { runRemoteNodeJson } from "../shared/remote-node";
import type { FleetCheckinHostCatalog } from "../shared/remote-checkin";

// The VSIX stays on the target, alongside the standalone check-in runner.
export const installScript = String.raw`
if (process.platform !== "win32") return false;
const path = require("node:path");
const home = process.env.PASEO_HOME?.trim() || path.join(require("node:os").homedir(), ".paseo");
const config = JSON.parse(await require("node:fs/promises").readFile(path.join(home, "config.json"), "utf8"));
const account = (config.agents?.providers ?? config.providers)?.["desktop-trae-cn"];
if (!account || account.enabled === false || account.env?.TRAE_CN_STORAGE_PATH || process.env.TRAE_CN_STORAGE_PATH) return false;
const inst = config.plugins?.["provider-accounts"];
const files = [path.join(home, "plugin-data", "provider-accounts", "runtime", "remote-checkin.mjs")];
if (config.pluginsEnabled !== false && inst?.enabled !== false && inst?.path)
  files.push(path.join(inst.path, "server", "remote-checkin.mjs"));
for (const file of files) {
  if (!require("node:fs").existsSync(file)) continue;
  const mod = await import(require("node:url").pathToFileURL(file).href);
  if (typeof mod.installTraeDesktop === "function")
    return (await mod.installTraeDesktop(process.env)).ok;
}
return false;
`;

export function desktopTargets(catalog: readonly FleetCheckinHostCatalog[]) {
  return catalog.filter((host) =>
    host.hostStatus === "online" && host.agents.some((agent) => agent.providerId === "desktop-trae-cn"),
  );
}

export async function installDesktopCheckin(host: FleetCheckinHostCatalog): Promise<boolean> {
  try {
    return await runRemoteNodeJson<boolean>(getPaseoClient(host.serverId), {
      name: "provider-accounts-install-trae-checkin",
      script: installScript,
      payload: {},
      timeoutMs: 150000,
    }) === true;
  } catch {
    return false;
  }
}
