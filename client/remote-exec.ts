import { getPaseoClient } from "@getpaseo/plugin/client";
import type { RuntimeBundleOutput } from "../shared/contracts";
import { base64ToUtf8, utf8ToBase64 } from "../shared/encoding";

export type HostPaseoClient = ReturnType<typeof getPaseoClient>;

interface RemoteConfigLike {
  pluginsEnabled?: boolean;
  plugins?: Record<string, { enabled?: boolean; path?: string } | undefined>;
  providers?: Record<string, Record<string, unknown>>;
}

const stagedRuntimeCache = new Set<string>();

export function randomNonce(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.replace(/[^a-z0-9]/gi, "");
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function chunkBase64Lines(value: string, chunkSize = 180): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < value.length; i += chunkSize) {
    chunks.push(value.slice(i, i + chunkSize));
  }
  return chunks;
}

export function extractLastFramedBase64(
  lines: readonly string[],
  beginMarker: string,
  endMarker: string,
): string | null {
  let active = false;
  let chunks: string[] = [];
  let lastFound: string | null = null;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!active) {
      const idx = trimmed.indexOf(beginMarker);
      if (idx >= 0) {
        const rest = trimmed.slice(idx + beginMarker.length);
        const endIdx = rest.indexOf(endMarker);
        if (endIdx >= 0) {
          lastFound = rest.slice(0, endIdx).replace(/[^A-Za-z0-9+/=]/g, "");
        } else {
          active = true;
          chunks = rest ? [rest] : [];
        }
      }
      continue;
    }
    const endIdx = trimmed.indexOf(endMarker);
    if (endIdx >= 0) {
      chunks.push(trimmed.slice(0, endIdx));
      lastFound = chunks.join("").replace(/[^A-Za-z0-9+/=]/g, "");
      active = false;
      chunks = [];
    } else {
      chunks.push(trimmed);
    }
  }
  return lastFound;
}

function looksLikeWindowsPath(value: string): boolean {
  const trimmed = value.trim();
  return /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\") || trimmed.includes("\\");
}

export function isWindowsRemoteConfig(
  config: RemoteConfigLike,
  workspaceCwds: readonly string[] = [],
): boolean {
  for (const cwd of workspaceCwds) {
    if (looksLikeWindowsPath(cwd)) return true;
  }
  for (const plugin of Object.values(config.plugins ?? {})) {
    if (typeof plugin?.path === "string" && looksLikeWindowsPath(plugin.path)) {
      return true;
    }
  }
  for (const prov of Object.values(config.providers ?? {})) {
    if (Array.isArray(prov?.command)) {
      const first = typeof prov.command[0] === "string" ? prov.command[0] : "";
      if (/^[a-zA-Z]:[\\/]/.test(first) || /\.(?:exe|cmd|bat)$/i.test(first)) return true;
    }
    if (prov?.env && typeof prov.env === "object" && !Array.isArray(prov.env)) {
      for (const val of Object.values(prov.env as Record<string, unknown>)) {
        if (typeof val === "string" && /^[a-zA-Z]:[\\/]/.test(val.trim())) return true;
      }
    }
  }
  return false;
}

export async function listRemoteWorkspaces(
  client: HostPaseoClient,
): Promise<Array<{ id: string; cwd: string }>> {
  const res = await Promise.resolve()
    .then(() => client.workspaces?.list?.())
    .catch(() => null);
  const rec = res && typeof res === "object" ? (res as unknown as Record<string, unknown>) : null;
  const rawEntries = Array.isArray(rec?.entries)
    ? rec.entries
    : Array.isArray(rec?.workspaces)
      ? rec.workspaces
      : null;
  if (!Array.isArray(rawEntries)) return [];
  const result: Array<{ id: string; cwd: string }> = [];
  for (const rawItem of rawEntries) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = rawItem as Record<string, unknown>;
    const rawId = typeof item.id === "string" ? item.id : typeof item.workspaceId === "string" ? item.workspaceId : "";
    if (!rawId.trim()) continue;
    let cwd = "";
    for (const key of ["workspaceDirectory", "projectRootPath", "cwd", "path"]) {
      const val = item[key];
      if (typeof val === "string" && val.trim()) {
        cwd = val.trim();
        break;
      }
    }
    result.push({ id: rawId.trim(), cwd });
  }
  return result;
}

export async function pickRemoteWorkspaceId(client: HostPaseoClient): Promise<string | null> {
  const list = await listRemoteWorkspaces(client);
  return list[0]?.id ?? null;
}

export async function detectRemoteIsWindows(
  client: HostPaseoClient,
  config: RemoteConfigLike,
): Promise<boolean> {
  if (isWindowsRemoteConfig(config)) return true;
  const [workspaces, projectsRes] = await Promise.all([
    listRemoteWorkspaces(client),
    Promise.resolve()
      .then(() => client.projects?.list?.())
      .catch(() => null),
  ]);
  const hintPaths = workspaces.map((w) => w.cwd);
  const projRec =
    projectsRes && typeof projectsRes === "object"
      ? (projectsRes as unknown as Record<string, unknown>)
      : null;
  const projList = Array.isArray(projRec?.entries)
    ? projRec.entries
    : Array.isArray(projRec?.projects)
      ? projRec.projects
      : [];
  for (const rawProj of projList) {
    if (!rawProj || typeof rawProj !== "object") continue;
    const item = rawProj as Record<string, unknown>;
    for (const key of ["rootPath", "path", "projectRootPath"]) {
      if (typeof item[key] === "string" && item[key].trim()) {
        hintPaths.push(item[key].trim());
      }
    }
  }
  return isWindowsRemoteConfig(config, hintPaths);
}

export function hasEnabledLocalPlugin(config: RemoteConfigLike): boolean {
  const plugin = config.plugins?.["provider-accounts"];
  return Boolean(
    config.pluginsEnabled !== false &&
      plugin &&
      plugin.enabled !== false &&
      typeof plugin.path === "string" &&
      plugin.path.trim().length > 0,
  );
}

/**
 * Run a short Node.js script on a remote host via a temporary Paseo terminal.
 * Both the script body and JSON payload are passed over stdin as base64, avoiding
 * all POSIX/Windows shell quoting issues and `$` variable expansion.
 */
export async function runRemoteNodeJson<T>(
  client: HostPaseoClient,
  opts: {
    name: string;
    script: string;
    payload: unknown;
    timeoutMs?: number;
  },
): Promise<T> {
  if (typeof client.terminals?.create !== "function") {
    throw new Error("Remote terminal API is unavailable on this host.");
  }
  const workspaceId = await pickRemoteWorkspaceId(client);
  if (!workspaceId) {
    throw new Error("No workspace is available on the target host for remote command execution.");
  }

  const nonce = randomNonce();
  const readyMarker = `RN_R_${nonce}`;
  const okBegin = `RN_O_${nonce}`;
  const okEnd = `RN_OE_${nonce}`;
  const errBegin = `RN_E_${nonce}`;
  const errEnd = `RN_EE_${nonce}`;

  // Zero `$` characters, double-quote-safe for bash, zsh, PowerShell, and cmd.exe.
  const bootstrap =
    `node -e "const n='${nonce}',s='ST_'+n,e='END_'+n;let b='';` +
    `const emit=(t,v)=>{console.log('RN_'+t+'_'+n);const enc=Buffer.from(v,'utf8').toString('base64');for(let i=0;i<enc.length;i+=120)console.log(enc.slice(i,i+120));console.log('RN_'+t+'E_'+n)};` +
    `console.log('RN_'+'R_'+n);` +
    `process.stdin.setEncoding('utf8');` +
    `process.stdin.on('data',d=>{b+=d;const i=b.indexOf(e);if(i<0)return;const j=b.indexOf(s);if(j<0)return;` +
    `Promise.resolve().then(async()=>{const pkt=JSON.parse(Buffer.from(b.slice(j+s.length,i).replace(/[^A-Za-z0-9+/=]/g,''),'base64').toString('utf8'));` +
    `const fn=new Function('require','payload','return (async () => {'+pkt.script+'})()');` +
    `const res=await fn(require,pkt.payload);emit('O',JSON.stringify(res===undefined?null:res));` +
    `}).catch(err=>{emit('E',String(err&&err.message||err))}).finally(()=>process.exit(0))})"`;

  const term = await client.terminals.create({ workspaceId, name: opts.name });
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  try {
    term.write(`${bootstrap}\r`);
    let ready = false;
    while (Date.now() < deadline) {
      const cap = await term.capture({ start: 0, stripAnsi: true });
      if ((cap.lines ?? []).join("\n").includes(readyMarker)) {
        ready = true;
        break;
      }
      await delay(120);
    }
    if (!ready) {
      throw new Error("Timed out waiting for Node on the target host.");
    }

    const encoded = utf8ToBase64(JSON.stringify({ script: opts.script, payload: opts.payload }));
    const chunks = chunkBase64Lines(encoded, 180);
    term.write(`ST_${nonce}\r`);
    for (let idx = 0; idx < chunks.length; idx += 1) {
      term.write(`${chunks[idx]}\r`);
      if ((idx + 1) % 2 === 0) {
        await delay(25);
      }
    }
    term.write(`END_${nonce}\r`);

    while (Date.now() < deadline) {
      const cap = await term.capture({ start: 0, stripAnsi: true });
      const lines = cap.lines ?? [];
      const okB64 = extractLastFramedBase64(lines, okBegin, okEnd);
      if (okB64 !== null) {
        return JSON.parse(base64ToUtf8(okB64)) as T;
      }
      const errB64 = extractLastFramedBase64(lines, errBegin, errEnd);
      if (errB64 !== null) {
        throw new Error(base64ToUtf8(errB64) || "Remote Node command failed.");
      }
      await delay(120);
    }
    throw new Error("Timed out waiting for remote command result.");
  } finally {
    await term.kill().catch(() => undefined);
  }
}

/**
 * Fallback one-shot execution via a temporary ACP provider when the target host
 * has no workspace open for terminals (e.g. a freshly added server).
 */
export async function runRemoteOneShotProvider(
  client: HostPaseoClient,
  opts: {
    idPrefix: string;
    script: string;
    env: Record<string, string>;
    okMarker: string;
    isWindows: boolean;
  },
): Promise<void> {
  const tempId = `${opts.idPrefix}-${randomNonce().slice(0, 8)}`;
  const nodeBin = opts.isWindows ? "node.exe" : "node";
  await client.config.patch({
    providers: {
      [tempId]: {
        extends: "acp",
        label: "Temporary Provider Accounts sync",
        enabled: true,
        command: [nodeBin, "--input-type=module", "-e", opts.script],
        env: opts.env,
      },
    },
  });
  try {
    await client.providers.refresh({ providers: [tempId] }).catch(() => undefined);
    const snap = await client.providers.snapshot().catch(() => null);
    const entry = snap?.entries.find((e) => e.provider === tempId);
    const errText = typeof entry?.error === "string" ? entry.error : "";
    if (!errText.includes(opts.okMarker)) {
      throw new Error(errText || "Remote one-shot provider sync did not confirm completion.");
    }
  } finally {
    await client.config.patch({ removeProviders: [tempId] }).catch(() => undefined);
  }
}

export async function runRemoteOneShotProviderJson<T>(
  client: HostPaseoClient,
  opts: {
    idPrefix: string;
    script: string;
    env: Record<string, string>;
    beginMarker: string;
    endMarker: string;
    isWindows: boolean;
  },
): Promise<T> {
  const tempId = `${opts.idPrefix}-${randomNonce().slice(0, 8)}`;
  const nodeBin = opts.isWindows ? "node.exe" : "node";
  await client.config.patch({
    providers: {
      [tempId]: {
        extends: "acp",
        label: "Temporary Provider Accounts sync",
        enabled: true,
        command: [nodeBin, "--input-type=module", "-e", opts.script],
        env: opts.env,
      },
    },
  });
  try {
    await client.providers.refresh({ providers: [tempId] }).catch(() => undefined);
    const snap = await client.providers.snapshot().catch(() => null);
    const entry = snap?.entries.find((e) => e.provider === tempId);
    const errText = typeof entry?.error === "string" ? entry.error : "";
    const startIdx = errText.indexOf(opts.beginMarker);
    const endIdx = startIdx >= 0 ? errText.indexOf(opts.endMarker, startIdx + opts.beginMarker.length) : -1;
    if (startIdx < 0 || endIdx < 0) {
      throw new Error(errText || "Remote one-shot provider probe did not return a framed result.");
    }
    const b64 = errText
      .slice(startIdx + opts.beginMarker.length, endIdx)
      .replace(/[^A-Za-z0-9+/=]/g, "");
    return JSON.parse(base64ToUtf8(b64)) as T;
  } finally {
    await client.config.patch({ removeProviders: [tempId] }).catch(() => undefined);
  }
}

const STAGE_RUNTIME_TERMINAL_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const home = (process.env.PASEO_HOME || '').trim() || path.join(os.homedir(), '.paseo');
const dir = path.join(home, 'plugin-data', 'provider-accounts', 'runtime');
const verFile = path.join(dir, '.version');
const expected = ['codex-source.mjs', 'codex-source-input.mjs', 'codex-source-bridge.cjs', 'antigravity-storage.mjs', 'ssh-proxy-launcher.mjs', 'domestic-launcher.mjs', 'remote-quota-probe.mjs'];
try {
  if (fs.readFileSync(verFile, 'utf8').trim() === payload.version && expected.every((f) => fs.existsSync(path.join(dir, f)))) {
    return { staged: false, version: payload.version };
  }
} catch {}
const decoded = JSON.parse(zlib.gunzipSync(Buffer.from(payload.gzipBase64, 'base64')).toString('utf8'));
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
for (const [name, content] of Object.entries(decoded.files || {})) {
  if (!expected.includes(name) || typeof content !== 'string') continue;
  const dest = path.join(dir, name);
  const tmp = dest + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, dest);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
const verTmp = verFile + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
try {
  fs.writeFileSync(verTmp, String(decoded.version || payload.version) + '\\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  fs.renameSync(verTmp, verFile);
} finally {
  fs.rmSync(verTmp, { force: true });
}
return { staged: true, version: String(decoded.version || payload.version) };
`;

const STAGE_RUNTIME_ONESHOT_SCRIPT =
  "import { randomBytes } from 'node:crypto'; import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { join } from 'node:path'; import { gunzipSync } from 'node:zlib'; const home = (process.env.PASEO_HOME || '').trim() || join(homedir(), '.paseo'); const dir = join(home, 'plugin-data', 'provider-accounts', 'runtime'); const verFile = join(dir, '.version'); const ver = (process.env.PASEO_RT_VER || '').trim(); const n = Number(process.env.PASEO_RT_N || '0'); const expected = ['codex-source.mjs', 'codex-source-input.mjs', 'codex-source-bridge.cjs', 'antigravity-storage.mjs', 'ssh-proxy-launcher.mjs', 'domestic-launcher.mjs', 'remote-quota-probe.mjs']; const nonce = process.env.PASEO_RT_NONCE || ''; let already = false; try { already = readFileSync(verFile, 'utf8').trim() === ver && expected.every((f) => existsSync(join(dir, f))); } catch {} if (!already) { let b64 = ''; for (let i = 0; i < n; i++) b64 += process.env['PASEO_RT_' + i] || ''; const decoded = JSON.parse(gunzipSync(Buffer.from(b64, 'base64')).toString('utf8')); mkdirSync(dir, { recursive: true, mode: 0o700 }); for (const [name, content] of Object.entries(decoded.files || {})) { if (!expected.includes(name) || typeof content !== 'string') continue; const dst = join(dir, name); const tmp = dst + '.' + randomBytes(6).toString('hex') + '.tmp'; try { writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' }); renameSync(tmp, dst); } finally { rmSync(tmp, { force: true }); } } const vt = verFile + '.' + randomBytes(6).toString('hex') + '.tmp'; try { writeFileSync(vt, ver + '\\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' }); renameSync(vt, verFile); } finally { rmSync(vt, { force: true }); } } console.error('PASEO_RT_OK:' + nonce); process.exit(1);";

export async function stageRuntimeBundleViaPaseoClient(
  serverId: string,
  bundle: RuntimeBundleOutput,
  options?: { forceWhenPluginEnabled?: boolean },
): Promise<void> {
  const forceWhenPluginEnabled = Boolean(options?.forceWhenPluginEnabled);
  const cacheKey = `${serverId}:${bundle.version}:${forceWhenPluginEnabled ? "force" : "auto"}`;
  if (stagedRuntimeCache.has(cacheKey)) return;

  const client = getPaseoClient(serverId);
  const { config } = await client.config.get();
  if (!forceWhenPluginEnabled && hasEnabledLocalPlugin(config as RemoteConfigLike)) {
    stagedRuntimeCache.add(cacheKey);
    return;
  }

  const isWindows = await detectRemoteIsWindows(client, config as RemoteConfigLike);
  const chunks = chunkBase64Lines(bundle.gzipBase64, 7_500);
  const nonce = randomNonce();
  const env: Record<string, string> = {
    PASEO_RT_VER: bundle.version,
    PASEO_RT_N: String(chunks.length),
    PASEO_RT_NONCE: nonce,
  };
  chunks.forEach((chunk, idx) => {
    env[`PASEO_RT_${idx}`] = chunk;
  });

  try {
    await runRemoteOneShotProvider(client, {
      idPrefix: "paseo-rt-stage",
      script: STAGE_RUNTIME_ONESHOT_SCRIPT,
      env,
      okMarker: `PASEO_RT_OK:${nonce}`,
      isWindows,
    });
    stagedRuntimeCache.add(cacheKey);
    return;
  } catch (oneShotErr) {
    const workspaceId = await pickRemoteWorkspaceId(client);
    if (!workspaceId || typeof client.terminals?.create !== "function") {
      throw oneShotErr;
    }
    await runRemoteNodeJson(client, {
      name: "provider-accounts-stage-runtime",
      script: STAGE_RUNTIME_TERMINAL_SCRIPT,
      payload: { version: bundle.version, gzipBase64: bundle.gzipBase64 },
      timeoutMs: 20_000,
    });
    stagedRuntimeCache.add(cacheKey);
  }
}

export function clearStagedRuntimeCache(): void {
  stagedRuntimeCache.clear();
}
