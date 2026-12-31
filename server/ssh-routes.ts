import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import {
  normalizeProxyAddress,
  type SshRouteTestResult,
  type SshSourceRoute,
} from "../shared/contracts";
import { probeTcpPort } from "./accounts";

function probeSocks5Greeting(
  host: string,
  port: number,
  timeoutMs = 1500,
): Promise<{ ok: boolean; latencyMs: number | null; reason?: string }> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let buf = Buffer.alloc(0);
    const sock = net.createConnection({ host, port });
    const done = (result: { ok: boolean; latencyMs: number | null; reason?: string }) => {
      if (settled) return;
      settled = true;
      sock.removeAllListeners();
      sock.destroy();
      resolve(result);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => {
      sock.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 2) return;
      if (buf[0] === 0x05 && buf[1] === 0x00) {
        done({ ok: true, latencyMs: Math.max(1, Date.now() - startedAt) });
      } else {
        done({ ok: false, latencyMs: null, reason: `Non-standard SOCKS5 response (${buf[0]},${buf[1]})` });
      }
    });
    sock.once("timeout", () => done({ ok: false, latencyMs: null, reason: "SOCKS5 handshake timed out" }));
    sock.once("error", (err) => done({ ok: false, latencyMs: null, reason: err.message }));
    sock.once("close", () => done({ ok: false, latencyMs: null, reason: "Connection closed before handshake completed" }));
  });
}

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const SAFE_SSH_HOST = /^[a-zA-Z0-9][a-zA-Z0-9._@:-]*$/;

interface RawRouteRecord {
  sshHost?: string;
  container?: string;
  containerUser?: string;
  containerHome?: string;
  volumeHome?: string;
  owner?: string;
  executor?: string;
  socksProxy?: string;
  [key: string]: unknown;
}

export function getSshRoutesFilePath(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "provider-accounts", "codex-source-routes.json");
}

async function readRawRoutesMap(): Promise<Record<string, RawRouteRecord>> {
  const filePath = getSshRoutesFilePath();
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, RawRouteRecord>;
    }
    throw new Error(`Invalid SSH routes file ${filePath}. Expected a JSON object.`);
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return {};
    }
    throw err;
  }
}

async function writeRawRoutesMap(map: Record<string, RawRouteRecord>): Promise<void> {
  const filePath = getSshRoutesFilePath();
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(map, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

function toPublicRoute(serverId: string, raw: RawRouteRecord): SshSourceRoute {
  return {
    serverId,
    sshHost: typeof raw.sshHost === "string" ? raw.sshHost : "",
    ...(typeof raw.container === "string" && raw.container.trim()
      ? { container: raw.container.trim() }
      : {}),
    ...(typeof raw.containerUser === "string" && raw.containerUser.trim()
      ? { containerUser: raw.containerUser.trim() }
      : {}),
    ...(typeof raw.containerHome === "string" && raw.containerHome.trim()
      ? { containerHome: raw.containerHome.trim() }
      : {}),
    ...(typeof raw.volumeHome === "string" && raw.volumeHome.trim()
      ? { volumeHome: raw.volumeHome.trim() }
      : {}),
    ...(typeof raw.owner === "string" && raw.owner.trim() ? { owner: raw.owner.trim() } : {}),
    ...(typeof raw.executor === "string" && raw.executor.trim()
      ? { executor: raw.executor.trim() }
      : {}),
    ...(typeof raw.socksProxy === "string" && raw.socksProxy.trim()
      ? { socksProxy: raw.socksProxy.trim() }
      : {}),
  };
}

export function missingAuthRoute(label: string, credential: string) {
  return new Error(
    `To sync the ${label} sign-in, deploy from the management host, configure SSH for the source or enter ${credential} on the target.`,
  );
}

export async function listSshRoutes(): Promise<{ filePath: string; routes: SshSourceRoute[] }> {
  const filePath = getSshRoutesFilePath();
  const map = await readRawRoutesMap();
  const routes: SshSourceRoute[] = [];
  for (const [serverId, entry] of Object.entries(map)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (typeof entry.sshHost !== "string" || !entry.sshHost.trim()) continue;
    routes.push(toPublicRoute(serverId, entry));
  }
  routes.sort((a, b) => a.serverId.localeCompare(b.serverId));
  return { filePath, routes };
}

function validateRouteInput(input: SshSourceRoute): SshSourceRoute {
  const serverId = input.serverId.trim();
  const sshHost = input.sshHost.trim();
  if (!SAFE_ID.test(serverId)) {
    throw new Error("Invalid source host Server ID (letters, numbers, underscores, and hyphens only).");
  }
  if (!SAFE_SSH_HOST.test(sshHost)) {
    throw new Error("Invalid SSH host alias (use a Host alias from ~/.ssh/config or user@host).");
  }

  const container = input.container?.trim() || undefined;
  const containerUser = input.containerUser?.trim() || undefined;
  const containerHome = input.containerHome?.trim() || undefined;
  const volumeHome = input.volumeHome?.trim() || undefined;
  const owner = input.owner?.trim() || undefined;
  const executor = input.executor?.trim() || undefined;
  const rawSocks = input.socksProxy?.trim() || undefined;
  const socksProxy = rawSocks ? (normalizeProxyAddress(rawSocks) ?? undefined) : undefined;

  if (container && !SAFE_ID.test(container)) {
    throw new Error("Invalid Docker container name.");
  }
  if (containerUser && !SAFE_ID.test(containerUser)) {
    throw new Error("Invalid container username.");
  }
  for (const [label, p] of [
    ["containerHome", containerHome],
    ["volumeHome", volumeHome],
  ] as const) {
    if (p && (!/^\/[a-zA-Z0-9_./-]+$/.test(p) || path.posix.normalize(p) !== p)) {
      throw new Error(`${label} must be a clean absolute path (for example /home/paseo).`);
    }
  }
  if (owner && !/^\d+:\d+$/.test(owner)) {
    throw new Error("Invalid container UID:GID format (for example 1000:1000).");
  }

  return {
    serverId,
    sshHost,
    ...(container ? { container } : {}),
    ...(containerUser ? { containerUser } : {}),
    ...(containerHome ? { containerHome } : {}),
    ...(volumeHome ? { volumeHome } : {}),
    ...(owner ? { owner } : {}),
    ...(executor ? { executor } : {}),
    ...(socksProxy ? { socksProxy } : {}),
  };
}

export async function saveSshRoute(
  input: SshSourceRoute,
): Promise<{ ok: true; route: SshSourceRoute }> {
  const validated = validateRouteInput(input);
  const map = await readRawRoutesMap();
  const nextRecord: RawRouteRecord = {
    sshHost: validated.sshHost,
    ...(validated.container ? { container: validated.container } : {}),
    ...(validated.containerUser ? { containerUser: validated.containerUser } : {}),
    ...(validated.containerHome ? { containerHome: validated.containerHome } : {}),
    ...(validated.volumeHome ? { volumeHome: validated.volumeHome } : {}),
    ...(validated.owner ? { owner: validated.owner } : {}),
    ...(validated.executor ? { executor: validated.executor } : {}),
    ...(validated.socksProxy ? { socksProxy: validated.socksProxy } : {}),
  };
  map[validated.serverId] = nextRecord;
  await writeRawRoutesMap(map);
  return { ok: true, route: validated };
}

export async function deleteSshRoute(serverId: string): Promise<{ ok: true }> {
  const map = await readRawRoutesMap();
  if (Object.hasOwn(map, serverId)) {
    delete map[serverId];
    await writeRawRoutesMap(map);
  }
  return { ok: true };
}

export async function testSshRoute(input: SshSourceRoute): Promise<SshRouteTestResult> {
  const validated = validateRouteInput(input);
  const sshBin =
    process.platform === "win32"
      ? [
          path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe"),
          "C:\\Program Files\\Git\\usr\\bin\\ssh.exe",
        ].find((c) => existsSync(c)) ?? "ssh"
      : existsSync("/usr/bin/ssh")
        ? "/usr/bin/ssh"
        : "ssh";
  const sshArgs = [
    "-T",
    "-oBatchMode=yes",
    "-oStrictHostKeyChecking=yes",
    "-oConnectTimeout=8",
    "-oControlMaster=no",
    "-oControlPath=none",
    validated.sshHost,
    "echo PASEO_SSH_OK",
  ];

  let sshOk = false;
  let sshDetail = "";
  try {
    const res = await execCommand(sshBin, sshArgs, { timeout: 10_000 });
    sshOk = res.stdout.includes("PASEO_SSH_OK");
    sshDetail = sshOk ? `Passwordless SSH to ${validated.sshHost} succeeded` : "Unexpected SSH response";
  } catch (err) {
    sshDetail = `SSH connection failed: ${err instanceof Error ? err.message : String(err)}`;
  }

  let socksProxyOk: boolean | null = null;
  let socksDetail = "";
  if (validated.socksProxy) {
    try {
      const parsed = new URL(validated.socksProxy);
      const isSocks = /^socks/i.test(parsed.protocol);
      const port = parsed.port
        ? Number(parsed.port)
        : isSocks
          ? 1080
          : parsed.protocol === "https:"
            ? 443
            : 80;
      const probe = isSocks
        ? await probeSocks5Greeting(parsed.hostname, port, 1500)
        : await probeTcpPort(parsed.hostname, port, 1200);
      socksProxyOk = probe.ok;
      socksDetail = probe.ok
        ? `Persistent tunnel ${parsed.hostname}:${port} ${isSocks ? "SOCKS5 handshake" : "connectivity"} OK (${probe.latencyMs ?? 1}ms)`
        : `Persistent tunnel ${parsed.hostname}:${port} unavailable${"reason" in probe && probe.reason ? ` (${probe.reason})` : ""} (an ephemeral SSH tunnel will be started automatically on agent launch)`;
    } catch {
      socksProxyOk = false;
      socksDetail = "Invalid socksProxy URL format";
    }
  }

  let codexBridgeOk: boolean | null = null;
  let bridgeDetail = "";
  if (sshOk && validated.container && validated.containerUser && validated.containerHome) {
    const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const checkCmd = [
      "docker",
      "exec",
      "-u",
      validated.containerUser,
      "-w",
      validated.containerHome,
      "-e",
      `HOME=${validated.containerHome}`,
      validated.container,
      "sh",
      "-c",
      'if [ -x "$HOME/.local/opt/codex/paseo-codex" ]; then exec "$HOME/.local/opt/codex/paseo-codex" --version; else exec codex --version; fi',
    ]
      .map(quote)
      .join(" ");
    try {
      const res = await execCommand(
        sshBin,
        [
          "-T",
          "-oBatchMode=yes",
          "-oStrictHostKeyChecking=yes",
          "-oConnectTimeout=8",
          validated.sshHost,
          checkCmd,
        ],
        { timeout: 12_000 },
      );
      codexBridgeOk = res.stdout.trim().length > 0;
      bridgeDetail = codexBridgeOk
        ? `Source container Codex available (${res.stdout.trim()})`
        : "Source container did not return a Codex version";
    } catch (err) {
      codexBridgeOk = false;
      bridgeDetail = `Source container Codex probe failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const ok = sshOk && (codexBridgeOk === null || codexBridgeOk);
  const parts = [sshDetail, socksDetail, bridgeDetail].filter(Boolean);
  return {
    ok,
    sshOk,
    socksProxyOk,
    codexBridgeOk,
    message: ok
      ? `Route test passed: ${parts.join("; ")}`
      : `Route test issues: ${parts.join("; ")}`,
    detail: parts.join("\n"),
  };
}
