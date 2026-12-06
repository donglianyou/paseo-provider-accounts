import { getPaseoClient } from "@getpaseo/plugin/client";
import {
  normalizeProxyAddress,
  type ProxyTestResult,
  type SshRouteTestResult,
  type SshSourceRoute,
} from "../shared/contracts";
import { utf8ToBase64 } from "../shared/encoding";
import {
  detectRemoteIsWindows,
  pickRemoteWorkspaceId,
  randomNonce,
  runRemoteNodeJson,
  runRemoteOneShotProvider,
  runRemoteOneShotProviderJson,
} from "./remote-exec";

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const SAFE_SSH_HOST = /^[a-zA-Z0-9][a-zA-Z0-9._@:-]*$/;

export function validateRemoteSshRoute(input: SshSourceRoute): SshSourceRoute {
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
    if (p && (!/^\/[a-zA-Z0-9_./-]+$/.test(p) || p.includes("..") || p.includes("//"))) {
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

const LIST_ROUTES_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const home = (process.env.PASEO_HOME || '').trim() || path.join(os.homedir(), '.paseo');
const filePath = path.join(home, 'plugin-data', 'provider-accounts', 'codex-source-routes.json');
let map = {};
try {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed;
} catch (err) {
  if (!err || err.code !== 'ENOENT') throw err;
}
const routes = [];
for (const [serverId, raw] of Object.entries(map)) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
  if (typeof raw.sshHost !== 'string' || !raw.sshHost.trim()) continue;
  const entry = { serverId, sshHost: raw.sshHost.trim() };
  for (const k of ['container', 'containerUser', 'containerHome', 'volumeHome', 'owner', 'executor', 'socksProxy']) {
    if (typeof raw[k] === 'string' && raw[k].trim()) entry[k] = raw[k].trim();
  }
  routes.push(entry);
}
routes.sort((a, b) => a.serverId.localeCompare(b.serverId));
return { filePath, routes };
`;

const MUTATE_ROUTE_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const home = (process.env.PASEO_HOME || '').trim() || path.join(os.homedir(), '.paseo');
const filePath = path.join(home, 'plugin-data', 'provider-accounts', 'codex-source-routes.json');
let map = {};
try {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed;
} catch (err) {
  if (!err || err.code !== 'ENOENT') throw err;
}
if (payload.op === 'save') {
  const r = payload.route;
  const rec = { sshHost: r.sshHost };
  for (const k of ['container', 'containerUser', 'containerHome', 'volumeHome', 'owner', 'executor', 'socksProxy']) {
    if (r[k]) rec[k] = r[k];
  }
  map[r.serverId] = rec;
} else if (payload.op === 'delete') {
  delete map[payload.serverId];
}
fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
const tmp = filePath + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
try {
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2) + '\\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, filePath);
} finally {
  fs.rmSync(tmp, { force: true });
}
return { ok: true };
`;

const MUTATE_ROUTE_ONESHOT_SCRIPT =
  "import { randomBytes } from 'node:crypto'; import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'; import { homedir } from 'node:os'; import { dirname, join } from 'node:path'; const home = (process.env.PASEO_HOME || '').trim() || join(homedir(), '.paseo'); const filePath = join(home, 'plugin-data', 'provider-accounts', 'codex-source-routes.json'); const payload = JSON.parse(Buffer.from(process.env.PASEO_ROUTE_PAYLOAD_B64 || '', 'base64').toString('utf8')); let map = {}; try { const parsed = JSON.parse(readFileSync(filePath, 'utf8')); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed; } catch {} if (payload.op === 'save') { const r = payload.route; const rec = { sshHost: r.sshHost }; for (const k of ['container', 'containerUser', 'containerHome', 'volumeHome', 'owner', 'executor', 'socksProxy']) { if (r[k]) rec[k] = r[k]; } map[r.serverId] = rec; } else if (payload.op === 'delete') { delete map[payload.serverId]; } mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 }); const tmp = filePath + '.' + randomBytes(6).toString('hex') + '.tmp'; try { writeFileSync(tmp, JSON.stringify(map, null, 2) + '\\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' }); renameSync(tmp, filePath); } finally { rmSync(tmp, { force: true }); } console.error('PASEO_ROUTE_OK:' + (process.env.PASEO_ROUTE_NONCE || '')); process.exit(1);";

const TEST_ROUTE_SCRIPT = `
const { spawnSync } = require('child_process');
const net = require('net');
const r = payload.route;
const sshBin = process.platform === 'win32' ? 'ssh' : '/usr/bin/ssh';
const baseArgs = ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oConnectTimeout=8', '-oControlMaster=no', '-oControlPath=none'];
let sshOk = false;
let sshDetail = '';
const sshRes = spawnSync(sshBin, [...baseArgs, r.sshHost, 'echo PASEO_SSH_OK'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
if (sshRes.status === 0 && (sshRes.stdout || '').includes('PASEO_SSH_OK')) {
  sshOk = true;
  sshDetail = 'Passwordless SSH to ' + r.sshHost + ' succeeded';
} else {
  sshDetail = 'SSH connection failed: ' + ((sshRes.stderr || sshRes.stdout || (sshRes.error && sshRes.error.message) || 'exit ' + sshRes.status).trim().slice(0, 220));
}

const probePort = (host, port, isSocks) => new Promise((resolve) => {
  const startedAt = Date.now();
  let settled = false;
  let buf = Buffer.alloc(0);
  const sock = net.createConnection({ host, port });
  const done = (out) => {
    if (settled) return;
    settled = true;
    sock.removeAllListeners();
    sock.destroy();
    resolve(out);
  };
  sock.setTimeout(1500);
  sock.once('connect', () => {
    if (!isSocks) return done({ ok: true, latencyMs: Math.max(1, Date.now() - startedAt) });
    sock.write(Buffer.from([0x05, 0x01, 0x00]));
  });
  sock.on('data', (chunk) => {
    if (!isSocks) return;
    buf = Buffer.concat([buf, chunk]);
    if (buf.length < 2) return;
    if (buf[0] === 0x05 && buf[1] === 0x00) done({ ok: true, latencyMs: Math.max(1, Date.now() - startedAt) });
    else done({ ok: false, latencyMs: null, reason: 'Non-standard SOCKS5 response' });
  });
  sock.once('timeout', () => done({ ok: false, latencyMs: null, reason: 'Timed out' }));
  sock.once('error', (err) => done({ ok: false, latencyMs: null, reason: err.message }));
  sock.once('close', () => done({ ok: false, latencyMs: null, reason: 'Connection closed' }));
});

let socksProxyOk = null;
let socksDetail = '';
if (r.socksProxy) {
  try {
    const parsed = new URL(r.socksProxy);
    const isSocks = /^socks/i.test(parsed.protocol);
    const port = parsed.port ? Number(parsed.port) : (isSocks ? 1080 : (parsed.protocol === 'https:' ? 443 : 80));
    const probe = await probePort(parsed.hostname, port, isSocks);
    socksProxyOk = probe.ok;
    socksDetail = probe.ok
      ? 'Persistent tunnel ' + parsed.hostname + ':' + port + ' OK (' + (probe.latencyMs || 1) + 'ms)'
      : 'Persistent tunnel ' + parsed.hostname + ':' + port + ' unavailable' + (probe.reason ? ' (' + probe.reason + ')' : '') + ' (an ephemeral SSH tunnel will start on demand)';
  } catch {
    socksProxyOk = false;
    socksDetail = 'Invalid socksProxy URL format';
  }
}

let codexBridgeOk = null;
let bridgeDetail = '';
if (sshOk && r.container && r.containerUser && r.containerHome) {
  const q = (s) => "'" + String(s).replace(/'/g, "'\\\\''") + "'";
  const cmd = ['docker', 'exec', '-u', r.containerUser, '-w', r.containerHome, '-e', 'HOME=' + r.containerHome, r.container, 'codex', '--version'].map(q).join(' ');
  const br = spawnSync(sshBin, [...baseArgs, r.sshHost, cmd], { encoding: 'utf8', timeout: 12000, windowsHide: true });
  const out = (br.stdout || '').trim();
  if (br.status === 0 && out) {
    codexBridgeOk = true;
    bridgeDetail = 'Source container Codex available (' + out + ')';
  } else {
    codexBridgeOk = false;
    bridgeDetail = 'Source container Codex probe failed: ' + ((br.stderr || out || 'exit ' + br.status).trim().slice(0, 180));
  }
}
const ok = sshOk && (codexBridgeOk === null || codexBridgeOk);
const parts = [sshDetail, socksDetail, bridgeDetail].filter(Boolean);
return {
  ok,
  sshOk,
  socksProxyOk,
  codexBridgeOk,
  message: (ok ? 'Route test passed: ' : 'Route test issues: ') + parts.join('; '),
  detail: parts.join('\\n'),
};
`;

const TEST_PROXY_SCRIPT = `
const net = require('net');
const parsed = new URL(payload.proxyUrl);
const isSocks = /^socks/i.test(parsed.protocol);
const host = parsed.hostname;
const port = parsed.port ? Number(parsed.port) : (isSocks ? 1080 : (parsed.protocol === 'https:' ? 443 : 80));
return await new Promise((resolve) => {
  const startedAt = Date.now();
  let settled = false;
  let buf = Buffer.alloc(0);
  const sock = net.createConnection({ host, port });
  const done = (ok, reason) => {
    if (settled) return;
    settled = true;
    sock.removeAllListeners();
    sock.destroy();
    const latencyMs = ok ? Math.max(1, Date.now() - startedAt) : null;
    resolve({
      ok,
      host,
      port,
      latencyMs,
      message: ok
        ? 'Connected to ' + host + ':' + port + ' (' + latencyMs + 'ms)'
        : 'Unable to reach ' + host + ':' + port + (reason ? ': ' + reason : ''),
    });
  };
  sock.setTimeout(2500);
  sock.once('connect', () => {
    if (!isSocks) return done(true);
    sock.write(Buffer.from([0x05, 0x01, 0x00]));
  });
  sock.on('data', (chunk) => {
    if (!isSocks) return;
    buf = Buffer.concat([buf, chunk]);
    if (buf.length < 2) return;
    if (buf[0] === 0x05 && buf[1] === 0x00) done(true);
    else done(false, 'Non-standard SOCKS5 response');
  });
  sock.once('timeout', () => done(false, 'Connection timed out'));
  sock.once('error', (err) => done(false, err.message));
  sock.once('close', () => done(false, 'Connection closed'));
});
`;

export async function listSshRoutesViaPaseoClient(
  serverId: string,
): Promise<{ filePath: string; routes: SshSourceRoute[] }> {
  const client = getPaseoClient(serverId);
  return runRemoteNodeJson<{ filePath: string; routes: SshSourceRoute[] }>(client, {
    name: "provider-accounts-list-routes",
    script: LIST_ROUTES_SCRIPT,
    payload: {},
    timeoutMs: 15_000,
  });
}

export async function saveSshRouteViaPaseoClient(
  serverId: string,
  input: SshSourceRoute,
): Promise<{ ok: true; route: SshSourceRoute }> {
  const route = validateRemoteSshRoute(input);
  const client = getPaseoClient(serverId);
  const workspaceId = await pickRemoteWorkspaceId(client);
  if (workspaceId && typeof client.terminals?.create === "function") {
    await runRemoteNodeJson(client, {
      name: "provider-accounts-save-route",
      script: MUTATE_ROUTE_SCRIPT,
      payload: { op: "save", route },
      timeoutMs: 15_000,
    });
    return { ok: true, route };
  }
  const { config } = await client.config.get();
  const isWindows = await detectRemoteIsWindows(client, config);
  const nonce = randomNonce();
  await runRemoteOneShotProvider(client, {
    idPrefix: "paseo-route-save",
    script: MUTATE_ROUTE_ONESHOT_SCRIPT,
    env: {
      PASEO_ROUTE_PAYLOAD_B64: utf8ToBase64(JSON.stringify({ op: "save", route })),
      PASEO_ROUTE_NONCE: nonce,
    },
    okMarker: `PASEO_ROUTE_OK:${nonce}`,
    isWindows,
  });
  return { ok: true, route };
}

export async function deleteSshRouteViaPaseoClient(
  serverId: string,
  routeServerId: string,
): Promise<{ ok: true }> {
  const client = getPaseoClient(serverId);
  const workspaceId = await pickRemoteWorkspaceId(client);
  if (workspaceId && typeof client.terminals?.create === "function") {
    await runRemoteNodeJson(client, {
      name: "provider-accounts-delete-route",
      script: MUTATE_ROUTE_SCRIPT,
      payload: { op: "delete", serverId: routeServerId },
      timeoutMs: 15_000,
    });
    return { ok: true };
  }
  const { config } = await client.config.get();
  const isWindows = await detectRemoteIsWindows(client, config);
  const nonce = randomNonce();
  await runRemoteOneShotProvider(client, {
    idPrefix: "paseo-route-del",
    script: MUTATE_ROUTE_ONESHOT_SCRIPT,
    env: {
      PASEO_ROUTE_PAYLOAD_B64: utf8ToBase64(JSON.stringify({ op: "delete", serverId: routeServerId })),
      PASEO_ROUTE_NONCE: nonce,
    },
    okMarker: `PASEO_ROUTE_OK:${nonce}`,
    isWindows,
  });
  return { ok: true };
}

export async function testSshRouteViaPaseoClient(
  serverId: string,
  input: SshSourceRoute,
): Promise<SshRouteTestResult> {
  const route = validateRemoteSshRoute(input);
  const client = getPaseoClient(serverId);
  return runRemoteNodeJson<SshRouteTestResult>(client, {
    name: "provider-accounts-test-route",
    script: TEST_ROUTE_SCRIPT,
    payload: { route },
    timeoutMs: 25_000,
  });
}

export async function testProxyViaPaseoClient(
  serverId: string,
  proxyUrl: string,
): Promise<ProxyTestResult> {
  const normalized = normalizeProxyAddress(proxyUrl);
  if (!normalized) {
    return {
      ok: false,
      host: "",
      port: 0,
      latencyMs: null,
      message: "Invalid proxy URL format.",
    };
  }
  const client = getPaseoClient(serverId);
  return runRemoteNodeJson<ProxyTestResult>(client, {
    name: "provider-accounts-test-proxy",
    script: TEST_PROXY_SCRIPT,
    payload: { proxyUrl: normalized },
    timeoutMs: 12_000,
  });
}

export interface EnsureRemoteSshRouteResult {
  status: "existing" | "discovered" | "missing";
  route?: SshSourceRoute;
}

const ENSURE_ROUTE_TERMINAL_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const sourceServerId = String(payload.sourceServerId || '').trim();
const home = (process.env.PASEO_HOME || '').trim() || path.join(os.homedir(), '.paseo');
const filePath = path.join(home, 'plugin-data', 'provider-accounts', 'codex-source-routes.json');
let map = {};
try {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed;
} catch {}
const existing = map[sourceServerId];
if (existing && typeof existing === 'object' && typeof existing.sshHost === 'string' && existing.sshHost.trim()) {
  const route = { serverId: sourceServerId, sshHost: existing.sshHost.trim() };
  if (typeof existing.socksProxy === 'string' && existing.socksProxy.trim()) route.socksProxy = existing.socksProxy.trim();
  return { status: 'existing', route };
}
const probeSocks = (host, port) => new Promise((resolve) => {
  let settled = false;
  let buf = Buffer.alloc(0);
  const sock = net.createConnection({ host, port });
  const done = (ok) => { if (settled) return; settled = true; sock.removeAllListeners(); sock.destroy(); resolve(ok); };
  sock.setTimeout(350);
  sock.once('connect', () => sock.write(Buffer.from([0x05, 0x01, 0x00])));
  sock.on('data', (chunk) => { buf = Buffer.concat([buf, chunk]); if (buf.length >= 2) done(buf[0] === 0x05 && buf[1] === 0x00); });
  sock.once('timeout', () => done(false));
  sock.once('error', () => done(false));
  sock.once('close', () => done(false));
});
const socks17891Ok = await probeSocks('127.0.0.1', 17891);
const ignored = new Set(['github.com', 'gitlab.com', 'gitee.com', 'bitbucket.org', 'ssh.github.com']);
const aliases = [];
try {
  const sshCfg = fs.readFileSync(path.join(os.homedir(), '.ssh', 'config'), 'utf8');
  for (const line of sshCfg.split(/\\r?\\n/)) {
    const m = line.match(/^\\s*Host\\s+(.+)$/i);
    if (!m) continue;
    for (const token of m[1].trim().split(/\\s+/)) {
      const clean = token.trim();
      if (!clean || /[*?!]/.test(clean) || ignored.has(clean.toLowerCase())) continue;
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._@:-]*$/.test(clean)) continue;
      if (!aliases.includes(clean)) aliases.push(clean);
      if (aliases.length >= 8) break;
    }
    if (aliases.length >= 8) break;
  }
} catch {}
const sshBin = process.platform === 'win32' ? 'ssh' : '/usr/bin/ssh';
const baseArgs = ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oConnectTimeout=4', '-oControlMaster=no', '-oControlPath=none'];
const probeCmd = 'echo PASEO_SSH_OK; cat ~/.paseo/server-id 2>/dev/null || true; for c in $(docker ps --format {{.Names}} 2>/dev/null | grep -i paseo | head -n 12); do docker exec $c cat /home/paseo/.paseo/server-id /root/.paseo/server-id 2>/dev/null || true; done; true';
let exactAlias = '';
const workingAliases = [];
for (const alias of aliases) {
  const res = spawnSync(sshBin, [...baseArgs, alias, probeCmd], { encoding: 'utf8', timeout: 6000, windowsHide: true });
  const out = (res.stdout || '');
  if (out.includes('PASEO_SSH_OK')) {
    workingAliases.push(alias);
    if (sourceServerId && out.includes(sourceServerId)) {
      exactAlias = alias;
      break;
    }
  }
}
const chosen = exactAlias || (workingAliases.length === 1 ? workingAliases[0] : '');
if (!chosen) return { status: 'missing' };
const rec = { sshHost: chosen, ...(socks17891Ok ? { socksProxy: 'socks5://127.0.0.1:17891' } : {}) };
map[sourceServerId] = rec;
fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
const tmp = filePath + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
try {
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2) + '\\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, filePath);
} finally {
  fs.rmSync(tmp, { force: true });
}
return { status: 'discovered', route: { serverId: sourceServerId, ...rec } };
`;

const ENSURE_ROUTE_ONESHOT_SCRIPT =
  "import { spawnSync } from 'node:child_process'; import { randomBytes } from 'node:crypto'; import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'; import net from 'node:net'; import { homedir } from 'node:os'; import { dirname, join } from 'node:path'; const sourceServerId = (process.env.PASEO_ROUTE_SRC || '').trim(); const nonce = process.env.PASEO_ROUTE_NONCE || ''; const emit = (obj) => { const b64 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64'); console.error('PASEO_ER_B:' + nonce + ':' + b64 + ':PASEO_ER_E:' + nonce); process.exit(1); }; const home = (process.env.PASEO_HOME || '').trim() || join(homedir(), '.paseo'); const filePath = join(home, 'plugin-data', 'provider-accounts', 'codex-source-routes.json'); let map = {}; try { const parsed = JSON.parse(readFileSync(filePath, 'utf8')); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed; } catch {} const existing = map[sourceServerId]; if (existing && typeof existing === 'object' && typeof existing.sshHost === 'string' && existing.sshHost.trim()) { const route = { serverId: sourceServerId, sshHost: existing.sshHost.trim() }; if (typeof existing.socksProxy === 'string' && existing.socksProxy.trim()) route.socksProxy = existing.socksProxy.trim(); emit({ status: 'existing', route }); } const probeSocks = (host, port) => new Promise((resolve) => { let settled = false; let buf = Buffer.alloc(0); const sock = net.createConnection({ host, port }); const done = (ok) => { if (settled) return; settled = true; sock.removeAllListeners(); sock.destroy(); resolve(ok); }; sock.setTimeout(350); sock.once('connect', () => sock.write(Buffer.from([0x05, 0x01, 0x00]))); sock.on('data', (chunk) => { buf = Buffer.concat([buf, chunk]); if (buf.length >= 2) done(buf[0] === 0x05 && buf[1] === 0x00); }); sock.once('timeout', () => done(false)); sock.once('error', () => done(false)); sock.once('close', () => done(false)); }); const socks17891Ok = await probeSocks('127.0.0.1', 17891); const ignored = new Set(['github.com', 'gitlab.com', 'gitee.com', 'bitbucket.org', 'ssh.github.com']); const aliases = []; try { const sshCfg = readFileSync(join(homedir(), '.ssh', 'config'), 'utf8'); for (const line of sshCfg.split(/\\r?\\n/)) { const m = line.match(/^\\s*Host\\s+(.+)$/i); if (!m) continue; for (const token of m[1].trim().split(/\\s+/)) { const clean = token.trim(); if (!clean || /[*?!]/.test(clean) || ignored.has(clean.toLowerCase())) continue; if (!/^[a-zA-Z0-9][a-zA-Z0-9._@:-]*$/.test(clean)) continue; if (!aliases.includes(clean)) aliases.push(clean); if (aliases.length >= 8) break; } if (aliases.length >= 8) break; } } catch {} const sshBin = process.platform === 'win32' ? 'ssh' : '/usr/bin/ssh'; const baseArgs = ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oConnectTimeout=4', '-oControlMaster=no', '-oControlPath=none']; const probeCmd = 'echo PASEO_SSH_OK; cat ~/.paseo/server-id 2>/dev/null || true; for c in $(docker ps --format {{.Names}} 2>/dev/null | grep -i paseo | head -n 12); do docker exec $c cat /home/paseo/.paseo/server-id /root/.paseo/server-id 2>/dev/null || true; done; true'; let exactAlias = ''; const workingAliases = []; for (const alias of aliases) { const res = spawnSync(sshBin, [...baseArgs, alias, probeCmd], { encoding: 'utf8', timeout: 6000, windowsHide: true }); const out = res.stdout || ''; if (out.includes('PASEO_SSH_OK')) { workingAliases.push(alias); if (sourceServerId && out.includes(sourceServerId)) { exactAlias = alias; break; } } } const chosen = exactAlias || (workingAliases.length === 1 ? workingAliases[0] : ''); if (!chosen) emit({ status: 'missing' }); const rec = { sshHost: chosen, ...(socks17891Ok ? { socksProxy: 'socks5://127.0.0.1:17891' } : {}) }; map[sourceServerId] = rec; mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 }); const tmp = filePath + '.' + randomBytes(6).toString('hex') + '.tmp'; try { writeFileSync(tmp, JSON.stringify(map, null, 2) + '\\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' }); renameSync(tmp, filePath); } finally { rmSync(tmp, { force: true }); } emit({ status: 'discovered', route: { serverId: sourceServerId, ...rec } });";

export async function ensureRemoteSshRouteViaPaseoClient(
  serverId: string,
  sourceServerId: string,
): Promise<EnsureRemoteSshRouteResult> {
  const cleanSourceId = sourceServerId.trim();
  if (!SAFE_ID.test(cleanSourceId)) {
    return { status: "missing" };
  }
  const client = getPaseoClient(serverId);
  const { config } = await client.config.get();
  const isWindows = await detectRemoteIsWindows(client, config);
  const nonce = randomNonce();

  try {
    return await runRemoteOneShotProviderJson<EnsureRemoteSshRouteResult>(client, {
      idPrefix: "paseo-route-ensure",
      script: ENSURE_ROUTE_ONESHOT_SCRIPT,
      env: {
        PASEO_ROUTE_SRC: cleanSourceId,
        PASEO_ROUTE_NONCE: nonce,
      },
      beginMarker: `PASEO_ER_B:${nonce}:`,
      endMarker: `:PASEO_ER_E:${nonce}`,
      isWindows,
    });
  } catch {
    const workspaceId = await pickRemoteWorkspaceId(client);
    if (!workspaceId || typeof client.terminals?.create !== "function") {
      return { status: "missing" };
    }
    try {
      return await runRemoteNodeJson<EnsureRemoteSshRouteResult>(client, {
        name: "provider-accounts-ensure-route",
        script: ENSURE_ROUTE_TERMINAL_SCRIPT,
        payload: { sourceServerId: cleanSourceId },
        timeoutMs: 20_000,
      });
    } catch {
      return { status: "missing" };
    }
  }
}
