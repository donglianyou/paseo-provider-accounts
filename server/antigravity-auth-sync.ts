import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AntigravityExportedAuth, SshSourceRoute } from "../shared/contracts";
import { listSshRoutes } from "./ssh-routes";

type PaseoApi = PluginHandlerContext["paseo"];

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const SAFE_SSH_HOST = /^[a-zA-Z0-9][a-zA-Z0-9._@:-]*$/;
const MAX_TOKEN_JSON_BYTES = 32_768;

const REMOTE_READ_ANTIGRAVITY_AUTH_SCRIPT =
  "const fs=require('node:fs'),os=require('node:os'),path=require('node:path');" +
  "const h=os.homedir();" +
  "const exp=(v)=>!v?'':v==='~'?h:(v.startsWith('~/')||v.startsWith('~\\\\'))?path.join(h,v.slice(2)):v;" +
  "const iso=exp((process.env.PASEO_AGY_EXPORT_HOME||'').trim());" +
  "const candidates=iso?[path.join(iso,'.gemini','antigravity-cli','antigravity-oauth-token'),path.join(iso,'antigravity-oauth-token')]:[path.join(h,'.gemini','antigravity-cli','antigravity-oauth-token')];" +
  "if(!iso&&(process.env.ANTIGRAVITY_HOME||'').trim())candidates.push(path.join(process.env.ANTIGRAVITY_HOME.trim(),'antigravity-oauth-token'));" +
  "for(const p of candidates){try{const raw=fs.readFileSync(p,'utf8');const parsed=JSON.parse(raw);" +
  "const tok=parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed.token:null;" +
  "if(tok&&typeof tok==='object'&&!Array.isArray(tok)&&((typeof tok.refresh_token==='string'&&tok.refresh_token.trim())||(typeof tok.access_token==='string'&&tok.access_token.trim()))){" +
  "process.stdout.write(JSON.stringify(parsed));process.exit(0);}}catch{}}" +
  "console.error('NOT_FOUND');process.exit(1);";

export interface AntigravityAuthSyncDeps {
  exec?: typeof execCommand;
  homedir?: () => string;
  paseoHome?: () => string;
  antigravityHome?: () => string | undefined;
  listRoutes?: typeof listSshRoutes;
  platform?: NodeJS.Platform;
}

function getPaseoHome(deps?: AntigravityAuthSyncDeps): string {
  if (deps?.paseoHome) return deps.paseoHome();
  return process.env.PASEO_HOME?.trim() || path.join(deps?.homedir?.() ?? os.homedir(), ".paseo");
}

export function getAntigravityTokenPath(homedir?: string): string {
  return path.join(homedir ?? os.homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

export function validateAntigravityTokenJson(rawJson: string): {
  tokenJson: string;
  email: string | null;
  authMethod: string | null;
} {
  const trimmed = rawJson.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Antigravity OAuth token payload is empty or malformed.");
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_TOKEN_JSON_BYTES) {
    throw new Error("Antigravity OAuth token payload exceeds the maximum size limit.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("Antigravity OAuth token payload contains invalid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Antigravity OAuth token payload must be a JSON object.");
  }
  const rec = parsed as Record<string, unknown>;
  const tokenObj =
    rec.token && typeof rec.token === "object" && !Array.isArray(rec.token)
      ? (rec.token as Record<string, unknown>)
      : null;
  const refreshToken = typeof tokenObj?.refresh_token === "string" ? tokenObj.refresh_token.trim() : "";
  const accessToken = typeof tokenObj?.access_token === "string" ? tokenObj.access_token.trim() : "";
  if (
    (!refreshToken && !accessToken) ||
    refreshToken.includes("\0") ||
    accessToken.includes("\0")
  ) {
    throw new Error("Antigravity OAuth token payload is missing a valid access_token or refresh_token.");
  }
  const email =
    typeof rec.id_token_email === "string" && rec.id_token_email.trim()
      ? rec.id_token_email.trim()
      : null;
  const authMethod =
    typeof rec.auth_method === "string" && rec.auth_method.trim()
      ? rec.auth_method.trim()
      : null;
  return {
    tokenJson: JSON.stringify(parsed),
    email,
    authMethod,
  };
}

async function readLocalServerId(deps?: AntigravityAuthSyncDeps): Promise<string | null> {
  try {
    const raw = await readFile(path.join(getPaseoHome(deps), "server-id"), "utf8");
    const trimmed = raw.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

function expandUserHomePath(rawPath: string, home: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(home, trimmed.slice(2));
  }
  return trimmed;
}

async function resolveLocalIsolatedAntigravityHome(
  paseo: PaseoApi | undefined,
  input: { id?: string; antigravityHome?: string },
  deps?: AntigravityAuthSyncDeps,
): Promise<string | undefined> {
  const home = deps?.homedir?.() ?? os.homedir();
  const explicit = input.antigravityHome?.trim();
  if (explicit) {
    return expandUserHomePath(explicit, home);
  }
  const providerId = input.id?.trim().toLowerCase();
  if (!providerId || providerId === "antigravity") {
    return undefined;
  }
  try {
    const configResult = await paseo?.config?.get?.();
    const providers = (configResult?.config?.providers ?? {}) as Record<
      string,
      { env?: Record<string, unknown> }
    >;
    const configuredHome = providers[providerId]?.env?.ANTIGRAVITY_HOME;
    if (typeof configuredHome === "string" && configuredHome.trim()) {
      return expandUserHomePath(configuredHome, home);
    }
  } catch {
    // Fall back to default isolated directory convention below.
  }
  return path.join(home, `.${providerId}`);
}

export async function readLocalAntigravityAuth(
  deps?: AntigravityAuthSyncDeps,
  isolatedHome?: string,
): Promise<AntigravityExportedAuth> {
  const home = deps?.homedir?.() ?? os.homedir();
  const resolvedIsolated = isolatedHome?.trim()
    ? expandUserHomePath(isolatedHome, home)
    : undefined;
  const candidates: string[] = resolvedIsolated
    ? [
        getAntigravityTokenPath(resolvedIsolated),
        path.join(resolvedIsolated, "antigravity-oauth-token"),
      ]
    : [getAntigravityTokenPath(home)];
  if (!resolvedIsolated) {
    const customHome = (
      deps?.antigravityHome ? deps.antigravityHome() : process.env.ANTIGRAVITY_HOME
    )?.trim();
    if (customHome) {
      const customToken = path.join(customHome, "antigravity-oauth-token");
      if (!candidates.includes(customToken)) candidates.push(customToken);
    }
  }

  for (const candidate of candidates) {
    try {
      const raw = await readFile(candidate, "utf8");
      const validated = validateAntigravityTokenJson(raw);
      return {
        tokenJson: validated.tokenJson,
        email: validated.email,
        authMethod: validated.authMethod,
      };
    } catch {
      // Try next candidate.
    }
  }

  throw new Error(
    "Antigravity OAuth token file was not found on the source host (desktop hosts using OS keychain do not store a portable token file).",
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

export async function writeLocalAntigravityAuth(
  rawTokenJson: string,
  deps?: AntigravityAuthSyncDeps,
  isolatedHome?: string,
): Promise<{ ok: true; email: string | null }> {
  const validated = validateAntigravityTokenJson(rawTokenJson);
  const home = deps?.homedir?.() ?? os.homedir();
  const targetHome = isolatedHome?.trim() ? expandUserHomePath(isolatedHome, home) : home;
  const tokenPath = getAntigravityTokenPath(targetHome);
  await mkdir(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  await writeFileAtomic(tokenPath, `${validated.tokenJson}\n`);
  return { ok: true, email: validated.email };
}

function quoteShellArg(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function buildRemoteReadCommand(route: SshSourceRoute, isolatedHome?: string): string {
  const exportHome = isolatedHome?.trim() || "";
  if (exportHome && (exportHome.includes("\0") || exportHome.includes("\n") || exportHome.includes("\r"))) {
    throw new Error("Invalid Antigravity home directory.");
  }
  const nodeArgs = ["node", "-e", REMOTE_READ_ANTIGRAVITY_AUTH_SCRIPT];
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
      ...(exportHome ? ["-e", `PASEO_AGY_EXPORT_HOME=${exportHome}`] : []),
      route.container,
      ...nodeArgs,
    ];
    return dockerArgs.map(quoteShellArg).join(" ");
  }
  if (exportHome) {
    return ["env", `PASEO_AGY_EXPORT_HOME=${exportHome}`, ...nodeArgs].map(quoteShellArg).join(" ");
  }
  return nodeArgs.map(quoteShellArg).join(" ");
}

export async function readRemoteAntigravityAuthViaSsh(
  route: SshSourceRoute,
  deps?: AntigravityAuthSyncDeps,
  isolatedHome?: string,
): Promise<AntigravityExportedAuth> {
  const sshHost = route.sshHost.trim();
  if (!SAFE_SSH_HOST.test(sshHost)) {
    throw new Error("Invalid sshHost in the source host SSH route.");
  }
  const exec = deps?.exec ?? execCommand;
  const platform = deps?.platform ?? process.platform;
  const sshBin = platform === "win32" ? "ssh" : "/usr/bin/ssh";
  const remoteCmd = buildRemoteReadCommand(route, isolatedHome);
  const sshArgs = [
    "-T",
    "-oBatchMode=yes",
    "-oStrictHostKeyChecking=yes",
    "-oConnectTimeout=8",
    "-oControlMaster=no",
    "-oControlPath=none",
    sshHost,
    remoteCmd,
  ];
  const { stdout } = await exec(sshBin, sshArgs, { timeout: 15_000, maxBuffer: 65_536 });
  const validated = validateAntigravityTokenJson(stdout);
  return {
    tokenJson: validated.tokenJson,
    email: validated.email,
    authMethod: validated.authMethod,
  };
}

export async function exportAntigravityAuth(
  paseo: PaseoApi,
  input: { id?: string; sourceServerId?: string; antigravityHome?: string } = {},
  deps?: AntigravityAuthSyncDeps,
): Promise<AntigravityExportedAuth> {
  const localServerId = await readLocalServerId(deps);
  const requestedSource = input.sourceServerId?.trim();
  if (!requestedSource || (localServerId && requestedSource === localServerId)) {
    const isolatedHome = await resolveLocalIsolatedAntigravityHome(paseo, input, deps);
    return readLocalAntigravityAuth(deps, isolatedHome);
  }
  const listRoutesFn = deps?.listRoutes ?? listSshRoutes;
  const { routes } = await listRoutesFn();
  const route = routes.find((r) => r.serverId === requestedSource);
  if (!route) {
    throw new Error(
      `No SSH route configured for source host "${requestedSource}" to export Antigravity sign-in.`,
    );
  }
  const remoteIsolatedHome =
    input.antigravityHome?.trim() ||
    (input.id?.trim() && input.id.trim().toLowerCase() !== "antigravity"
      ? `~/.${input.id.trim().toLowerCase()}`
      : undefined);
  return readRemoteAntigravityAuthViaSsh(route, deps, remoteIsolatedHome);
}

export async function importAntigravityAuth(
  paseo: PaseoApi,
  input: { id?: string; antigravityHome?: string; tokenJson: string },
  deps?: AntigravityAuthSyncDeps,
): Promise<{ ok: true; email: string | null }> {
  const isolatedHome = await resolveLocalIsolatedAntigravityHome(paseo, input, deps);
  return writeLocalAntigravityAuth(input.tokenJson, deps, isolatedHome);
}
