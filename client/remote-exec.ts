import { getPaseoClient } from "@getpaseo/plugin/client";
import type { RuntimeBundleOutput } from "../shared/contracts";
import { base64ToUtf8 } from "../shared/encoding";
import {
  randomNonce,
  chunkBase64Lines,
  listRemoteWorkspaces,
  pickRemoteWorkspaceId,
  runRemoteNodeJson,
} from "../shared/remote-node";
export {
  randomNonce,
  delay,
  chunkBase64Lines,
  extractLastFramedBase64,
  listRemoteWorkspaces,
  pickRemoteWorkspaceId,
  runRemoteNodeJson,
} from "../shared/remote-node";

export type HostPaseoClient = ReturnType<typeof getPaseoClient>;

interface RemoteConfigLike {
  pluginsEnabled?: boolean;
  plugins?: Record<string, { enabled?: boolean; path?: string } | undefined>;
  providers?: Record<string, Record<string, unknown>>;
}

const stagedRuntimeCache = new Set<string>();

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

export async function detectRemoteIsWindows(
  client: HostPaseoClient,
  config: RemoteConfigLike,
): Promise<boolean> {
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
  // A provider copied from another OS may still contain absolute source paths.
  const nativePath = hintPaths.find((path) => path.startsWith("/") || looksLikeWindowsPath(path));
  return nativePath ? looksLikeWindowsPath(nativePath) : isWindowsRemoteConfig(config);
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
    doneMarkers?: readonly string[];
    isWindows: boolean;
  },
): Promise<void> {
  const tempId = `${opts.idPrefix}-${randomNonce()}`;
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
    const readErr = async () => {
      const snap = await client.providers.snapshot().catch(() => null);
      const entry = snap?.entries.find((e) => e.provider === tempId);
      return typeof entry?.error === "string" ? entry.error : "";
    };
    const isSettled = (text: string) =>
      text.includes(opts.okMarker) || Boolean(opts.doneMarkers?.some((m) => text.includes(m)));
    let errText = await readErr();
    if (!isSettled(errText)) {
      await client.providers.refresh({ providers: [tempId] }).catch(() => undefined);
      errText = await readErr();
    }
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
  const tempId = `${opts.idPrefix}-${randomNonce()}`;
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
    const readErr = async () => {
      const snap = await client.providers.snapshot().catch(() => null);
      const entry = snap?.entries.find((e) => e.provider === tempId);
      return typeof entry?.error === "string" ? entry.error : "";
    };
    const extract = (text: string) => {
      const startIdx = text.indexOf(opts.beginMarker);
      const endIdx =
        startIdx >= 0 ? text.indexOf(opts.endMarker, startIdx + opts.beginMarker.length) : -1;
      if (startIdx < 0 || endIdx < 0) return null;
      return text
        .slice(startIdx + opts.beginMarker.length, endIdx)
        .replace(/[^A-Za-z0-9+/=]/g, "");
    };
    let errText = await readErr();
    let b64 = extract(errText);
    if (b64 === null) {
      await client.providers.refresh({ providers: [tempId] }).catch(() => undefined);
      errText = await readErr();
      b64 = extract(errText);
    }
    if (b64 === null) {
      throw new Error(errText || "Remote one-shot provider probe did not return a framed result.");
    }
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
const expected = ['codex-source.mjs', 'codex-source-input.mjs', 'codex-source-bridge.cjs', 'antigravity-storage.mjs', 'ssh-proxy-launcher.mjs', 'domestic-launcher.mjs', 'remote-quota-probe.mjs', 'remote-checkin.mjs', 'reset-cards.mjs'];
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
  "import { randomBytes } from 'node:crypto'; import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { join } from 'node:path'; import { gunzipSync } from 'node:zlib'; const home = (process.env.PASEO_HOME || '').trim() || join(homedir(), '.paseo'); const dir = join(home, 'plugin-data', 'provider-accounts', 'runtime'); const verFile = join(dir, '.version'); const ver = (process.env.PASEO_RT_VER || '').trim(); const n = Number(process.env.PASEO_RT_N || '0'); const expected = ['codex-source.mjs', 'codex-source-input.mjs', 'codex-source-bridge.cjs', 'antigravity-storage.mjs', 'ssh-proxy-launcher.mjs', 'domestic-launcher.mjs', 'remote-quota-probe.mjs', 'remote-checkin.mjs', 'reset-cards.mjs']; const nonce = process.env.PASEO_RT_NONCE || ''; let already = false; try { already = readFileSync(verFile, 'utf8').trim() === ver && expected.every((f) => existsSync(join(dir, f))); } catch {} if (!already) { let b64 = ''; for (let i = 0; i < n; i++) b64 += process.env['PASEO_RT_' + i] || ''; const decoded = JSON.parse(gunzipSync(Buffer.from(b64, 'base64')).toString('utf8')); mkdirSync(dir, { recursive: true, mode: 0o700 }); for (const [name, content] of Object.entries(decoded.files || {})) { if (!expected.includes(name) || typeof content !== 'string') continue; const dst = join(dir, name); const tmp = dst + '.' + randomBytes(6).toString('hex') + '.tmp'; try { writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' }); renameSync(tmp, dst); } finally { rmSync(tmp, { force: true }); } } const vt = verFile + '.' + randomBytes(6).toString('hex') + '.tmp'; try { writeFileSync(vt, ver + '\\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' }); renameSync(vt, verFile); } finally { rmSync(vt, { force: true }); } } console.error('PASEO_RT_OK:' + nonce); process.exit(1);";

const STAGE_RUNTIME_CHECK_ONESHOT_SCRIPT =
  "import { existsSync, readFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { join } from 'node:path'; const home = (process.env.PASEO_HOME || '').trim() || join(homedir(), '.paseo'); const dir = join(home, 'plugin-data', 'provider-accounts', 'runtime'); const verFile = join(dir, '.version'); const ver = (process.env.PASEO_RT_VER || '').trim(); const expected = ['codex-source.mjs', 'codex-source-input.mjs', 'codex-source-bridge.cjs', 'antigravity-storage.mjs', 'ssh-proxy-launcher.mjs', 'domestic-launcher.mjs', 'remote-quota-probe.mjs', 'remote-checkin.mjs', 'reset-cards.mjs']; const nonce = process.env.PASEO_RT_NONCE || ''; let ok = false; try { ok = readFileSync(verFile, 'utf8').trim() === ver && expected.every((f) => existsSync(join(dir, f))); } catch {} console.error((ok ? 'PASEO_RT_OK:' : 'PASEO_RT_MISS:') + nonce); process.exit(1);";

const STAGE_RUNTIME_CHUNK_ONESHOT_SCRIPT =
  "import { randomBytes } from 'node:crypto'; import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { join } from 'node:path'; import { gunzipSync } from 'node:zlib'; const home = (process.env.PASEO_HOME || '').trim() || join(homedir(), '.paseo'); const dir = join(home, 'plugin-data', 'provider-accounts', 'runtime'); const verFile = join(dir, '.version'); const ver = (process.env.PASEO_RT_VER || '').trim(); const nonce = process.env.PASEO_RT_NONCE || ''; const idx = Number(process.env.PASEO_RT_IDX || '0'); const total = Number(process.env.PASEO_RT_TOTAL || '1'); const isFinal = process.env.PASEO_RT_FINAL === '1'; const part = process.env.PASEO_RT_DATA || ''; const expected = ['codex-source.mjs', 'codex-source-input.mjs', 'codex-source-bridge.cjs', 'antigravity-storage.mjs', 'ssh-proxy-launcher.mjs', 'domestic-launcher.mjs', 'remote-quota-probe.mjs', 'remote-checkin.mjs', 'reset-cards.mjs']; mkdirSync(dir, { recursive: true, mode: 0o700 }); const partPath = (i) => join(dir, '.stage-' + nonce + '-' + i + '.part'); writeFileSync(partPath(idx), part, { encoding: 'utf8', mode: 0o600 }); if (isFinal) { try { let b64 = ''; for (let i = 0; i < total; i++) b64 += readFileSync(partPath(i), 'utf8'); const decoded = JSON.parse(gunzipSync(Buffer.from(b64, 'base64')).toString('utf8')); for (const [name, content] of Object.entries(decoded.files || {})) { if (!expected.includes(name) || typeof content !== 'string') continue; const dst = join(dir, name); const tmp = dst + '.' + randomBytes(6).toString('hex') + '.tmp'; try { writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' }); renameSync(tmp, dst); } finally { rmSync(tmp, { force: true }); } } const vt = verFile + '.' + randomBytes(6).toString('hex') + '.tmp'; try { writeFileSync(vt, ver + '\\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' }); renameSync(vt, verFile); } finally { rmSync(vt, { force: true }); } } finally { for (let i = 0; i < total; i++) rmSync(partPath(i), { force: true }); } console.error('PASEO_RT_OK:' + nonce); } else { console.error('PASEO_RT_PART_OK:' + nonce + ':' + idx); } process.exit(1);";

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
  const nonce = randomNonce();

  // For bundles > 20 KB, check .version with a tiny 0.5 KB probe first, then stage via
  // idempotent <=14 KB chunks on ALL OSes. This avoids both Windows' 32 KB CreateProcess
  // env limit and Relay/WebSocket max-payload disconnects (code 1006) on macOS/Linux.
  if (bundle.gzipBase64.length > 20_000) {
    try {
      await runRemoteOneShotProvider(client, {
        idPrefix: "paseo-rt-check",
        script: STAGE_RUNTIME_CHECK_ONESHOT_SCRIPT,
        env: { PASEO_RT_VER: bundle.version, PASEO_RT_NONCE: nonce },
        okMarker: `PASEO_RT_OK:${nonce}`,
        doneMarkers: [`PASEO_RT_MISS:${nonce}`],
        isWindows,
      });
      stagedRuntimeCache.add(cacheKey);
      return;
    } catch {
      // Not staged yet (PASEO_RT_MISS) -> continue to chunked staging.
    }
    try {
      const parts = chunkBase64Lines(bundle.gzipBase64, 14_000);
      for (let i = 0; i < parts.length; i += 1) {
        const isFinal = i === parts.length - 1;
        await runRemoteOneShotProvider(client, {
          idPrefix: "paseo-rt-stage",
          script: STAGE_RUNTIME_CHUNK_ONESHOT_SCRIPT,
          env: {
            PASEO_RT_VER: bundle.version,
            PASEO_RT_NONCE: nonce,
            PASEO_RT_IDX: String(i),
            PASEO_RT_TOTAL: String(parts.length),
            PASEO_RT_FINAL: isFinal ? "1" : "0",
            PASEO_RT_DATA: parts[i]!,
          },
          okMarker: isFinal ? `PASEO_RT_OK:${nonce}` : `PASEO_RT_PART_OK:${nonce}:${i}`,
          isWindows,
        });
      }
      stagedRuntimeCache.add(cacheKey);
      return;
    } catch (chunkErr) {
      const workspaceId = await pickRemoteWorkspaceId(client);
      if (!workspaceId || typeof client.terminals?.create !== "function") {
        throw chunkErr;
      }
      await runRemoteNodeJson(client, {
        name: "provider-accounts-stage-runtime",
        script: STAGE_RUNTIME_TERMINAL_SCRIPT,
        payload: { version: bundle.version, gzipBase64: bundle.gzipBase64 },
        timeoutMs: 60_000,
      });
      stagedRuntimeCache.add(cacheKey);
      return;
    }
  }

  const chunks = chunkBase64Lines(bundle.gzipBase64, 7_500);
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
      timeoutMs: 60_000,
    });
    stagedRuntimeCache.add(cacheKey);
  }
}

export function clearStagedRuntimeCache(): void {
  stagedRuntimeCache.clear();
}
