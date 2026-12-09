import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  DOMESTIC_ACP_PRESETS,
  classifyProviderMeta,
  isQoderPreset,
  type QoderExportedAuth,
  type QoderPreset,
  type SshSourceRoute,
} from "../shared/contracts";
import { asStringRecord, type RawProviderConfig } from "./accounts";
import { listSshRoutes } from "./ssh-routes";

type PaseoApi = PluginHandlerContext["paseo"];

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const SAFE_SSH_HOST = /^[a-zA-Z0-9][a-zA-Z0-9._@:-]*$/;
const MAX_USER_AUTH_BYTES = 32_768;
const MAX_MACHINE_ID_BYTES = 256;

const REMOTE_READ_QODER_AUTH_SCRIPT =
  "const fs=require('node:fs'),os=require('node:os'),path=require('node:path');const raw=process.argv[1]||'';const def=process.argv[2]||'.qoder';const dir=raw?(raw.startsWith('~/')?path.join(os.homedir(),raw.slice(2)):raw):path.join(os.homedir(),def);const auth=path.join(dir,'.auth');const machineId=fs.readFileSync(path.join(auth,'machine_id'),'utf8').trim();const user=fs.readFileSync(path.join(auth,'user'),'utf8').trim();process.stdout.write(JSON.stringify({machineId,user}));";

export interface QoderAuthSyncDeps {
  exec?: typeof execCommand;
  homedir?: () => string;
  paseoHome?: () => string;
  listRoutes?: typeof listSshRoutes;
  platform?: NodeJS.Platform;
}

function getPaseoHome(deps?: QoderAuthSyncDeps): string {
  if (deps?.paseoHome) return deps.paseoHome();
  return process.env.PASEO_HOME?.trim() || path.join(deps?.homedir?.() ?? os.homedir(), ".paseo");
}

function expandHomeDir(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function validateAuthPair(userRaw: string, machineIdRaw: string): { user: string; machineId: string } {
  const user = userRaw.trim();
  const machineId = machineIdRaw.trim();
  if (!user || !machineId) {
    throw new Error("Qoder credentials on the source host are incomplete. Sign in again before deploying.");
  }
  if (user.includes("\0") || machineId.includes("\0")) {
    throw new Error("Invalid Qoder credential format on the source host.");
  }
  if (Buffer.byteLength(user, "utf8") > MAX_USER_AUTH_BYTES) {
    throw new Error("Qoder credential data on the source host exceeds the maximum size limit.");
  }
  if (Buffer.byteLength(machineId, "utf8") > MAX_MACHINE_ID_BYTES) {
    throw new Error("Qoder machine_id on the source host exceeds the maximum size limit.");
  }
  return { user, machineId };
}

function resolveQoderEnvMeta(preset: QoderPreset): {
  dirEnv: "QODER_CONFIG_DIR" | "QODERCN_CONFIG_DIR";
  tokenEnv: "QODER_PERSONAL_ACCESS_TOKEN" | "QODERCN_PERSONAL_ACCESS_TOKEN";
  defaultDirName: ".qoder" | ".qoder-cn";
} {
  if (preset === "qoder-cn") {
    return {
      dirEnv: "QODERCN_CONFIG_DIR",
      tokenEnv: "QODERCN_PERSONAL_ACCESS_TOKEN",
      defaultDirName: ".qoder-cn",
    };
  }
  return {
    dirEnv: "QODER_CONFIG_DIR",
    tokenEnv: "QODER_PERSONAL_ACCESS_TOKEN",
    defaultDirName: ".qoder",
  };
}

function inferQoderPresetFromId(id: string): QoderPreset {
  const lower = id.trim().toLowerCase();
  if (lower === "qoder-cn" || lower === "qodercn" || lower.startsWith("qoder-cn") || lower.startsWith("qodercn")) {
    return "qoder-cn";
  }
  return "qoder";
}

function resolvePresetFromConfig(id: string, cfg: RawProviderConfig | undefined): QoderPreset {
  if (!cfg) return inferQoderPresetFromId(id);
  const preset = classifyProviderMeta(id, cfg).domesticPreset;
  if (isQoderPreset(preset)) return preset;
  throw new Error(`Provider "${id}" is not a Qoder CLI or Qoder CLI CN account.`);
}

async function readLocalServerId(deps?: QoderAuthSyncDeps): Promise<string | null> {
  try {
    const raw = await readFile(path.join(getPaseoHome(deps), "server-id"), "utf8");
    const trimmed = raw.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

export async function readLocalQoderBrowserAuth(
  configDir: string,
): Promise<{ user: string; machineId: string }> {
  const authDir = path.join(configDir, ".auth");
  let userRaw: string;
  let machineIdRaw: string;
  try {
    [userRaw, machineIdRaw] = await Promise.all([
      readFile(path.join(authDir, "user"), "utf8"),
      readFile(path.join(authDir, "machine_id"), "utf8"),
    ]);
  } catch {
    throw new Error(
      `Qoder credential files were not found on the source host (${authDir}). Sign in via browser on the source host first, or provide a PAT.`,
    );
  }
  return validateAuthPair(userRaw, machineIdRaw);
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

export async function writeLocalQoderBrowserAuth(
  configDir: string,
  auth: { user: string; machineId: string },
): Promise<void> {
  const validated = validateAuthPair(auth.user, auth.machineId);
  const authDir = path.join(configDir, ".auth");
  await mkdir(authDir, { recursive: true, mode: 0o700 });
  await writeFileAtomic(path.join(authDir, "machine_id"), validated.machineId);
  await writeFileAtomic(path.join(authDir, "user"), validated.user);
  await rm(path.join(authDir, "user.json"), { force: true });
}

function quoteShellArg(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function buildRemoteReadCommand(
  route: SshSourceRoute,
  remoteConfigDir: string,
  defaultDirName: ".qoder" | ".qoder-cn",
): string {
  const nodeArgs = [
    "node",
    "-e",
    REMOTE_READ_QODER_AUTH_SCRIPT,
    remoteConfigDir,
    defaultDirName,
  ];

  if (route.container) {
    if (!SAFE_ID.test(route.container)) {
      throw new Error("Invalid container setting in the source host SSH route.");
    }
    const containerUser = route.containerUser?.trim() || "";
    const containerHome = route.containerHome?.trim() || "";
    if (containerUser && !SAFE_ID.test(containerUser)) {
      throw new Error("Invalid containerUser setting in the source host SSH route.");
    }
    if (
      containerHome &&
      (!/^\/[a-zA-Z0-9_./-]+$/.test(containerHome) || path.posix.normalize(containerHome) !== containerHome)
    ) {
      throw new Error("Invalid containerHome setting in the source host SSH route.");
    }
    const dockerArgs = [
      "docker",
      "exec",
      ...(containerUser ? ["-u", containerUser] : []),
      ...(containerHome ? ["-w", containerHome, "-e", `HOME=${containerHome}`] : []),
      route.container,
      ...nodeArgs,
    ];
    return dockerArgs.map(quoteShellArg).join(" ");
  }

  return nodeArgs.map(quoteShellArg).join(" ");
}

export async function readRemoteQoderBrowserAuthViaSsh(
  route: SshSourceRoute,
  remoteConfigDir: string,
  defaultDirName: ".qoder" | ".qoder-cn",
  deps?: QoderAuthSyncDeps,
): Promise<{ user: string; machineId: string }> {
  const sshHost = route.sshHost.trim();
  if (!SAFE_SSH_HOST.test(sshHost)) {
    throw new Error("Invalid sshHost setting in the source host SSH route.");
  }
  const run = deps?.exec ?? execCommand;
  const platform = deps?.platform ?? process.platform;
  const sshBin = platform === "win32" ? "ssh" : "/usr/bin/ssh";
  const remoteCmd = buildRemoteReadCommand(route, remoteConfigDir, defaultDirName);

  const sshEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !/^(http_proxy|https_proxy|all_proxy)$/i.test(k),
    ),
  );

  let stdout: string;
  try {
    const res = await run(
      sshBin,
      [
        "-T",
        "-oBatchMode=yes",
        "-oStrictHostKeyChecking=yes",
        "-oConnectTimeout=10",
        "-oControlMaster=no",
        "-oControlPath=none",
        "-oProxyCommand=none",
        "-oProxyJump=none",
        sshHost,
        remoteCmd,
      ],
      { env: sshEnv, timeout: 15_000, maxBuffer: 128 * 1024 },
    );
    stdout = res.stdout;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read Qoder credentials from source host via SSH (${sshHost}): ${detail}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new Error("Failed to parse Qoder credentials returned by the source host.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid Qoder credential payload returned by the source host.");
  }
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.user !== "string" || typeof rec.machineId !== "string") {
    throw new Error("Qoder credentials returned by the source host are missing required fields.");
  }
  return validateAuthPair(rec.user, rec.machineId);
}

export async function exportQoderAuth(
  paseo: PaseoApi,
  input: { id: string; sourceServerId?: string },
  deps?: QoderAuthSyncDeps,
): Promise<QoderExportedAuth> {
  const localServerId = await readLocalServerId(deps);
  const requestedSource = input.sourceServerId?.trim();
  const isLocal = !requestedSource || (localServerId !== null && requestedSource === localServerId);

  if (isLocal) {
    const { config } = await paseo.config.get();
    const cfg = (config.providers?.[input.id] as RawProviderConfig | undefined);
    if (!cfg || cfg.extends !== "acp") {
      throw new Error(`Matching Qoder account "${input.id}" was not found.`);
    }
    const preset = resolvePresetFromConfig(input.id, cfg);
    const { dirEnv, tokenEnv, defaultDirName } = resolveQoderEnvMeta(preset);
    const env = asStringRecord(cfg.env);
    const pat = env[tokenEnv]?.trim();
    if (pat) {
      return { kind: "pat", preset, tokenEnv, token: pat };
    }
    const homeDir = deps?.homedir?.() ?? os.homedir();
    const configDir = env[dirEnv]?.trim()
      ? expandHomeDir(env[dirEnv], homeDir)
      : path.join(homeDir, defaultDirName);
    const { user, machineId } = await readLocalQoderBrowserAuth(configDir);
    return { kind: "browser-auth", preset, user, machineId };
  }

  // Remote source host: best-effort read its config via hosts.client to check PAT / custom config dir.
  let remoteCfg: RawProviderConfig | undefined;
  try {
    const remoteClient = await paseo.hosts.client(requestedSource);
    try {
      const { config } = await remoteClient.config.get();
      remoteCfg = config.providers?.[input.id] as RawProviderConfig | undefined;
    } finally {
      await remoteClient.dispose();
    }
  } catch {
    // Source host may only be paired in the App UI and not registered in this host's hosts.json.
  }

  const preset = resolvePresetFromConfig(input.id, remoteCfg);
  const { dirEnv, tokenEnv, defaultDirName } = resolveQoderEnvMeta(preset);
  const remoteEnv = asStringRecord(remoteCfg?.env);
  const remotePat = remoteEnv[tokenEnv]?.trim();
  if (remotePat) {
    return { kind: "pat", preset, tokenEnv, token: remotePat };
  }

  const { routes } = await (deps?.listRoutes ?? listSshRoutes)();
  const route = routes.find((r) => r.serverId === requestedSource);
  if (!route) {
    const label = DOMESTIC_ACP_PRESETS[preset].defaultLabel;
    throw new Error(
      `To sync the source host's ${label} browser session, switch to the source host in the top-right selector before deploying (or configure an SSH route for that source host, or enter a PAT).`,
    );
  }

  const remoteConfigDir = remoteEnv[dirEnv]?.trim() ?? "";
  const { user, machineId } = await readRemoteQoderBrowserAuthViaSsh(
    route,
    remoteConfigDir,
    defaultDirName,
    deps,
  );
  return { kind: "browser-auth", preset, user, machineId };
}

export async function importQoderAuth(
  paseo: PaseoApi,
  input: {
    id: string;
    preset: QoderPreset;
    configDir?: string;
    user: string;
    machineId: string;
  },
  deps?: QoderAuthSyncDeps,
): Promise<{ ok: true }> {
  const { dirEnv, defaultDirName } = resolveQoderEnvMeta(input.preset);
  const homeDir = deps?.homedir?.() ?? os.homedir();
  let targetDir = input.configDir?.trim() ? expandHomeDir(input.configDir, homeDir) : "";
  if (!targetDir) {
    const { config } = await paseo.config.get().catch(() => ({ config: { providers: {} } }));
    const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
    const cfg = rawProviders[input.id];
    const env = asStringRecord(cfg?.env);
    targetDir = env[dirEnv]?.trim()
      ? expandHomeDir(env[dirEnv], homeDir)
      : path.join(homeDir, defaultDirName);
  }
  await writeLocalQoderBrowserAuth(targetDir, {
    user: input.user,
    machineId: input.machineId,
  });
  return { ok: true };
}
