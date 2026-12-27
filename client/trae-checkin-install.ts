import { getPaseoClient } from "@getpaseo/plugin/client";
import { z } from "zod";
import type { Translate } from "./messages";
import { isTransientHostError } from "../shared/remote-exec";
import { runDesktopSetup, type FleetCheckinHostCatalog } from "../shared/remote-checkin";

const InstallReply = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), version: z.string().regex(/^\d+\.\d+\.\d+$/).optional() }),
  z.object({
    ok: z.literal(false),
    code: z.enum(["platform", "account"]).optional(),
    message: z.string().max(220).optional(),
  }),
]);

export type DesktopInstallResult =
  | { ok: true; version?: string }
  | { ok: false; code: "platform" | "account" | "runtime" | "timeout" | "permission" |
      "node" | "offline" | "transport" | "desktop"; message?: string };

export function desktopTargets(catalog: readonly FleetCheckinHostCatalog[]) {
  const online = catalog.filter((host) =>
    host.hostStatus === "online" && host.agents.some((agent) => agent.providerId === "desktop-trae-cn"),
  );
  return [...new Map(online.map((host) => [host.serverId, host])).values()];
}

// Transport exceptions can contain the full command line or provider environment.
// Show only the failure category. The desktop runner returns its own safe message.
function transportFailure(error: unknown): DesktopInstallResult {
  const message = error instanceof Error ? error.message : String(error);
  if (isTransientHostError(error)) return { ok: false, code: "offline" };
  if (/timed? ?out|ETIMEDOUT|deadline/i.test(message)) return { ok: false, code: "timeout" };
  if (/access denied|permission|EACCES|EPERM|forbidden/i.test(message)) return { ok: false, code: "permission" };
  if (/node(\.exe)?.{0,30}(not found|ENOENT|not recognized)|ENOENT.*node/i.test(message))
    return { ok: false, code: "node" };
  return { ok: false, code: "transport" };
}

export async function installDesktopCheckin(
  host: FleetCheckinHostCatalog,
  ensureRuntime: (serverId: string) => Promise<void>,
): Promise<DesktopInstallResult> {
  let staging = false;
  try {
    const result = await runDesktopSetup(getPaseoClient, host.serverId, "install", async (id) => {
      staging = true;
      await ensureRuntime(id);
      staging = false;
    });
    if (z.object({ needsRuntime: z.literal(true) }).safeParse(result).success)
      return { ok: false, code: "runtime" };
    const reply = InstallReply.safeParse(result);
    if (!reply.success) return { ok: false, code: "transport" };
    if (reply.data.ok) return reply.data;
    return { ok: false, code: reply.data.code ?? "desktop", message: reply.data.message };
  } catch (error) {
    return staging ? { ok: false, code: "runtime" } : transportFailure(error);
  }
}

export function formatDesktopInstall(hosts: string, result: DesktopInstallResult | undefined, t: Translate) {
  if (!result) return t("checkin.traeInstalling", { hosts });
  if (result.ok) {
    const version = result.version ? " v" + result.version : "";
    return t("checkin.traeInstalled", { hosts, version });
  }
  const messages = {
    account: "checkin.traeInstallAccount",
    platform: "checkin.traeInstallPlatform",
    runtime: "checkin.traeInstallRuntime",
    timeout: "checkin.traeInstallTimeout",
    permission: "checkin.traeInstallPermission",
    node: "checkin.traeInstallNode",
    offline: "checkin.traeInstallOffline",
    transport: "checkin.traeInstallTransport",
    desktop: "checkin.traeInstallDesktop",
  } as const;
  const reason = result.message || t(messages[result.code]);
  return t("checkin.traeInstallFailed", { hosts, reason });
}
