import operations from "../shared/operations.json";
import { getPaseoClient } from "@getpaseo/plugin/client";
import {
  ACCOUNT_EMAIL_ENV,
  ACCOUNT_PLAN_ENV,
  ANTIGRAVITY_PROVIDER_ID_ENV,
  ANTIGRAVITY_AUTH_SOURCE_SERVER_ENV,
  ANTIGRAVITY_AUTH_SOURCE_HOME_ENV,
  DOMESTIC_ACP_PRESETS,
  ISOLATED_DIR_ENV_KEYS,
  LOAD_SSH_PROXY_LAUNCHER,
  MINIMAX_AUTH_SOURCE_DIR_ENV,
  MINIMAX_AUTH_SOURCE_SERVER_ENV,
  classifyProviderMeta,
  domesticActionCommand,
  isManagedBuiltinId,
  isQoderPreset,
  readCodexSourceBinding,
  readProxySourceBinding,
  type LoginJobSnapshot,
  type LoginMethod,
} from "../shared/contracts";
import { utf8ToBase64 } from "../shared/encoding";
import {
  detectAwaitingAuthCode,
  extractAuthUrl,
  extractDeviceCode,
  normalizeSubmittedAuthCode,
  stripAnsi,
} from "../shared/login-parse";
import {
  chunkBase64Lines,
  delay,
  detectRemoteIsWindows,
  pickRemoteWorkspaceId,
  randomNonce,
  runRemoteNodeJson,
  type HostPaseoClient,
} from "./remote-exec";

interface RawProviderConfig {
  extends?: string;
  command?: string[];
  env?: Record<string, unknown>;
  [key: string]: unknown;
}

interface RemoteLoginJob {
  jobId: string;
  serverId: string;
  providerId: string;
  nonce: string;
  client: HostPaseoClient;
  term: Awaited<ReturnType<NonNullable<HostPaseoClient["terminals"]>["create"]>>;
  snapshot: LoginJobSnapshot;
  startedAt: number;
  cleanedUp: boolean;
}

const REMOTE_LOGIN_TIMEOUT_MS = operations.timers.loginMinutes.initial * 60_000;
const remoteLoginJobs = new Map<string, RemoteLoginJob>();

function asStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function resolveRemoteBinary(
  providerId: string,
  cfg: RawProviderConfig,
  preset?: string,
): string {
  const meta = classifyProviderMeta(providerId, cfg);
  const isAntigravity =
    providerId === "antigravity" || cfg.extends === "antigravity" || meta.kind === "antigravity";
  const normalizeBin = (bin: string) =>
    isAntigravity && bin.trim().toLowerCase() === "antigravity" ? "agy" : bin.trim();
  const env = asStringRecord(cfg.env);
  if (env.PASEO_ORIGINAL_COMMAND) {
    try {
      const parsed = JSON.parse(env.PASEO_ORIGINAL_COMMAND);
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0].trim()) {
        return normalizeBin(parsed[0]);
      }
    } catch {
      // Ignore invalid JSON.
    }
  }
  if (Array.isArray(cfg.command) && typeof cfg.command[0] === "string" && cfg.command[0].trim()) {
    const first = cfg.command[0].trim();
    if (!/^(?:node|node\.exe)$/i.test(first.split(/[\\/]/).pop() ?? "")) {
      return normalizeBin(first);
    }
  }
  if (providerId === "codex" || cfg.extends === "codex") return "codex";
  if (providerId === "claude" || cfg.extends === "claude") return "claude";
  if (isAntigravity) return "agy";
  if (preset && preset in DOMESTIC_ACP_PRESETS) {
    return DOMESTIC_ACP_PRESETS[preset as keyof typeof DOMESTIC_ACP_PRESETS].defaultCommand[0] ?? preset;
  }
  return providerId;
}

function resolveExplicitRemoteCommand(providerId: string, cfg: RawProviderConfig): string[] | null {
  const meta = classifyProviderMeta(providerId, cfg);
  const isAntigravity =
    providerId === "antigravity" || cfg.extends === "antigravity" || meta.kind === "antigravity";
  const env = asStringRecord(cfg.env);
  const clean = (arr: unknown): string[] | null => {
    if (!Array.isArray(arr) || arr.length === 0 || typeof arr[0] !== "string" || !arr[0].trim()) {
      return null;
    }
    const first = arr[0].trim();
    if (/^(?:node|node\.exe)$/i.test(first.split(/[\\/]/).pop() ?? "")) return null;
    if (isAntigravity && first.toLowerCase() === "antigravity") return null;
    if (/^(?:agy|claude|codex)$/i.test(first) && arr.length === 1) return null;
    return arr.map(String);
  };
  if (env.PASEO_ORIGINAL_COMMAND) {
    try {
      const parsed = clean(JSON.parse(env.PASEO_ORIGINAL_COMMAND));
      if (parsed) return parsed;
    } catch {
      // Ignore invalid JSON.
    }
  }
  return clean(cfg.command);
}

export function isRemoteLoginJobId(jobId: string): boolean {
  return jobId.startsWith("remote:");
}

export async function startRemoteLoginViaPaseoClient(
  serverId: string,
  providerId: string,
  method: LoginMethod,
  options?: { ensureRuntime?: () => Promise<void> },
): Promise<LoginJobSnapshot> {
  const client = getPaseoClient(serverId);
  const { config } = await client.config.get();
  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const cfg = rawProviders[providerId] ?? (isManagedBuiltinId(providerId) ? {} : undefined);
  if (!cfg) {
    throw new Error(`Provider "${providerId}" was not found on the selected host.`);
  }

  const env = asStringRecord(cfg.env);
  if (readCodexSourceBinding(env)) {
    throw new Error("Manage sign-in on the selected Codex source host, or open Edit to unlink it.");
  }

  const meta = classifyProviderMeta(providerId, cfg);
  const proxySource = readProxySourceBinding(env);
  const binary = resolveRemoteBinary(providerId, cfg, meta.domesticPreset ?? undefined);

  let args: string[];
  let initialMessage: string;
  if (meta.kind === "codex-official") {
    const useDevice = method === "device" || method === "relogin-device";
    args = useDevice ? ["login", "--device-auth"] : ["login"];
    initialMessage = useDevice
      ? "Requesting an OpenAI device login code on target host..."
      : "Starting browser sign-in on target host. Complete authorization in the opened page...";
  } else if (meta.kind === "antigravity" && meta.antigravityMode === "google-oauth") {
    args = ["acp", "--login"];
    initialMessage = proxySource
      ? `Starting Antigravity Google sign-in via "${proxySource.hostLabel}" SSH proxy tunnel...`
      : "Starting Antigravity Google sign-in on target host...";
  } else if (meta.kind === "claude-official") {
    args = ["auth", "login"];
    initialMessage = proxySource
      ? `Starting official Claude sign-in via "${proxySource.hostLabel}" SSH proxy tunnel...`
      : "Starting official Claude sign-in on target host...";
  } else if (meta.kind === "domestic-acp" && meta.domesticPreset) {
    const preset = meta.domesticPreset;
    if (preset === "trae") {
      if (env.TRAECLI_PERSONAL_ACCESS_TOKEN && method === "device") {
        args = ["login", "--with-trae-pat"];
        if (env.TRAECLI_HOST) args.push("--base-url", env.TRAECLI_HOST);
        initialMessage = "Exchanging Personal Access Token (PAT) for TRAE credentials on target host...";
      } else {
        args = ["login"];
        initialMessage = "Starting TRAE browser SSO sign-in on target host...";
      }
    } else if (isQoderPreset(preset)) {
      args = ["login"];
      initialMessage =
        preset === "qoder-cn"
          ? "Starting Qoder CN sign-in on target host..."
          : "Starting Qoder International sign-in on target host...";
    } else if (preset === "kimi") {
      args = ["login"];
      initialMessage = "Starting Kimi Code sign-in on target host...";
    } else if (preset === "minimax-code") {
      args = ["login", "--no-browser"];
      initialMessage =
        "Starting MiniMax Code sign-in on target host. Follow the authorization link below...";
    } else {
      const title = DOMESTIC_ACP_PRESETS[preset].title;
      throw new Error(
        `${title} requires entering an API key in Edit, or copying the terminal login command to run interactive sign-in on the target host.`,
      );
    }
  } else {
    throw new Error(
      "This provider type does not use browser OAuth sign-in. Edit it to configure an API key or switch to official mode.",
    );
  }

  if (typeof client.terminals?.create !== "function") {
    throw new Error("Remote terminal API is unavailable on the selected host.");
  }
  const workspaceId = await pickRemoteWorkspaceId(client);
  if (!workspaceId) {
    throw new Error(
      "No workspace is open on the target host to run interactive sign-in. Create or open any workspace on that host first.",
    );
  }

  const isWindows = await detectRemoteIsWindows(client, config);
  let spawnBin = binary;
  let spawnArgs = args;
  const spawnEnv: Record<string, string> = { ...env };
  if (meta.kind === "domestic-acp" && meta.domesticPreset === "minimax-code") {
    await options?.ensureRuntime?.().catch(() => undefined);
    const loginCmd = domesticActionCommand("minimax-code", "login", { isWindows });
    spawnBin = loginCmd[0]!;
    spawnArgs = loginCmd.slice(1);
  }
  if (proxySource) {
    await options?.ensureRuntime?.();
    spawnBin = isWindows ? "node.exe" : "node";
    const agentArg =
      meta.kind === "codex-official"
        ? "codex"
        : meta.kind === "claude-official"
          ? "claude"
          : "antigravity";
    spawnArgs = [
      "--input-type=module",
      "-e",
      LOAD_SSH_PROXY_LAUNCHER,
      "--",
      `--paseo-agent=${agentArg}`,
      ...args,
    ];
    const explicitCmd = resolveExplicitRemoteCommand(providerId, cfg);
    if (explicitCmd) {
      spawnEnv.PASEO_PROXY_SOURCE_TARGET_CMD = JSON.stringify(explicitCmd);
    } else {
      delete spawnEnv.PASEO_PROXY_SOURCE_TARGET_CMD;
    }
  }

  const isolateAntigravityHome =
    !proxySource &&
    meta.kind === "antigravity" &&
    meta.antigravityMode === "google-oauth" &&
    Boolean(spawnEnv.ANTIGRAVITY_HOME?.trim());

  const nonce = randomNonce();
  const readyMarker = `RL_R_${nonce}`;
  const startMarker = `RL_S_${nonce}`;
  const exitPrefix = `RL_X_${nonce}:`;

  const bootstrap =
    `node -e "const fs=require('fs'),os=require('os'),p=require('path'),cp=require('child_process'),n='${nonce}',s='ST_'+n,e='END_'+n;let b='',started=false;` +
    `console.log('RL_'+'R_'+n);process.stdin.setEncoding('utf8');` +
    `const onData=d=>{if(started)return;b+=d;const i=b.indexOf(e);if(i<0)return;const j=b.indexOf(s);if(j<0)return;started=true;process.stdin.removeListener('data',onData);` +
    `try{const pkt=JSON.parse(Buffer.from(b.slice(j+s.length,i).replace(/[^A-Za-z0-9+/=]/g,''),'base64').toString('utf8'));` +
    `const h=os.homedir(),exp=v=>v==='~'?h:(v.startsWith('~/')||v.startsWith('~'+p.sep))?p.join(h,v.slice(2)):v;` +
    `const env={...process.env,...pkt.env};` +
    `for(const k of pkt.dirKeys){if(env[k]){env[k]=exp(env[k].trim());try{fs.mkdirSync(env[k],{recursive:true,mode:0o700})}catch{}}}` +
    `let bin=pkt.bin;` +
    `if(bin==='agy'){const cands=process.platform==='win32'?[p.join(process.env.LOCALAPPDATA||p.join(h,'AppData','Local'),'agy','bin','agy.exe'),p.join(h,'.local','bin','agy.exe'),p.join(h,'.antigravity','bin','agy.exe')]:[p.join(h,'.local','bin','agy'),'/opt/homebrew/bin/agy','/usr/local/bin/agy'];const found=cands.find(c=>fs.existsSync(c));if(found)bin=found;}` +
    `if(pkt.isolateAntigravityHome&&env.ANTIGRAVITY_HOME){env.HOME=env.ANTIGRAVITY_HOME;if(process.platform==='win32'){env.USERPROFILE=env.ANTIGRAVITY_HOME;delete env.HOMEDRIVE;delete env.HOMEPATH;}if(!env.SSH_CONNECTION&&!env.SSH_CLIENT&&!env.SSH_TTY)env.SSH_CONNECTION='127.0.0.1 1 127.0.0.1 22';}` +
    `const useShell=process.platform==='win32'&&(/\\.(?:cmd|bat)$/i.test(bin)||(!bin.includes('\\\\')&&!bin.includes('/')&&!/\\.[a-z0-9]+$/i.test(bin)));` +
    `console.log('RL_'+'S_'+n);` +
    `const ch=cp.spawn(bin,pkt.args,{env,stdio:'inherit',...(useShell?{shell:true}:{})});` +
    `ch.on('error',err=>{console.error(err.message);console.log('RL_'+'X_'+n+':1');process.exit(1)});` +
    `ch.on('close',code=>{console.log('RL_'+'X_'+n+':'+(code==null?1:code));process.exit(0)})` +
    `}catch(err){console.error(String(err&&err.message||err));console.log('RL_'+'X_'+n+':1');process.exit(1)}};` +
    `process.stdin.on('data',onData)"`;

  const term = await client.terminals.create({
    workspaceId,
    name: `provider-login-${providerId}`,
  });

  try {
    term.write(`${bootstrap}\r`);
    const readyDeadline = Date.now() + operations.login.remoteReadyMs;
    let ready = false;
    while (Date.now() < readyDeadline) {
      const cap = await term.capture({ start: 0, stripAnsi: true });
      if ((cap.lines ?? []).join("\n").includes(readyMarker)) {
        ready = true;
        break;
      }
      await delay(120);
    }
    if (!ready) {
      throw new Error("Timed out starting remote login runner on target host.");
    }

    const encoded = utf8ToBase64(
      JSON.stringify({
        bin: spawnBin,
        args: spawnArgs,
        env: spawnEnv,
        dirKeys: [...ISOLATED_DIR_ENV_KEYS],
        isolateAntigravityHome,
      }),
    );
    const loginChunks = chunkBase64Lines(encoded, 180);
    term.write(`ST_${nonce}\r`);
    for (let idx = 0; idx < loginChunks.length; idx += 1) {
      term.write(`${loginChunks[idx]}\r`);
      if ((idx + 1) % 2 === 0) {
        await delay(25);
      }
    }
    term.write(`END_${nonce}\r`);

    const jobId = `remote:${nonce}`;
    const job: RemoteLoginJob = {
      jobId,
      serverId,
      providerId,
      nonce,
      client,
      term,
      startedAt: Date.now(),
      cleanedUp: false,
      snapshot: {
        jobId,
        providerId,
        status: "running",
        authUrl: null,
        deviceCode: null,
        awaitingAuthCode: false,
        authCodeSubmitted: false,
        message: initialMessage,
        outputTail: "",
      },
    };
    remoteLoginJobs.set(jobId, job);

    // Wait briefly so fast URL / device-code output appears immediately in the modal.
    const quickDeadline = Date.now() + operations.login.quickProbeMs;
    while (Date.now() < quickDeadline) {
      await delay(250);
      const snap = await pollRemoteLogin(jobId);
      if (snap.status !== "running" || snap.authUrl || snap.deviceCode || snap.awaitingAuthCode) {
        return snap;
      }
    }
    return { ...job.snapshot };
  } catch (err) {
    await term.kill().catch(() => undefined);
    throw err;
  }

  void startMarker;
  void exitPrefix;
}

async function cleanupRemoteLoginJob(job: RemoteLoginJob): Promise<void> {
  if (job.cleanedUp) return;
  job.cleanedUp = true;
  await job.term.kill().catch(() => undefined);
}

const ANTIGRAVITY_LOGIN_SOURCE_ENV = [
  ANTIGRAVITY_PROVIDER_ID_ENV, ANTIGRAVITY_AUTH_SOURCE_SERVER_ENV, ANTIGRAVITY_AUTH_SOURCE_HOME_ENV,
] as const;

const CLEAR_ANTIGRAVITY_SNAPSHOT_SCRIPT = `
if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(payload.id)) throw new Error('Invalid Antigravity provider ID.');
const path = require('node:path');
const home = process.env.PASEO_HOME || path.join(require('node:os').homedir(), '.paseo');
require('node:fs').rmSync(path.join(home, 'plugin-data', 'provider-accounts', 'antigravity-synced', payload.id + '.json'), { force: true });
`;

async function clearRemoteAntigravityBindingAfterLogin(job: RemoteLoginJob): Promise<void> {
  const { config } = await job.client.config.get();
  const cfg = config.providers?.[job.providerId];
  const env = asStringRecord(cfg?.env);
  if (!cfg || env[ANTIGRAVITY_PROVIDER_ID_ENV] !== job.providerId) return;
  await runRemoteNodeJson(job.client, {
    name: "antigravity-auth-detach",
    script: CLEAR_ANTIGRAVITY_SNAPSHOT_SCRIPT,
    payload: { id: job.providerId },
  });
  for (const key of [...ANTIGRAVITY_LOGIN_SOURCE_ENV, ACCOUNT_EMAIL_ENV, ACCOUNT_PLAN_ENV]) delete env[key];
  await job.client.config.patch({ removeProviders: [job.providerId] });
  await job.client.config.patch({ providers: { [job.providerId]: { ...cfg, env } } });
}

export async function pollRemoteLogin(jobId: string): Promise<LoginJobSnapshot> {
  const job = remoteLoginJobs.get(jobId);
  if (!job) {
    throw new Error("Remote sign-in session has expired.");
  }
  if (job.snapshot.status !== "running") {
    return { ...job.snapshot };
  }

  if (Date.now() - job.startedAt > REMOTE_LOGIN_TIMEOUT_MS) {
    job.snapshot.status = "failed";
    job.snapshot.message = "Sign-in timed out on the target host. Please try again.";
    await cleanupRemoteLoginJob(job);
    return { ...job.snapshot };
  }

  const cap = await job.term.capture({ start: 0, stripAnsi: true });
  const joined = stripAnsi((cap.lines ?? []).join("\n"));
  const startMarker = `RL_S_${job.nonce}`;
  const startIdx = joined.lastIndexOf(startMarker);
  const afterStart = startIdx >= 0 ? joined.slice(startIdx + startMarker.length).trimStart() : "";

  const exitRegex = new RegExp(`RL_X_${job.nonce}:(-?\\d+)`);
  const exitMatch = afterStart.match(exitRegex);
  const cleanOutput = afterStart.replace(exitRegex, "").trim();

  if (!job.snapshot.authCodeSubmitted) {
    job.snapshot.outputTail = cleanOutput.slice(-6000);
    const url = extractAuthUrl(job.snapshot.outputTail);
    if (url && !job.snapshot.authUrl) job.snapshot.authUrl = url;
    const code = extractDeviceCode(job.snapshot.outputTail);
    if (code && !job.snapshot.deviceCode) job.snapshot.deviceCode = code;
    job.snapshot.awaitingAuthCode =
      !job.snapshot.deviceCode &&
      (Boolean(job.snapshot.awaitingAuthCode) ||
        detectAwaitingAuthCode(job.snapshot.outputTail, job.snapshot.authUrl, job.snapshot.deviceCode));

    if (job.snapshot.deviceCode) {
      job.snapshot.message = "Copy the device code below and complete verification in your browser.";
    } else if (job.snapshot.awaitingAuthCode) {
      job.snapshot.message =
        "Browser sign-in started. After authorizing in your browser, paste the authorization code or full callback URL below.";
    } else if (job.snapshot.authUrl) {
      job.snapshot.message = "Browser sign-in started. If it did not open automatically, use the link below.";
    }
  }

  if (exitMatch) {
    const exitCode = Number(exitMatch[1]);
    await cleanupRemoteLoginJob(job);
    if (exitCode === 0) {
      try {
        await clearRemoteAntigravityBindingAfterLogin(job);
      } catch {
        job.snapshot.status = "failed";
        job.snapshot.message = "Sign-in completed, but clearing the previous Antigravity sync binding failed.";
        return { ...job.snapshot };
      }
      job.snapshot.status = "succeeded";
      job.snapshot.message = "Sign-in succeeded. Refreshing Paseo provider status...";
      await job.client.providers.refresh({ providers: [job.providerId] }).catch(() => undefined);
    } else {
      job.snapshot.status = "failed";
      job.snapshot.message = `Sign-in exited with code ${exitCode}. Inspect the output below and try again.`;
    }
  }

  return { ...job.snapshot };
}

export async function submitRemoteLoginCode(jobId: string, code: string): Promise<LoginJobSnapshot> {
  const job = remoteLoginJobs.get(jobId);
  if (!job || job.snapshot.status !== "running") {
    throw new Error("The remote sign-in session is no longer running.");
  }
  const normalized = normalizeSubmittedAuthCode(code);
  if (!normalized) {
    throw new Error("Paste the authorization code or full callback URL first.");
  }
  job.term.write(`${normalized}\r`);
  job.snapshot.authCodeSubmitted = true;
  job.snapshot.awaitingAuthCode = false;
  job.snapshot.message = "Authorization code submitted. Verifying and exchanging credentials...";
  return { ...job.snapshot };
}

export async function cancelRemoteLogin(jobId: string): Promise<void> {
  const job = remoteLoginJobs.get(jobId);
  if (!job) return;
  try {
    job.term.write("\x03");
  } catch {
    // Ignore write failure during cancel.
  }
  job.snapshot.status = "canceled";
  job.snapshot.message = "Sign-in cancelled.";
  await cleanupRemoteLoginJob(job);
}

const REMOTE_LOGOUT_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { kind, id, antigravityMode, preset, binary, env } = payload;
const h = os.homedir();
const exp = (v) => !v ? '' : (v === '~' ? h : (v.startsWith('~/') || v.startsWith('~' + path.sep)) ? path.join(h, v.slice(2)) : v);
const childEnv = { ...process.env, ...env };

if (kind === 'codex-official' || id === 'codex') {
  const dir = env.CODEX_HOME ? exp(env.CODEX_HOME.trim()) : path.join(h, '.codex');
  cp.spawnSync(binary || 'codex', ['logout'], { env: { ...childEnv, CODEX_HOME: dir }, timeout: 12000, windowsHide: true, shell: process.platform === 'win32' });
  fs.rmSync(path.join(dir, 'auth.json'), { force: true });
  return { ok: true, message: id === 'codex' ? 'Signed out of built-in Codex.' : 'Signed out of the isolated Codex account.' };
}
if (kind === 'claude-official' || id === 'claude') {
  const dir = env.CLAUDE_CONFIG_DIR ? exp(env.CLAUDE_CONFIG_DIR.trim()) : path.join(h, '.claude');
  cp.spawnSync(binary || 'claude', ['auth', 'logout'], { env: { ...childEnv, CLAUDE_CONFIG_DIR: dir }, timeout: 12000, windowsHide: true, shell: process.platform === 'win32' });
  fs.rmSync(path.join(dir, '.credentials.json'), { force: true });
  const settingsPath = path.join(dir, 'settings.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.env && typeof parsed.env === 'object') {
      delete parsed.env.CLAUDE_CODE_OAUTH_TOKEN;
      fs.writeFileSync(settingsPath, JSON.stringify(parsed, null, 2) + '\\n', 'utf8');
    }
  } catch {}
  return { ok: true, message: id === 'claude' ? 'Signed out of built-in Claude.' : 'Cleared local credentials from the isolated Claude directory.' };
}
if (kind === 'antigravity' && antigravityMode === 'google-oauth') {
  ${CLEAR_ANTIGRAVITY_SNAPSHOT_SCRIPT}
  const dirs = [];
  if (id !== 'antigravity') {
    const iso = exp((env.ANTIGRAVITY_HOME || '').trim()) || path.join(h, '.' + id);
    dirs.push(path.join(iso, '.gemini', 'antigravity-cli'), iso);
  } else {
    dirs.push(path.join(h, '.gemini', 'antigravity-cli'));
    const customDir = (env.ANTIGRAVITY_HOME || process.env.ANTIGRAVITY_HOME || '').trim();
    if (customDir) {
      const resolved = exp(customDir);
      if (!dirs.includes(resolved)) dirs.push(resolved);
    }
  }
  if (id === 'antigravity') {
    const keyring = {
      darwin: ['/usr/bin/security', 'delete-generic-password', '-s', 'gemini', '-a', 'antigravity'],
      linux: ['secret-tool', 'clear', 'service', 'gemini', 'username', 'antigravity'],
      win32: ['cmdkey.exe', '/delete:gemini:antigravity'],
    }[process.platform];
    if (keyring) cp.spawnSync(keyring[0], keyring.slice(1), { timeout: 2000, stdio: 'ignore' });
  }
  let existed = id === 'antigravity';
  for (const dir of dirs) {
    const tokenPath = path.join(dir, 'antigravity-oauth-token');
    if (fs.existsSync(tokenPath)) {
      existed = true;
      fs.rmSync(tokenPath, { force: true });
    }
  }
  return { ok: true, message: existed ? 'Cleared the local Antigravity OAuth tokens. Sign in again to switch accounts.' : (id !== 'antigravity' ? 'Cleared local credentials from the isolated Antigravity directory.' : 'If your sign-in is stored in the system keychain, use Google sign-in to switch accounts.') };
}
if (kind === 'domestic-acp' && preset === 'trae') {
  const nextEnv = { ...childEnv, ...(env.TRAE_HOME ? { TRAE_HOME: exp(env.TRAE_HOME.trim()) } : {}) };
  cp.spawnSync(binary || 'traecli', ['logout'], { env: nextEnv, timeout: 12000, windowsHide: true, shell: process.platform === 'win32' });
  return { ok: true, message: 'Signed out of the TRAE account.' };
}
if (kind === 'domestic-acp' && (preset === 'qoder' || preset === 'qoder-cn')) {
  const isCn = preset === 'qoder-cn';
  const dirKey = isCn ? 'QODERCN_CONFIG_DIR' : 'QODER_CONFIG_DIR';
  const tokenKey = isCn ? 'QODERCN_PERSONAL_ACCESS_TOKEN' : 'QODER_PERSONAL_ACCESS_TOKEN';
  const dir = env[dirKey] ? exp(env[dirKey].trim()) : path.join(h, isCn ? '.qoder-cn' : '.qoder');
  fs.rmSync(path.join(dir, '.auth', 'user'), { force: true });
  fs.rmSync(path.join(dir, '.auth', 'user.json'), { force: true });
  const label = isCn ? 'Qoder CN' : 'Qoder';
  return {
    ok: true,
    message: env[tokenKey]
      ? 'Cleared local ' + label + ' sign-in files. This account still has ' + tokenKey + ' configured. Open Edit to update it.'
      : 'Signed out of the local ' + label + ' account.',
  };
}
if (kind === 'domestic-acp' && preset === 'minimax-code') {
  const dir = env.MINIMAX_DATA_DIR ? exp(env.MINIMAX_DATA_DIR.trim()) : path.join(h, '.minimax');
  fs.rmSync(path.join(dir, 'auth'), { recursive: true, force: true });
  return {
    ok: true,
    message: env.MINIMAX_API_KEY
      ? 'Cleared local MiniMax Code sign-in files. This account still has MINIMAX_API_KEY configured. Open Edit to update it.'
      : 'Signed out of the local MiniMax Code account.',
  };
}
throw new Error('Sign-out is unavailable for this provider type. Open Edit to change the key or switch modes.');
`;

export async function logoutAccountViaPaseoClient(
  serverId: string,
  providerId: string,
): Promise<{ ok: true; message: string }> {
  const client = getPaseoClient(serverId);
  const { config } = await client.config.get();
  const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
  const cfg = rawProviders[providerId] ?? (isManagedBuiltinId(providerId) ? {} : undefined);
  if (!cfg) {
    throw new Error(`Provider "${providerId}" was not found on the selected host.`);
  }
  const env = asStringRecord(cfg.env);
  if (readCodexSourceBinding(env)) {
    throw new Error("Manage sign-in on the selected Codex source host, or open Edit to unlink it.");
  }
  const meta = classifyProviderMeta(providerId, cfg);
  const binary = resolveRemoteBinary(providerId, cfg, meta.domesticPreset ?? undefined);

  const res = await runRemoteNodeJson<{ ok: true; message: string }>(client, {
    name: `provider-logout-${providerId}`,
    script: REMOTE_LOGOUT_SCRIPT,
    payload: {
      kind: meta.kind,
      id: providerId,
      antigravityMode: meta.antigravityMode ?? null,
      preset: meta.domesticPreset ?? null,
      binary,
      env,
    },
    timeoutMs: operations.login.remoteCommandMs,
  });
  const shouldCleanMiniMaxSource =
    meta.kind === "domestic-acp" &&
    meta.domesticPreset === "minimax-code" &&
    Boolean(env[MINIMAX_AUTH_SOURCE_SERVER_ENV] || env[MINIMAX_AUTH_SOURCE_DIR_ENV]);
  const hasSyncedMeta = Boolean(env[ACCOUNT_EMAIL_ENV] || env[ACCOUNT_PLAN_ENV]);
  const shouldCleanAntigravitySource = meta.kind === "antigravity" &&
    ANTIGRAVITY_LOGIN_SOURCE_ENV.some((key) => key in env);
  if (shouldCleanMiniMaxSource || shouldCleanAntigravitySource || hasSyncedMeta) {
    const cleanedEnv = { ...env };
    if (shouldCleanMiniMaxSource) {
      delete cleanedEnv[MINIMAX_AUTH_SOURCE_SERVER_ENV];
      delete cleanedEnv[MINIMAX_AUTH_SOURCE_DIR_ENV];
    }
    if (shouldCleanAntigravitySource) {
      for (const key of ANTIGRAVITY_LOGIN_SOURCE_ENV) delete cleanedEnv[key];
    }
    delete cleanedEnv[ACCOUNT_EMAIL_ENV];
    delete cleanedEnv[ACCOUNT_PLAN_ENV];
    await client.config.patch({ removeProviders: [providerId] }).catch(() => undefined);
    await client.config
      .patch({ providers: { [providerId]: { ...cfg, env: cleanedEnv } } })
      .catch(() => undefined);
  }
  await client.providers.refresh({ providers: [providerId] }).catch(() => undefined);
  return res;
}
