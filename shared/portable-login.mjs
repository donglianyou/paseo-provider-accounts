import launcher from "./launcher-config.json" with { type: "json" };

const portablePackages = Object.fromEntries(
  Object.entries(launcher.packages)
    .filter(([, entry]) => entry.portable)
    .map(([id, entry]) => {
      const { name, version, portable } = entry;
      return [id, [name, portable.version ?? version, portable.entry, portable.argument]];
    }),
);

// This program runs under the destination daemon's Node, including hosts which
// do not have this plugin installed. Keep its imports limited to Node builtins.
// Scope --noproxy to the failed public registry for one npm invocation. It also
// takes precedence over a stale proxy in .npmrc. Never change the ACP environment.
export const portableLoginProgram = String.raw`
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {spawn, spawnSync} from "node:child_process";
try {
const id = process.argv[1];
const packages = ${JSON.stringify(portablePackages)};
if (!Object.hasOwn(packages, id)) throw Error("Unknown provider");
const [pkg, version, bin, arg] = packages[id];
const hash = value => crypto.createHash("sha256").update(value).digest("base64url");
const raw = process.env.PASEO_ACCOUNT_LOGIN;
delete process.env.PASEO_ACCOUNT_LOGIN;
if (!raw) throw Error("Send the account again with login sharing enabled");
const login = JSON.parse(raw);
if (login.provider !== id || login.version !== 1) throw Error("Invalid provider login");
const root = path.join(os.homedir(), ".paseo-provider-accounts", id);
fs.mkdirSync(root, {recursive:true, mode:0o700});
function prepare(dir, build) {
  if (fs.existsSync(dir)) return;
  const stage = fs.mkdtempSync(path.join(root, "install-"));
  try {
    build(stage);
    try { fs.renameSync(stage, dir); }
    catch (e) { if (!fs.existsSync(dir)) throw e; }
  } finally { fs.rmSync(stage, {recursive:true, force:true}); }
}
const tools = path.join(root, "runtime-" + version);
prepare(tools, stage => {
  fs.writeFileSync(path.join(stage,"package.json"), JSON.stringify({private:true}));
  const win = process.platform === "win32";
  const nodeDir = path.dirname(process.execPath);
  const cli = path.join(nodeDir,"node_modules/npm/bin/npm-cli.js");
  const sibling = path.join(nodeDir,win ? "npm.cmd" : "npm");
  const npm = fs.existsSync(sibling) ? sibling : "npm";
  const args = ["install","--no-save","--no-audit","--no-fund"];
  if (id === "workbuddy") args.push("--prefer-offline","--fetch-retries=1","--fetch-retry-mintimeout=500");
  args.push(pkg+"@"+version);
  const until = Date.now() + ${launcher.install.timeoutMs};
  function install(extra) {
    const opts = {cwd:stage, windowsHide:true, stdio:["ignore","ignore","pipe"], encoding:"utf8", timeout:Math.max(1,until-Date.now())};
    if (fs.existsSync(cli)) return spawnSync(process.execPath,[cli,...args,...extra],opts);
    return win ? spawnSync("cmd.exe",["/d","/c",npm,...args,...extra],opts) : spawnSync(npm,[...args,...extra],opts);
  }
  let run = install([]);
  const refused = /request to https:\/\/(registry\.npmjs\.org|(?:registry|cdn)\.npmmirror\.com)\/\S* failed, reason: connect ECONNREFUSED (?:127\.0\.0\.1|localhost|\[?::1\]?):\d+\b/i.exec(run.stderr || "");
  const retryDirect = id === "workbuddy" && run.status !== 0 && refused && Date.now() < until;
  if (retryDirect) {
    const hosts = refused[1].toLowerCase().endsWith("npmmirror.com") ? "registry.npmmirror.com,cdn.npmmirror.com" : "registry.npmjs.org";
    run = install(["--noproxy="+hosts]);
  }
  if (run.status !== 0) {
    const code = run.error?.code || /npm (?:error|ERR!) code ([A-Z0-9_]+)/i.exec(run.stderr || "")?.[1] || "exit "+run.status;
    throw Error("Could not install "+pkg+"@"+version+" (npm "+code+(retryDirect ? ", local proxy refused connection, direct registry retry failed" : "")+")");
  }
});
const dir = path.join(root, "account-"+hash(raw).slice(0,24));
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
  fs.writeFileSync(file, JSON.stringify(value), {mode:0o600, flag:"wx"});
};
const miniPath = path.join("auth","prod","cn","mcode-public");
prepare(dir, stage => {
  if (id === "workbuddy") {
    if (!login.session?.auth?.accessToken) throw Error("Missing WorkBuddy login");
    write(path.join(stage,"snapshot.json"), {session:login.session});
  } else if (id === "minimax-code") {
    if (!login.record?.refreshToken) throw Error("Missing MiniMax login");
    const account = hash(path.join(dir,"auth")+"\0mcode-public");
    write(path.join(stage,miniPath,"auth.json"), {schemaVersion:login.schemaVersion, records:{["com.minimax.mcode.oauth.prod.cn\0"+account]:login.record}});
    write(path.join(stage,miniPath,"auth-state.json"), login.state);
  } else {
    if (!login.credentials?.["oauth:bigmodel:access_token"]) throw Error("Missing BigModel login");
    const secret = crypto.randomBytes(32).toString("base64url");
    write(path.join(stage,"secret.json"),secret);
    const key = crypto.createHash("sha256").update(secret).digest();
    const creds = {};
    for (const name of ["oauth:bigmodel:access_token","zcodejwttoken"]) {
      const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv("aes-256-gcm",key,iv);
      const data = Buffer.concat([cipher.update(login.credentials[name],"utf8"),cipher.final()]);
      creds[name] = "enc:v1:"+[iv,cipher.getAuthTag(),data].map(b=>b.toString("base64url")).join(".");
    }
    write(path.join(stage,".zcode","v2","credentials.json"), creds);
    write(path.join(stage,".zcode","v2","setting.json"), {providerFamilyConnectionSelections:{bigmodel:{kind:"individual-coding-plan"}}});
  }
});
if (id === "workbuddy") {
  delete process.env.CODEBUDDY_BASE_URL;
  delete process.env.CODEBUDDY_API_KEY;
  delete process.env.CODEBUDDY_AUTH_TOKEN;
  Object.assign(process.env,{CODEBUDDY_INTERNET_ENVIRONMENT:"internal", CODEBUDDY_CONFIG_DIR:dir, CODEBUDDY_AUTH_SNAPSHOT_PATH:path.join(dir,"snapshot.json"),CODEBUDDY_CREDENTIALS_IN_MEMORY:"1"});
} else if (id === "minimax-code") {
  delete process.env.MINIMAX_API_KEY;
  process.env.MINIMAX_DATA_DIR = dir;
} else {
  process.env.ZCODE_HOME = path.join(dir,".zcode");
  process.env.ZCODE_CREDENTIAL_SECRET = JSON.parse(fs.readFileSync(path.join(dir,"secret.json"),"utf8"));
}
const child = spawn(process.execPath,[path.join(tools,"node_modules",pkg,bin),arg], {stdio:"inherit", windowsHide:true});
for (const signal of ["SIGTERM","SIGINT"]) process.once(signal,()=>child.kill(signal));
child.on("error",e=>{ console.error(e.message);process.exitCode=1; });
child.on("exit",code=>{ process.exitCode=code??1; });
} catch (error) { console.error(error instanceof SyntaxError ? "Invalid provider login" : error.message); process.exitCode = 1; }
`.replace(/\r?\n/g, " ").trim();

export function portableLoginEntry(id, label, login, options = {}) {
  if (!["workbuddy", "minimax-code", "zcode"].includes(id) || !login || JSON.parse(login).provider !== id) throw Error("Invalid provider login");
  const nodeBin = options?.isWindows ? "node.exe" : "node";
  return { extends:"acp", enabled:true, label, command:[nodeBin,"--import=data:text/javascript;base64,"+btoa(portableLoginProgram),"-e","0",id],
    env:{PASEO_ACP_PRESET:id,PASEO_ACCOUNT_LOGIN:login,...(id==="workbuddy"?{CODEBUDDY_INTERNET_ENVIRONMENT:"internal"}:{})} };
}
