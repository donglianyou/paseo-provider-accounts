import { RUNTIME_LAUNCHER_FILES } from "./runtime-files";
import type { PaseoApi } from "@getpaseo/client";
import type { RuntimeBundleOutput } from "./contracts";
import { base64ToUtf8 } from "./encoding";
import {
  delay,
  randomNonce,
  chunkBase64Lines,
  listRemoteWorkspaces,
  pickRemoteWorkspaceId,
  runRemoteNodeJson,
} from "./remote-node";
export {
  randomNonce,
  delay,
  chunkBase64Lines,
  extractLastFramedBase64,
  listRemoteWorkspaces,
  pickRemoteWorkspaceId,
  runRemoteNodeJson,
} from "./remote-node";

export type HostPaseoClient = PaseoApi;
export type ResolveHost = (serverId: string) => HostPaseoClient;

export const DEFAULT_HOST_RETRY_DELAYS_MS = [1_000, 1_500, 2_500, 3_500, 4_000] as const;

export type ProviderSnapshotEntryLike = {
  provider: string;
  status?: string;
  enabled?: boolean;
  label?: string;
  error?: string;
  fetchedAt?: string;
  models?: unknown[];
  [key: string]: unknown;
};

interface CompactThinkingSetLike {
  options?: unknown[];
  defaultOptionId?: string;
}

interface CompactModelLike {
  thinkingSet?: number;
  [key: string]: unknown;
}

interface CompactEntryLike {
  provider: string;
  models?: CompactModelLike[];
  fetchedAt?: string;
  [key: string]: unknown;
}

interface WireProviderSnapshotLike {
  entries?: unknown[];
  fetchedAt?: Record<string, string>;
  compactSnapshot?: {
    entries?: CompactEntryLike[];
    thinkingSets?: CompactThinkingSetLike[];
  };
}

type SnapshotEntryOf<S> =
  NonNullable<S> extends { entries?: ReadonlyArray<infer E> } ? E : ProviderSnapshotEntryLike;

/**
 * Extracts provider snapshot entries from both expanded SDK payloads (`entries`)
 * and Paseo App wire payloads (`entries: []` + `compactSnapshot` + `fetchedAt`).
 */
export function extractProviderSnapshotEntries<S>(snapshot: S): Array<SnapshotEntryOf<S>> {
  if (!snapshot || typeof snapshot !== "object") return [];
  const raw = snapshot as WireProviderSnapshotLike;
  if (Array.isArray(raw.entries) && raw.entries.length > 0) {
    return raw.entries as Array<SnapshotEntryOf<S>>;
  }
  const compact = raw.compactSnapshot;
  if (!compact || !Array.isArray(compact.entries) || compact.entries.length === 0) {
    return [];
  }
  const thinkingSets = Array.isArray(compact.thinkingSets) ? compact.thinkingSets : [];
  const freshness =
    raw.fetchedAt && typeof raw.fetchedAt === "object" && !Array.isArray(raw.fetchedAt)
      ? raw.fetchedAt
      : null;

  return compact.entries.map((entry) => {
    const { models, ...entryFields } = entry;
    const expandedModels = Array.isArray(models)
      ? models.map((model) => {
          const { thinkingSet, ...modelFields } = model;
          const set =
            typeof thinkingSet === "number" && thinkingSet >= 0
              ? thinkingSets[thinkingSet]
              : undefined;
          return {
            provider: entryFields.provider,
            ...modelFields,
            ...(set
              ? {
                  thinkingOptions: set.options,
                  ...(set.defaultOptionId !== undefined
                    ? { defaultThinkingOptionId: set.defaultOptionId }
                    : {}),
                }
              : {}),
          };
        })
      : undefined;
    const fetchedAt =
      typeof entryFields.fetchedAt === "string"
        ? entryFields.fetchedAt
        : freshness && typeof freshness[entryFields.provider] === "string"
          ? freshness[entryFields.provider]
          : undefined;
    return {
      ...entryFields,
      ...(expandedModels !== undefined ? { models: expandedModels } : {}),
      ...(fetchedAt !== undefined ? { fetchedAt } : {}),
    };
  }) as Array<SnapshotEntryOf<S>>;
}

export function errorTextWithCause(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 3 && cur !== undefined && cur !== null; depth += 1) {
    parts.push(cur instanceof Error ? cur.message : String(cur));
    cur = typeof cur === "object" && "cause" in cur ? (cur as { cause?: unknown }).cause : null;
  }
  return parts.join(" | ");
}

export function isTransientHostError(err: unknown): boolean {
  const msg = errorTextWithCause(err);
  return /paseo host is disconnected|paseo connection changed|paseo client is released|paseo api is disposed|transport (?:closed|not connected)|code 1006|socket hang up|econnreset|connection closed|broken pipe|\bepipe\b/i.test(
    msg,
  );
}

export function isDisconnectedHostError(err: unknown): boolean {
  const msg = errorTextWithCause(err);
  return /host is disconnected|connection changed|client is released/i.test(msg);
}

export interface HostRetryOptions {
  delaysMs?: readonly number[];
  retryLiveness?: boolean;
}

export function isHostLivenessTimeout(error: unknown): boolean {
  return /\bliveness check timed out\b/i.test(errorTextWithCause(error));
}

export async function withTransientHostRetry<T>(
  fn: () => Promise<T>,
  options?: HostRetryOptions,
): Promise<T> {
  const delays = options?.delaysMs ?? DEFAULT_HOST_RETRY_DELAYS_MS;
  let lastError: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const retryable =
        isTransientHostError(err) || (options?.retryLiveness && isHostLivenessTimeout(err));
      if (attempt >= delays.length || !retryable) {
        throw err;
      }
      const waitMs = delays[attempt] ?? 0;
      if (waitMs > 0) await delay(waitMs);
    }
  }
  throw lastError;
}

async function flushPendingTempProviders(
  client: HostPaseoClient,
  cleanupIds: Set<string>,
): Promise<void> {
  if (cleanupIds.size === 0) return;
  const ids = [...cleanupIds];
  try {
    await client.config.patch({ removeProviders: ids });
    for (const id of ids) cleanupIds.delete(id);
  } catch {
    // Best-effort cleanup of stale temporary providers after a reconnect.
  }
}

interface RemoteConfigLike {
  pluginsEnabled?: boolean;
  plugins?: Record<string, { enabled?: boolean; path?: string } | undefined>;
  providers?: Record<string, Record<string, unknown>>;
}

const stagedRuntimeCache = new Map<string, string>();
const pendingStages = new Map<string, { version: string; result: Promise<void> }>();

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

// Installed plugins run on this host, even when the provider commands and
// environment paths were copied from another OS.
function installedPluginIsWindows(config: RemoteConfigLike): boolean | undefined {
  if (!hasEnabledLocalPlugin(config)) return undefined;
  const path = config.plugins?.["provider-accounts"]?.path?.trim();
  if (!path) return undefined;
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(path)) return true;
  if (path.startsWith("/")) return false;
  return undefined;
}

export async function detectRemoteIsWindows(
  client: HostPaseoClient,
  config: RemoteConfigLike,
): Promise<boolean> {
  const installed = installedPluginIsWindows(config);
  if (installed !== undefined) return installed;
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
    cleanupIds?: Set<string>;
    getClient?: () => HostPaseoClient;
  },
): Promise<void> {
  const tempId = `${opts.idPrefix}-${randomNonce()}`;
  const nodeBin = opts.isWindows ? "node.exe" : "node";
  if (opts.cleanupIds && opts.cleanupIds.size > 0) {
    await flushPendingTempProviders(client, opts.cleanupIds);
  }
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
  opts.cleanupIds?.add(tempId);
  try {
    const readErr = async () => {
      try {
        const snap = await client.providers.snapshot();
        const entry = extractProviderSnapshotEntries(snap).find((e) => e.provider === tempId);
        return typeof entry?.error === "string" ? entry.error : "";
      } catch (err) {
        if (isTransientHostError(err)) throw err;
        return "";
      }
    };
    const isSettled = (text: string) =>
      text.includes(opts.okMarker) || Boolean(opts.doneMarkers?.some((m) => text.includes(m)));
    let errText = await readErr();
    if (!isSettled(errText)) {
      try {
        await client.providers.refresh({ providers: [tempId] });
      } catch (err) {
        if (isTransientHostError(err)) throw err;
      }
      errText = await readErr();
    }
    if (!errText.includes(opts.okMarker)) {
      throw new Error(errText || "Remote one-shot provider sync did not confirm completion.");
    }
  } finally {
    const cleanupClient = () => {
      try {
        return opts.getClient ? opts.getClient() : client;
      } catch {
        return client;
      }
    };
    try {
      await cleanupClient().config.patch({ removeProviders: [tempId] });
      opts.cleanupIds?.delete(tempId);
    } catch {
      // Best-effort cleanup; if disconnected, cleanupIds retries on reconnect.
    }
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
    cleanupIds?: Set<string>;
    getClient?: () => HostPaseoClient;
  },
): Promise<T> {
  const tempId = `${opts.idPrefix}-${randomNonce()}`;
  const nodeBin = opts.isWindows ? "node.exe" : "node";
  if (opts.cleanupIds && opts.cleanupIds.size > 0) {
    await flushPendingTempProviders(client, opts.cleanupIds);
  }
  // A disconnect can lose the reply after the daemon has applied the patch.
  opts.cleanupIds?.add(tempId);
  try {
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
    const readErr = async () => {
      try {
        const snap = await client.providers.snapshot();
        const entry = extractProviderSnapshotEntries(snap).find((e) => e.provider === tempId);
        return typeof entry?.error === "string" ? entry.error : "";
      } catch (err) {
        if (isTransientHostError(err)) throw err;
        return "";
      }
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
      try {
        await client.providers.refresh({ providers: [tempId] });
      } catch (err) {
        if (isTransientHostError(err)) throw err;
      }
      errText = await readErr();
      b64 = extract(errText);
    }
    if (b64 === null) {
      throw new Error(errText || "Remote one-shot provider probe did not return a framed result.");
    }
    return JSON.parse(base64ToUtf8(b64)) as T;
  } finally {
    const cleanupClient = () => {
      try {
        return opts.getClient ? opts.getClient() : client;
      } catch {
        return client;
      }
    };
    try {
      await cleanupClient().config.patch({ removeProviders: [tempId] });
      opts.cleanupIds?.delete(tempId);
    } catch {
      // Best-effort cleanup; if disconnected, cleanupIds retries on reconnect.
    }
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
const expected = ${JSON.stringify(RUNTIME_LAUNCHER_FILES)};
const pruneStaleParts = () => {
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith('.stage-') || !name.endsWith('.part')) continue;
      const p = path.join(dir, name);
      try { if (now - fs.statSync(p).mtimeMs > 300000) fs.rmSync(p, { force: true }); } catch {}
    }
  } catch {}
};
try {
  if (fs.readFileSync(verFile, 'utf8').trim() === payload.version && expected.every((f) => fs.existsSync(path.join(dir, f)))) {
    pruneStaleParts();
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
pruneStaleParts();
return { staged: true, version: String(decoded.version || payload.version) };
`;

const STAGE_RUNTIME_ONESHOT_SCRIPT =
  "import { randomBytes } from 'node:crypto'; import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { join } from 'node:path'; import { gunzipSync } from 'node:zlib'; const home = (process.env.PASEO_HOME || '').trim() || join(homedir(), '.paseo'); const dir = join(home, 'plugin-data', 'provider-accounts', 'runtime'); const verFile = join(dir, '.version'); const ver = (process.env.PASEO_RT_VER || '').trim(); const n = Number(process.env.PASEO_RT_N || '0'); const expected = " + JSON.stringify(RUNTIME_LAUNCHER_FILES) + "; const nonce = process.env.PASEO_RT_NONCE || ''; let already = false; try { already = readFileSync(verFile, 'utf8').trim() === ver && expected.every((f) => existsSync(join(dir, f))); } catch {} if (!already) { let b64 = ''; for (let i = 0; i < n; i++) b64 += process.env['PASEO_RT_' + i] || ''; const decoded = JSON.parse(gunzipSync(Buffer.from(b64, 'base64')).toString('utf8')); mkdirSync(dir, { recursive: true, mode: 0o700 }); for (const [name, content] of Object.entries(decoded.files || {})) { if (!expected.includes(name) || typeof content !== 'string') continue; const dst = join(dir, name); const tmp = dst + '.' + randomBytes(6).toString('hex') + '.tmp'; try { writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' }); renameSync(tmp, dst); } finally { rmSync(tmp, { force: true }); } } const vt = verFile + '.' + randomBytes(6).toString('hex') + '.tmp'; try { writeFileSync(vt, ver + '\\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' }); renameSync(vt, verFile); } finally { rmSync(vt, { force: true }); } } console.error('PASEO_RT_OK:' + nonce); process.exit(1);";

// Registration and snapshot refresh can start two processes for a single
// chunk. The version marker is published last, after all launchers are in place.
const STAGED_RUNTIME_PROBE = `
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
const home = (process.env.PASEO_HOME || '').trim() || join(homedir(), '.paseo');
const dir = join(home, 'plugin-data', 'provider-accounts', 'runtime');
const verFile = join(dir, '.version');
const ver = (process.env.PASEO_RT_VER || '').trim();
const nonce = process.env.PASEO_RT_NONCE || '';
const expected = ${JSON.stringify(RUNTIME_LAUNCHER_FILES)};
function installed() {
  try {
    return readFileSync(verFile, 'utf8').trim() === ver && expected.every(f => existsSync(join(dir, f)));
  } catch {
    return false;
  }
}
`;

const STAGE_RUNTIME_CHECK_ONESHOT_SCRIPT = STAGED_RUNTIME_PROBE + `
console.error((installed() ? 'PASEO_RT_OK:' : 'PASEO_RT_MISS:') + nonce);
process.exit(1);
`;

const STAGE_RUNTIME_CHUNK_ONESHOT_SCRIPT = STAGED_RUNTIME_PROBE + String.raw`
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
const idx = Number(process.env.PASEO_RT_IDX || '0');
const total = Number(process.env.PASEO_RT_TOTAL || '1');
const isFinal = process.env.PASEO_RT_FINAL === '1';
const part = process.env.PASEO_RT_DATA || '';
const partPath = i => join(dir, '.stage-' + nonce + '-' + i + '.part');
function publish(file, content) {
  const tmp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}
mkdirSync(dir, { recursive: true, mode: 0o700 });
if (!isFinal) {
  if (!installed()) publish(partPath(idx), part);
  console.error('PASEO_RT_PART_OK:' + nonce + ':' + idx);
} else {
  try {
    if (!installed()) {
      let b64 = '';
      for (let i = 0; i < total - 1; i++) b64 += readFileSync(partPath(i), 'utf8');
      const decoded = JSON.parse(gunzipSync(Buffer.from(b64 + part, 'base64')).toString('utf8'));
      if (decoded.version !== ver || !expected.every(name => typeof decoded.files?.[name] === 'string'))
        throw new Error('Incomplete Provider Accounts runtime.');
      for (const name of expected) publish(join(dir, name), decoded.files[name]);
      publish(verFile, ver + '\n');
    }
  } catch (error) {
    // The first probe may have finished and removed the parts while this
    // one was reading them. Require the complete installation in that case.
    if (!installed()) throw error;
  } finally {
    for (let i = 0; i < total - 1; i++) rmSync(partPath(i), { force: true });
    try {
      const now = Date.now();
      for (const name of readdirSync(dir)) {
        if (!name.startsWith('.stage-') || !name.endsWith('.part')) continue;
        const file = join(dir, name);
        try { if (now - statSync(file).mtimeMs > 300000) rmSync(file, { force: true }); } catch {}
      }
    } catch {}
  }
  console.error('PASEO_RT_OK:' + nonce);
}
process.exit(1);
`;

export async function stageRuntimeBundle(
  getPaseoClient: ResolveHost,
  serverId: string,
  bundle: RuntimeBundleOutput,
  options?: { forceWhenPluginEnabled?: boolean; retryDelaysMs?: readonly number[] },
): Promise<void> {
  const forceWhenPluginEnabled = Boolean(options?.forceWhenPluginEnabled);
  // The runtime directory is shared by all versions on a host. Serialize
  // replacements there, but let different machines prepare in parallel.
  for (;;) {
    const pending = pendingStages.get(serverId);
    if (!pending) break;
    if (pending.version !== bundle.version) {
      // A different version can be retried independently of a failed transfer.
      await pending.result.catch(() => {});
      continue;
    }
    await pending.result;
    // An automatic check can skip a target with an enabled plugin. A forced
    // request still needs a standalone copy if that happened.
    if (!forceWhenPluginEnabled) return;
  }
  if (stagedRuntimeCache.get(serverId) === bundle.version) return;
  const result = stageOnce(getPaseoClient, serverId, bundle, options).finally(() => {
    pendingStages.delete(serverId);
  });
  pendingStages.set(serverId, { version: bundle.version, result });
  return result;
}

async function stageOnce(
  getPaseoClient: ResolveHost,
  serverId: string,
  bundle: RuntimeBundleOutput,
  options?: { forceWhenPluginEnabled?: boolean; retryDelaysMs?: readonly number[] },
): Promise<void> {
  const forceWhenPluginEnabled = Boolean(options?.forceWhenPluginEnabled);
  const retryOpts = options?.retryDelaysMs ? { delaysMs: options.retryDelaysMs } : undefined;
  const cleanupIds = new Set<string>();
  const getFresh = () => getPaseoClient(serverId);

  const withFreshPaseoClient = <T>(
    id: string,
    fn: (client: HostPaseoClient) => Promise<T>,
    retry?: { delaysMs?: readonly number[] },
  ) => withTransientHostRetry(() => fn(getPaseoClient(id)), retry);

  const initial = await withFreshPaseoClient(
    serverId,
    async (client) => {
      const { config } = await client.config.get();
      if (!forceWhenPluginEnabled && hasEnabledLocalPlugin(config as RemoteConfigLike)) {
        return { skip: true as const, isWindows: false };
      }
      const isWindows = await detectRemoteIsWindows(client, config as RemoteConfigLike);
      return { skip: false as const, isWindows };
    },
    retryOpts,
  );
  // Never cache an installation as proof that the standalone files exist.
  if (initial.skip) return;
  stagedRuntimeCache.delete(serverId);

  const isWindows = initial.isWindows;
  const nonce = randomNonce();

  const stageViaTerminalFallback = async (fallbackCause: unknown) => {
    await withFreshPaseoClient(
      serverId,
      async (client) => {
        const workspaceId = await pickRemoteWorkspaceId(client);
        if (!workspaceId || typeof client.terminals?.create !== "function") {
          throw fallbackCause;
        }
        await runRemoteNodeJson(client, {
          name: "provider-accounts-stage-runtime",
          script: STAGE_RUNTIME_TERMINAL_SCRIPT,
          payload: { version: bundle.version, gzipBase64: bundle.gzipBase64 },
          timeoutMs: 60_000,
        });
      },
      retryOpts,
    );
  };

  // For bundles > 20 KB, check .version with a tiny 0.5 KB probe first, then stage via
  // idempotent <=14 KB chunks on ALL OSes. This avoids both Windows' 32 KB CreateProcess
  // env limit and Relay/WebSocket max-payload disconnects (code 1006) on macOS/Linux.
  if (bundle.gzipBase64.length > 20_000) {
    try {
      await withFreshPaseoClient(
        serverId,
        (client) =>
          runRemoteOneShotProvider(client, {
            idPrefix: "paseo-rt-check",
            script: STAGE_RUNTIME_CHECK_ONESHOT_SCRIPT,
            env: { PASEO_RT_VER: bundle.version, PASEO_RT_NONCE: nonce },
            okMarker: `PASEO_RT_OK:${nonce}`,
            doneMarkers: [`PASEO_RT_MISS:${nonce}`],
            isWindows,
            cleanupIds,
            getClient: getFresh,
          }),
        retryOpts,
      );
      stagedRuntimeCache.set(serverId, bundle.version);
      return;
    } catch (checkErr) {
      if (isTransientHostError(checkErr)) {
        throw checkErr;
      }
      // Not staged yet (PASEO_RT_MISS) -> continue to chunked staging.
    }
    try {
      const parts = chunkBase64Lines(bundle.gzipBase64, 14_000);
      for (let i = 0; i < parts.length; i += 1) {
        const isFinal = i === parts.length - 1;
        await withFreshPaseoClient(
          serverId,
          (client) =>
            runRemoteOneShotProvider(client, {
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
              cleanupIds,
              getClient: getFresh,
            }),
          retryOpts,
        );
      }
      stagedRuntimeCache.set(serverId, bundle.version);
      return;
    } catch (chunkErr) {
      if (isTransientHostError(chunkErr)) {
        throw chunkErr;
      }
      await stageViaTerminalFallback(chunkErr);
      stagedRuntimeCache.set(serverId, bundle.version);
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
    await withFreshPaseoClient(
      serverId,
      (client) =>
        runRemoteOneShotProvider(client, {
          idPrefix: "paseo-rt-stage",
          script: STAGE_RUNTIME_ONESHOT_SCRIPT,
          env,
          okMarker: `PASEO_RT_OK:${nonce}`,
          isWindows,
          cleanupIds,
          getClient: getFresh,
        }),
      retryOpts,
    );
    stagedRuntimeCache.set(serverId, bundle.version);
    return;
  } catch (oneShotErr) {
    if (isTransientHostError(oneShotErr)) {
      throw oneShotErr;
    }
    await stageViaTerminalFallback(oneShotErr);
    stagedRuntimeCache.set(serverId, bundle.version);
  }
}

export function clearStagedRuntimeCache(): void {
  stagedRuntimeCache.clear();
}
