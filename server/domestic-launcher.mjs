import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const home = homedir();
const win = process.platform === "win32";
const siblingNpx = path.join(path.dirname(process.execPath), win ? "npx.cmd" : "npx");
const npm = existsSync(siblingNpx) ? siblingNpx : win ? "npx.cmd" : "npx";
const siblingNpm = path.join(path.dirname(process.execPath), win ? "npm.cmd" : "npm");
const npmCli = existsSync(siblingNpm) ? siblingNpm : win ? "npm.cmd" : "npm";

export const MINIMAX_RUNTIME_VERSION = "0.8.4";
export const supportsActions = true;
export const supportedPresets = ["trae", "workbuddy", "minimax-code", "zcode", "qoder", "qoder-cn"];

const MINIMAX_CLIENT_ID = "mcode-public";
const MINIMAX_BUILD_ENV = "prod";
const MINIMAX_AUDIENCE = "agent-backend";
const MINIMAX_REFRESH_WINDOW_MS = 15 * 60_000;
const SAFE_SSH_HOST = /^[a-zA-Z0-9][a-zA-Z0-9._@:-]*$/;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

const REMOTE_READ_MINIMAX_AUTH_SCRIPT =
  "const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');" +
  "const rawDir=process.argv[1]||'';" +
  "const home=os.homedir();" +
  "const exp=(v)=>!v?'':v==='~'?home:(v.startsWith('~/')||v.startsWith('~\\\\'))?path.join(home,v.slice(2)):v;" +
  "const dataDir=path.resolve(exp(rawDir)||path.join(home,'.minimax'));" +
  "const authHome=path.join(dataDir,'auth');" +
  "let pref=null;try{const pr=JSON.parse(fs.readFileSync(path.join(dataDir,'preferences','mcode-region.json'),'utf8'));const r=pr?.regions?.prod;if(r==='cn'||r==='en')pref=r;}catch{}" +
  "const account=crypto.createHash('sha256').update(authHome+'\\0mcode-public').digest('base64url');" +
  "const validRec=(r)=>Boolean(r&&typeof r==='object'&&!Array.isArray(r)&&Number.isInteger(r.schemaVersion)&&r.schemaVersion>=1&&typeof r.accessToken==='string'&&r.accessToken.length>0&&typeof r.refreshToken==='string'&&r.refreshToken.length>0&&r.tokenType==='Bearer'&&r.clientId==='mcode-public'&&Array.isArray(r.scopes)&&r.scopes.every((s)=>typeof s==='string')&&r.audience==='agent-backend'&&typeof r.expiresAtMs==='number'&&Number.isFinite(r.expiresAtMs)&&Number.isSafeInteger(r.generation)&&r.generation>=0);" +
  "const found=[];" +
  "for(const region of ['cn','en']){" +
  "const ns=path.join(authHome,'prod',region,'mcode-public');" +
  "const svc='com.minimax.mcode.oauth.prod.'+region;" +
  "const exactKey=svc+'\\0'+account;" +
  "try{const a=JSON.parse(fs.readFileSync(path.join(ns,'auth.json'),'utf8'));" +
  "const recs=a&&typeof a==='object'&&a.records&&typeof a.records==='object'&&!Array.isArray(a.records)?a.records:null;" +
  "if(!recs)continue;" +
  "let rec=recs[exactKey];" +
  "if(!validRec(rec)){for(const[k,v]of Object.entries(recs)){if(k.startsWith(svc+'\\0')&&validRec(v)){rec=v;break;}}}" +
  "if(!validRec(rec)){const vals=Object.values(recs).filter(validRec);if(vals.length===1)rec=vals[0];}" +
  "if(!validRec(rec))continue;" +
  "let st=null;try{st=JSON.parse(fs.readFileSync(path.join(ns,'auth-state.json'),'utf8'));}catch{}" +
  "const isAuth=st&&typeof st==='object'&&st.status==='authenticated';" +
  "found.push({region,rec,score:(isAuth?4:0)+(region===pref?2:0)});" +
  "}catch{}}" +
  "found.sort((a,b)=>(b.score-a.score)||((b.rec.expiresAtMs||0)-(a.rec.expiresAtMs||0))||((b.rec.generation||0)-(a.rec.generation||0)));" +
  "if(!found.length){process.exit(1);}" +
  "const best=found[0];" +
  "process.stdout.write(JSON.stringify({region:best.region,record:best.rec}));";

function resolveSshExecutable() {
  if (win) {
    const sysRoot = process.env.SystemRoot || "C:\\Windows";
    const pathDirs = (process.env.PATH || process.env.Path || "")
      .split(path.delimiter)
      .map((d) => d.trim())
      .filter(Boolean);
    const candidates = [
      path.join(sysRoot, "System32", "OpenSSH", "ssh.exe"),
      "C:\\Program Files\\Git\\usr\\bin\\ssh.exe",
      "C:\\Program Files (x86)\\Git\\usr\\bin\\ssh.exe",
      ...pathDirs.map((d) => path.join(d, "ssh.exe")),
    ];
    return candidates.find((c) => existsSync(c)) || "ssh";
  }
  return existsSync("/usr/bin/ssh") ? "/usr/bin/ssh" : "ssh";
}

function isValidMiniMaxRecord(r) {
  return Boolean(
    r &&
      typeof r === "object" &&
      !Array.isArray(r) &&
      Number.isInteger(r.schemaVersion) &&
      r.schemaVersion >= 1 &&
      typeof r.accessToken === "string" &&
      r.accessToken.length > 0 &&
      !r.accessToken.includes("\0") &&
      typeof r.refreshToken === "string" &&
      r.refreshToken.length > 0 &&
      !r.refreshToken.includes("\0") &&
      r.tokenType === "Bearer" &&
      r.clientId === MINIMAX_CLIENT_ID &&
      Array.isArray(r.scopes) &&
      r.scopes.every((s) => typeof s === "string") &&
      r.audience === MINIMAX_AUDIENCE &&
      typeof r.expiresAtMs === "number" &&
      Number.isFinite(r.expiresAtMs) &&
      Number.isSafeInteger(r.generation) &&
      r.generation >= 0,
  );
}

function computeMiniMaxAuthKey(dataDir, region) {
  const resolvedDataDir = path.resolve(dataDir);
  const authHome = path.join(resolvedDataDir, "auth");
  const service = `com.minimax.mcode.oauth.${MINIMAX_BUILD_ENV}.${region}`;
  const account = createHash("sha256")
    .update(`${authHome}\0${MINIMAX_CLIENT_ID}`)
    .digest("base64url");
  return {
    resolvedDataDir,
    authHome,
    prodDir: path.join(authHome, MINIMAX_BUILD_ENV),
    regionDir: path.join(authHome, MINIMAX_BUILD_ENV, region),
    namespaceHome: path.join(authHome, MINIMAX_BUILD_ENV, region, MINIMAX_CLIENT_ID),
    preferencesDir: path.join(resolvedDataDir, "preferences"),
    service,
    recordKey: `${service}\0${account}`,
  };
}

function readLocalMiniMaxAuthSnapshot(dataDir) {
  const resolved = path.resolve(dataDir);
  let pref = null;
  try {
    const pr = JSON.parse(readFileSync(path.join(resolved, "preferences", "mcode-region.json"), "utf8"));
    if (pr?.version === 1 && (pr?.regions?.prod === "cn" || pr?.regions?.prod === "en")) {
      pref = pr.regions.prod;
    }
  } catch {
    // Missing or unreadable preferences file.
  }
  const found = [];
  for (const region of ["cn", "en"]) {
    const info = computeMiniMaxAuthKey(resolved, region);
    try {
      const a = JSON.parse(readFileSync(path.join(info.namespaceHome, "auth.json"), "utf8"));
      const recs = a && typeof a === "object" && a.records && typeof a.records === "object" ? a.records : null;
      const rec = recs ? recs[info.recordKey] : null;
      if (!isValidMiniMaxRecord(rec)) continue;
      let status = null;
      try {
        const st = JSON.parse(readFileSync(path.join(info.namespaceHome, "auth-state.json"), "utf8"));
        status = typeof st?.status === "string" ? st.status : null;
      } catch {
        // Missing auth-state.json.
      }
      found.push({
        region,
        record: rec,
        authenticated: status === "authenticated",
        score: (status === "authenticated" ? 4 : 0) + (region === pref ? 2 : 0),
      });
    } catch {
      // Region missing.
    }
  }
  found.sort(
    (a, b) =>
      b.score - a.score ||
      (b.record.expiresAtMs || 0) - (a.record.expiresAtMs || 0) ||
      (b.record.generation || 0) - (a.record.generation || 0),
  );
  return found[0] ?? null;
}

function writeFileAtomicPrivate(filePath, content) {
  const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (!win) chmodSync(tmp, 0o600);
    renameSync(tmp, filePath);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function writeLocalMiniMaxAuthSnapshot(dataDir, region, record) {
  const info = computeMiniMaxAuthKey(dataDir, region);
  mkdirSync(info.resolvedDataDir, { recursive: true, mode: 0o700 });
  for (const dir of [info.authHome, info.prodDir, info.regionDir, info.namespaceHome, info.preferencesDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!win) chmodSync(dir, 0o700);
  }
  const authDoc = {
    schemaVersion: 1,
    records: {
      [info.recordKey]: record,
    },
  };
  const stateDoc = {
    schemaVersion: 2,
    status: "authenticated",
    storeKind: "file",
    clientId: record.clientId,
    scopes: [...record.scopes],
    audience: record.audience,
    buildEnv: MINIMAX_BUILD_ENV,
    region,
    generation: record.generation,
    expiresAtMs: record.expiresAtMs,
  };
  writeFileAtomicPrivate(path.join(info.namespaceHome, "auth.json"), `${JSON.stringify(authDoc, null, 2)}\n`);
  writeFileAtomicPrivate(path.join(info.namespaceHome, "auth-state.json"), `${JSON.stringify(stateDoc, null, 2)}\n`);

  const prefPath = path.join(info.preferencesDir, "mcode-region.json");
  let existingRegions = {};
  try {
    const prev = JSON.parse(readFileSync(prefPath, "utf8"));
    if (prev?.version === 1 && prev.regions && typeof prev.regions === "object") {
      for (const [k, v] of Object.entries(prev.regions)) {
        if ((k === "dev" || k === "test" || k === "staging" || k === "prod") && (v === "cn" || v === "en")) {
          existingRegions[k] = v;
        }
      }
    }
  } catch {
    // Ignore unreadable existing preferences.
  }
  writeFileAtomicPrivate(
    prefPath,
    `${JSON.stringify({ version: 1, regions: { ...existingRegions, [MINIMAX_BUILD_ENV]: region }, updatedAtMs: Date.now() }, null, 2)}\n`,
  );
}

function quoteShellArg(arg) {
  return `'${String(arg).replaceAll("'", "'\\''")}'`;
}

function buildRemoteMiniMaxReadCommand(route, remoteDataDir) {
  const nodeArgs = ["node", "-e", REMOTE_READ_MINIMAX_AUTH_SCRIPT, remoteDataDir || ""];
  if (route.container) {
    if (!SAFE_ID.test(route.container)) return null;
    const containerUser = (route.containerUser || "").trim();
    const containerHome = (route.containerHome || "").trim();
    if (containerUser && !SAFE_ID.test(containerUser)) return null;
    if (
      containerHome &&
      (!/^\/[a-zA-Z0-9_./-]+$/.test(containerHome) || path.posix.normalize(containerHome) !== containerHome)
    ) {
      return null;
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

export function syncMiniMaxAuthFromSource({
  dataDir,
  sourceServerId,
  sourceDataDir = "",
  paseoHome = (process.env.PASEO_HOME || "").trim() || path.join(home, ".paseo"),
  now = Date.now(),
  runSsh,
} = {}) {
  if (!sourceServerId || !dataDir) return { updated: false, reason: "missing-params" };
  const local = readLocalMiniMaxAuthSnapshot(dataDir);
  const localFresh =
    Boolean(local) &&
    local.authenticated &&
    Number.isFinite(local.record.expiresAtMs) &&
    local.record.expiresAtMs - now >= MINIMAX_REFRESH_WINDOW_MS;
  if (localFresh) {
    return { updated: false, reason: "fresh" };
  }

  let route = null;
  try {
    const routesPath = path.join(paseoHome, "plugin-data", "provider-accounts", "codex-source-routes.json");
    const parsed = JSON.parse(readFileSync(routesPath, "utf8"));
    if (Array.isArray(parsed)) {
      route = parsed.find((r) => r && r.serverId === sourceServerId) || null;
    } else if (parsed && typeof parsed === "object") {
      if (Array.isArray(parsed.routes)) {
        route = parsed.routes.find((r) => r && r.serverId === sourceServerId) || null;
      } else if (parsed[sourceServerId] && typeof parsed[sourceServerId] === "object") {
        route = { serverId: sourceServerId, ...parsed[sourceServerId] };
      }
    }
  } catch {
    return { updated: false, reason: "no-routes" };
  }
  if (!route || typeof route.sshHost !== "string" || !SAFE_SSH_HOST.test(route.sshHost.trim())) {
    return { updated: false, reason: "no-route" };
  }

  const remoteCmd = buildRemoteMiniMaxReadCommand(route, sourceDataDir);
  if (!remoteCmd) return { updated: false, reason: "invalid-route" };

  let stdout = "";
  try {
    if (typeof runSsh === "function") {
      stdout = String(runSsh(route, remoteCmd) || "");
    } else {
      const sshBin = resolveSshExecutable();
      const sshEnv = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !/^(http_proxy|https_proxy|all_proxy)$/i.test(k)),
      );
      const res = spawnSync(
        sshBin,
        [
          "-T",
          "-oBatchMode=yes",
          "-oStrictHostKeyChecking=yes",
          "-oConnectTimeout=8",
          "-oControlMaster=no",
          "-oControlPath=none",
          "-oProxyCommand=none",
          "-oProxyJump=none",
          route.sshHost.trim(),
          remoteCmd,
        ],
        { env: sshEnv, windowsHide: true, encoding: "utf8", timeout: 12_000, maxBuffer: 256 * 1024 },
      );
      if (res.status !== 0 || !res.stdout) {
        return { updated: false, reason: "ssh-failed" };
      }
      stdout = res.stdout;
    }
  } catch {
    return { updated: false, reason: "ssh-error" };
  }

  let parsedRemote;
  try {
    parsedRemote = JSON.parse(stdout.trim());
  } catch {
    return { updated: false, reason: "invalid-json" };
  }
  const region = parsedRemote?.region === "en" ? "en" : parsedRemote?.region === "cn" ? "cn" : null;
  const record = parsedRemote?.record;
  if (!region || !isValidMiniMaxRecord(record)) {
    return { updated: false, reason: "invalid-record" };
  }

  if (record.expiresAtMs <= now) return { updated: false, reason: "source-expired" };
  // Generation is monotonic only within one login. A cached credential can
  // outlive a rotated refresh token even if its access token expires later.
  if (
    local?.authenticated &&
    region === local.region &&
    record.loginEpoch &&
    record.loginEpoch === local.record.loginEpoch &&
    record.generation < local.record.generation
  ) {
    return { updated: false, reason: "local-newer" };
  }

  const shouldOverwrite =
    !local ||
    !local.authenticated ||
    local.record.expiresAtMs <= now ||
    record.expiresAtMs > local.record.expiresAtMs ||
    record.generation > local.record.generation ||
    (record.loginEpoch && record.loginEpoch !== local.record.loginEpoch);

  if (!shouldOverwrite) {
    return { updated: false, reason: "local-newer" };
  }

  writeLocalMiniMaxAuthSnapshot(dataDir, region, record);
  return { updated: true, region };
}

function quoteWindowsBinary(bin) {
  return win && bin.includes(" ") ? `"${bin}"` : bin;
}

function expandHomeDir(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(home, trimmed.slice(2));
  }
  return trimmed;
}

function firstInstalled(candidates, fallback) {
  return candidates.find((candidate) => existsSync(candidate)) ?? fallback;
}

function needsWindowsShell(bin) {
  return win && /\.(?:cmd|bat)$/i.test(bin);
}

function configure(bin, args, label, useShell = win) {
  const result = spawnSync(useShell ? quoteWindowsBinary(bin) : bin, args, {
    windowsHide: true,
    stdio: "ignore",
    shell: useShell,
    timeout: 30000,
  });
  if (result.status !== 0) throw new Error(label);
}

function parseSemverTuple(raw) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemverDesc(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return b[i] - a[i];
  }
  return 0;
}

function findCachedMiniMaxCli({ minMajor = 0, minMinor = 8 } = {}) {
  const abi = String(process.versions.modules || "");
  const root = path.join(home, ".paseo-provider-accounts", "minimax-code");
  const exactCli = path.join(
    root,
    `runtime-${MINIMAX_RUNTIME_VERSION}${abi ? `-abi${abi}` : ""}`,
    "node_modules",
    "@minimax-ai",
    "code",
    "cli.js",
  );
  if (existsSync(exactCli)) return exactCli;

  const candidates = [];
  const collectDir = (baseDir, requireAbiMatch) => {
    try {
      for (const entry of readdirSync(baseDir)) {
        const abiMatch = /-abi(\d+)(?:$|-)/i.exec(entry);
        if (abiMatch && abi && abiMatch[1] !== abi) continue;
        if (requireAbiMatch && abi && !abiMatch) continue;
        const cliPath = path.join(baseDir, entry, "node_modules", "@minimax-ai", "code", "cli.js");
        if (!existsSync(cliPath)) continue;
        const ver = parseSemverTuple(entry) ?? [0, 0, 0];
        if (ver[0] > minMajor || (ver[0] === minMajor && ver[1] >= minMinor)) {
          candidates.push({ ver, cliPath });
        }
      }
    } catch {
      // Directory missing or unreadable.
    }
  };

  collectDir(path.join(home, ".minimax-code", "acp-releases"), false);
  collectDir(root, minMinor > 0);
  candidates.sort((a, b) => compareSemverDesc(a.ver, b.ver));
  return candidates[0]?.cliPath ?? null;
}

async function ensureManagedMiniMaxCli() {
  const existing = findCachedMiniMaxCli({ minMajor: 0, minMinor: 8 });
  if (existing) return existing;

  const abi = String(process.versions.modules || "");
  const runtimeTag = `runtime-${MINIMAX_RUNTIME_VERSION}${abi ? `-abi${abi}` : ""}`;
  const root = path.join(home, ".paseo-provider-accounts", "minimax-code");
  const targetDir = path.join(root, runtimeTag);
  const cliPath = path.join(targetDir, "node_modules", "@minimax-ai", "code", "cli.js");
  const lockPath = path.join(root, `${runtimeTag}.lock`);
  mkdirSync(root, { recursive: true, mode: 0o700 });

  const deadline = Date.now() + 300_000;
  let lastError = null;
  while (Date.now() < deadline) {
    if (existsSync(cliPath)) return cliPath;

    let lockFd = null;
    try {
      lockFd = openSync(lockPath, "wx", 0o600);
    } catch (err) {
      if (err && err.code === "EEXIST") {
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > 360_000) {
            rmSync(lockPath, { force: true });
            continue;
          }
        } catch {
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      lastError = err;
      break;
    }

    const stage = mkdtempSync(path.join(root, "install-"));
    try {
      if (existsSync(cliPath)) return cliPath;
      writeFileSync(path.join(stage, "package.json"), JSON.stringify({ private: true }), "utf8");
      const installArgs = [
        "install",
        "--no-save",
        "--no-audit",
        "--no-fund",
        `@minimax-ai/code@${MINIMAX_RUNTIME_VERSION}`,
      ];
      const useShell = win;
      const run = spawnSync(useShell ? quoteWindowsBinary(npmCli) : npmCli, installArgs, {
        cwd: stage,
        windowsHide: true,
        stdio: ["ignore", 2, 2],
        shell: useShell,
        timeout: 300_000,
      });
      const stagedCli = path.join(stage, "node_modules", "@minimax-ai", "code", "cli.js");
      if (run.status !== 0 || !existsSync(stagedCli)) {
        throw new Error(`Could not install @minimax-ai/code@${MINIMAX_RUNTIME_VERSION}.`);
      }
      try {
        renameSync(stage, targetDir);
      } catch (renameErr) {
        if (!existsSync(cliPath)) throw renameErr;
      }
      return cliPath;
    } catch (err) {
      lastError = err;
      break;
    } finally {
      rmSync(stage, { recursive: true, force: true });
      if (lockFd !== null) {
        try {
          closeSync(lockFd);
        } catch {
          // Ignore close error.
        }
      }
      rmSync(lockPath, { force: true });
    }
  }

  // Last-resort fallback to any previously installed older runtime (e.g. offline host).
  const legacyCli = findCachedMiniMaxCli({ minMajor: 0, minMinor: 0 });
  if (legacyCli) return legacyCli;
  throw lastError ?? new Error(`Timed out installing @minimax-ai/code@${MINIMAX_RUNTIME_VERSION}.`);
}

export async function resolveMiniMaxInvocation() {
  const names = win ? ["mcode.exe", "mcode.cmd"] : ["mcode"];
  const directories = [
    path.join(home, ".minimax-code", "bin"),
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
    ...(win
      ? [
          path.join(
            process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
            "Dongliyun",
            "Paseo",
            "npm-global",
          ),
          path.join(
            process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
            "Paseo",
            "npm-global",
          ),
          path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm"),
        ]
      : [
          path.join(home, ".local", "bin"),
          path.join(home, ".npm-global", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
        ]),
  ];
  const installed = firstInstalled(
    directories.flatMap((dir) => names.map((name) => path.join(dir, name))),
    null,
  );
  if (installed) {
    return { bin: installed, prefix: [], useShell: needsWindowsShell(installed) };
  }
  const cliPath = await ensureManagedMiniMaxCli();
  return { bin: process.execPath, prefix: [cliPath], useShell: false };
}

function isRegularFile(candidate) {
  try {
    return existsSync(candidate) && statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function collectWindowsPaseoRoots(localAppData, p) {
  const roots = [];
  const seen = new Set();
  const add = (dir) => {
    const key = dir.toLowerCase();
    if (!dir || seen.has(key)) return;
    seen.add(key);
    roots.push(dir);
  };
  add(p.join(localAppData, "Dongliyun", "Paseo"));
  add(p.join(localAppData, "Paseo"));
  try {
    for (const entry of readdirSync(localAppData, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = p.join(localAppData, entry.name, "Paseo");
      if (existsSync(candidate)) add(candidate);
    }
  } catch {
    // Ignore unreadable LOCALAPPDATA directory.
  }
  return roots;
}

export function resolveQoderInvocation(
  preset,
  { homeDir = home, platform = process.platform, env = process.env, npmBin = npm } = {},
) {
  const isCn = preset === "qoder-cn";
  const isWin = platform === "win32";
  const p = path;
  const skipEntry = isCn ? /[\\/]\.qoder-cn[\\/]entry[\\/]?$/i : /[\\/]\.qoder[\\/]entry[\\/]?$/i;
  const pathRaw = env.PATH || env.Path || "";
  const pathSep = isWin && process.platform === "win32" ? ";" : path.delimiter;
  const pathDirs = pathRaw
    .split(pathSep)
    .map((d) => d.trim())
    .filter((d) => d && !skipEntry.test(d));

  const cliNames = isWin
    ? isCn
      ? ["qoderclicn.exe", "qoderclicn.cmd"]
      : ["qodercli.exe", "qodercli.cmd"]
    : isCn
      ? ["qoderclicn"]
      : ["qodercli"];
  const aliasNames = isWin
    ? isCn
      ? ["qodercn.exe", "qodercn.cmd"]
      : ["qoder.exe", "qoder.cmd"]
    : isCn
      ? ["qodercn"]
      : ["qoder"];

  const dedupeDirs = (dirs) => {
    const out = [];
    const seen = new Set();
    for (const dir of dirs) {
      const trimmed = (dir || "").trim();
      if (!trimmed || skipEntry.test(trimmed)) continue;
      const key = isWin ? trimmed.toLowerCase() : trimmed;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
    return out;
  };

  let providerDirs = [];
  let primaryDirs = [];
  if (isWin) {
    const localApp = env.LOCALAPPDATA || p.join(homeDir, "AppData", "Local");
    const roamingNpm = p.join(env.APPDATA || p.join(homeDir, "AppData", "Roaming"), "npm");
    const vendorRoots = collectWindowsPaseoRoots(localApp, p);
    providerDirs = dedupeDirs(
      vendorRoots.flatMap((root) =>
        isCn
          ? [p.join(root, "providers", "qoder-cn"), p.join(root, "providers", "qodercn")]
          : [p.join(root, "providers", "qoder")],
      ),
    );
    primaryDirs = dedupeDirs([
      ...pathDirs,
      ...vendorRoots.map((root) => p.join(root, "npm-global")),
      roamingNpm,
      p.join(homeDir, ".local", "bin"),
      p.join(homeDir, isCn ? ".qoder-cn" : ".qoder", "bin", isCn ? "qoderclicn" : "qodercli"),
    ]);
  } else {
    primaryDirs = dedupeDirs([
      ...pathDirs,
      p.join(homeDir, ".npm-global", "bin"),
      p.join(homeDir, ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      p.join(homeDir, isCn ? ".qoder-cn" : ".qoder", "bin", isCn ? "qoderclicn" : "qodercli"),
    ]);
  }

  const vendorInstalled = providerDirs
    .flatMap((dir) => [...cliNames, ...aliasNames].map((name) => p.join(dir, name)))
    .find(isRegularFile);
  if (vendorInstalled) {
    return {
      bin: vendorInstalled,
      prefix: [],
      useShell: isWin && /\.(?:cmd|bat)$/i.test(vendorInstalled),
      source: "installed",
    };
  }

  const cliInstalled = primaryDirs
    .flatMap((dir) => cliNames.map((name) => p.join(dir, name)))
    .find(isRegularFile);
  if (cliInstalled) {
    return {
      bin: cliInstalled,
      prefix: [],
      useShell: isWin && /\.(?:cmd|bat)$/i.test(cliInstalled),
      source: "installed",
    };
  }

  const aliasInstalled = primaryDirs
    .flatMap((dir) => aliasNames.map((name) => p.join(dir, name)))
    .find(isRegularFile);
  if (aliasInstalled) {
    return {
      bin: aliasInstalled,
      prefix: [],
      useShell: isWin && /\.(?:cmd|bat)$/i.test(aliasInstalled),
      source: "installed",
    };
  }

  const qodersecBin = p.join(
    homeDir,
    ".qodersec",
    "bin",
    isWin ? (isCn ? "qoderclicn.exe" : "qodercli.exe") : isCn ? "qoderclicn" : "qodercli",
  );
  if (isRegularFile(qodersecBin)) {
    return {
      bin: qodersecBin,
      prefix: [],
      useShell: false,
      source: "qodersec",
    };
  }

  return {
    bin: npmBin,
    prefix: [
      "-y",
      `--package=${isCn ? "@qodercn-ai/qoderclicn@latest" : "@qoder-ai/qodercli@latest"}`,
      isCn ? "qoderclicn" : "qodercli",
    ],
    useShell: isWin,
    source: "npx",
  };
}

export async function launch(preset, action = "acp") {
  let bin;
  let args;
  let useShell = win;
  if (preset === "trae") {
    const name = win ? "traecli.exe" : "traecli";
    const directories = [
      ...(win
        ? [
            path.join(
              process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
              "Programs",
              "TraeCLI",
              "bin",
            ),
          ]
        : []),
      path.join(home, ".local", "bin"),
      path.join(home, ".trae", "bin"),
      ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
      ...(!win ? [path.join(home, ".npm-global", "bin"), "/opt/homebrew/bin", "/usr/local/bin"] : []),
    ];
    bin = firstInstalled(directories.map((dir) => path.join(dir, name)), name);
    if (process.env.TRAECLI_PERSONAL_ACCESS_TOKEN) {
      configure(bin, ["login", "--with-trae-pat"], "TRAE PAT sign-in failed on this host.");
    }
    args = ["acp", "serve"];
  } else if (preset === "workbuddy") {
    // Desktop's lite bundle can exit silently after ACP initialize. The standalone
    // CLI supports ACP stdio and reads the same account directory.
    const rawDir = (process.env.CODEBUDDY_CONFIG_DIR || "").trim();
    const configDir = expandHomeDir(rawDir) || path.join(home, ".workbuddy");
    process.env.CODEBUDDY_CONFIG_DIR = configDir;
    if (!process.env.CODEBUDDY_API_KEY && !process.env.CODEBUDDY_AUTH_TOKEN) {
      const explicitSnap = (process.env.CODEBUDDY_AUTH_SNAPSHOT_PATH || "").trim();
      if (explicitSnap) {
        process.env.CODEBUDDY_AUTH_SNAPSHOT_PATH = expandHomeDir(explicitSnap);
        process.env.CODEBUDDY_CREDENTIALS_IN_MEMORY ||= "1";
      } else {
        const syncedSnap = path.join(configDir, "paseo-auth-snapshot.json");
        if (existsSync(syncedSnap)) {
          process.env.CODEBUDDY_AUTH_SNAPSHOT_PATH = syncedSnap;
          process.env.CODEBUDDY_CREDENTIALS_IN_MEMORY = "1";
        }
      }
    }
    const pathDirs = (process.env.PATH ?? "")
      .split(path.delimiter)
      .filter((dir) => dir && !/workbuddy/i.test(dir));
    const candidates = win
      ? [
          ...pathDirs.map((dir) => path.join(dir, "codebuddy.cmd")),
          path.join(
            process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
            "Dongliyun",
            "Paseo",
            "npm-global",
            "codebuddy.cmd",
          ),
          path.join(
            process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
            "Paseo",
            "npm-global",
            "codebuddy.cmd",
          ),
          path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm", "codebuddy.cmd"),
        ]
      : [
          ...pathDirs.map((dir) => path.join(dir, "codebuddy")),
          path.join(home, ".npm-global/bin/codebuddy"),
          path.join(home, ".local/bin/codebuddy"),
          "/usr/local/bin/codebuddy",
          "/opt/homebrew/bin/codebuddy",
        ];
    bin = firstInstalled(candidates, npm);
    args =
      bin === npm
        ? ["-y", "--package=@tencent-ai/codebuddy-code@2.185.0", "codebuddy", "--acp"]
        : ["--acp"];
  } else if (preset === "minimax-code") {
    const rawDataDir = (process.env.MINIMAX_DATA_DIR || "").trim();
    const effectiveDataDir = rawDataDir ? expandHomeDir(rawDataDir) : path.join(home, ".minimax");
    if (rawDataDir) {
      mkdirSync(effectiveDataDir, { recursive: true, mode: 0o700 });
      process.env.MINIMAX_DATA_DIR = effectiveDataDir;
    }
    const sourceServerId = (process.env.PASEO_MINIMAX_AUTH_SOURCE_SERVER || "").trim();
    if (action === "acp" && !process.env.MINIMAX_API_KEY && sourceServerId) {
      try {
        syncMiniMaxAuthFromSource({
          dataDir: effectiveDataDir,
          sourceServerId,
          sourceDataDir: (process.env.PASEO_MINIMAX_AUTH_SOURCE_DIR || "").trim(),
        });
      } catch {
        // Best-effort refresh; fall back to local MiniMax credentials if source host is unreachable.
      }
    }
    const resolved = await resolveMiniMaxInvocation();
    bin = resolved.bin;
    useShell = resolved.useShell;
    if (action === "login") {
      args = [...resolved.prefix, "login", "--no-browser"];
    } else if (action === "logout") {
      args = [...resolved.prefix, "logout"];
    } else {
      if (process.env.MINIMAX_API_KEY) {
        configure(
          bin,
          [...resolved.prefix, "provider", "set-minimax-key", "--api-key-env", "MINIMAX_API_KEY"],
          "MiniMax Code could not configure the account API key.",
          useShell,
        );
      }
      args = [...resolved.prefix, "acp"];
    }
  } else if (preset === "qoder" || preset === "qoder-cn") {
    const isCn = preset === "qoder-cn";
    const dirEnv = isCn ? "QODERCN_CONFIG_DIR" : "QODER_CONFIG_DIR";
    const rawConfigDir = (process.env[dirEnv] || "").trim();
    if (rawConfigDir) {
      const effectiveDir = expandHomeDir(rawConfigDir);
      mkdirSync(effectiveDir, { recursive: true, mode: 0o700 });
      process.env[dirEnv] = effectiveDir;
    }
    const resolved = resolveQoderInvocation(preset);
    bin = resolved.bin;
    useShell = resolved.useShell;
    const actionArgs = action === "login" ? ["login"] : action === "logout" ? ["logout"] : ["--acp"];
    args = [...resolved.prefix, ...actionArgs];
  } else if (preset === "zcode") {
    if (process.env.ZCODE_CODING_PLAN_API_KEY) {
      process.env.ZCODE_PROVIDER = "builtin:bigmodel-coding-plan";
    }
    const names = win ? ["zcode-acp-server.cmd", "zcode-acp-server.exe"] : ["zcode-acp-server"];
    const directories = [
      ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
      ...(win
        ? [
            path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Dongliyun", "Paseo", "npm-global"),
            path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm"),
          ]
        : [
            path.join(home, ".npm-global", "bin"),
            path.join(home, ".local", "bin"),
            "/opt/homebrew/bin",
            "/usr/local/bin",
          ]),
    ];
    bin = firstInstalled(directories.flatMap((dir) => names.map((name) => path.join(dir, name))), npm);
    args = bin === npm ? ["-y", "zcode-acp-server@0.88.1", "server"] : ["server"];
  } else {
    throw new Error("Unknown ACP preset.");
  }

  const child = spawn(useShell ? quoteWindowsBinary(bin) : bin, args, {
    windowsHide: true,
    stdio: "inherit",
    shell: useShell,
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
  child.once("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.once("exit", (code) => {
    process.exitCode = code ?? 1;
  });
}
