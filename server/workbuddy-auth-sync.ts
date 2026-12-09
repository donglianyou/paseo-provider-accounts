import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  WORKBUDDY_AUTH_SNAPSHOT_FILENAME,
  classifyProviderMeta,
  type SshSourceRoute,
  type WorkBuddyExportedAuth,
  type WorkBuddySyncedAuth,
} from "../shared/contracts";
import { asStringRecord, type RawProviderConfig } from "./accounts";
import { listSshRoutes } from "./ssh-routes";

type PaseoApi = PluginHandlerContext["paseo"];

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const SAFE_SSH_HOST = /^[a-zA-Z0-9][a-zA-Z0-9._@:-]*$/;
const MAX_SESSION_JSON_BYTES = 65_536;
const MAX_AUTH_TOKEN_BYTES = 16_384;

const REMOTE_READ_WORKBUDDY_AUTH_SCRIPT =
  "const fs=require('node:fs'),os=require('node:os'),path=require('node:path');" +
  "const rawDir=process.argv[1]||'',rawSnap=process.argv[2]||'';" +
  "const home=os.homedir();" +
  "const expand=(v)=>!v?'':v==='~'?home:(v.startsWith('~/')||v.startsWith('~\\\\'))?path.join(home,v.slice(2)):v;" +
  "const cfgDir=expand(rawDir)||path.join(home,'.workbuddy');" +
  "const snapCandidates=[expand(rawSnap),path.join(cfgDir,'paseo-auth-snapshot.json')].filter(Boolean);" +
  "const validSession=(s)=>Boolean(s&&typeof s==='object'&&!Array.isArray(s)&&s.auth&&typeof s.auth==='object'&&typeof s.auth.accessToken==='string'&&s.auth.accessToken.trim()&&s.account&&typeof s.account==='object');" +
  "for(const p of snapCandidates){try{const parsed=JSON.parse(fs.readFileSync(p,'utf8'));if(validSession(parsed?.session)){process.stdout.write(JSON.stringify({kind:'session',sessionJson:JSON.stringify(parsed.session)}));process.exit(0);}if(typeof parsed?.authToken==='string'&&parsed.authToken.trim()){process.stdout.write(JSON.stringify({kind:'auth-token',token:parsed.authToken.trim()}));process.exit(0);}}catch{}}" +
  "const base=process.platform==='darwin'?path.join(home,'Library','Application Support','CodeBuddyExtension'):process.platform==='win32'?path.join(process.env.LOCALAPPDATA||path.join(home,'AppData','Local'),'CodeBuddyExtension'):path.join(home,'.local','share','CodeBuddyExtension');" +
  "const authDir=path.join(base,'Data','Public','auth');" +
  "let sawEncrypted=false;" +
  "for(const name of ['Tencent-Cloud.coding-copilot.info','workbuddy-desktop.info']){try{const parsed=JSON.parse(fs.readFileSync(path.join(authDir,name),'utf8'));if(validSession(parsed)){process.stdout.write(JSON.stringify({kind:'session',sessionJson:JSON.stringify(parsed)}));process.exit(0);}if(parsed?.auth?.accessToken&&typeof parsed.auth.accessToken==='object'&&parsed.auth.accessToken.$wbEncrypted){sawEncrypted=true;}}catch{}}" +
  "console.error(sawEncrypted?'ENCRYPTED_ONLY':'NOT_FOUND');process.exit(1);";

export interface WorkBuddyAuthSyncDeps {
  exec?: typeof execCommand;
  homedir?: () => string;
  paseoHome?: () => string;
  listRoutes?: typeof listSshRoutes;
  platform?: NodeJS.Platform;
  localAppData?: string;
}

function getPaseoHome(deps?: WorkBuddyAuthSyncDeps): string {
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

function getCodeBuddyAuthDir(homeDir: string, platform: NodeJS.Platform, localAppData?: string): string {
  const base =
    platform === "darwin"
      ? path.join(homeDir, "Library", "Application Support", "CodeBuddyExtension")
      : platform === "win32"
        ? path.join(localAppData || process.env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"), "CodeBuddyExtension")
        : path.join(homeDir, ".local", "share", "CodeBuddyExtension");
  return path.join(base, "Data", "Public", "auth");
}

function isPlainSessionRecord(value: unknown): value is {
  auth: { accessToken: string; [key: string]: unknown };
  account: Record<string, unknown>;
  [key: string]: unknown;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  const auth = rec.auth;
  const account = rec.account;
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) return false;
  if (!account || typeof account !== "object" || Array.isArray(account)) return false;
  const token = (auth as Record<string, unknown>).accessToken;
  return typeof token === "string" && token.trim().length > 0 && !token.includes("\0");
}

export function validateWorkBuddySessionJson(rawJson: string): string {
  const trimmed = rawJson.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("WorkBuddy session credentials are empty or malformed.");
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_SESSION_JSON_BYTES) {
    throw new Error("WorkBuddy session credentials exceed the maximum size limit.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("WorkBuddy session credentials contain invalid JSON.");
  }
  if (!isPlainSessionRecord(parsed)) {
    throw new Error("WorkBuddy session credentials are missing a valid access token or account.");
  }
  return JSON.stringify(parsed);
}

export function validateWorkBuddyAuthToken(rawToken: string): string {
  const trimmed = rawToken.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("WorkBuddy auth token is empty or malformed.");
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_AUTH_TOKEN_BYTES) {
    throw new Error("WorkBuddy auth token exceeds the maximum size limit.");
  }
  return trimmed;
}

async function readLocalServerId(deps?: WorkBuddyAuthSyncDeps): Promise<string | null> {
  try {
    const raw = await readFile(path.join(getPaseoHome(deps), "server-id"), "utf8");
    const trimmed = raw.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

export async function readLocalWorkBuddyAuth(
  configDir: string,
  options: {
    snapshotPath?: string;
    homedir?: string;
    platform?: NodeJS.Platform;
    localAppData?: string;
  } = {},
): Promise<WorkBuddySyncedAuth> {
  const homeDir = options.homedir ?? os.homedir();
  const platform = options.platform ?? process.platform;

  const snapshotCandidates = [
    options.snapshotPath?.trim() ? expandHomeDir(options.snapshotPath, homeDir) : "",
    path.join(configDir, WORKBUDDY_AUTH_SNAPSHOT_FILENAME),
  ].filter(Boolean);

  for (const snapPath of snapshotCandidates) {
    try {
      const raw = await readFile(snapPath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (isPlainSessionRecord(parsed?.session)) {
        return {
          kind: "session",
          sessionJson: validateWorkBuddySessionJson(JSON.stringify(parsed.session)),
        };
      }
      if (typeof parsed?.authToken === "string" && parsed.authToken.trim()) {
        return {
          kind: "auth-token",
          token: validateWorkBuddyAuthToken(parsed.authToken),
        };
      }
    } catch {
      // Try next candidate.
    }
  }

  const authDir = getCodeBuddyAuthDir(homeDir, platform, options.localAppData);
  let sawEncryptedDesktopOnly = false;
  for (const fileName of ["Tencent-Cloud.coding-copilot.info", "workbuddy-desktop.info"]) {
    try {
      const raw = await readFile(path.join(authDir, fileName), "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (isPlainSessionRecord(parsed)) {
        return {
          kind: "session",
          sessionJson: validateWorkBuddySessionJson(JSON.stringify(parsed)),
        };
      }
      const authRec = parsed?.auth as Record<string, unknown> | undefined;
      if (
        authRec?.accessToken &&
        typeof authRec.accessToken === "object" &&
        "$wbEncrypted" in (authRec.accessToken as Record<string, unknown>)
      ) {
        sawEncryptedDesktopOnly = true;
      }
    } catch {
      // Try next file.
    }
  }

  if (sawEncryptedDesktopOnly) {
    throw new Error(
      "WorkBuddy Desktop's local session is encrypted on this host and cannot be exported directly. Sign in once with the standalone `codebuddy` CLI on the source host, or enter a CODEBUDDY_API_KEY.",
    );
  }
  throw new Error(
    `WorkBuddy sign-in credentials were not found on the source host (${authDir}). Sign in with \`codebuddy\` on the source host first, or enter a CODEBUDDY_API_KEY.`,
  );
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

export async function writeLocalWorkBuddyAuthSnapshot(
  configDir: string,
  auth: WorkBuddySyncedAuth,
): Promise<string> {
  const payload =
    auth.kind === "session"
      ? JSON.stringify({ session: JSON.parse(validateWorkBuddySessionJson(auth.sessionJson)) })
      : JSON.stringify({ authToken: validateWorkBuddyAuthToken(auth.token) });
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const dest = path.join(configDir, WORKBUDDY_AUTH_SNAPSHOT_FILENAME);
  await writeFileAtomic(dest, payload);
  return dest;
}

function quoteShellArg(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function buildRemoteReadCommand(
  route: SshSourceRoute,
  remoteConfigDir: string,
  remoteSnapshotPath: string,
): string {
  const nodeArgs = [
    "node",
    "-e",
    REMOTE_READ_WORKBUDDY_AUTH_SCRIPT,
    remoteConfigDir,
    remoteSnapshotPath,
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

export async function readRemoteWorkBuddyAuthViaSsh(
  route: SshSourceRoute,
  remoteConfigDir: string,
  remoteSnapshotPath: string,
  deps?: WorkBuddyAuthSyncDeps,
): Promise<WorkBuddySyncedAuth> {
  const sshHost = route.sshHost.trim();
  if (!SAFE_SSH_HOST.test(sshHost)) {
    throw new Error("Invalid sshHost setting in the source host SSH route.");
  }
  const run = deps?.exec ?? execCommand;
  const platform = deps?.platform ?? process.platform;
  const sshBin = platform === "win32" ? "ssh" : "/usr/bin/ssh";
  const remoteCmd = buildRemoteReadCommand(route, remoteConfigDir, remoteSnapshotPath);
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
      { env: sshEnv, timeout: 15_000, maxBuffer: 256 * 1024 },
    );
    stdout = res.stdout;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read WorkBuddy credentials from source host via SSH (${sshHost}): ${detail}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new Error("Failed to parse WorkBuddy credentials returned by the source host.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid WorkBuddy credential payload returned by the source host.");
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.kind === "session" && typeof rec.sessionJson === "string") {
    return { kind: "session", sessionJson: validateWorkBuddySessionJson(rec.sessionJson) };
  }
  if (rec.kind === "auth-token" && typeof rec.token === "string") {
    return { kind: "auth-token", token: validateWorkBuddyAuthToken(rec.token) };
  }
  throw new Error("WorkBuddy credentials returned by the source host are missing required fields.");
}

export async function exportWorkBuddyAuth(
  paseo: PaseoApi,
  input: { id: string; sourceServerId?: string },
  deps?: WorkBuddyAuthSyncDeps,
): Promise<WorkBuddyExportedAuth> {
  const localServerId = await readLocalServerId(deps);
  const requestedSource = input.sourceServerId?.trim();
  const isLocal = !requestedSource || (localServerId !== null && requestedSource === localServerId);

  if (isLocal) {
    const { config } = await paseo.config.get();
    const cfg = config.providers?.[input.id] as RawProviderConfig | undefined;
    if (!cfg || cfg.extends !== "acp") {
      throw new Error(`Matching WorkBuddy account "${input.id}" was not found.`);
    }
    const preset = classifyProviderMeta(input.id, cfg).domesticPreset;
    if (preset !== "workbuddy" && preset !== "codebuddy") {
      throw new Error(`Provider "${input.id}" is not a WorkBuddy or CodeBuddy account.`);
    }
    const env = asStringRecord(cfg.env);
    const apiKey = env.CODEBUDDY_API_KEY?.trim();
    if (apiKey) {
      return { kind: "api-key", tokenEnv: "CODEBUDDY_API_KEY", token: apiKey };
    }
    const authToken = env.CODEBUDDY_AUTH_TOKEN?.trim();
    if (authToken) {
      return { kind: "auth-token", token: validateWorkBuddyAuthToken(authToken) };
    }
    const homeDir = deps?.homedir?.() ?? os.homedir();
    const configDir = env.CODEBUDDY_CONFIG_DIR?.trim()
      ? expandHomeDir(env.CODEBUDDY_CONFIG_DIR, homeDir)
      : path.join(homeDir, preset === "codebuddy" ? ".codebuddy" : ".workbuddy");
    return readLocalWorkBuddyAuth(configDir, {
      snapshotPath: env.CODEBUDDY_AUTH_SNAPSHOT_PATH,
      homedir: homeDir,
      platform: deps?.platform ?? process.platform,
      localAppData: deps?.localAppData,
    });
  }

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

  const remoteEnv = asStringRecord(remoteCfg?.env);
  const remoteApiKey = remoteEnv.CODEBUDDY_API_KEY?.trim();
  if (remoteApiKey) {
    return { kind: "api-key", tokenEnv: "CODEBUDDY_API_KEY", token: remoteApiKey };
  }
  const remoteAuthToken = remoteEnv.CODEBUDDY_AUTH_TOKEN?.trim();
  if (remoteAuthToken) {
    return { kind: "auth-token", token: validateWorkBuddyAuthToken(remoteAuthToken) };
  }

  const { routes } = await (deps?.listRoutes ?? listSshRoutes)();
  const route = routes.find((r) => r.serverId === requestedSource);
  if (!route) {
    throw new Error(
      "To sync the source host's WorkBuddy sign-in, switch to the source host in the top-right selector before deploying (or configure an SSH route for that source host, or enter a CODEBUDDY_API_KEY).",
    );
  }
  return readRemoteWorkBuddyAuthViaSsh(
    route,
    remoteEnv.CODEBUDDY_CONFIG_DIR?.trim() ||
      (classifyProviderMeta(input.id, remoteCfg ?? {}).domesticPreset === "codebuddy" ? "~/.codebuddy" : ""),
    remoteEnv.CODEBUDDY_AUTH_SNAPSHOT_PATH?.trim() ?? "",
    deps,
  );
}

export async function importWorkBuddyAuth(
  paseo: PaseoApi,
  input: {
    id: string;
    configDir?: string;
    auth: WorkBuddySyncedAuth;
  },
  deps?: WorkBuddyAuthSyncDeps,
): Promise<{ ok: true; snapshotPath: string }> {
  const homeDir = deps?.homedir?.() ?? os.homedir();
  let targetDir = input.configDir?.trim() ? expandHomeDir(input.configDir, homeDir) : "";
  if (!targetDir) {
    const { config } = await paseo.config.get().catch(() => ({ config: { providers: {} } }));
    const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
    const cfg = rawProviders[input.id];
    const env = asStringRecord(cfg?.env);
    targetDir = env.CODEBUDDY_CONFIG_DIR?.trim()
      ? expandHomeDir(env.CODEBUDDY_CONFIG_DIR, homeDir)
      : path.join(homeDir, classifyProviderMeta(input.id, cfg ?? {}).domesticPreset === "codebuddy" ? ".codebuddy" : ".workbuddy");
  }
  const snapshotPath = await writeLocalWorkBuddyAuthSnapshot(targetDir, input.auth);
  return { ok: true, snapshotPath };
}
