import { base64ToBytes, utf8Decode, utf8Encode } from "../shared/encoding";
import endpoints from "../shared/vendor-endpoints.json";
import { renewedWorkBuddyLogin, workBuddyPersonalLogin } from "../shared/workbuddy-session";
import { runRemoteNodeJson, type HostPaseoClient } from "./remote-exec";

// A source can be paired only with the app, without this plugin installed.
// Re-read the selected provider on that host. The terminal sees a fingerprint,
// a one-use public key and (only for a verified replacement) a sealed reply.
const readSource = String.raw`
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const crypto = require("node:crypto");
const home = os.homedir();
const load = file => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
};
const root = process.env.PASEO_HOME || path.join(home, ".paseo");
const providers = load(path.join(root, "config.json"))?.agents?.providers;
const env = providers?.[payload.id]?.env;
const raw = env?.PASEO_ACCOUNT_LOGIN;
if (typeof raw !== "string") return;
if (crypto.createHash("sha256").update(raw).digest("hex") !== payload.digest)
  return { state: "changed" };
if (env.CODEBUDDY_API_KEY || env.CODEBUDDY_AUTH_TOKEN || env.CODEBUDDY_BASE_URL ||
    (env.CODEBUDDY_INTERNET_ENVIRONMENT && env.CODEBUDDY_INTERNET_ENVIRONMENT !== "internal") ||
    Object.keys(env).some(k => /(?:^|_)proxy(?:_|$)/i.test(k))) return;
const login = JSON.parse(raw);
if (login?.version !== 1 || login.provider !== "workbuddy" || !login.session) return;
const saved = login.session;
const stamp = value => Number(value) < 1e11 ? Number(value) * 1000 : Number(value);
const check = async token => {
  try {
    const response = await fetch(${JSON.stringify(endpoints.codebuddy.personal)}, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(4000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json" },
      body: "{}",
    });
    if (response.status === 401) return "rejected";
    if (response.ok && (await response.json())?.code === 0) return "valid";
  } catch {}
};
const expired = stamp(saved.auth.expiresAt) <= Date.now();
// A 401 for an expired access token is expected. The CLI may still renew it.
if (!expired && await check(saved.auth.accessToken) !== "rejected") return;
const rejected = expired ? null : { state: "rejected" };
const base = process.platform === "darwin" ? path.join(home, "Library", "Application Support")
  : process.platform === "win32" ? process.env.LOCALAPPDATA || path.join(home, "AppData", "Local")
  : path.join(home, ".local", "share");
const next = load(path.join(base, "CodeBuddyExtension", "Data", "Public", "auth", "Tencent-Cloud.coding-copilot.info"));
const { account, auth } = next || {};
const domain = value => String(value).trim().replace(/^https:\/\//, "").replace(/\/$/, "");
if (!account?.uid || account.uid !== saved.account.uid || account.type !== "personal" ||
    account.enterpriseId || account.enterprise_id || account.isCurrentOneIdEnterprise ||
    (account.accountType && account.accountType !== "personal") ||
    typeof auth?.accessToken !== "string" || !auth.accessToken.trim() ||
    auth.accessToken === saved.auth.accessToken || domain(auth.domain) !== domain(saved.auth.domain) ||
    !(stamp(auth.expiresAt) > Date.now()) ||
    !(stamp(auth.lastRefreshTime) > stamp(saved.auth.lastRefreshTime))) return rejected;
// Do not carry a list of other signed-in identities or extra profile fields.
const data = Buffer.from(JSON.stringify({ account, auth, ...(Array.isArray(next.accounts) ? { accounts: [account] } : {}) }));
if (data.length > 65536 || await check(auth.accessToken) !== "valid") return rejected;
const key = crypto.randomBytes(32), iv = crypto.randomBytes(12);
const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
const body = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
const publicKey = crypto.createPublicKey({ key: payload.publicKey, format: "jwk" });
const wrapped = crypto.publicEncrypt({ key: publicKey, oaepHash: "sha256" }, key);
return { state: "renewed", wrapped: wrapped.toString("base64"), iv: iv.toString("base64"), body: body.toString("base64") };
`;

type Result =
  | { state: "rejected" | "changed" }
  | { state: "renewed"; wrapped: string; iv: string; body: string }
  | null;

export async function prepareWorkBuddyDeploy(
  source: HostPaseoClient,
  id: string,
  saved: string,
): Promise<{ state: "changed" | "rejected" } | { state: "ready"; login: string }> {
  const unchanged = { state: "ready", login: saved } as const;
  const current = workBuddyPersonalLogin(saved);
  const subtle = globalThis.crypto?.subtle;
  if (!current?.expiresAt || !subtle || !source.terminals?.create) return unchanged;
  // Preserve the existing deployment path on hosts without a terminal or
  // secure Web Crypto. Never send a credential in terminal input or output.
  const result = await (async () => {
    const keys = await subtle.generateKey({
      name: "RSA-OAEP", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]),
    }, false, ["encrypt", "decrypt"]);
    const digest = new Uint8Array(await subtle.digest("SHA-256", utf8Encode(saved)));
    const reply = await runRemoteNodeJson<Result>(source, {
      name: "workbuddy-login-check", script: readSource, timeoutMs: 25_000,
      payload: {
        id, digest: Array.from(digest, b => b.toString(16).padStart(2, "0")).join(""),
        publicKey: await subtle.exportKey("jwk", keys.publicKey),
      },
    });
    return { reply, privateKey: keys.privateKey };
  })().catch(() => null);
  if (!result?.reply) return unchanged;
  const { reply, privateKey } = result;
  if (reply.state !== "renewed") return { state: reply.state };
  try {
    const key = await subtle.decrypt("RSA-OAEP", privateKey, base64ToBytes(reply.wrapped));
    const cipherKey = await subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
    const body = await subtle.decrypt(
      { name: "AES-GCM", iv: base64ToBytes(reply.iv) }, cipherKey, base64ToBytes(reply.body),
    );
    const login = renewedWorkBuddyLogin(saved, utf8Decode(new Uint8Array(body)));
    if (login) return { state: "ready", login };
  } catch {
    // The source key was already rejected. Never fall back to it.
  }
  return { state: "rejected" };
}
