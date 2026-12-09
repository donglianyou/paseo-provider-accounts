import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  classifyProviderMeta,
  type MiniMaxExportedAuth,
  type MiniMaxRegion,
  type MiniMaxSyncedAuth,
  type SshSourceRoute,
} from "../shared/contracts";
import { asStringRecord, type RawProviderConfig } from "./accounts";
import { listSshRoutes } from "./ssh-routes";

type PaseoApi = PluginHandlerContext["paseo"];

export const MINIMAX_BUILD_ENV = "prod";
export const MINIMAX_CLIENT_ID = "mcode-public";
export const MINIMAX_AUDIENCE = "agent-backend";
const MINIMAX_REGIONS: readonly MiniMaxRegion[] = ["cn", "en"];

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const SAFE_SSH_HOST = /^[a-zA-Z0-9][a-zA-Z0-9._@:-]*$/;
const MAX_RECORD_JSON_BYTES = 32_768;
const MAX_STATE_JSON_BYTES = 16_384;
const SENSITIVE_STATE_KEY_RE = /access[_-]?token|refresh[_-]?token|device[_-]?code|code[_-]?verifier/iu;

export interface MiniMaxOAuthRecord {
  schemaVersion: number;
  accessToken: string;
  refreshToken: string;
  tokenType: "Bearer";
  clientId: typeof MINIMAX_CLIENT_ID;
  scopes: string[];
  audience: typeof MINIMAX_AUDIENCE;
  expiresAtMs: number;
  generation: number;
  subject?: string;
  accountId?: string;
  loginEpoch?: string;
  [key: string]: unknown;
}

export interface MiniMaxAuthPaths {
  resolvedDataDir: string;
  authHome: string;
  prodDir: string;
  regionDir: string;
  namespaceHome: string;
  credentialPath: string;
  statePath: string;
  preferencesDir: string;
  regionPrefPath: string;
  service: string;
  account: string;
  recordKey: string;
}

export interface MiniMaxAuthSyncDeps {
  exec?: typeof execCommand;
  homedir?: () => string;
  paseoHome?: () => string;
  listRoutes?: typeof listSshRoutes;
  platform?: NodeJS.Platform;
}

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
  "found.push({region,rec,st,score:(isAuth?4:0)+(region===pref?2:0)});" +
  "}catch{}}" +
  "found.sort((a,b)=>(b.score-a.score)||((b.rec.expiresAtMs||0)-(a.rec.expiresAtMs||0))||((b.rec.generation||0)-(a.rec.generation||0)));" +
  "if(!found.length){console.error('NOT_FOUND');process.exit(1);}" +
  "const best=found[0];" +
  "const stateObj={schemaVersion:2,status:'authenticated',storeKind:'file',clientId:best.rec.clientId,scopes:best.rec.scopes,audience:best.rec.audience,buildEnv:'prod',region:best.region,generation:best.rec.generation,expiresAtMs:best.rec.expiresAtMs};" +
  "process.stdout.write(JSON.stringify({kind:'oauth',region:best.region,recordJson:JSON.stringify(best.rec),stateJson:JSON.stringify(stateObj),sourceDataDir:dataDir}));";

function getPaseoHome(deps?: MiniMaxAuthSyncDeps): string {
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

export function computeMiniMaxAuthPaths(dataDir: string, region: MiniMaxRegion): MiniMaxAuthPaths {
  const resolvedDataDir = path.resolve(dataDir);
  const authHome = path.join(resolvedDataDir, "auth");
  const prodDir = path.join(authHome, MINIMAX_BUILD_ENV);
  const regionDir = path.join(prodDir, region);
  const namespaceHome = path.join(regionDir, MINIMAX_CLIENT_ID);
  const credentialPath = path.join(namespaceHome, "auth.json");
  const statePath = path.join(namespaceHome, "auth-state.json");
  const preferencesDir = path.join(resolvedDataDir, "preferences");
  const regionPrefPath = path.join(preferencesDir, "mcode-region.json");
  const service = `com.minimax.mcode.oauth.${MINIMAX_BUILD_ENV}.${region}`;
  const account = createHash("sha256")
    .update(`${authHome}\0${MINIMAX_CLIENT_ID}`)
    .digest("base64url");
  const recordKey = `${service}\0${account}`;
  return {
    resolvedDataDir,
    authHome,
    prodDir,
    regionDir,
    namespaceHome,
    credentialPath,
    statePath,
    preferencesDir,
    regionPrefPath,
    service,
    account,
    recordKey,
  };
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isValidMiniMaxRecord(value: unknown): value is MiniMaxOAuthRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.schemaVersion === "number" &&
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
    typeof r.generation === "number" &&
    Number.isSafeInteger(r.generation) &&
    r.generation >= 0 &&
    isOptionalString(r.subject) &&
    isOptionalString(r.accountId) &&
    isOptionalString(r.loginEpoch)
  );
}

export function validateMiniMaxRecordJson(rawJson: string): {
  json: string;
  record: MiniMaxOAuthRecord;
} {
  const trimmed = rawJson.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("MiniMax OAuth credentials are empty or malformed.");
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_RECORD_JSON_BYTES) {
    throw new Error("MiniMax OAuth credentials exceed the maximum size limit.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("MiniMax OAuth credentials contain invalid JSON.");
  }
  if (!isValidMiniMaxRecord(parsed)) {
    throw new Error("MiniMax OAuth credentials are missing required fields.");
  }
  return { json: JSON.stringify(parsed), record: parsed };
}

function assertNoSensitiveStateKeys(value: unknown): void {
  if (!value || typeof value !== "object") return;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_STATE_KEY_RE.test(k)) {
      throw new Error("Sensitive OAuth fields cannot be stored in auth-state.json.");
    }
    assertNoSensitiveStateKeys(v);
  }
}

export function buildMiniMaxAuthState(
  record: MiniMaxOAuthRecord,
  region: MiniMaxRegion,
  existingStateJson?: string,
): Record<string, unknown> {
  if (existingStateJson?.trim()) {
    if (
      existingStateJson.includes("\0") ||
      Buffer.byteLength(existingStateJson, "utf8") > MAX_STATE_JSON_BYTES
    ) {
      throw new Error("MiniMax auth-state.json exceeds the maximum size limit.");
    }
    try {
      const parsed = JSON.parse(existingStateJson);
      assertNoSensitiveStateKeys(parsed);
    } catch (err) {
      if (err instanceof Error && err.message.includes("Sensitive OAuth fields")) {
        throw err;
      }
      // Fall back to canonical state built from record.
    }
  }
  const state: Record<string, unknown> = {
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
  assertNoSensitiveStateKeys(state);
  return state;
}

async function readLocalServerId(deps?: MiniMaxAuthSyncDeps): Promise<string | null> {
  try {
    const raw = await readFile(path.join(getPaseoHome(deps), "server-id"), "utf8");
    const trimmed = raw.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

async function readPreferredMiniMaxRegion(dataDir: string): Promise<MiniMaxRegion | null> {
  try {
    const raw = await readFile(
      path.join(path.resolve(dataDir), "preferences", "mcode-region.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { version?: unknown; regions?: Record<string, unknown> };
    const prod = parsed?.version === 1 ? parsed.regions?.prod : undefined;
    return prod === "cn" || prod === "en" ? prod : null;
  } catch {
    return null;
  }
}

export async function readLocalMiniMaxAuth(dataDir: string): Promise<MiniMaxSyncedAuth> {
  const resolvedDataDir = path.resolve(dataDir);
  const preferredRegion = await readPreferredMiniMaxRegion(resolvedDataDir);

  const candidates: Array<{
    region: MiniMaxRegion;
    record: MiniMaxOAuthRecord;
    recordJson: string;
    score: number;
  }> = [];

  for (const region of MINIMAX_REGIONS) {
    const paths = computeMiniMaxAuthPaths(resolvedDataDir, region);
    try {
      const rawAuth = await readFile(paths.credentialPath, "utf8");
      const parsedAuth = JSON.parse(rawAuth) as {
        schemaVersion?: unknown;
        records?: Record<string, unknown>;
      };
      const records =
        parsedAuth &&
        typeof parsedAuth === "object" &&
        !Array.isArray(parsedAuth) &&
        parsedAuth.records &&
        typeof parsedAuth.records === "object" &&
        !Array.isArray(parsedAuth.records)
          ? parsedAuth.records
          : null;
      if (!records) continue;

      let chosen: unknown = records[paths.recordKey];
      if (!isValidMiniMaxRecord(chosen)) {
        for (const [key, val] of Object.entries(records)) {
          if (key.startsWith(`${paths.service}\0`) && isValidMiniMaxRecord(val)) {
            chosen = val;
            break;
          }
        }
      }
      if (!isValidMiniMaxRecord(chosen)) {
        const validValues = Object.values(records).filter(isValidMiniMaxRecord);
        if (validValues.length === 1) {
          chosen = validValues[0];
        }
      }
      if (!isValidMiniMaxRecord(chosen)) continue;

      const validated = validateMiniMaxRecordJson(JSON.stringify(chosen));
      let isAuthenticatedState = false;
      try {
        const rawState = await readFile(paths.statePath, "utf8");
        const parsedState = JSON.parse(rawState) as { status?: unknown };
        isAuthenticatedState = parsedState?.status === "authenticated";
      } catch {
        // Missing or unreadable auth-state.json; still allow export if record is valid.
      }
      candidates.push({
        region,
        record: validated.record,
        recordJson: validated.json,
        score: (isAuthenticatedState ? 4 : 0) + (region === preferredRegion ? 2 : 0),
      });
    } catch {
      // Region not present or unreadable.
    }
  }

  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      b.record.expiresAtMs - a.record.expiresAtMs ||
      b.record.generation - a.record.generation,
  );

  const best = candidates[0];
  if (!best) {
    throw new Error(
      `MiniMax Code sign-in credentials were not found on the source host (${path.join(resolvedDataDir, "auth")}). Sign in with \`mcode login\` on the source host first, or enter a MINIMAX_API_KEY.`,
    );
  }

  return {
    kind: "oauth",
    region: best.region,
    recordJson: best.recordJson,
    stateJson: JSON.stringify(buildMiniMaxAuthState(best.record, best.region)),
    sourceDataDir: resolvedDataDir,
  };
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") {
      await chmod(tempPath, 0o600);
    }
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function ensurePrivateDirs(paths: MiniMaxAuthPaths): Promise<void> {
  await mkdir(paths.resolvedDataDir, { recursive: true, mode: 0o700 });
  const privateDirs = [
    paths.authHome,
    paths.prodDir,
    paths.regionDir,
    paths.namespaceHome,
    paths.preferencesDir,
  ];
  for (const dir of privateDirs) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      await chmod(dir, 0o700);
    }
  }
}

async function readExistingRegionsMap(regionPrefPath: string): Promise<Record<string, MiniMaxRegion>> {
  try {
    const raw = await readFile(regionPrefPath, "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown; regions?: Record<string, unknown> };
    if (parsed?.version !== 1 || !parsed.regions || typeof parsed.regions !== "object") return {};
    const out: Record<string, MiniMaxRegion> = {};
    for (const [envName, val] of Object.entries(parsed.regions)) {
      if (
        (envName === "dev" || envName === "test" || envName === "staging" || envName === "prod") &&
        (val === "cn" || val === "en")
      ) {
        out[envName] = val;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function writeLocalMiniMaxAuth(
  dataDir: string,
  auth: MiniMaxSyncedAuth,
): Promise<{ region: MiniMaxRegion; credentialPath: string; statePath: string }> {
  const region: MiniMaxRegion = auth.region === "en" ? "en" : "cn";
  const { record } = validateMiniMaxRecordJson(auth.recordJson);
  const state = buildMiniMaxAuthState(record, region, auth.stateJson);
  const paths = computeMiniMaxAuthPaths(dataDir, region);

  await ensurePrivateDirs(paths);

  const authDoc = {
    schemaVersion: 1,
    records: {
      [paths.recordKey]: record,
    },
  };
  await writeFileAtomic(paths.credentialPath, `${JSON.stringify(authDoc, null, 2)}\n`);
  await writeFileAtomic(paths.statePath, `${JSON.stringify(state, null, 2)}\n`);
  const other = computeMiniMaxAuthPaths(dataDir, region === "cn" ? "en" : "cn");
  await Promise.all([other.credentialPath, other.statePath].map((file) => rm(file, { force: true })));

  const existingRegions = await readExistingRegionsMap(paths.regionPrefPath);
  const regionPrefDoc = {
    version: 1,
    regions: {
      ...existingRegions,
      [MINIMAX_BUILD_ENV]: region,
    },
    updatedAtMs: Date.now(),
  };
  await writeFileAtomic(paths.regionPrefPath, `${JSON.stringify(regionPrefDoc, null, 2)}\n`);

  return {
    region,
    credentialPath: paths.credentialPath,
    statePath: paths.statePath,
  };
}

function quoteShellArg(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function buildRemoteReadCommand(route: SshSourceRoute, remoteDataDir: string): string {
  const nodeArgs = ["node", "-e", REMOTE_READ_MINIMAX_AUTH_SCRIPT, remoteDataDir];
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

export async function readRemoteMiniMaxAuthViaSsh(
  route: SshSourceRoute,
  remoteDataDir: string,
  deps?: MiniMaxAuthSyncDeps,
): Promise<MiniMaxSyncedAuth> {
  const sshHost = route.sshHost.trim();
  if (!SAFE_SSH_HOST.test(sshHost)) {
    throw new Error("Invalid sshHost setting in the source host SSH route.");
  }
  const run = deps?.exec ?? execCommand;
  const platform = deps?.platform ?? process.platform;
  const sshBin = platform === "win32" ? "ssh" : "/usr/bin/ssh";
  const remoteCmd = buildRemoteReadCommand(route, remoteDataDir);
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
    throw new Error(`Failed to read MiniMax Code credentials from source host via SSH (${sshHost}): ${detail}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new Error("Failed to parse MiniMax Code credentials returned by the source host.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid MiniMax Code credential payload returned by the source host.");
  }
  const rec = parsed as Record<string, unknown>;
  const region: MiniMaxRegion = rec.region === "en" ? "en" : rec.region === "cn" ? "cn" : "cn";
  if (rec.kind === "oauth" && typeof rec.recordJson === "string") {
    const validated = validateMiniMaxRecordJson(rec.recordJson);
    const state = buildMiniMaxAuthState(
      validated.record,
      region,
      typeof rec.stateJson === "string" ? rec.stateJson : undefined,
    );
    return {
      kind: "oauth",
      region,
      recordJson: validated.json,
      stateJson: JSON.stringify(state),
      ...(typeof rec.sourceDataDir === "string" && rec.sourceDataDir.trim()
        ? { sourceDataDir: rec.sourceDataDir.trim() }
        : {}),
    };
  }
  throw new Error("MiniMax Code credentials returned by the source host are missing required fields.");
}

export async function exportMiniMaxAuth(
  paseo: PaseoApi,
  input: { id: string; sourceServerId?: string },
  deps?: MiniMaxAuthSyncDeps,
): Promise<MiniMaxExportedAuth> {
  const localServerId = await readLocalServerId(deps);
  const requestedSource = input.sourceServerId?.trim();
  const isLocal = !requestedSource || (localServerId !== null && requestedSource === localServerId);

  if (isLocal) {
    const { config } = await paseo.config.get();
    const cfg = config.providers?.[input.id] as RawProviderConfig | undefined;
    if (!cfg || cfg.extends !== "acp") {
      throw new Error(`Matching MiniMax Code account "${input.id}" was not found.`);
    }
    const preset = classifyProviderMeta(input.id, cfg).domesticPreset;
    if (preset !== "minimax-code") {
      throw new Error(`Provider "${input.id}" is not a MiniMax Code account.`);
    }
    const env = asStringRecord(cfg.env);
    const apiKey = env.MINIMAX_API_KEY?.trim();
    if (apiKey) {
      return { kind: "api-key", tokenEnv: "MINIMAX_API_KEY", token: apiKey };
    }
    const homeDir = deps?.homedir?.() ?? os.homedir();
    const dataDir = env.MINIMAX_DATA_DIR?.trim()
      ? expandHomeDir(env.MINIMAX_DATA_DIR, homeDir)
      : path.join(homeDir, ".minimax");
    return readLocalMiniMaxAuth(dataDir);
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
  const remoteApiKey = remoteEnv.MINIMAX_API_KEY?.trim();
  if (remoteApiKey) {
    return { kind: "api-key", tokenEnv: "MINIMAX_API_KEY", token: remoteApiKey };
  }

  const { routes } = await (deps?.listRoutes ?? listSshRoutes)();
  const route = routes.find((r) => r.serverId === requestedSource);
  if (!route) {
    throw new Error(
      "To sync the source host's MiniMax Code sign-in, switch to the source host in the top-right selector before deploying (or configure an SSH route for that source host, or enter a MINIMAX_API_KEY).",
    );
  }
  return readRemoteMiniMaxAuthViaSsh(route, remoteEnv.MINIMAX_DATA_DIR?.trim() ?? "", deps);
}

export async function importMiniMaxAuth(
  paseo: PaseoApi,
  input: {
    id: string;
    configDir?: string;
    auth: MiniMaxSyncedAuth;
  },
  deps?: MiniMaxAuthSyncDeps,
): Promise<{ ok: true; region: MiniMaxRegion; credentialPath: string }> {
  const homeDir = deps?.homedir?.() ?? os.homedir();
  let targetDir = input.configDir?.trim() ? expandHomeDir(input.configDir, homeDir) : "";
  if (!targetDir) {
    const { config } = await paseo.config.get().catch(() => ({ config: { providers: {} } }));
    const rawProviders = (config.providers ?? {}) as Record<string, RawProviderConfig>;
    const cfg = rawProviders[input.id];
    const env = asStringRecord(cfg?.env);
    targetDir = env.MINIMAX_DATA_DIR?.trim()
      ? expandHomeDir(env.MINIMAX_DATA_DIR, homeDir)
      : path.join(homeDir, ".minimax");
  }
  const written = await writeLocalMiniMaxAuth(targetDir, input.auth);
  return { ok: true, region: written.region, credentialPath: written.credentialPath };
}
