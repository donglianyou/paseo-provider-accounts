import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const safeHost = /^[a-zA-Z0-9][a-zA-Z0-9._@:-]*$/;

function expandHome(value, home) {
  if (value === "~") return home;
  return /^~[\\/]/.test(value) ? path.join(home, value.slice(2)) : value;
}

export function antigravitySnapshotPath(id, paseoHome = process.env.PASEO_HOME || path.join(homedir(), ".paseo")) {
  if (!safeId.test(id)) throw new Error("Invalid Antigravity provider ID.");
  return path.join(paseoHome, "plugin-data", "provider-accounts", "antigravity-synced", id + ".json");
}

export function clearAntigravityKeyring(platform = process.platform) {
  const command = {
    darwin: ["/usr/bin/security", "delete-generic-password", "-s", "gemini", "-a", "antigravity"],
    linux: ["secret-tool", "clear", "service", "gemini", "username", "antigravity"],
    win32: ["cmdkey.exe", "/delete:gemini:antigravity"],
  }[platform];
  if (!command) return;
  const [bin, ...args] = command;
  try {
    execFileSync(bin, args, { stdio: "ignore", timeout: 2000 });
  } catch {
    // File storage also works on hosts without a keyring or an unlocked desktop session.
  }
}

export function writeAntigravityJson(destination, token) {
  mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = destination + "." + randomBytes(8).toString("hex") + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(token) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function withAntigravityWriter(token) {
  return { ...token, writer_id: "paseo-sync-" + randomBytes(16).toString("hex") };
}

function parseToken(raw) {
  if (Buffer.byteLength(raw) > 32768) return null;
  try {
    const token = JSON.parse(raw);
    return [token?.token?.refresh_token, token?.token?.access_token].some(
      (value) => typeof value === "string" && value.trim() && !value.includes("\0"),
    ) ? token : null;
  } catch {
    return null;
  }
}

function readText(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return "";
  }
}

function email(token) {
  return typeof token?.id_token_email === "string" ? token.id_token_email.trim().toLowerCase() : "";
}

function expiry(token) {
  return Date.parse(token?.token?.expiry) || 0;
}

// Kept self-contained because it also runs via SSH on hosts without the plugin.
export const ANTIGRAVITY_READ_SCRIPT = String.raw`
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const h = os.homedir();
const value = (process.env.PASEO_AGY_EXPORT_HOME || '').trim();
const iso = value === '~' ? h : /^~[\\/]/.test(value) ? path.join(h, value.slice(2)) : value;
const candidates = [path.join(iso || h, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')];
const custom = iso || process.env.ANTIGRAVITY_HOME?.trim();
if (custom) candidates.push(path.join(custom, 'antigravity-oauth-token'));
function emit(raw) {
  const doc = JSON.parse(raw);
  if (Buffer.byteLength(raw) <= 32768 &&
      [doc?.token?.refresh_token, doc?.token?.access_token].some((v) => typeof v === 'string' && v.trim())) {
    process.stdout.write(JSON.stringify(doc));
    process.exit(0);
  }
}
for (const file of candidates) {
  try { emit(fs.readFileSync(file, 'utf8')); } catch {}
}
if (!iso && process.platform === 'darwin') {
  try {
    const raw = require('node:child_process').execFileSync('/usr/bin/security',
      ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w'],
      { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const prefix = 'go-keyring-base64:';
    emit(raw.startsWith(prefix) ? Buffer.from(raw.slice(prefix.length), 'base64').toString('utf8') : raw);
  } catch {}
}
process.exit(1);
`;

const quote = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";

export function antigravitySshArgs(route, sourceHome) {
  const sshHost = route.sshHost?.trim();
  if (!safeHost.test(sshHost || "")) throw new Error("Invalid Antigravity source SSH host.");
  if (sourceHome && /[\0\r\n]/.test(sourceHome)) throw new Error("Invalid Antigravity source home.");
  const homeArg = sourceHome ? ["PASEO_AGY_EXPORT_HOME=" + sourceHome] : [];
  const nodeArgs = ["node", "-e", ANTIGRAVITY_READ_SCRIPT];
  const { container, containerUser, containerHome } = route;
  if ([container, containerUser].some((value) => value && !safeId.test(value)) ||
      (containerHome && (!/^\/[a-zA-Z0-9_./-]+$/.test(containerHome) || path.posix.normalize(containerHome) !== containerHome))) {
    throw new Error("Invalid Antigravity source container settings.");
  }
  const command = container
    ? ["docker", "exec", ...(containerUser ? ["-u", containerUser] : []),
       ...(containerHome ? ["-w", containerHome, "-e", "HOME=" + containerHome] : []),
       ...(sourceHome ? ["-e", ...homeArg] : []), container, ...nodeArgs]
    : ["env", ...homeArg, ...nodeArgs];
  return [
    "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=8",
    "-oControlMaster=no", "-oControlPath=none", sshHost, command.map(quote).join(" "),
  ];
}

export async function ensureSyncedAntigravityAuth(env, options = {}) {
  const id = env.PASEO_ANTIGRAVITY_PROVIDER_ID;
  if (!id) return;
  const home = options.home ?? homedir();
  const paseoHome = options.paseoHome ?? (process.env.PASEO_HOME || path.join(home, ".paseo"));
  const snapshotFile = antigravitySnapshotPath(id, paseoHome);
  const snapshotRaw = readText(snapshotFile);
  // Clearing a snapshot detaches the local account even if an old launch still has the env.
  if (!snapshotRaw) return;
  const snapshot = parseToken(snapshotRaw);
  if (!email(snapshot)) throw new Error("Antigravity sync snapshot has no account email.");
  const isolated = env.ANTIGRAVITY_HOME?.trim();
  const tokenFile = options.tokenFile ?? path.join(
    isolated ? expandHome(isolated, home) : home,
    ".gemini", "antigravity-cli", "antigravity-oauth-token",
  );
  const current = parseToken(readText(tokenFile));
  const expires = expiry(current);
  if (
    email(current) === email(snapshot) &&
    (!expires || (expires > Date.now() + 5 * 60_000 && expires >= expiry(snapshot)))
  ) {
    if (expiry(current) > expiry(snapshot)) writeAntigravityJson(snapshotFile, current);
    return;
  }

  let upstream;
  const server = env.PASEO_ANTIGRAVITY_AUTH_SOURCE_SERVER;
  if (server && safeId.test(server)) {
    try {
      const routes = JSON.parse(readText(path.join(paseoHome, "plugin-data", "provider-accounts", "codex-source-routes.json")));
      if (Object.hasOwn(routes, server)) {
        const args = antigravitySshArgs(routes[server], env.PASEO_ANTIGRAVITY_AUTH_SOURCE_HOME);
        const stdout = options.execSsh
          ? await options.execSsh(args)
          : (await execFileAsync(process.platform === "win32" ? "ssh" : "/usr/bin/ssh", args, {
              timeout: 10_000, maxBuffer: 65_536, windowsHide: true,
            })).stdout;
        upstream = parseToken(stdout);
      }
    } catch {
      // The snapshot supports disconnected hosts and routes that are temporarily unavailable.
    }
  }
  // Recheck after SSH so logout or a new deployment can supersede this repair.
  if (readText(snapshotFile) !== snapshotRaw) return ensureSyncedAntigravityAuth(env, options);
  const latest = parseToken(readText(tokenFile));
  const sameAccount = email(latest) === email(snapshot);
  const fresh = email(upstream) === email(snapshot) && expiry(upstream) >= expiry(snapshot)
    ? upstream : snapshot;
  if (sameAccount && (
    !expiry(latest) ||
    expiry(latest) >= expiry(fresh) ||
    expiry(fresh) <= Date.now() ||
    (latest.token.refresh_token && !fresh.token.refresh_token)
  )) {
    if (expiry(latest) > expiry(snapshot)) writeAntigravityJson(snapshotFile, latest);
    return;
  }
  const restored = withAntigravityWriter(fresh);
  if (!sameAccount && id === "antigravity") clearAntigravityKeyring(options.platform);
  if (readText(snapshotFile) !== snapshotRaw) return;
  writeAntigravityJson(tokenFile, restored);
  writeAntigravityJson(snapshotFile, restored);
}
