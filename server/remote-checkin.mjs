import vendorEndpoints, { checkinSchedule, launcherConfig, quotaUnitsPerUsd } from "./runtime-config.generated.mjs";
import { once } from "node:events";
import { createConnection } from "node:net";
import { execFile } from "node:child_process";
import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  open,
  rmdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { setTimeout as waitForReceipt } from "node:timers/promises";

const execFileAsync = promisify(execFile);

const RELAY_CHECKIN_TOKEN_ENV = "PASEO_RELAY_CHECKIN_TOKEN";
const RELAY_CHECKIN_USER_ENV = "PASEO_RELAY_CHECKIN_USER";
const RELAY_CHECKIN_PATH_ENV = "PASEO_RELAY_CHECKIN_PATH";
const ONE_API_QUOTA_PER_USD = quotaUnitsPerUsd;

// Only send a login to its issuing CN service. Never build an endpoint from
// profile data or use a WorkBuddy desktop login against the CLI origin.
const BUDDY_ORIGINS = new Map();
for (const origin of [vendorEndpoints.codebuddy.origin, vendorEndpoints.codebuddy.workbuddy]) {
  for (const domain of [new URL(origin).hostname, origin, origin + "/"]) {
    BUDDY_ORIGINS.set(domain, origin);
  }
}
const CODEBUDDY_RISK_PATTERN = /risk|device|turing|风控|设备|风险/i;

const QODER_ALREADY_PATTERN = /already\s*(?:claimed|checked|signed|completed)|已领取|已签到|重复领取/i;

const TRAE_CN_API_ORIGIN = vendorEndpoints.trae.api;
const TRAE_HEADER_LEN = 6;
const TRAE_KEY_LEN = 32;
const TRAE_SHA512_LEN = 64;
const TRAE_AES_PRIVATE_A = [
  191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176,
  135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156,
  51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6,
  18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209,
];
const TRAE_AES_PRIVATE_B = [
  246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145,
  50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106,
  175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154,
  86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170,
];
const TRAE_AES_PUBLIC_A = [
  82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251,
  124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203,
  84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78,
  8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37,
];
const TRAE_AES_PUBLIC_B = [
  31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95,
  96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239,
  160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97,
  23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125,
];
const TRAE_AES_PUBLIC_SECRET = Buffer.from(TRAE_AES_PUBLIC_A.map((v, i) => v ^ TRAE_AES_PUBLIC_B[i]));
const TRAE_AES_PRIVATE_SECRET = Buffer.from(TRAE_AES_PRIVATE_A.map((v, i) => v ^ TRAE_AES_PRIVATE_B[i]));

const DEFAULT_RELAY_CHECKIN_PATHS = [
  "/api/user/checkin",
  "/api/user/sign_in",
  "/api/user/self/checkin",
];
const RELAY_ALREADY_PATTERN =
  /already\s*(?:checked|signed|check[\s-]?in|claimed)|checked\s*in\s*today|已签到|已经签到|重复签到|今日已签|今天已签/i;
const RELAY_AUTH_EXPIRED_PATTERN =
  /unauthorized|invalid\s*(?:token|session|cookie)|token\s*expired|not\s*logged\s*in|未登录|登录已过期|无权访问|无效的?\s*(?:令牌|token)/i;

const CHALLENGE_PATTERN =
  /cf-turnstile|just a moment|attention required|cloudflare|captcha|verify you are human|challenge-platform/i;

function asRow(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function asStringRecord(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function asString(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function asNonNegativeInt(value) {
  const n = asNumber(value);
  if (n === undefined || n < 0) return undefined;
  return Math.trunc(n);
}

function roundBalance(value, decimals = 2) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function sha256Short(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function md5Hex(value) {
  return createHash("md5").update(value).digest("hex");
}

function sanitizeMessage(value, maxLen = 200) {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\b(?:Bearer|Cloud-IDE-JWT)\s+[A-Za-z0-9._~+/=-]+/gi, "[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function expandHomeWithBase(raw, homeDir) {
  const trimmed = String(raw || "").trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

async function readJsonFile(filePath) {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function decodePortableLoginPayload(raw) {
  const trimmed = asString(raw);
  if (!trimmed) return null;
  const tryParse = (text) => {
    try {
      const parsed = JSON.parse(text);
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(trimmed);
  if (direct) return direct;
  try {
    return tryParse(Buffer.from(trimmed, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function parseTimestampMs(value) {
  const num = asNumber(value);
  if (num !== undefined && num > 0) {
    return num < 1e12 ? num * 1000 : num;
  }
  const str = asString(value);
  if (!str) return undefined;
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? ms : undefined;
}

function detectChallenge(contentType, rawText, status) {
  const ct = String(contentType ?? "").toLowerCase();
  const looksHtml = ct.includes("text/html") || /^\s*<(?:!doctype|html)\b/i.test(rawText);
  if (CHALLENGE_PATTERN.test(rawText)) return true;
  if (looksHtml && (status === 403 || status === 429 || status === 503)) return true;
  return false;
}

function tryParseJson(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

async function loadSiblingModule(filename) {
  try {
    const url = new URL(`./${filename}`, import.meta.url);
    return await import(url.href);
  } catch {
    try {
      const home = (process.env.PASEO_HOME || "").trim() || path.join(os.homedir(), ".paseo");
      const fallback = path.join(home, "plugin-data", "provider-accounts", "runtime", filename);
      if (existsSync(fallback)) return await import(pathToFileURL(fallback).href);
    } catch {
      // Ignore missing sibling helper.
    }
    return null;
  }
}

async function resolveAccountProxy(route) {
  if (!route) return null;
  if (route.proxySource) {
    if (route.proxySource.fixedProxyUrl) return route.proxySource.fixedProxyUrl;
    const launcher = await loadSiblingModule("ssh-proxy-launcher.mjs");
    if (launcher && typeof launcher.readSharedTunnelProxy === "function") {
      const proxy = await launcher.readSharedTunnelProxy(route.proxySource.serverId).catch(() => null);
      if (proxy) return proxy;
    }
    throw new Error("Account proxy is unavailable");
  }
  return route.proxyUrl || null;
}

async function requestThroughProxy(endpoint, method, headers, payload, proxy, allowHttp, timeoutMs) {
  if (
    !["https:", "http:", "socks:", "socks5:", "socks5h:", "socks4:", "socks4a:"].includes(
      new URL(proxy).protocol,
    )
  ) {
    throw new Error("Invalid account proxy");
  }
  const maxSecs = String(Math.max(5, Math.ceil(timeoutMs / 1000)));
  const launch = execFileAsync(
    process.platform === "win32" ? "curl.exe" : "curl",
    [
      "--disable",
      "--proto",
      allowHttp ? "=http,https" : "=https",
      "--silent",
      "--max-time",
      maxSecs,
      "--noproxy",
      "",
      "-X",
      method,
      "--header",
      "@-",
      ...(payload !== undefined ? ["--data-binary", payload] : []),
      "--write-out",
      "\n%{http_code}\n%{content_type}",
      endpoint,
    ],
    {
      env: { ...process.env, http_proxy: proxy, HTTP_PROXY: proxy, https_proxy: proxy, HTTPS_PROXY: proxy },
      timeout: timeoutMs + 2_000,
      maxBuffer: 512 * 1024,
    },
  );
  launch.child?.stdin?.on("error", () => {});
  launch.child?.stdin?.end(
    Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}\n`)
      .join(""),
  );
  const { stdout } = await launch;
  const lastNl = stdout.lastIndexOf("\n");
  const contentType = lastNl >= 0 ? stdout.slice(lastNl + 1).trim() : "";
  const beforeCt = lastNl >= 0 ? stdout.slice(0, lastNl) : stdout;
  const codeNl = beforeCt.lastIndexOf("\n");
  const status = codeNl >= 0 ? Number(beforeCt.slice(codeNl + 1).trim()) : 0;
  const rawText = codeNl >= 0 ? beforeCt.slice(0, codeNl) : beforeCt;
  return {
    status: Number.isFinite(status) ? status : 0,
    body: tryParseJson(rawText),
    rawText: rawText.slice(0, 512),
    isChallenge: detectChallenge(contentType, rawText, status),
  };
}

async function checkinHttpRequest(req) {
  const parsedUrl = new URL(req.url);
  const allowedProtocols = req.allowHttp ? ["https:", "http:"] : ["https:"];
  if (!allowedProtocols.includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
    throw new Error("Invalid check-in endpoint URL");
  }
  const headers = {
    Accept: "application/json",
    ...(req.headers ?? {}),
  };
  const payload =
    req.method === "POST"
      ? typeof req.body === "string"
        ? req.body
        : JSON.stringify(req.body ?? {})
      : undefined;
  if (req.method === "POST" && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
    headers["Content-Type"] = "application/json";
  }
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[a-z0-9-]+$/i.test(name) || /[\r\n]/.test(value)) {
      throw new Error("Invalid check-in request header");
    }
  }
  const timeoutMs = req.timeoutMs ?? 12_000;
  const proxy = req.route ? await resolveAccountProxy(req.route) : null;
  if (proxy) {
    return requestThroughProxy(req.url, req.method, headers, payload, proxy, Boolean(req.allowHttp), timeoutMs);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(req.url, {
      method: req.method,
      redirect: "manual",
      signal: controller.signal,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
    });
    const rawText = await response.text();
    const contentType = response.headers.get("content-type");
    return {
      status: response.status,
      body: tryParseJson(rawText),
      rawText: rawText.slice(0, 512),
      isChallenge: detectChallenge(contentType, rawText, response.status),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readBalanceAfterClaim(reader, balanceBefore, deps) {
  const first = await reader().catch(() => undefined);
  if (first === undefined || balanceBefore === undefined || first !== balanceBefore) {
    return first;
  }
  if (deps?.httpRequest && !deps.sleep) {
    return first;
  }
  const wait =
    deps?.sleep ??
    ((ms) =>
      new Promise((resolve) => {
        // A one-shot Node process exits with code 13 if this awaited timer is unreferenced.
        setTimeout(resolve, ms);
      }));
  await wait(350);
  const second = await reader().catch(() => undefined);
  return second ?? first;
}

function formatDayKey(date, timezone) {
  const tz = asString(timezone) || checkinSchedule.timezone;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const pick = (type) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    return `${String(pick("year")).padStart(4, "0")}-${String(pick("month")).padStart(2, "0")}-${String(pick("day")).padStart(2, "0")}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function isTraeCheckinProviderId(id) {
  const normalized = String(id || "").trim().toLowerCase();
  return (
    normalized === "trae" ||
    normalized === "trae-cn" ||
    normalized === "desktop-trae-cn" ||
    normalized === "traecli" ||
    normalized.startsWith("traecli-") ||
    normalized.startsWith("trae-")
  );
}

function isRelayAccountKind(account) {
  return (
    account.kind === "claude-relay" ||
    account.kind === "codex-relay" ||
    (account.kind === "antigravity" && account.antigravityMode === "relay")
  );
}

function getAccountCheckinCapability(account, env) {
  if (account.kind === "domestic-acp") {
    const preset = account.domesticPreset;
    if (preset === "workbuddy" || preset === "codebuddy") {
      if (account.codebuddyRegion === "ioa" || account.codebuddyRegion === "self_hosted") {
        return { supported: false, kind: null };
      }
      return { supported: true, kind: "codebuddy" };
    }
    if (preset === "minimax-code") return { supported: true, kind: "minimax" };
    if (preset === "qoder-cn") return { supported: true, kind: "qoder-cn" };
    if (preset === "qoder") return { supported: true, kind: "qoder" };
    if (preset === "trae" || (preset === "custom-acp" && account.id === "desktop-trae-cn")) {
      return { supported: true, kind: "trae-cn" };
    }
    return { supported: false, kind: null };
  }
  if (account.kind === "other-custom") {
    const id = String(account.id || "").trim().toLowerCase();
    if (isTraeCheckinProviderId(id)) return { supported: true, kind: "trae-cn" };
    if (id === "codebuddy-code" || id.startsWith("codebuddy-") || id === "workbuddy" || id.startsWith("workbuddy-")) {
      if (account.codebuddyRegion === "ioa" || account.codebuddyRegion === "self_hosted") {
        return { supported: false, kind: null };
      }
      return { supported: true, kind: "codebuddy" };
    }
    if (id === "minimax-code" || id.startsWith("minimax-code-")) return { supported: true, kind: "minimax" };
    if (id === "qoder-cn" || id.startsWith("qoder-cn-") || id === "qodercn") return { supported: true, kind: "qoder-cn" };
    if (id === "qoder" || id.startsWith("qoder-")) return { supported: true, kind: "qoder" };
  }
  const hasRelayToken = Boolean(account.hasRelayCheckinConfig || asString(env?.[RELAY_CHECKIN_TOKEN_ENV]));
  if (isRelayAccountKind(account) && account.baseUrl && hasRelayToken) {
    return { supported: true, kind: "relay" };
  }
  return { supported: false, kind: null };
}

function makeRecord(ctx, providerKind, status, fields = {}) {
  const now = ctx.deps?.now ? ctx.deps.now() : new Date();
  const record = {
    providerId: ctx.account.id,
    ...(ctx.account.label ? { label: ctx.account.label } : {}),
    providerKind,
    status,
    checkedAt: now.toISOString(),
    dayKey: ctx.dayKey,
  };
  if (Number.isFinite(fields.rewardAmount)) {
    record.rewardAmount = fields.rewardAmount;
  }
  if (fields.rewardUnit) record.rewardUnit = fields.rewardUnit;
  if (Number.isFinite(fields.balanceBefore)) {
    record.balanceBefore = fields.balanceBefore;
  }
  if (Number.isFinite(fields.balanceAfter)) {
    record.balanceAfter = fields.balanceAfter;
  }
  if (fields.balanceUnit) record.balanceUnit = fields.balanceUnit;
  if (
    fields.streakDays !== undefined &&
    Number.isInteger(fields.streakDays) &&
    fields.streakDays >= 0
  ) {
    record.streakDays = fields.streakDays;
  }
  if (fields.verified) record.verified = true;
  if (fields.miniMaxStatusConfirmed) record.miniMaxStatusConfirmed = true;
  const msg = sanitizeMessage(fields.message);
  if (msg) record.message = msg;
  if (fields.dedupKey) record.dedupKey = fields.dedupKey;
  if (fields.sharedWithHostLabel) record.sharedWithHostLabel = fields.sharedWithHostLabel;
  return record;
}

function reuseDedupRecord(ctx, providerKind, dedupKey) {
  const existing = ctx.completedByDedupKey?.get(dedupKey);
  if (!existing) return null;
  if (existing.dayKey !== ctx.dayKey) return null;
  const done = existing.status === "claimed" || existing.status === "already_checked_in";
  if (isLegacyMiniMaxReceipt(existing, providerKind)) return null;
  const busy = providerKind === "trae-cn" && isTraeBusy(existing.message);
  // Older hosts sent no_campaign without the original check time. Recheck it locally.
  if (existing.status === "no_campaign" && !existing.checkedAt) return null;
  if (
    !done &&
    !busy &&
    existing.status !== "no_campaign" &&
    !(existing.status === "pending" && ctx.mode === "inspect")
  )
    return null;
  const sharedWithHostLabel = existing.hostLabel !== ctx.hostLabel ? existing.hostLabel : undefined;
  const shared = makeRecord(ctx, providerKind, done ? "already_checked_in" : existing.status, {
    rewardAmount: existing.rewardAmount,
    rewardUnit: existing.rewardUnit,
    balanceBefore: existing.balanceBefore,
    balanceAfter: existing.balanceAfter,
    balanceUnit: existing.balanceUnit,
    streakDays: existing.streakDays,
    miniMaxStatusConfirmed: existing.miniMaxStatusConfirmed,
    dedupKey,
    sharedWithHostLabel,
    message:
      done && sharedWithHostLabel
        ? `Already checked in today via ${sharedWithHostLabel}.`
        : existing.message,
  });
  // Copying a result must not restart its retry window.
  if (!done && existing.checkedAt) shared.checkedAt = existing.checkedAt;
  return shared;
}

function resolveRoute(account, env) {
  const proxyUrl =
    asString(account.proxyUrl) ||
    asString(env.HTTPS_PROXY) ||
    asString(env.HTTP_PROXY) ||
    asString(env.ALL_PROXY) ||
    null;
  return {
    proxyUrl,
    proxySource: account.proxySource ?? null,
  };
}

// ---------- CodeBuddy / WorkBuddy ----------

function hasPlainCodeBuddyToken(session) {
  if (!session) return false;
  return Boolean(asString(asRow(session.auth).accessToken));
}

function getCodeBuddyDesktopAuthDir(homeDir, platform, procEnv) {
  const base =
    platform === "darwin"
      ? path.join(homeDir, "Library", "Application Support")
      : platform === "win32"
        ? procEnv.LOCALAPPDATA || path.join(homeDir, "AppData", "Local")
        : path.join(homeDir, ".local", "share");
  return path.join(base, "CodeBuddyExtension", "Data", "Public", "auth");
}

// Current WorkBuddy CN desktop profiles can leave type empty even on
// individual accounts. Keep this exception local to desktop login files.
function desktopWorkBuddyLogin(session) {
  if (
    session?.account?.type === "" &&
    BUDDY_ORIGINS.get(session.auth?.domain) === vendorEndpoints.codebuddy.workbuddy &&
    workBuddyUid(session)
  ) {
    return { ...session, account: { ...session.account, type: "personal" } };
  }
  return session;
}

function usableBuddyToken(session, now) {
  const expires = parseTimestampMs(session?.auth?.expiresAt);
  return hasPlainCodeBuddyToken(session) && (expires === undefined || expires > now);
}

// The active profile takes precedence over older extension files. A protected
// session can identify the account, but only the same user's OAuth login can
// authorize a request. Never use a different CLI login after an account switch.
function selectWorkBuddySession(active, cli, legacy, now) {
  if (!active) return hasPlainCodeBuddyToken(cli) ? cli : null;
  if (usableBuddyToken(active, now)) return active;
  const uid = workBuddyUid(active);
  if (uid) {
    for (const session of [cli, legacy]) {
      if (
        usableBuddyToken(session, now) &&
        session.account?.type === "personal" &&
        uid === workBuddyUid(session)
      ) {
        return session;
      }
    }
  }
  return hasPlainCodeBuddyToken(active) || active.auth?.accessToken?.$wbEncrypted ? active : null;
}

async function desktopBuddySession(dir, authDir, isWorkBuddy, now) {
  const cli = await readJsonFile(path.join(authDir, "Tencent-Cloud.coding-copilot.info"));
  if (!isWorkBuddy && hasPlainCodeBuddyToken(cli)) return cli;
  const legacy = desktopWorkBuddyLogin(
    await readJsonFile(path.join(authDir, "workbuddy-desktop.info")),
  );
  if (!isWorkBuddy) return hasPlainCodeBuddyToken(legacy) ? legacy : null;

  const profile = desktopWorkBuddyLogin(
    await readJsonFile(path.join(dir, "auth", "workbuddy-desktop.info")),
  );
  return selectWorkBuddySession(profile ?? legacy, cli, legacy, now);
}

function workBuddyUid(session) {
  const account = asRow(session?.account);
  if (!BUDDY_ORIGINS.has(asString(session?.auth?.domain))) return;
  if (
    account.enterpriseId ||
    account.enterprise_id ||
    account.isCurrentOneIdEnterprise ||
    (account.accountType && account.accountType !== "personal") ||
    (account.type && account.type !== "personal")
  )
    return;
  return asString(account.uid);
}

export function encryptedWorkBuddyReceipt(ctx, session) {
  if (!session.auth?.accessToken?.$wbEncrypted) return null;
  const uid = workBuddyUid(session);
  const dedupKey = uid && "codebuddy:" + uid;
  const shared = dedupKey && reuseDedupRecord(ctx, "codebuddy", dedupKey);
  return (
    shared ||
    makeRecord(ctx, "codebuddy", "auth_expired", {
      dedupKey,
      message:
        "WorkBuddy desktop login is encrypted. Sign in to the standalone CodeBuddy CLI with the same account.",
    })
  );
}

function buddyProfile(ctx, env) {
  const homeDir = ctx.deps?.homedir ? ctx.deps.homedir() : os.homedir();
  const idLower = String(ctx.account.id || "").toLowerCase();
  const isWorkBuddy =
    ctx.account.domesticPreset === "workbuddy" ||
    idLower === "workbuddy" ||
    idLower.startsWith("workbuddy-");
  const defaultDir = path.resolve(homeDir, isWorkBuddy ? ".workbuddy" : ".codebuddy");
  const configuredDir = env.CODEBUDDY_CONFIG_DIR || ctx.account.isolatedDir || defaultDir;
  const dir = path.resolve(expandHomeWithBase(configuredDir, homeDir));

  const managed =
    path.dirname(dir) === path.join(homeDir, ".paseo-provider-accounts", "workbuddy") &&
    /^account-[\w-]{24}$/.test(path.basename(dir));
  const snapshotPath = env.CODEBUDDY_AUTH_SNAPSHOT_PATH
    ? expandHomeWithBase(env.CODEBUDDY_AUTH_SNAPSHOT_PATH, homeDir)
    : path.join(dir, managed ? "snapshot.json" : "paseo-auth-snapshot.json");
  return { homeDir, dir, defaultDir, snapshotPath, isWorkBuddy };
}

function buddyLogin(data) {
  const session = data?.session ?? data;
  return hasPlainCodeBuddyToken(session) ? session : null;
}

export async function resolveCodeBuddySession(ctx, env) {
  const { homeDir, dir, defaultDir, snapshotPath, isWorkBuddy } = buddyProfile(ctx, env);
  // A native probe represents the signed-in desktop even if a previous
  // deployment left a snapshot for another user under ~/.workbuddy.
  if (
    ctx.account.id === "desktop-workbuddy" &&
    !Object.hasOwn(env, "PASEO_ACCOUNT_LOGIN") &&
    dir === defaultDir &&
    !env.CODEBUDDY_AUTH_SNAPSHOT_PATH
  ) {
    const active = await defaultBuddySession(homeDir, dir, true, ctx.deps);
    if (active) return active;
  }
  // A copied WorkBuddy launcher uses its own login, never a different desktop user.
  const copied = env.PASEO_ACP_PRESET === "workbuddy" && Object.hasOwn(env, "PASEO_ACCOUNT_LOGIN");
  const snapshot = copied ? null : buddyLogin(await readJsonFile(snapshotPath));
  if (snapshot) return snapshot;
  const portable = decodePortableLoginPayload(env.PASEO_ACCOUNT_LOGIN);
  if (copied && portable?.provider && portable.provider !== "workbuddy") return null;
  const login = buddyLogin(portable);
  if (login) return login;

  if (copied || env.CODEBUDDY_AUTH_SNAPSHOT_PATH) return null;
  if (dir !== defaultDir) return isWorkBuddy ? isolatedWorkBuddySession(dir) : null;
  return defaultBuddySession(homeDir, dir, isWorkBuddy, ctx.deps);
}

async function isolatedWorkBuddySession(dir) {
  // Isolated accounts must never inherit the default desktop or CLI user.
  const profile = await readJsonFile(path.join(dir, "auth", "workbuddy-desktop.info"));
  return hasPlainCodeBuddyToken(profile) || profile?.auth?.accessToken?.$wbEncrypted
    ? desktopWorkBuddyLogin(profile)
    : null;
}

function defaultBuddySession(homeDir, dir, isWorkBuddy, deps) {
  const authDir = getCodeBuddyDesktopAuthDir(
    homeDir,
    deps?.platform ?? process.platform,
    deps?.env ?? process.env,
  );
  return desktopBuddySession(dir, authDir, isWorkBuddy, deps?.now?.().getTime() ?? Date.now());
}

// A previously valid copy can be revoked before expiresAt. Re-read only
// this login's files and the host's current personal logins, never siblings.
// This is a read-only recovery: no login is copied back or sent to a peer.
async function matchingBuddyLogins(ctx, env, session) {
  const uid = workBuddyUid(session);
  if (!uid || session.account.type !== "personal") return [];
  const { homeDir, dir, defaultDir, snapshotPath } = buddyProfile(ctx, env);
  const candidates = [];
  if (env.PASEO_ACP_PRESET === "workbuddy" && env.PASEO_ACCOUNT_LOGIN) {
    const id = createHash("sha256")
      .update(env.PASEO_ACCOUNT_LOGIN)
      .digest("base64url")
      .slice(0, 24);
    const file = path.join(
      homeDir,
      ".paseo-provider-accounts",
      "workbuddy",
      "account-" + id,
      "snapshot.json",
    );
    candidates.push(buddyLogin(await readJsonFile(file)));
  } else {
    candidates.push(buddyLogin(await readJsonFile(snapshotPath)));
  }

  if (dir !== defaultDir || env.CODEBUDDY_AUTH_SNAPSHOT_PATH) {
    // An explicitly isolated profile may only renew from its own files.
    candidates.push(await isolatedWorkBuddySession(dir));
  } else {
    const authDir = getCodeBuddyDesktopAuthDir(
      homeDir,
      ctx.deps?.platform ?? process.platform,
      ctx.deps?.env ?? process.env,
    );
    candidates.push(
      await readJsonFile(path.join(authDir, "Tencent-Cloud.coding-copilot.info")),
      await isolatedWorkBuddySession(path.join(homeDir, ".workbuddy")),
      desktopWorkBuddyLogin(await readJsonFile(path.join(authDir, "workbuddy-desktop.info"))),
    );
  }
  const seen = new Set([asString(session.auth.accessToken)]);
  const now = ctx.deps?.now?.().getTime() ?? Date.now();
  return candidates.filter((candidate) => {
    if (!usableBuddyToken(candidate, now) || candidate.account?.type !== "personal") return false;
    const token = asString(candidate.auth.accessToken);
    if (uid !== workBuddyUid(candidate) || seen.has(token)) return false;
    seen.add(token);
    return true;
  });
}

export function nativeLoginPaused(account, disabledIds) {
  return (
    disabledIds.includes(account.id) ||
    disabledIds.includes(account.domesticPreset) ||
    (account.id === "desktop-workbuddy" && disabledIds.includes("codebuddy-code"))
  );
}

function defaultLoginAvailable(account, providers) {
  if (Object.hasOwn(providers, account.id)) return false;
  for (const [id, provider] of Object.entries(providers)) {
    const env = provider?.env ?? {};
    if (id !== account.domesticPreset && env.PASEO_ACP_PRESET !== account.domesticPreset) continue;
    if (provider?.enabled === false) return false;
    if (env.PASEO_ACCOUNT_LOGIN) continue;
    if (
      account.domesticPreset === "workbuddy"
        ? env.CODEBUDDY_CONFIG_DIR || env.CODEBUDDY_AUTH_SNAPSHOT_PATH
        : env.MINIMAX_DATA_DIR
    )
      continue;
    return false;
  }
  if (account.id === "desktop-workbuddy" && providers["codebuddy-code"]?.enabled === false)
    return false;
  return true;
}

export async function hasNativeCheckinLogin(account, deps, providers = {}) {
  if (
    (deps?.platform ?? process.platform) !== "win32" ||
    !defaultLoginAvailable(account, providers)
  )
    return false;
  const ctx = { account, deps };
  if (account.id === "desktop-workbuddy" && account.domesticPreset === "workbuddy") {
    return Boolean(await resolveCodeBuddySession(ctx, {}));
  }
  if (account.id === "cli-minimax-code" && account.domesticPreset === "minimax-code") {
    return Boolean((await resolveMiniMaxCredentials(ctx, {})).creds);
  }
  return false;
}

async function fetchCodeBuddyCreditsBalance(ctx, accessToken, route, origin) {
  const httpRequest = ctx.buddyTransport ?? ctx.deps?.httpRequest ?? checkinHttpRequest;
  try {
    const res = await httpRequest({
      url: `${origin}/billing/meter/get-user-resource-summary`,
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      body: {},
      route,
    });
    if (res.status < 200 || res.status >= 300) return undefined;
    const body = asRow(res.body);
    if (body.code !== 0) return undefined;
    const data = asRow(body.data);
    if (!Array.isArray(data.Packages)) return undefined;
    let totalRemain = 0;
    let found = false;
    for (const entry of data.Packages) {
      const remain = asNumber(asRow(entry).CycleRemainCapacity);
      if (remain !== undefined && remain >= 0) {
        totalRemain += remain;
        found = true;
      }
    }
    return found ? roundBalance(totalRemain, 2) : undefined;
  } catch {
    return undefined;
  }
}

async function postCodeBuddyWithFallback(
  ctx,
  accessToken,
  route,
  origin,
  primaryPath,
  fallbackPath,
) {
  const httpRequest = ctx.buddyTransport ?? ctx.deps?.httpRequest ?? checkinHttpRequest;
  const headers = { Authorization: `Bearer ${accessToken}` };
  const primaryRes = await httpRequest({
    url: `${origin}${primaryPath}`,
    method: "POST",
    headers,
    body: {},
    route,
  });
  if (primaryRes.status !== 404 || primaryRes.isChallenge) return primaryRes;
  return httpRequest({
    url: `${origin}${fallbackPath}`,
    method: "POST",
    headers,
    body: {},
    route,
  });
}

// WorkBuddy encrypts the Windows login. Its own status refresh is still
// observable without exporting credentials. A refresh is a sequence, not a
// standalone "claimed" string: bind the reply to the initiating UID, the
// active profile, today's date and the final UI state.
async function workBuddyLogTail(homeDir) {
  const log = await open(path.join(homeDir, ".workbuddy", "logs", "main.log"), "r");
  try {
    const { size } = await log.stat();
    const buffer = Buffer.alloc(Math.min(size, 512 * 1024));
    const { bytesRead } = await log.read(buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8", 0, bytesRead).split("\n");
  } finally {
    await log.close();
  }
}

function workBuddyLogEvent(line) {
  if (!line.includes("[Checkin]") || line.length > 8192) return;
  try {
    const entry = JSON.parse(line);
    if (entry?.scope === "queue-diag" && entry.level === "info" && Array.isArray(entry.message))
      return entry;
  } catch {
    // The first and last lines may be partial during rotation.
  }
}

function lastWorkBuddyRefresh(lines, uid) {
  let started;
  let reply;
  let confirmed;
  for (const line of lines) {
    const entry = workBuddyLogEvent(line);
    if (!entry) continue;
    const [event, data] = entry.message;
    const time = Date.parse(entry.timestamp);
    if (event === "[Checkin] refreshStatus start") {
      started = data?.accountUid === uid ? time : undefined;
      reply = undefined;
      confirmed = undefined;
    } else if (event === "[Checkin] fetchCheckinStatus success" && time >= started) {
      reply = { data, time };
    } else if (event === "[Checkin] refreshStatus -> active") {
      if (
        time >= reply?.time &&
        time - started < 60_000 &&
        typeof data?.today_checked_in === "boolean" &&
        data.today_checked_in === reply.data?.today_checked_in &&
        (data.uiState === "claimed") === data.today_checked_in
      ) {
        confirmed = { ...reply.data, started, time };
      }
      started = undefined;
      reply = undefined;
    }
  }
  return confirmed;
}

function todaysBuddyRefresh(ctx, refresh) {
  const now = ctx.deps?.now?.() ?? new Date();
  return (
    refresh &&
    refresh.time <= now.getTime() &&
    formatDayKey(new Date(refresh.started), ctx.timezone) === ctx.dayKey &&
    formatDayKey(new Date(refresh.time), ctx.timezone) === ctx.dayKey &&
    formatDayKey(new Date(refresh.started), "Asia/Shanghai") === formatDayKey(now, "Asia/Shanghai")
  );
}

async function workBuddyRefresh(ctx, uid) {
  if (!uid || (ctx.deps?.platform ?? process.platform) !== "win32") return;
  const { homeDir, dir, defaultDir } = buddyProfile(ctx, asStringRecord(ctx.config?.env));
  if (dir !== defaultDir || ctx.config?.env?.CODEBUDDY_AUTH_SNAPSHOT_PATH) return;
  try {
    const lines = await workBuddyLogTail(homeDir);
    const refresh = lastWorkBuddyRefresh(lines, uid);
    if (!todaysBuddyRefresh(ctx, refresh)) return;
    const profile = await isolatedWorkBuddySession(path.join(homeDir, ".workbuddy"));
    if (workBuddyUid(profile) === uid && profile.account.type === "personal") return refresh;
  } catch {
    // Logging may be disabled, rotated or temporarily locked by the app.
  }
}

function workBuddyReceipt(ctx, uid, refresh, status = "already_checked_in") {
  const amount = asNumber(refresh.today_credit);
  return makeRecord(ctx, "codebuddy", status, {
    dedupKey: "codebuddy:" + uid,
    verified: true,
    ...(amount > 0 ? { rewardAmount: amount, rewardUnit: "credits" } : {}),
    streakDays: asNonNegativeInt(refresh.streak_days),
    message: "WorkBuddy confirmed today's check-in.",
  });
}

function pendingBuddyClaim(ctx, key) {
  const last = ctx.completedByDedupKey?.get(key);
  if (last?.dayKey !== ctx.dayKey || !last.awaitingConfirmation) return;
  return waitingForWorkBuddy(ctx, key, last.checkedAt);
}

function waitingForWorkBuddy(ctx, key, submittedAt) {
  const record = makeRecord(ctx, "codebuddy", "error", {
    dedupKey: key,
    message: "Waiting for WorkBuddy to confirm the check-in. Refresh the account panel.",
  });
  return {
    ...record,
    ...(submittedAt ? { checkedAt: submittedAt } : {}),
    awaitingConfirmation: true,
  };
}

async function canUseWorkBuddyWindow(ctx, uid) {
  if (
    !uid ||
    (ctx.deps?.platform ?? process.platform) !== "win32" ||
    (ctx.deps?.httpRequest && !ctx.deps.desktopExec)
  )
    return false;
  const env = asStringRecord(ctx.config?.env);
  const { homeDir, dir, defaultDir, isWorkBuddy } = buddyProfile(ctx, env);
  if (
    !isWorkBuddy ||
    dir !== defaultDir ||
    env.CODEBUDDY_AUTH_SNAPSHOT_PATH ||
    env.PASEO_ACCOUNT_LOGIN
  ) {
    return false;
  }
  const profile = await isolatedWorkBuddySession(path.join(homeDir, ".workbuddy"));
  return workBuddyUid(profile) === uid && profile.account.type === "personal";
}

const buddyDesktopReasons = {
  11: "请打开已登录的 WorkBuddy 主窗口，并只保留一个窗口。",
  12: "请解锁运行 WorkBuddy 的 Windows 桌面。",
  13: "WorkBuddy 需要 Windows 简体中文文字识别功能。",
  14: "WorkBuddy 尚未刷新今日领取状态，请打开应用后重试。",
  15: "未找到 WorkBuddy 的 Buddy 加油站「立即领取」或账号菜单中的签到按钮，请展开侧边栏。",
  17: "WorkBuddy 窗口或输入状态发生变化，请稍后重试。",
};

async function requestWorkBuddyCheckin(ctx, uid, refreshOnly) {
  const { workBuddyPanel } = await import("./workbuddy-desktop.mjs");
  const now = ctx.deps?.now?.() ?? new Date();
  if (formatDayKey(now, ctx.timezone) !== ctx.dayKey) return "unavailable";
  const digest = createHash("sha256").update(uid).digest("base64");
  const script = workBuddyPanel(
    digest,
    formatDayKey(now, "Asia/Shanghai"),
    ctx.manualClaim,
    refreshOnly,
  );
  const run = ctx.deps?.desktopExec ?? execFileAsync;
  const env = ctx.deps?.env ?? process.env;
  try {
    const { stdout } = await run(
      desktopPowerShell(env),
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      { windowsHide: true, timeout: 38_000 },
    );
    const outcome = stdout.trim();
    if (outcome === "10" || outcome === "refresh") return "refresh";
    if (outcome === "unavailable" || Object.hasOwn(buddyDesktopReasons, outcome)) return outcome;
    return "submitted";
  } catch {
    // A timeout does not tell us whether the action already ran. Never
    // include PowerShell arguments, file paths or profile fields in errors.
    return "submitted";
  }
}

function dueForBuddyRefresh(ctx, waiting) {
  const now = ctx.deps?.now?.().getTime() ?? Date.now();
  return now - Date.parse(waiting.checkedAt) >= checkinSchedule.confirmationMinutes * 60_000;
}

async function recoverWorkBuddyDesktop(ctx, session, failure) {
  const uid = workBuddyUid(session);
  const refresh = await workBuddyRefresh(ctx, uid);
  if (refresh?.today_checked_in) return workBuddyReceipt(ctx, uid, refresh);
  const waiting = pendingBuddyClaim(ctx, failure.dedupKey);
  if (!(await canUseWorkBuddyWindow(ctx, uid))) return waiting ?? failure;
  if (ctx.mode === "inspect") {
    if (waiting) return waiting;
    return refresh
      ? makeRecord(ctx, "codebuddy", "pending", { dedupKey: failure.dedupKey })
      : failure;
  }

  // An unacknowledged submission permits a later refresh, never another click.
  if (waiting && !dueForBuddyRefresh(ctx, waiting)) return waiting;
  const outcome = await requestWorkBuddyCheckin(ctx, uid, Boolean(waiting));
  const submitted = !waiting && outcome === "submitted";
  const receipt = await confirmWorkBuddyDesktop(ctx, uid, refresh, submitted);
  if (receipt) return receipt;
  if (waiting) return waiting;
  if (buddyDesktopReasons[outcome]) {
    return makeRecord(ctx, "codebuddy", "error", {
      dedupKey: failure.dedupKey,
      message: buddyDesktopReasons[outcome],
    });
  }
  return submitted ? waitingForWorkBuddy(ctx, failure.dedupKey) : failure;
}

async function confirmWorkBuddyDesktop(ctx, uid, refresh, submitted) {
  for (let attempt = 0; attempt < (submitted ? 9 : 1); attempt++) {
    if (attempt) await (ctx.deps?.sleep ?? waitForReceipt)(600);
    const current = await workBuddyRefresh(ctx, uid);
    if (current?.today_checked_in) {
      return workBuddyReceipt(
        ctx,
        uid,
        current,
        submitted && refresh ? "claimed" : "already_checked_in",
      );
    }
  }
}

export const supportsWorkBuddySessionRecovery = true;

function buddyExpired(ctx, dedupKey) {
  return makeRecord(ctx, "codebuddy", "auth_expired", {
    dedupKey,
    message:
      "CodeBuddy session expired. Sign in to CodeBuddy CLI on this host with the same personal account, then retry.",
  });
}

function buddyReward(data, amount) {
  const reward = asNumber(amount);
  return {
    ...(reward !== undefined ? { rewardAmount: reward, rewardUnit: "credits" } : {}),
    streakDays: asNonNegativeInt(data.streak_days),
  };
}

function buddyResponse(res) {
  const body = asRow(res.body);
  const data = asRow(body.data);
  const code = asNumber(body.code);
  const message =
    asString(body.message) || asString(body.msg) || asString(data.message) || asString(data.msg);
  const ok = body === res.body && res.status >= 200 && res.status < 300;
  return { ok, code, body, data, message, denied: buddyDenied(res, code, message) };
}

function buddyDenied(res, code, message = "") {
  if (res.isChallenge || code === 1002 || CODEBUDDY_RISK_PATTERN.test(message)) return "blocked";
  if (
    res.status === 401 ||
    code === 401 ||
    RELAY_AUTH_EXPIRED_PATTERN.test(message) ||
    /session (?:has )?expired|登录(?:状态|态)?(?:已)?失效/i.test(message)
  )
    return "expired";
  if (res.status === 403 || code === 403) return "blocked";
}

function buddyResult(ctx, fields, reply, previous = {}) {
  const { code, data, message, denied } = reply;
  if (denied === "blocked") {
    return makeRecord(ctx, "codebuddy", "blocked", {
      ...fields,
      message: "Check-in denied by server policy or verification challenge.",
    });
  }
  if (code === 1003) {
    return makeRecord(ctx, "codebuddy", "no_campaign", {
      ...fields,
      message: message ?? "No active check-in campaign.",
    });
  }
  if (reply.ok && (code === 1001 || (!code && data.today_checked_in === true))) {
    const reward =
      data.today_credit ??
      data.daily_credit ??
      data.credit ??
      previous.today_credit ??
      previous.daily_credit;
    return makeRecord(ctx, "codebuddy", "already_checked_in", {
      ...fields,
      ...buddyReward({ ...previous, ...data }, reward),
      message: "Already checked in today.",
    });
  }
  if (!reply.ok || code) {
    return makeRecord(ctx, "codebuddy", "error", {
      ...fields,
      message: message ?? "Could not confirm the check-in status.",
    });
  }
}

function buddyKey(session) {
  const uid =
    asString(session.account?.uid) || asString(session.auth?.uid) || asString(session.user?.uid);
  return "codebuddy:" + (uid || sha256Short(session.auth.accessToken));
}

function buddyUnsupported(ctx, session) {
  const account = asRow(session.account);
  const unsupported = (message) => makeRecord(ctx, "codebuddy", "unsupported", { message });
  if (!hasPlainCodeBuddyToken(session)) {
    return unsupported("CodeBuddy / WorkBuddy OAuth access token is missing.");
  }
  if (!BUDDY_ORIGINS.has(asString(session.auth.domain))) {
    return unsupported(
      "Daily check-in is only supported for CodeBuddy CN / WorkBuddy CN accounts.",
    );
  }
  if (
    account.type !== "personal" ||
    account.enterpriseId ||
    account.enterprise_id ||
    account.isCurrentOneIdEnterprise ||
    (account.accountType && account.accountType !== "personal")
  ) {
    return unsupported("Daily check-in is only supported for personal accounts.");
  }
}

export async function executeCodeBuddy(
  ctx,
  env,
  route = resolveRoute(ctx.account, env),
  transport,
) {
  if (transport) ctx = { ...ctx, buddyTransport: transport };
  if (
    asString(env.CODEBUDDY_BASE_URL) ||
    asString(env.CODEBUDDY_API_KEY) ||
    asString(env.CODEBUDDY_AUTH_TOKEN) ||
    ctx.account.codebuddyRegion === "ioa" ||
    ctx.account.codebuddyRegion === "self_hosted"
  ) {
    return makeRecord(ctx, "codebuddy", "unsupported", {
      message: "Daily check-in requires a personal CodeBuddy CN / WorkBuddy OAuth session.",
    });
  }
  const session = await resolveCodeBuddySession(ctx, env);
  if (!session) {
    return makeRecord(ctx, "codebuddy", "unsupported", {
      message: "No CodeBuddy / WorkBuddy OAuth session found.",
    });
  }
  const protectedReceipt = encryptedWorkBuddyReceipt(ctx, session);
  if (protectedReceipt) {
    return protectedReceipt.status === "auth_expired"
      ? recoverWorkBuddyDesktop(ctx, session, protectedReceipt)
      : protectedReceipt;
  }
  const unsupported = buddyUnsupported(ctx, session);
  if (unsupported) return unsupported;
  const key = buddyKey(session);
  const reused = reuseDedupRecord(ctx, "codebuddy", key);
  if (reused) return reused;

  // Only a rejected status query may select another login. Never replay
  // a submitted claim or retry a challenge, outage or permission denial.
  const first = await checkBuddySession(ctx, session, route, key);
  if (first) return first;
  for (const candidate of await matchingBuddyLogins(ctx, env, session)) {
    const result = await checkBuddySession(ctx, candidate, route, key);
    if (result) return result;
  }
  return recoverWorkBuddyDesktop(ctx, session, buddyExpired(ctx, key));
}

async function checkBuddySession(ctx, session, route, dedupKey) {
  const token = asString(session.auth.accessToken);
  const origin = BUDDY_ORIGINS.get(asString(session.auth.domain));
  const balance = () => fetchCodeBuddyCreditsBalance(ctx, token, route, origin);
  const post = (action) =>
    postCodeBuddyWithFallback(
      ctx,
      token,
      route,
      origin,
      "/v2/billing/meter/" + action,
      "/billing/meter/" + action,
    );
  try {
    const [response, before] = await Promise.all([post("checkin-activity-status"), balance()]);
    const fields =
      before === undefined
        ? { dedupKey }
        : { dedupKey, balanceBefore: before, balanceAfter: before, balanceUnit: "credits" };
    const status = buddyResponse(response);
    if (status.denied === "expired") return null;
    const result = buddyResult(ctx, fields, status);
    if (result) return result;
    const { data } = status;
    if (data.active === false) {
      return makeRecord(ctx, "codebuddy", "no_campaign", {
        ...fields,
        message: "No active check-in campaign.",
      });
    }
    if (data.today_checked_in !== false) {
      return makeRecord(ctx, "codebuddy", "error", {
        ...fields,
        message: "Could not confirm today's check-in status.",
      });
    }
    const waiting = pendingBuddyClaim(ctx, dedupKey);
    if (waiting) return waiting;
    if (ctx.mode === "inspect") {
      return makeRecord(ctx, "codebuddy", "pending", {
        ...fields,
        ...buddyReward(data, data.daily_credit ?? data.today_credit),
        message: "Ready to claim today's check-in.",
      });
    }
    return await claimBuddyReward(ctx, fields, post, balance, data);
  } catch {
    return makeRecord(ctx, "codebuddy", "error", {
      dedupKey,
      message: "Could not reach the check-in service.",
    });
  }
}

async function claimBuddyReward(ctx, fields, post, balance, status) {
  const { dedupKey, balanceBefore } = fields;
  const res = await post("daily-checkin");
  const claim = buddyResponse(res);
  if (claim.denied === "expired") return buddyExpired(ctx, dedupKey);
  const { data, code, body } = claim;
  if (claim.denied || !claim.ok || code) return buddyResult(ctx, fields, claim, status);
  if (data.today_checked_in === false || (code === undefined && data.today_checked_in !== true)) {
    return makeRecord(ctx, "codebuddy", "error", {
      ...fields,
      message: "WorkBuddy did not confirm the claim.",
    });
  }
  const balanceAfter = await readBalanceAfterClaim(balance, balanceBefore, ctx.deps);
  const credit = asNumber(data.credit ?? data.today_credit ?? body.credit);
  const increase =
    balanceAfter > balanceBefore ? roundBalance(balanceAfter - balanceBefore, 2) : undefined;
  return makeRecord(ctx, "codebuddy", "claimed", {
    dedupKey,
    balanceBefore,
    balanceAfter,
    ...(balanceBefore !== undefined || balanceAfter !== undefined
      ? { balanceUnit: "credits" }
      : {}),
    ...buddyReward({ ...body, ...data }, credit ?? increase),
    message: "Daily check-in claimed.",
  });
}

// ---------- MiniMax Code ----------

function inferMiniMaxRegionFromUrl(rawUrl) {
  const trimmed = asString(rawUrl);
  if (!trimmed) return null;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    if (host === "agent.minimax.io" || host === "api.minimax.io" || host.endsWith(".minimax.io")) return "global";
    if (
      host === "agent.minimax.cn" ||
      host === "api.minimaxi.com" ||
      host.endsWith(".minimax.cn") ||
      host.endsWith(".minimaxi.com")
    ) {
      return "cn";
    }
  } catch {
    // Ignore malformed URLs
  }
  return null;
}

async function readMiniMaxConfigYaml(dir) {
  try {
    const filePath = path.join(dir, "config.yaml");
    const info = await stat(filePath);
    if (info.size > 1024 * 1024) return null;
    const raw = await readFile(filePath, "utf8");
    const baseUrlMatch = raw.match(/^\s*baseURL\s*:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/m);
    const apiKeyMatch = raw.match(/^\s*apiKey\s*:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/m);
    return {
      baseURL: asString(baseUrlMatch?.[1]),
      apiKey: asString(apiKeyMatch?.[1]),
    };
  } catch {
    return null;
  }
}

function extractMiniMaxTokenEntry(row, fallbackRegion) {
  const accessToken = asString(row.accessToken) || asString(row.access_token);
  if (!accessToken) return null;
  const refreshToken = asString(row.refreshToken) || asString(row.refresh_token);
  const expiresAtMs = parseTimestampMs(
    row.expiresAtMs ?? row.expires_at_ms ?? row.expiresAt ?? row.expires_at,
  );
  const rawRegion = asString(row.region)?.toLowerCase();
  const region =
    rawRegion === "global" || rawRegion === "en" || rawRegion === "io"
      ? "global"
      : rawRegion === "cn"
        ? "cn"
        : fallbackRegion;
  return { accessToken, refreshToken, expiresAtMs, region };
}

// Copied auth files can retain other profile keys. Follow the same namespace as mcode.
export function miniMaxProfileAuth(json, dir, sub) {
  const records = asRow(json.records);
  const authHome = path.join(path.resolve(dir), "auth");
  const account = createHash("sha256")
    .update(authHome + "\0mcode-public")
    .digest("base64url");
  const key = "com.minimax.mcode.oauth.prod." + sub + "\0" + account;
  return Object.hasOwn(records, key) ? asRow(records[key]) : json;
}

function extractMiniMaxFromAuthJson(json, pathRegion, defaultRegion) {
  const records = asRow(json.records);
  for (const [key, value] of Object.entries(records)) {
    const keyLower = key.toLowerCase();
    const keyRegion =
      keyLower.includes(".en") || keyLower.includes("global")
        ? "global"
        : keyLower.includes(".cn")
          ? "cn"
          : null;
    const creds = extractMiniMaxTokenEntry(asRow(value), keyRegion ?? pathRegion ?? defaultRegion);
    if (creds) return creds;
  }
  return extractMiniMaxTokenEntry(json, pathRegion ?? defaultRegion);
}

async function readMiniMaxKeychainOAuth(dir, sub, reg, platform) {
  if (platform !== "darwin") return null;
  const resolvedAuthHome = path.join(path.resolve(dir), "auth");
  const service = `com.minimax.mcode.oauth.prod.${sub}`;
  const account = createHash("sha256").update(`${resolvedAuthHome}\0mcode-public`).digest("base64url");
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      { timeout: 2500, maxBuffer: 64 * 1024 },
    );
    const parsed = JSON.parse(stdout.trim());
    return extractMiniMaxFromAuthJson(asRow(parsed), reg, reg);
  } catch {
    return null;
  }
}

async function resolveMiniMaxCredentials(ctx, env) {
  const homeDir = ctx.deps?.homedir ? ctx.deps.homedir() : os.homedir();
  const platform = ctx.deps?.platform ?? process.platform;
  const dataDirs = [];
  const pushDir = (raw) => {
    const trimmed = asString(raw);
    if (!trimmed) return;
    const resolved = path.resolve(expandHomeWithBase(trimmed, homeDir));
    if (!dataDirs.includes(resolved)) dataDirs.push(resolved);
  };
  pushDir(env.MINIMAX_DATA_DIR);
  pushDir(ctx.account.isolatedDir);
  if (dataDirs.length === 0) pushDir(path.join(homeDir, ".minimax"));

  let yamlBaseUrl;
  let yamlApiKey;
  let preferredRegion = null;
  for (const dir of dataDirs) {
    const cfg = await readMiniMaxConfigYaml(dir);
    if (cfg?.baseURL && !yamlBaseUrl) yamlBaseUrl = cfg.baseURL;
    if (cfg?.apiKey && !yamlApiKey) yamlApiKey = cfg.apiKey;
    if (!preferredRegion) {
      const pref = await readJsonFile(path.join(dir, "preferences", "mcode-region.json"));
      const prod = asString(asRow(pref?.regions).prod)?.toLowerCase();
      if (prod === "en" || prod === "global") preferredRegion = "global";
      else if (prod === "cn") preferredRegion = "cn";
    }
  }

  const configuredRegion =
    inferMiniMaxRegionFromUrl(env.MINIMAX_BASE_URL) ??
    inferMiniMaxRegionFromUrl(ctx.account.baseUrl) ??
    inferMiniMaxRegionFromUrl(yamlBaseUrl) ??
    preferredRegion ??
    "cn";

  const portable = decodePortableLoginPayload(env.PASEO_ACCOUNT_LOGIN);
  if (portable) {
    const fromRecord = extractMiniMaxTokenEntry(asRow(portable.record), configuredRegion);
    if (fromRecord) return { creds: fromRecord, hasApiKeyOnly: false };
    const fromRoot = extractMiniMaxTokenEntry(portable, configuredRegion);
    if (fromRoot) return { creds: fromRoot, hasApiKeyOnly: false };
  }

  const regionDirs =
    configuredRegion === "global"
      ? [
          ["en", "global"],
          ["global", "global"],
          ["cn", "cn"],
        ]
      : [
          ["cn", "cn"],
          ["en", "global"],
          ["global", "global"],
        ];

  for (const dir of dataDirs) {
    for (const [sub, reg] of regionDirs) {
      const json = await readJsonFile(path.join(dir, "auth", "prod", sub, "mcode-public", "auth.json"));
      if (json) {
        const creds = extractMiniMaxFromAuthJson(
          miniMaxProfileAuth(json, dir, sub),
          reg,
          configuredRegion,
        );
        if (creds) return { creds, hasApiKeyOnly: false };
      }
    }
    for (const [sub, reg] of regionDirs) {
      if (sub === "global") continue;
      const kc = await readMiniMaxKeychainOAuth(dir, sub, reg, platform);
      if (kc) return { creds: kc, hasApiKeyOnly: false };
    }
    const directJson = await readJsonFile(path.join(dir, "auth.json"));
    if (directJson) {
      const creds = extractMiniMaxFromAuthJson(directJson, null, configuredRegion);
      if (creds) return { creds, hasApiKeyOnly: false };
    }
  }

  const apiKey = asString(env.MINIMAX_API_KEY) || yamlApiKey;
  return { creds: null, hasApiKeyOnly: Boolean(apiKey) };
}

function buildMiniMaxAgentUrl(region, pathname, nowMs, platform, userId = "0") {
  const agentApi = region === "global" ? vendorEndpoints.minimax.global.agentApi : vendorEndpoints.minimax.cn.agentApi;
  const url = new URL(pathname, agentApi);
  const lang = region === "cn" ? "zh" : "en";
  const tzOffset = String(new Date(nowMs).getTimezoneOffset() * -60);
  url.search = new URLSearchParams({
    device_platform: "mcode",
    biz_id: "3",
    app_id: "3001",
    version_code: "22201",
    unix: String(nowMs),
    timezone_offset: tzOffset,
    sys_language: lang,
    lang,
    device_id: "0",
    os_name: platform,
    browser_name: "mcode",
    user_id: userId,
    client: "mcode",
  }).toString();
  return url;
}

function miniMaxSignedHeaders(url, nowMs, bodyStr = "{}", includeBodyInSig = false) {
  const unixSec = Math.floor(nowMs / 1000);
  const pathWithSearch = `${url.pathname}${url.search}`;
  const sigSeed = includeBodyInSig
    ? `${unixSec}I*7Cf%WZ#S&%1RlZJ&C2${bodyStr}`
    : `${unixSec}I*7Cf%WZ#S&%1RlZJ&C2`;
  return {
    "User-Agent": "MiniMaxCode",
    yy: md5Hex(`${encodeURIComponent(pathWithSearch)}_${bodyStr}${md5Hex(String(nowMs))}ooui`),
    "x-timestamp": String(unixSec),
    "x-signature": md5Hex(sigSeed),
  };
}

async function fetchMiniMaxAccountInfo(ctx, creds, route) {
  const httpRequest = ctx.deps?.httpRequest ?? checkinHttpRequest;
  const platform = ctx.deps?.platform ?? process.platform;
  const nowFn = () => (ctx.deps?.now ? ctx.deps.now().getTime() : Date.now());
  let realUserId;
  let profileNames = [];
  try {
    const nowMs = nowFn();
    const infoUrl = buildMiniMaxAgentUrl(creds.region, "/v1/api/user/info", nowMs, platform);
    const infoRes = await httpRequest({
      url: infoUrl.href,
      method: "GET",
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        ...miniMaxSignedHeaders(infoUrl, nowMs, "{}", false),
      },
      route,
    });
    if (infoRes.status < 200 || infoRes.status >= 300) return {};
    const infoBody = asRow(infoRes.body);
    if (asRow(infoBody.statusInfo).code === 1000048) return {};
    const infoData = asRow(infoBody.data);
    const userInfo = asRow(
      infoData.userInfo ?? infoData.user_info ?? infoBody.userInfo ?? infoBody.user_info,
    );
    realUserId = asString(userInfo.realUserID) || asString(userInfo.real_user_id);
    if (!realUserId) return {};
    profileNames = [userInfo.name, userInfo.subUserName].filter(
      (name) => typeof name === "string" && name.trim().length >= 2,
    );
    if (reuseDedupRecord(ctx, "minimax", `minimax:${creds.region}:${realUserId}`)) {
      return { userId: realUserId, profileNames };
    }

    const extraNow = nowFn();
    const extraUrl = buildMiniMaxAgentUrl(
      creds.region,
      "/matrix/api/v1/user/get_user_extra_info",
      extraNow,
      platform,
      realUserId,
    );
    const extraRes = await httpRequest({
      url: extraUrl.href,
      method: "POST",
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        ...miniMaxSignedHeaders(extraUrl, extraNow, "{}", true),
      },
      body: {},
      route,
    });
    if (extraRes.status < 200 || extraRes.status >= 300)
      return { userId: realUserId, profileNames };
    const extraBody = asRow(extraRes.body);
    const extraData = asRow(extraBody.data);
    const workspaces = Array.isArray(extraBody.workspaces)
      ? extraBody.workspaces
      : Array.isArray(extraData.workspaces)
        ? extraData.workspaces
        : [];
    const personal = workspaces.map(asRow).find((ws) => Number(ws.workspace_type) === 0);
    if (!personal) return { userId: realUserId, profileNames };
    const creditNum = asNumber(
      asRow(personal.op_credit_summary).total_remaining_amount ??
        personal.opcredit_balance ??
        personal.total_remains_credit,
    );
    return {
      userId: realUserId,
      profileNames,
      ...(creditNum !== undefined && creditNum >= 0 ? { balance: roundBalance(creditNum, 2) } : {}),
    };
  } catch {
    return { userId: realUserId, profileNames };
  }
}

export function miniMaxDayReward(day) {
  const points = asNumber(day.points);
  const bonus = asNumber(day.bonus_points);
  const total =
    points !== undefined || bonus !== undefined ? (points ?? 0) + (bonus ?? 0) : undefined;
  const streakDays = asNonNegativeInt(day.day_no);
  return {
    ...(total !== undefined ? { rewardAmount: total, rewardUnit: "credits" } : {}),
    ...(streakDays !== undefined ? { streakDays } : {}),
  };
}

// Keep only the provider's short diagnostic. Response bodies, URLs and request
// headers can contain login information and must not enter fleet snapshots.
function miniMaxDiagnostic(value) {
  if (typeof value !== "string") return undefined;
  return sanitizeMessage(
    value
      .replace(/https?:\/\/\S+/gi, "[url]")
      .replace(
        /\b(?:authorization|cookie|(?:access[_-]?|refresh[_-]?)?token|api[_-]?key)["'\s]*[:=][\s\S]*/i,
        "[redacted]",
      )
      .replace(/\b(?:Bearer|Cloud-IDE-JWT)\s+\S+|[A-Za-z0-9._~+/=-]{32,}/gi, "[redacted]"),
    90,
  );
}

function miniMaxReplyDetail(action, res, code, body) {
  const result = asNumber(asRow(body.data).claim_result);
  const text = miniMaxDiagnostic(
    asString(asRow(body.base_resp).status_msg) ||
      asString(asRow(body.statusInfo).message) ||
      asString(body.message) ||
      asString(body.msg),
  );
  return [
    "MiniMax " + action + " HTTP " + res.status,
    code !== undefined && code !== 0 ? "code " + code : null,
    result !== undefined ? "claim_result " + result : null,
    text && !/^(ok|success|成功)$/i.test(text) ? text : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

async function miniMaxRequest(signIn, action) {
  let res;
  try {
    res = await signIn(action);
  } catch (error) {
    const reason = miniMaxDiagnostic(error?.message) || "No response";
    return { error: "error", uncertain: true, message: "MiniMax " + action + " · " + reason };
  }
  if (res.isChallenge) {
    return { error: "blocked", message: "MiniMax check-in blocked by anti-bot challenge." };
  }
  const body = asRow(res.body);
  const rawCode = asRow(body.base_resp).status_code ?? asRow(body.statusInfo).code;
  const code = asNumber(rawCode);
  if (res.status === 401 || res.status === 403 || code === 1004 || code === 1000048) {
    return {
      error: "auth_expired",
      message: "MiniMax OAuth session expired. Please sign in again.",
    };
  }
  const message = miniMaxReplyDetail(action, res, code, body);
  const ok = res.status >= 200 && res.status < 300;
  if (!ok || body !== res.body || (rawCode !== undefined && code !== 0)) {
    return {
      error: "error",
      uncertain: res.status >= 500 || (ok && body !== res.body),
      message: body !== res.body ? message + " · Invalid JSON." : message,
    };
  }
  return { data: asRow(body.data), message };
}

async function readMiniMaxDay(signIn) {
  const reply = await miniMaxRequest(signIn, "status");
  if (reply.error) return reply;
  const days = reply.data.days;
  if (!Array.isArray(days)) {
    return { error: "error", message: reply.message + " · Missing daily status." };
  }
  const today = days.filter((day) => day?.is_today === true);
  if (today.length > 1) {
    return { error: "error", message: reply.message + " · Ambiguous daily status." };
  }
  const day = today[0];
  return { day, status: asNumber(day?.status) };
}

// Poll only the status endpoint. A rising balance or a successful claim reply
// alone does not prove that today's check-in has been credited.
async function confirmMiniMaxDay(signIn, deps) {
  let result = await readMiniMaxDay(signIn);
  if (deps?.httpRequest && !deps.sleep) return result;
  const sleep = deps?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (const ms of [1500, 3000]) {
    if (result.status !== 2) break;
    await sleep(ms);
    result = await readMiniMaxDay(signIn);
  }
  return result;
}

// A failed status refresh must not release a previous submission for another POST.
function preserveMiniMaxConfirmation(ctx, record) {
  if (record.status !== "error" || record.awaitingConfirmation) return record;
  const prior = ctx.completedByDedupKey?.get(record.dedupKey);
  if (!prior?.awaitingConfirmation || prior.dayKey !== ctx.dayKey) return record;
  const miniMaxClaimMessage = prior.miniMaxClaimMessage ?? prior.message;
  return {
    ...record,
    awaitingConfirmation: true,
    miniMaxClaimMessage,
    message: sanitizeMessage([miniMaxClaimMessage, record.message].filter(Boolean).join(" · ")),
    miniMaxRetryAt: prior.miniMaxRetryAt,
    miniMaxManualRetryAt: prior.miniMaxManualRetryAt,
    miniMaxDesktopPending: prior.miniMaxDesktopPending,
  };
}

export const supportsMiniMaxManualRetry = true;
export const supportsWindowsCheckinReceipts = true;
export const supportsMiniMaxStatusCheck = true;
export const supportsDesktopCheckinRecovery = true;
export const supportsDailyRewardCards = true;

function previousMiniMaxDeadline(prior) {
  return prior.miniMaxManualRetryAt ?? prior.miniMaxRetryAt ?? prior.checkedAt;
}

// v1.9.18 persisted only the diagnostic. A successful API reply with an
// independently unclaimed day may recover on the real desktop. A lost
// response or a possible desktop click never qualifies for this extra path.
function needsMiniMaxDesktop(ctx, key, prior) {
  if (!prior?.awaitingConfirmation || prior.dayKey !== ctx.dayKey) return false;
  const message = prior.miniMaxClaimMessage ?? prior.message ?? "";
  return (
    (ctx.deps?.platform ?? process.platform) === "win32" &&
    /^minimax:cn:[0-9]+$/.test(key) &&
    (prior.miniMaxDesktopPending === true ||
      (prior.miniMaxRetryAt === null &&
        message.endsWith("MiniMax claim HTTP 200 · claim_result 1 · Today's status 2")))
  );
}

// Also used by the local manager. Only call after identifying today's claimable day.
export function miniMaxClaimWindow(ctx, key) {
  const prior = ctx.completedByDedupKey?.get(key);
  const now = ctx.deps?.now?.() ?? new Date();
  const retryAfter = (date) => new Date(date.getTime() + checkinSchedule.confirmationMinutes * 60_000).toISOString();
  if (!prior?.awaitingConfirmation || prior.dayKey !== ctx.dayKey) {
    return { wait: false, miniMaxRetryAt: retryAfter(now) };
  }
  // Migrate a 1.4.16 receipt once, without moving the deadline on every refresh.
  const checked = new Date(prior.checkedAt);
  const retryAt =
    prior.miniMaxRetryAt === undefined
      ? retryAfter(Number.isFinite(checked.getTime()) ? checked : now)
      : prior.miniMaxRetryAt;
  // A manual click may recover an exhausted receipt, including a 1.4.17
  // receipt with no timestamp. A status refresh must never move the deadline.
  const deadline = retryAt ?? prior.miniMaxManualRetryAt;
  if (
    ctx.mode === "inspect" ||
    (retryAt === null &&
      !ctx.manualClaim &&
      !(ctx.scheduled && deadline && needsMiniMaxDesktop(ctx, key, prior))) ||
    (deadline !== undefined && !(now.getTime() >= Date.parse(deadline)))
  ) {
    return {
      wait: true,
      miniMaxRetryAt: retryAt,
      miniMaxManualRetryAt: prior.miniMaxManualRetryAt,
    };
  }
  return { wait: false, miniMaxRetryAt: null, miniMaxManualRetryAt: retryAfter(now) };
}

// Both the installed plugin and the standalone Windows runner use the same
// status check, retry decision and post-claim verification.
export async function runMiniMaxSignIn(ctx, dedupKey, accountInfo, signIn, readBalance) {
  const balanceBefore = accountInfo.balance;
  const balances =
    balanceBefore === undefined
      ? {}
      : { balanceBefore, balanceAfter: balanceBefore, balanceUnit: "credits" };
  const record = (status, fields) =>
    makeRecord(ctx, "minimax", status, { dedupKey, ...balances, ...fields });
  const prior = ctx.completedByDedupKey?.get(dedupKey);
  const today = await readMiniMaxDay(signIn);
  if (today.error) {
    return preserveMiniMaxConfirmation(ctx, record(today.error, { message: today.message }));
  }
  if (today.status === 3) {
    return record("already_checked_in", {
      ...miniMaxDayReward(today.day),
      miniMaxStatusConfirmed: true,
      message: "Already checked in today.",
    });
  }
  if (today.status !== 2) {
    if (prior?.awaitingConfirmation) {
      return preserveMiniMaxConfirmation(
        ctx,
        record("error", {
          message: "MiniMax did not return today's check-in status.",
        }),
      );
    }
    return record("no_campaign", { message: "No claimable MiniMax check-in campaign today." });
  }
  const { wait, ...retry } = miniMaxClaimWindow(ctx, dedupKey);
  const desktopOnly = needsMiniMaxDesktop(ctx, dedupKey, prior);
  const awaiting = (message, desktopPending = false) => ({
    ...record("error", { message }),
    awaitingConfirmation: true,
    ...retry,
    ...(desktopPending ? { miniMaxDesktopPending: true } : {}),
  });
  if (wait) {
    return awaiting(
      prior.miniMaxClaimMessage ??
        prior.message ??
        "MiniMax still shows today's reward as available (status 2).",
      desktopOnly,
    );
  }
  if (ctx.mode === "inspect") {
    return record("pending", {
      ...miniMaxDayReward(today.day),
      message: "Ready to claim today's check-in.",
    });
  }
  if (!accountInfo.userId) {
    return record("error", {
      message: "Could not verify the MiniMax account. Please sign in again.",
    });
  }

  const claim = await submitMiniMaxClaim(
    signIn,
    ctx,
    dedupKey,
    accountInfo,
    today.day,
    desktopOnly,
  );
  if (claim.desktopUnavailable) {
    // No click occurred. Preserve the previous deadline so the user can retry
    // immediately after unlocking the desktop. The scheduler still backs off.
    return {
      ...awaiting(claim.message, true),
      miniMaxManualRetryAt: previousMiniMaxDeadline(prior),
    };
  }
  if (claim.error) {
    if (claim.uncertain || (claim.error === "error" && prior?.awaitingConfirmation)) {
      return awaiting(claim.message, claim.desktopPending);
    }
    return record(claim.error, { message: claim.message });
  }
  const reward = miniMaxDayReward(claim.day);
  if (!claim.submitted) {
    return record("already_checked_in", {
      ...reward,
      miniMaxStatusConfirmed: true,
      message: "Already checked in today.",
    });
  }
  const balanceAfter = await readBalanceAfterClaim(readBalance, balanceBefore, ctx.deps);
  return record("claimed", {
    ...miniMaxRewardFields(reward, claim.submitted, balanceBefore, balanceAfter),
    miniMaxStatusConfirmed: true,
    verified: true,
    message: "Daily check-in claimed.",
  });
}

// The Windows client exposes today's action on hover. Invoke its accessible
// button only for a matching user and day. Pass a UID digest, never credentials.
// Session 0 uses a one-shot interactive launch, with no trigger or password.
// Exit 9 means submitted, 10 already checked, 11–15 no action, otherwise
// unknown. A zero process exit alone never confirms a successful invocation.
const miniMaxPanel = String.raw`
$ErrorActionPreference = 'Stop'
$panel = {
$expected = '__HASH__'
$day = __DAY__
$points = __POINTS__
$profileNames = @(__NAMES__)
$manual = __MANUAL__
$ErrorActionPreference = 'Stop'
function Get-CodeWindow {
  # Tray windows have no Process.MainWindowHandle. Enumerate the application's
  # own top-level Chromium windows and reject multiple signed-in contexts.
  $apps = @(Get-Process 'MiniMax Code' -ErrorAction SilentlyContinue | Where-Object {
    $_.SessionId -eq $session -and $_.MainModule.FileVersionInfo.ProductName -eq 'MiniMax Code'
  })
  if (!$apps.Count) { return }
  $handle = [IntPtr]::Zero
  while ($true) {
    $handle = [CodeWindow]::NextWindow($handle)
    if (!$handle.ToInt64()) { break }
    $owner = 0
    [void][CodeWindow]::GetWindowThreadProcessId($handle,[ref]$owner)
    if ($apps.Id -notcontains $owner) { continue }
    $app = $apps | Where-Object { $_.Id -eq $owner }
    $view = [Windows.Automation.AutomationElement]::FromHandle($handle)
    if ($app.MainWindowHandle -eq $handle -or $view.Current.Name -eq 'MiniMax Code') {
      [PSCustomObject]@{ Process=$app; Handle=$handle }
    }
  }
}
function Start-CodeWindow {
  foreach ($base in 'HKCU:\Software','HKLM:\Software','HKLM:\Software\WOW6432Node') {
    $key = "$base\Microsoft\Windows\CurrentVersion\Uninstall"
    foreach ($app in (Get-ChildItem -LiteralPath $key -ErrorAction SilentlyContinue)) {
      if ($app.GetValue('DisplayName') -notmatch '^MiniMax Code(\s|$)' -or
          $app.GetValue('Publisher') -ne 'MiniMax') { continue }
      $icon = $app.GetValue('DisplayIcon') -replace ',\s*-?\d+$',''
      $dir = $app.GetValue('InstallLocation')
      if (!$dir -and $icon) { $dir = [IO.Path]::GetDirectoryName($icon.Trim('"')) }
      if ($dir -notmatch '^[A-Za-z]:\\') { continue }
      $exe = [IO.Path]::Combine($dir,'MiniMax Code.exe')
      if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { continue }
      $sig = Get-AuthenticodeSignature -LiteralPath $exe
      if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.GetNameInfo('SimpleName',$false) -ne '上海稀宇科技有限公司') { continue }
      if ((Get-Item -LiteralPath $exe).VersionInfo.ProductName -ne 'MiniMax Code') { continue }
      Start-Process -FilePath $exe -ArgumentList "--force-renderer-accessibility" -WindowStyle Hidden
      return $true
    }
  }
  return $false
}

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CodeWindow {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h,IntPtr dc,int flags);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h,int id,IntPtr w,IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr h,ref System.Drawing.Point p);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref Input data);
  [StructLayout(LayoutKind.Sequential)] public struct Input { public uint size,time; }
  public static uint LastInput() {
    Input data=new Input(); data.size=8;
    if(!GetLastInputInfo(ref data)) throw new InvalidOperationException();
    return data.time;
  }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(int flags,bool inherit,int access);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr w);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr w,int cmd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr w,int index);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr w);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr w,int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr w,IntPtr after,int x,int y,int cx,int cy,int flags);
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h,out int id);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr p,IntPtr after,string name,string text);
  [DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr w,uint id,ref Guid iid,[MarshalAs(UnmanagedType.Interface)]out object result);
  public static IntPtr NextWindow(IntPtr after) {
    return FindWindowEx(IntPtr.Zero,after,"Chrome_WidgetWin_1",null);
  }
  public static void EnableAccessibility(IntPtr w) {
    IntPtr view = FindWindowEx(w,IntPtr.Zero,"Chrome_RenderWidgetHostHWND",null);
    if (view == IntPtr.Zero) return;
    Guid iid = new Guid("618736e0-3c3d-11cf-810c-00aa00389b71");
    object obj;
    AccessibleObjectFromWindow(view,0xfffffffc,ref iid,out obj);
  }
}
'@
$inputDesktop = [CodeWindow]::OpenInputDesktop(0,$false,1)
if (!$inputDesktop.ToInt64()) { return 12 }
[void][CodeWindow]::CloseDesktop($inputDesktop)
[void][CodeWindow]::SetProcessDPIAware()
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Drawing,System.Windows.Forms,WindowsBase
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$windows = @(Get-CodeWindow)
if (!$windows.Count) {
  if (!$manual -or !(Start-CodeWindow)) { return 11 }
  for ($i=0; $i -lt 30 -and !$windows.Count; $i++) {
    Start-Sleep -Milliseconds 250
    $windows = @(Get-CodeWindow)
  }
}
if ($windows.Count -ne 1) { return 11 }
$proc = $windows[0].Process
$inputAt = [CodeWindow]::LastInput()
if (!$manual -and (([Environment]::TickCount -band 0xffffffffL)-$inputAt) -lt 30000) { return 17 }
$sig = Get-AuthenticodeSignature -LiteralPath $proc.Path
if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.GetNameInfo('SimpleName',$false) -ne '上海稀宇科技有限公司') { return 18 }
function Test-CodeIdle { return $manual -or [CodeWindow]::LastInput() -eq $inputAt }
$wnd = $windows[0].Handle
$hidden = ![CodeWindow]::IsWindowVisible($wnd)
$previous = [CodeWindow]::GetWindow($wnd,3)
$top = [CodeWindow]::GetWindowLong($wnd,-20) -band 8
$minimized = [CodeWindow]::IsIconic($wnd)
$scope = [Windows.Automation.TreeScope]::Descendants
$all = [Windows.Automation.Condition]::TrueCondition
$invoke = [Windows.Automation.InvokePattern]::Pattern
# A hidden Electron window can still have a complete but frozen menu tree.
# Ask Explorer to reopen this app as the user would. Never click a guessed
# tray coordinate or a generic taskbar button.
function Open-CodeTray {
  $root = [Windows.Automation.AutomationElement]::RootElement
  $bars = @($root.FindAll([Windows.Automation.TreeScope]::Children,$all) | Where-Object {
    $_.Current.ClassName -eq 'Shell_TrayWnd'
  })
  if ($bars.Count -ne 1) { return $false }
  $explorer = Get-Process -Id $bars[0].Current.ProcessId
  if ($explorer.ProcessName -ne 'explorer' -or $explorer.SessionId -ne $session) { return $false }
  $items = $bars[0].FindAll($scope,$all)
  $matchesIcon = {
    $_.Current.Name -ceq 'MiniMax Code' -and !$_.Current.IsOffscreen -and
      $_.Current.ProcessId -eq $explorer.Id -and $_.Current.ControlType -eq [Windows.Automation.ControlType]::Button -and
      $_.Current.ClassName -notmatch 'TaskListButton'
  }
  $icon = @($items | Where-Object $matchesIcon)
  $expanded = $false
  try {
    if (!$icon.Count) {
      $arrow = @($items | Where-Object {
        $_.Current.ClassName -eq 'SystemTray.NormalButton' -and
        $_.Current.Name -match '^(显示隐藏的图标|显示隐藏图标|Show hidden icons)$'
      })
      if ($arrow.Count -ne 1 -or [CodeWindow]::LastInput() -ne $inputAt) { return $false }
      $arrow[0].GetCurrentPattern($invoke).Invoke()
      $expanded = $true
      for ($n=0; $n -lt 8; $n++) {
        Start-Sleep -Milliseconds 150
        $pop = @($root.FindAll([Windows.Automation.TreeScope]::Children,$all) | Where-Object {
          $_.Current.ClassName -in 'NotifyIconOverflowWindow','TopLevelWindowForOverflowXamlIsland' -and
            $_.Current.ProcessId -eq $explorer.Id -and !$_.Current.IsOffscreen
        })
        if ($pop.Count -ne 1) { continue }
        $icon = @($pop[0].FindAll($scope,$all) | Where-Object $matchesIcon)
        if ($icon.Count) { break }
      }
    }
    if ($icon.Count -ne 1 -or [CodeWindow]::LastInput() -ne $inputAt -or
        [CodeWindow]::IsWindowVisible($wnd) -or $proc.HasExited) { return $false }
    $icon[0].GetCurrentPattern($invoke).Invoke()
    Start-Sleep -Milliseconds 400
    return $true
  } finally {
    if ($expanded -and [CodeWindow]::LastInput() -eq $inputAt -and
        $pop.Count -eq 1 -and !$pop[0].Current.IsOffscreen) {
      try { $arrow[0].GetCurrentPattern($invoke).Invoke() } catch {}
    }
  }
}
function Get-CodeMenu {
  $el.FindAll($scope,$all) | Where-Object { $_.Current.ClassName -match '\bmavis-user-dropdown(\s|$)' -and
    $_.Current.ClassName -notmatch 'ant-slide-\w+-leave|ant-dropdown-hidden' }
}
function Test-CodeUser($menu) {
  $uid = @($menu.FindAll($scope,$all) | Where-Object { $_.Current.Name -match '^[0-9]+$' })
  if ($uid.Count -ne 1) { return $false }
  $bytes = [Text.Encoding]::UTF8.GetBytes($uid[0].Current.Name)
  $digest = [Security.Cryptography.SHA256]::Create().ComputeHash($bytes)
  return [Convert]::ToBase64String($digest) -ceq $expected
}
# Some Electron builds expose just the outer window until their first
# interaction. Open only the verified profile chip, never a reward by OCR.
function Open-CodeProfile {
  if (!$profileNames.Count -or !(Test-CodeIdle)) { return $false }
  $beforeInput = [CodeWindow]::LastInput()
  $box = $el.Current.BoundingRectangle
  $width = [int]$box.Width
  $height = [int]$box.Height
  if ($width -lt 700 -or $height -lt 500 -or $width -gt 6000 -or $height -gt 4096) { return $false }
  __OCR__
  if (!$ocr) { return $false }
  $location = $null
  for ($pass = 0; $pass -lt 2; $pass++) {
    $image = [Drawing.Bitmap]::new($width,$height)
    try {
      $g = [Drawing.Graphics]::FromImage($image)
      $dc = $g.GetHdc()
      try { $ok = [CodeWindow]::PrintWindow($wnd,$dc,2) }
      finally { $g.ReleaseHdc($dc); $g.Dispose() }
      if (!$ok) { return $false }
      $crop = $image.Clone([Drawing.Rectangle]::new(0,$height-130,400,130),$image.PixelFormat)
      try {
        $matches = @(Read-WindowLines $crop 2 | Where-Object {
          $bytes = [Text.Encoding]::UTF8.GetBytes($_.text.ToLowerInvariant())
          $hash = [Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash($bytes))
          $_.x -gt 42 -and $_.x -lt 300 -and $_.y -gt 46 -and $_.y -lt 114 -and $profileNames -ccontains $hash
        })
      } finally { $crop.Dispose() }
    } finally { $image.Dispose() }
    if ($matches.Count -ne 1) { return $false }
    $next = [Drawing.Point]::new($box.Left+$matches[0].x,$box.Bottom-130+$matches[0].y)
    if ($location -and $next -ne $location) { return $false }
    $location = $next
  }
  $under = [Windows.Automation.AutomationElement]::FromPoint([Windows.Point]::new($location.X,$location.Y))
  if ($under.Current.ProcessId -ne $proc.Id -or $el.Current.BoundingRectangle -ne $box -or
      ![CodeWindow]::IsWindowVisible($wnd) -or [CodeWindow]::LastInput() -ne $beforeInput -or
      ![CodeWindow]::ScreenToClient($wnd,[ref]$location)) { return $false }
  $at = [IntPtr](($location.Y -shl 16) -bor $location.X)
  foreach ($msg in 512,513,514) {
    if (![CodeWindow]::PostMessage($wnd,$msg,[IntPtr]([int]($msg -eq 513)),$at)) { return $false }
    Start-Sleep -Milliseconds 40
  }
  return $true
}
function Get-CodeCard {
  $card = @($el.FindAll($scope,$all) | Where-Object { $_.Current.ClassName -match '\bsignin-card-container\b' })
  if ($card.Count -ne 1) { return }
  $card[0].FindAll($scope,$all)
}
function Wait-CodeButton {
  # The loading skeleton has the same container as the interactive card.
  # Re-read its descendants after every render, including a disabled button.
  $timer = [Diagnostics.Stopwatch]::StartNew()
  do {
    Start-Sleep -Milliseconds 300
    if (!(Test-CodeIdle)) { return 12 }
    $btn = @()
    try {
      $items = @(Get-CodeCard)
      if ($items | Where-Object { $_.Current.Name -match '^(今日已签到|checked in today)$' }) { return 10 }
      $today = @($items | Where-Object {
        $_.Current.ClassName -match '\bsignin-day\b' -and
        $_.Current.Name -match "^(第\s*$day\s*天[，,]\s*今日可签到|Day\s+$day,\s*available today)([，,]|$)"
      })
      if ($today.Count -ne 1) { continue }
      $btn = @($items | Where-Object {
        $_.Current.ControlType -eq [Windows.Automation.ControlType]::Button -and
        $_.Current.ClassName -match '\bsignin-claim-button\b' -and
        $_.Current.Name -match '^(签到得|check in for)\s*[\d,]+' -and $_.Current.IsEnabled
      })
      if ($btn.Count -eq 1) {
        $amount = $btn[0].Current.Name -replace '[^0-9]', ''
        if (!$points -or $amount -eq [string]$points) { break }
        $btn = @()
      }
    } catch [Windows.Automation.ElementNotAvailableException] { $btn = @() }
  } while ($timer.ElapsedMilliseconds -lt 8000)
  if ($btn.Count -ne 1) { return 15 }
  return $btn[0]
}
$opened = $false
try {
  if (!(Test-CodeIdle)) { return 12 }
  if ($hidden) {
    # ShowWindow alone can leave Electron suspended with a stale accessibility tree.
    # Wake the existing signed instance via its normal single-instance activation.
    if ($proc.HasExited) { return 11 }
    try { $restored = Open-CodeTray } catch { $restored = $false }
    if (!(Test-CodeIdle)) { return 17 }
    if (!$restored -and ![CodeWindow]::IsWindowVisible($wnd) -and !$proc.HasExited) {
      Start-Process -FilePath $proc.Path -WindowStyle Hidden
    }
    for ($n=0; $n -lt 25 -and ![CodeWindow]::IsWindowVisible($wnd); $n++) {
      Start-Sleep -Milliseconds 200
    }
    if (![CodeWindow]::IsWindowVisible($wnd) -or $proc.HasExited) { return 11 }
    Start-Sleep -Milliseconds 400
  }
  if ($minimized) { [void][CodeWindow]::ShowWindowAsync($wnd,4) }
  [void][CodeWindow]::SetWindowPos($wnd,[IntPtr](-1),0,0,0,0,19)
  $profile = @()
  $menu = @()
  $triedProfile = $false
  $timer = [Diagnostics.Stopwatch]::StartNew()
  do {
    Start-Sleep -Milliseconds 250
    if (!(Test-CodeIdle)) { return 17 }
    [CodeWindow]::EnableAccessibility($wnd)
    $el = [Windows.Automation.AutomationElement]::FromHandle($wnd)
    $box = $el.Current.BoundingRectangle
    $items = $el.FindAll($scope,$all)
    $profile = @($items | Where-Object {
      $_.Current.ClassName -match '\bant-dropdown-trigger\b' -and
      $_.Current.BoundingRectangle.Bottom -gt $box.Bottom-100 -and
      $_.Current.BoundingRectangle.Left -lt $box.Left+100 -and
      !$_.Current.BoundingRectangle.IsEmpty
    })
    if ($profile.Count -eq 1) { break }
    if (!$triedProfile -and $items.Count -le 16 -and $timer.ElapsedMilliseconds -ge 1250) {
      $triedProfile = $true
      try { $opened = Open-CodeProfile } catch { $opened = $false }
    }
  } while ($timer.ElapsedMilliseconds -lt 8000)
  if ($profile.Count -ne 1) { if ($triedProfile) { return 19 }; return 13 }
  $menu = @(Get-CodeMenu)
  # If a previously opened menu is stuck on a hidden popup, re-open the
  # verified profile once. Never use a screen coordinate for the reward.
  if ($menu.Count -eq 1 -and !$opened -and (Test-CodeUser $menu[0]) -and
      !(Get-CodeCard) -and (Test-CodeIdle)) {
    $profile[0].GetCurrentPattern($invoke).Invoke()
    for ($i=0; $i -lt 8; $i++) {
      Start-Sleep -Milliseconds 150
      $menu = @(Get-CodeMenu)
      if (!$menu.Count) { break }
    }
    Start-Sleep -Milliseconds 250
  }
  if (!$menu.Count -and !$opened) {
    if (!(Test-CodeIdle)) { return 17 }
    $profile[0].GetCurrentPattern($invoke).Invoke()
    $opened = $true
  }
  $motion = 'ant-(slide|zoom)-\S+-(enter|appear)\b'
  for ($i=0; $i -lt 18; $i++) {
    Start-Sleep -Milliseconds 250
    if (!(Test-CodeIdle)) { return 17 }
    $menu = @(Get-CodeMenu)
    if ($menu.Count -eq 1 -and $menu[0].Current.ClassName -notmatch $motion -and (Test-CodeUser $menu[0])) { break }
  }
  if ($menu.Count -ne 1) { return 13 }
  if ($menu[0].Current.ClassName -match $motion) { return 20 }
  if (!(Test-CodeUser $menu[0])) { return 14 }
  # Wait for the menu animation to settle. Never hover a covered window.
  $point = $null
  for ($i=0; $i -lt 8; $i++) {
    Start-Sleep -Milliseconds 150
    $daily = @($menu[0].FindAll($scope,$all) | Where-Object {
      $_.Current.ControlType -eq [Windows.Automation.ControlType]::MenuItem -and
        $_.Current.Name -match '^(每日签到|daily check[ -]?in)$'
    })
    if ($daily.Count -ne 1) { continue }
    $rect = $daily[0].Current.BoundingRectangle
    if ($rect.IsEmpty -or $rect.Width -le 0 -or $rect.Height -le 0) { continue }
    $next = [Drawing.Point]::new($rect.X+$rect.Width/2,$rect.Y+$rect.Height/2)
    if ($next -ne $point) { $point = $next; continue }
    $under = [Windows.Automation.AutomationElement]::FromPoint([Windows.Point]::new($point.X,$point.Y))
    if ($under.Current.ProcessId -eq $proc.Id) { break }
  }
  if ($daily.Count -ne 1) { return 13 }
  if ($i -eq 8 -or !(Test-CodeIdle)) { return 12 }
  $cursor = [Windows.Forms.Cursor]::Position
  [Windows.Forms.Cursor]::Position = $point
  $button = Wait-CodeButton
  if ($button -is [int]) { return $button }
  $menu = @(Get-CodeMenu)
  if ($menu.Count -ne 1 -or !(Test-CodeUser $menu[0])) { return 14 }
  if (!(Test-CodeIdle) -or [Windows.Forms.Cursor]::Position -ne $point) { return 17 }
  if (!$button.Current.IsEnabled -or $button.Current.ProcessId -ne $proc.Id) { return 15 }
  $button.GetCurrentPattern($invoke).Invoke()
  Start-Sleep -Milliseconds 1500
  return 9
} finally {
  if ($cursor -and [Windows.Forms.Cursor]::Position -eq $point) { [Windows.Forms.Cursor]::Position = $cursor }
  if ($opened -and (Test-CodeIdle)) {
    try { if (@(Get-CodeMenu).Count -eq 1) { $profile[0].GetCurrentPattern($invoke).Invoke() } } catch {}
  }
  if (!$top) { [void][CodeWindow]::SetWindowPos($wnd,[IntPtr](-2),0,0,0,0,19) }
  [void][CodeWindow]::SetWindowPos($wnd,$previous,0,0,0,0,19)
  if ([CodeWindow]::LastInput() -eq $inputAt) {
    if ($hidden) { [void][CodeWindow]::ShowWindowAsync($wnd,0) }
    elseif ($minimized) { [void][CodeWindow]::ShowWindowAsync($wnd,7) }
  }
}
}
__SESSION__
`;

const miniMaxDesktopReasons = {
  11: "请启动 MiniMax Code 桌面版并保留一个主窗口。",
  12: "请解锁此 Windows 用户的桌面后重试。",
  13: "请登录 MiniMax Code 桌面版并展开侧边栏。",
  14: "MiniMax Code 桌面账号与当前 CLI 登录不匹配，请核对账号。",
  15: "MiniMax Code 未显示与今日奖励匹配的签到按钮，请检查每日签到面板。",
  17: "Windows 桌面正在使用中，请停止操作鼠标键盘后重试。",
  18: "未能验证 MiniMax Code 的应用签名，请检查桌面安装。",
  19: "无法读取 MiniMax Code 的账号菜单，请打开主窗口并展开侧边栏后重试。",
  20: "MiniMax Code 菜单尚未展开，请从系统托盘打开主窗口后重试。",
};

function canUseMiniMaxDesktop(ctx, key, userId, day) {
  const deps = ctx.deps;
  const prior = ctx.completedByDedupKey?.get(key);
  // Only the existing, rate-limited retry may use a running desktop unattended.
  const retry = ctx.scheduled && prior?.dayKey === ctx.dayKey && prior?.awaitingConfirmation;
  if (
    (!ctx.manualClaim && !retry) ||
    (deps?.platform ?? process.platform) !== "win32" ||
    key !== "minimax:cn:" + userId ||
    !/^[0-9]+$/.test(userId) ||
    !Number.isInteger(day) ||
    day < 1 ||
    day > 7 ||
    (deps?.httpRequest && !deps.desktopExec)
  )
    return false;
  return true;
}

async function miniMaxDesktopScript(ctx, key, { userId, profileNames = [] }, today) {
  const day = asNumber(today.day_no);
  if (!canUseMiniMaxDesktop(ctx, key, userId, day)) return null;
  const { windowsCheckinSession, windowsOcr } = await import("./windows-checkin.mjs");
  const digest = createHash("sha256").update(userId).digest("base64");
  const names = profileNames.map((name) =>
    createHash("sha256").update(name.replace(/\s/g, "").toLowerCase()).digest("base64"),
  );
  return miniMaxPanel
    .replace("__SESSION__", () => windowsCheckinSession("MiniMax"))
    .replace("__OCR__", () => windowsOcr)
    .replace("__NAMES__", () => names.map((name) => "'" + name + "'").join(","))
    .replace("__POINTS__", String(asNonNegativeInt(today.points) ?? 0))
    .replace("__HASH__", digest)
    .replace("__DAY__", String(day))
    .replace("__MANUAL__", ctx.manualClaim ? "$true" : "$false");
}

async function tryMiniMaxDesktop(ctx, key, accountInfo, today) {
  const script = await miniMaxDesktopScript(ctx, key, accountInfo, today);
  if (!script) return null;
  const deps = ctx.deps;
  const run = deps?.desktopExec ?? execFileAsync;
  try {
    const { stdout } = await run(
      desktopPowerShell(deps?.env ?? process.env),
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      { windowsHide: true, timeout: 38_000 },
    );
    const code = Number(stdout.trim());
    if (code === 9) return { submitted: today, message: "MiniMax Code 桌面已提交签到" };
    if (code === 10) return { message: "MiniMax Code 桌面显示今日已签到" };
    // These exits happen before invoking the button. Only in this case is
    // it safe to fall back to the OAuth request on CLI-only hosts.
    if (miniMaxDesktopReasons[code]) return { fallback: miniMaxDesktopReasons[code] };
  } catch {
    // Never expose the command line. A timeout may happen after Invoke().
  }
  return { message: "未能确认 MiniMax Code 桌面操作，请查看每日签到面板" };
}

async function submitMiniMaxClaim(signIn, ctx, key, accountInfo, today, desktopOnly) {
  const desktop = await tryMiniMaxDesktop(ctx, key, accountInfo, today);
  if (desktop && !desktop.fallback) {
    return verifyMiniMaxClaim(signIn, ctx.deps, today, desktop);
  }
  if (desktopOnly) {
    return {
      desktopUnavailable: true,
      message: desktop?.fallback ?? "MiniMax Code 仍可领取，请打开同账号的桌面版后重试。",
    };
  }
  const claim = await miniMaxRequest(signIn, "claim");
  if (claim.error && !claim.uncertain) return claim;
  const result = asNumber(claim.data?.claim_result);
  if (result !== undefined && result !== 1 && result !== 2) {
    return { error: "error", message: claim.message };
  }
  return verifyMiniMaxClaim(signIn, ctx.deps, today, {
    submitted: result === 1 ? claim.data : undefined,
    allowDesktop:
      result === 1 &&
      /^minimax:cn:[0-9]+$/.test(key) &&
      (ctx.deps?.platform ?? process.platform) === "win32" &&
      Number.isInteger(asNumber(today.day_no)),
    message: [desktop?.fallback, claim.message].filter(Boolean).join(" · "),
  });
}

// A POST may include a claim ID, points and a fully checked panel even
// when nothing was credited. Only an independent read can verify the day.
async function verifyMiniMaxClaim(signIn, deps, today, claim) {
  const confirmed = await confirmMiniMaxDay(signIn, deps);
  const expected = asNumber(today.day_no);
  const sameDay = expected === undefined || expected === asNumber(confirmed.day?.day_no);
  if (confirmed.status === 3 && sameDay) {
    return { day: confirmed.day, submitted: claim.submitted };
  }
  let status = "Missing daily status.";
  if (confirmed.status !== undefined) status = "Today's status " + confirmed.status;
  if (!sameDay && confirmed.day) status = "Unexpected check-in day.";
  return {
    error: "error",
    uncertain: true,
    desktopPending: claim.allowDesktop && sameDay && confirmed.status === 2,
    message: claim.message + " · " + (confirmed.message ?? status),
  };
}

function miniMaxRewardFields(reward, submitted, balanceBefore, balanceAfter) {
  const claimed = miniMaxDayReward(submitted);
  const amount =
    reward.rewardAmount ??
    claimed.rewardAmount ??
    (balanceAfter > balanceBefore ? roundBalance(balanceAfter - balanceBefore, 2) : undefined);
  return {
    balanceAfter,
    balanceUnit: "credits",
    rewardAmount: amount,
    rewardUnit: amount !== undefined ? "credits" : undefined,
    streakDays: reward.streakDays ?? claimed.streakDays,
  };
}

async function executeMiniMax(ctx, env) {
  const { creds, hasApiKeyOnly } = await resolveMiniMaxCredentials(ctx, env);
  if (!creds) {
    return makeRecord(ctx, "minimax", hasApiKeyOnly ? "unsupported" : "auth_expired", {
      message: hasApiKeyOnly
        ? "MiniMax daily check-in requires an OAuth login (API key accounts are unsupported)."
        : "No MiniMax OAuth credentials found.",
    });
  }

  const initialDedupKey = `minimax:${creds.region}:${sha256Short(creds.refreshToken || creds.accessToken)}`;
  let dedupKey = initialDedupKey;
  const nowMs = ctx.deps?.now ? ctx.deps.now().getTime() : Date.now();
  if (creds.expiresAtMs !== undefined && creds.expiresAtMs <= nowMs) {
    return makeRecord(ctx, "minimax", "auth_expired", {
      dedupKey,
      message: "MiniMax OAuth token has expired. Please sign in again.",
    });
  }

  const reused = reuseDedupRecord(ctx, "minimax", dedupKey);
  if (reused) return reused;

  const httpRequest = ctx.deps?.httpRequest ?? checkinHttpRequest;
  const route = resolveRoute(ctx.account, env);
  const headers = { Authorization: `Bearer ${creds.accessToken}` };

  try {
    const accountInfo = await fetchMiniMaxAccountInfo(ctx, creds, route);
    if (accountInfo.userId) {
      dedupKey = `minimax:${creds.region}:${accountInfo.userId}`;
      const shared = reuseDedupRecord(ctx, "minimax", dedupKey);
      if (shared) return shared;
    }
    const signIn = (action) => {
      const requestTime = ctx.deps?.now?.().getTime() ?? Date.now();
      const url = buildMiniMaxAgentUrl(
        creds.region,
        `/minimax-cloud/api/v1/signin/${action}`,
        requestTime,
        ctx.deps?.platform ?? process.platform,
        accountInfo.userId,
      );
      url.searchParams.set("device_platform", "web");
      url.searchParams.set("is_desktop", "1");
      url.searchParams.set("desktop_version", launcherConfig.packages["minimax-code"].version);
      const claim = action === "claim";
      return httpRequest({
        url: url.href,
        method: claim ? "POST" : "GET",
        headers: {
          ...headers,
          Accept: "application/json",
          ...miniMaxSignedHeaders(url, requestTime, "{}", claim),
        },
        ...(claim ? { body: {} } : {}),
        route,
      });
    };
    return await runMiniMaxSignIn(
      ctx,
      dedupKey,
      accountInfo,
      signIn,
      async () => (await fetchMiniMaxAccountInfo(ctx, creds, route)).balance,
    );
  } catch (err) {
    return makeRecord(ctx, "minimax", "error", {
      dedupKey,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

// ---------- Qoder / Qoder CN ----------

function tryParseJsonObject(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function tryDecryptAes128Cbc(ciphertext, key) {
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) return null;
  try {
    const decipher = createDecipheriv("aes-128-cbc", key, key);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return tryParseJsonObject(decrypted.trim());
  } catch {
    return null;
  }
}

function decryptQoderAuthUser(encryptedRaw, machineId) {
  const trimmed = String(encryptedRaw || "").trim();
  if (!trimmed) return null;
  const plain = tryParseJsonObject(trimmed);
  if (plain) return plain;
  const trimmedMachineId = String(machineId || "").trim();
  if (trimmedMachineId.length < 16) return null;
  const key = Buffer.from(trimmedMachineId.slice(0, 16), "utf8");
  if (key.length !== 16) return null;
  if (/^[0-9a-f]+$/i.test(trimmed) && trimmed.length % 2 === 0) {
    const fromHex = tryDecryptAes128Cbc(Buffer.from(trimmed, "hex"), key);
    if (fromHex) return fromHex;
  }
  try {
    const fromBase64 = tryDecryptAes128Cbc(Buffer.from(trimmed, "base64"), key);
    if (fromBase64) return fromBase64;
  } catch {
    // Ignore decode failure
  }
  return null;
}

async function resolveQoderCredentials(ctx, env, isCn) {
  const homeDir = ctx.deps?.homedir ? ctx.deps.homedir() : os.homedir();
  const dirEnv = isCn ? "QODERCN_CONFIG_DIR" : "QODER_CONFIG_DIR";
  const tokenEnv = isCn ? "QODERCN_PERSONAL_ACCESS_TOKEN" : "QODER_PERSONAL_ACCESS_TOKEN";
  const defaultDirName = isCn ? ".qoder-cn" : ".qoder";
  const rawDir = env[dirEnv] || ctx.account.isolatedDir || path.join(homeDir, defaultDirName);
  const configDir = path.resolve(expandHomeWithBase(rawDir, homeDir));
  const authDir = path.join(configDir, ".auth");

  let machineId;
  let userRaw;
  try {
    machineId = asString(await readFile(path.join(authDir, "machine_id"), "utf8"));
  } catch {}
  try {
    userRaw = asString(await readFile(path.join(authDir, "user"), "utf8"));
  } catch {}

  if (userRaw) {
    const decrypted = decryptQoderAuthUser(userRaw, machineId ?? "");
    if (decrypted) {
      const token = asString(decrypted.accessToken) || asString(decrypted.access_token) || asString(decrypted.token);
      if (token) {
        return {
          token,
          uid:
            asString(decrypted.uid) ||
            asString(decrypted.userId) ||
            asString(decrypted.user_id) ||
            asString(decrypted.id),
          expiresAtMs: parseTimestampMs(
            decrypted.expiresAt ??
              decrypted.expires_at ??
              decrypted.expireAt ??
              decrypted.expire_at ??
              decrypted.expire_time,
          ),
          machineId: machineId || asString(decrypted.machineId) || asString(decrypted.machine_id),
          machineToken: asString(decrypted.machineToken) || asString(decrypted.machine_token),
          machineType: asString(decrypted.machineType) || asString(decrypted.machine_type),
          machineCode: asString(decrypted.machineCode) || asString(decrypted.machine_code),
        };
      }
    }
  }

  const pat = asString(env[tokenEnv]);
  if (pat) return { token: pat, machineId };
  return null;
}

function extractQoderCampaigns(body) {
  if (Array.isArray(body)) return body.map(asRow);
  const root = asRow(body);
  if (Array.isArray(root.data)) return root.data.map(asRow);
  const dataObj = asRow(root.data);
  if (Array.isArray(dataObj.campaigns)) return dataObj.campaigns.map(asRow);
  if (Array.isArray(dataObj.list)) return dataObj.list.map(asRow);
  if (Array.isArray(root.campaigns)) return root.campaigns.map(asRow);
  if (Array.isArray(root.list)) return root.list.map(asRow);
  return [];
}

const QODER_CLAIMABLE_STATUSES = new Set(["claimable", "available", "active", "unclaimed", "pending"]);

function isQoderBenefitCampaign(c, nowSec) {
  const actionType = (asString(c.actionType) || asString(c.action_type) || "").toUpperCase();
  if (
    actionType &&
    actionType !== "CLAIM_BENEFIT" &&
    actionType !== "CHECK_IN" &&
    actionType !== "CHECKIN"
  ) {
    return false;
  }
  const benefit = asRow(c.benefit);
  const benefitKind = asString(benefit.kind)?.toUpperCase();
  if (benefitKind && benefitKind !== "CREDITS") {
    return false;
  }
  const startAt = asNumber(c.startAt ?? c.start_at);
  if (startAt !== undefined && startAt > 0) {
    const startSec = startAt >= 1e12 ? Math.floor(startAt / 1000) : startAt;
    if (nowSec < startSec) return false;
  }
  const endAt = asNumber(c.endAt ?? c.end_at);
  if (endAt !== undefined && endAt > 0) {
    const endSec = endAt >= 1e12 ? Math.floor(endAt / 1000) : endAt;
    if (nowSec >= endSec) return false;
  }
  return true;
}

function isQoderCampaignAlreadyClaimed(c, dayKey, timezone) {
  const flagClaimed =
    c.claimed === true ||
    c.isClaimed === true ||
    c.todayClaimed === true ||
    c.checkedIn === true ||
    c.today_claimed === true ||
    c.checked_in === true;
  const status = (asString(c.status) || asString(c.claimStatus) || asString(c.claim_status) || "").toLowerCase();
  const statusClaimed = status === "claimed" || status === "completed" || status === "already_claimed";
  if (!flagClaimed && !statusClaimed) return false;

  const claimedAtMs = parseTimestampMs(c.claimedAt ?? c.claimed_at ?? c.lastClaimedAt ?? c.last_claimed_at);
  if (claimedAtMs !== undefined) {
    return formatDayKey(new Date(claimedAtMs), timezone) === dayKey;
  }
  return true;
}

function isQoderCampaignClaimable(c, dayKey, timezone) {
  const id = asString(c.id) || asString(c.campaignId) || asString(c.campaign_id);
  if (!id || isQoderCampaignAlreadyClaimed(c, dayKey, timezone)) return false;
  if (
    c.claimable === false ||
    c.canClaim === false ||
    c.can_claim === false ||
    c.active === false ||
    c.eligible === false ||
    c.achievementCompleted === false ||
    c.achievement_completed === false ||
    Boolean(asString(c.unavailableReason) || asString(c.unavailable_reason))
  ) {
    return false;
  }
  const status = (asString(c.status) || asString(c.claimStatus) || asString(c.claim_status) || "").toLowerCase();
  if (status && !QODER_CLAIMABLE_STATUSES.has(status)) return false;
  return true;
}

function extractQoderBenefitCredits(benefitRaw) {
  const benefit = asRow(benefitRaw);
  const kind = asString(benefit.kind)?.toUpperCase();
  if (kind && kind !== "CREDITS") return undefined;
  return asNumber(benefit.amount ?? benefit.credits ?? benefit.credit);
}

function extractQoderReward(obj) {
  const data = asRow(obj.data);
  return (
    extractQoderBenefitCredits(data.benefit) ??
    extractQoderBenefitCredits(obj.benefit) ??
    asNumber(
      data.credits ??
        data.credit ??
        data.reward ??
        data.points ??
        data.amount ??
        obj.credits ??
        obj.credit ??
        obj.reward ??
        obj.points ??
        obj.amount,
    )
  );
}

async function fetchQoderUsageInfo(ctx, origin, headers, route) {
  const httpRequest = ctx.deps?.httpRequest ?? checkinHttpRequest;
  try {
    const res = await httpRequest({
      url: `${origin}/api/v1/me/usage`,
      method: "GET",
      headers,
      route,
    });
    if (res.status < 200 || res.status >= 300) return {};
    const root = asRow(res.body);
    const data = asRow(root.data);
    const usage = Object.keys(data).length > 0 ? data : root;
    const userId = asString(usage.user_id) || asString(usage.userId) || asString(usage.uid);
    let total = 0;
    let found = false;
    for (const [snake, camel] of [
      ["user_quota", "userQuota"],
      ["add_on_quota", "addOnQuota"],
      ["org_resource_package", "orgResourcePackage"],
    ]) {
      const rem = asNumber(asRow(usage[snake] ?? usage[camel]).remaining);
      if (rem !== undefined && rem >= 0) {
        total += rem;
        found = true;
      }
    }
    return {
      ...(found ? { balance: roundBalance(total, 2) } : {}),
      ...(userId ? { userId } : {}),
    };
  } catch {
    return {};
  }
}

async function executeQoder(ctx, env) {
  const idLower = String(ctx.account.id || "").toLowerCase();
  const isCn =
    ctx.account.domesticPreset === "qoder-cn" || idLower.startsWith("qoder-cn") || idLower === "qodercn";
  const kind = isCn ? "qoder-cn" : "qoder";
  const creds = await resolveQoderCredentials(ctx, env, isCn);
  if (!creds) {
    return makeRecord(ctx, kind, "unsupported", {
      message: `No ${isCn ? "Qoder CN" : "Qoder"} credentials found.`,
    });
  }

  const initialDedupKey = `${kind}:${creds.uid || sha256Short(creds.token)}`;
  let dedupKey = initialDedupKey;
  const nowMs = ctx.deps?.now ? ctx.deps.now().getTime() : Date.now();
  if (creds.expiresAtMs !== undefined && creds.expiresAtMs <= nowMs) {
    return makeRecord(ctx, kind, "auth_expired", {
      dedupKey,
      message: `${isCn ? "Qoder CN" : "Qoder"} session expired. Please sign in again.`,
    });
  }

  const reused = reuseDedupRecord(ctx, kind, dedupKey);
  if (reused) return reused;

  const origin = isCn ? vendorEndpoints.qoder.apiCn : vendorEndpoints.qoder.api;
  const platform = ctx.deps?.platform ?? process.platform;
  const headers = {
    Authorization: `Bearer ${creds.token}`,
    "User-Agent": "Qoder",
    "Cosy-ClientType": "10",
    "Cosy-MachineOS": platform,
  };
  if (creds.machineId) headers["Cosy-MachineId"] = creds.machineId;
  if (creds.machineToken) headers["Cosy-MachineToken"] = creds.machineToken;
  if (creds.machineType) headers["Cosy-MachineType"] = creds.machineType;
  if (creds.machineCode) headers["Cosy-MachineCode"] = creds.machineCode;

  const httpRequest = ctx.deps?.httpRequest ?? checkinHttpRequest;
  const route = resolveRoute(ctx.account, env);
  const inspectOnly = ctx.mode === "inspect";

  try {
    const usageInfo = await fetchQoderUsageInfo(ctx, origin, headers, route);
    if (!creds.uid && usageInfo.userId) {
      const shared = reuseDedupRecord(ctx, kind, `${kind}:${usageInfo.userId}`);
      if (shared) return shared;
    }
    const listRes = await httpRequest({
      url: `${origin}/sash/api/v1/me/campaigns`,
      method: "GET",
      headers,
      route,
    });
    const listRoot = asRow(listRes.body);
    const resolvedUid =
      creds.uid || asString(listRoot.uid) || asString(asRow(listRoot.data).uid) || usageInfo.userId;
    if (resolvedUid) {
      dedupKey = `${kind}:${resolvedUid}`;
    }
    const balanceBefore = usageInfo.balance;
    const balanceSameFields =
      balanceBefore !== undefined ? { balanceBefore, balanceAfter: balanceBefore, balanceUnit: "credits" } : {};

    if (listRes.isChallenge) {
      return makeRecord(ctx, kind, "blocked", {
        dedupKey,
        ...balanceSameFields,
        message: "Qoder check-in blocked by anti-bot challenge.",
      });
    }
    if (listRes.status === 401 || listRes.status === 403) {
      return makeRecord(ctx, kind, "auth_expired", {
        dedupKey,
        message: `${isCn ? "Qoder CN" : "Qoder"} session expired. Please sign in again.`,
      });
    }
    if (listRes.status < 200 || listRes.status >= 300 || listRes.body === null || typeof listRes.body !== "object") {
      const msg = asString(listRoot.message) || asString(listRoot.msg) || asString(listRes.rawText);
      return makeRecord(ctx, kind, "error", {
        dedupKey,
        ...balanceSameFields,
        message: sanitizeMessage(msg) ?? `Failed to query campaigns (HTTP ${listRes.status}).`,
      });
    }

    if (listRoot.showCampaign === false) {
      return makeRecord(ctx, kind, "no_campaign", {
        dedupKey,
        ...balanceSameFields,
        message: "No active Qoder check-in campaigns.",
      });
    }

    const nowSec = Math.floor(nowMs / 1000);
    const campaigns = extractQoderCampaigns(listRes.body);
    const benefitCampaigns = campaigns.filter((c) => isQoderBenefitCampaign(c, nowSec));
    if (benefitCampaigns.length === 0) {
      return makeRecord(ctx, kind, "no_campaign", {
        dedupKey,
        ...balanceSameFields,
        message: "No active Qoder check-in campaigns.",
      });
    }

    const claimable = benefitCampaigns.filter((c) => isQoderCampaignClaimable(c, ctx.dayKey, ctx.timezone));
    const alreadyClaimed = benefitCampaigns.filter((c) =>
      isQoderCampaignAlreadyClaimed(c, ctx.dayKey, ctx.timezone),
    );
    if (claimable.length === 0) {
      if (alreadyClaimed.length > 0) {
        let totalReward;
        let streakDays;
        for (const c of alreadyClaimed) {
          const r = extractQoderReward(c);
          if (r !== undefined) totalReward = (totalReward ?? 0) + r;
          const s = asNonNegativeInt(c.streakDays ?? c.streak_days);
          if (s !== undefined) streakDays = s;
        }
        return makeRecord(ctx, kind, "already_checked_in", {
          dedupKey,
          ...balanceSameFields,
          ...(totalReward !== undefined ? { rewardAmount: totalReward, rewardUnit: "credits" } : {}),
          ...(streakDays !== undefined ? { streakDays } : {}),
          message: "Already checked in today.",
        });
      }
      return makeRecord(ctx, kind, "no_campaign", {
        dedupKey,
        ...balanceSameFields,
        message: "No claimable Qoder check-in campaigns today.",
      });
    }

    if (inspectOnly) {
      let pendingReward;
      for (const c of claimable) {
        const r = extractQoderReward(c);
        if (r !== undefined) pendingReward = (pendingReward ?? 0) + r;
      }
      return makeRecord(ctx, kind, "pending", {
        dedupKey,
        ...balanceSameFields,
        ...(pendingReward !== undefined ? { rewardAmount: pendingReward, rewardUnit: "credits" } : {}),
        message: "Claimable campaign available today.",
      });
    }

    if (dedupKey !== initialDedupKey) {
      const reusedCanonical = reuseDedupRecord(ctx, kind, dedupKey);
      if (reusedCanonical) return reusedCanonical;
    }

    let claimedCount = 0;
    let alreadyCount = 0;
    let totalReward;
    let streakDays;
    let lastError;

    for (const campaign of claimable) {
      const id = asString(campaign.id) || asString(campaign.campaignId) || asString(campaign.campaign_id);
      const claimRes = await httpRequest({
        url: `${origin}/sash/api/v1/me/campaigns/${encodeURIComponent(id)}/claim`,
        method: "POST",
        headers,
        body: {},
        route,
      });
      if (claimRes.isChallenge) {
        return makeRecord(ctx, kind, "blocked", {
          dedupKey,
          ...balanceSameFields,
          message: "Qoder check-in blocked by anti-bot challenge.",
        });
      }
      if (claimRes.status === 401 || claimRes.status === 403) {
        return makeRecord(ctx, kind, "auth_expired", {
          dedupKey,
          message: `${isCn ? "Qoder CN" : "Qoder"} session expired. Please sign in again.`,
        });
      }

      const hasJsonObject =
        claimRes.body !== null && typeof claimRes.body === "object" && !Array.isArray(claimRes.body);
      const body = asRow(claimRes.body);
      const data = asRow(body.data);
      const code = asNumber(body.code);
      const msg =
        asString(body.message) || asString(body.msg) || asString(data.message) || asString(claimRes.rawText);
      const claimStatusStr = (
        asString(data.status) ||
        asString(data.claimStatus) ||
        asString(data.claim_status) ||
        asString(body.status) ||
        asString(body.claimStatus) ||
        asString(body.claim_status) ||
        ""
      ).toLowerCase();

      if (
        claimStatusStr === "already_claimed" ||
        claimStatusStr === "already_checked_in" ||
        (msg && QODER_ALREADY_PATTERN.test(msg))
      ) {
        alreadyCount++;
        continue;
      }

      const hasErrorField = Boolean(
        asString(body.errorCode) ||
          asString(body.error_code) ||
          asString(data.errorCode) ||
          asString(data.error_code) ||
          asString(body.error),
      );
      const statusOk =
        !claimStatusStr ||
        claimStatusStr === "claimed" ||
        claimStatusStr === "completed" ||
        claimStatusStr === "success" ||
        claimStatusStr === "ok";
      const ok =
        claimRes.status >= 200 &&
        claimRes.status < 300 &&
        hasJsonObject &&
        body.success !== false &&
        data.success !== false &&
        !hasErrorField &&
        (code === undefined || code === 0 || code === 200) &&
        statusOk;
      if (ok) {
        claimedCount++;
        const reward = extractQoderReward(body) ?? extractQoderReward(campaign);
        if (reward !== undefined) totalReward = (totalReward ?? 0) + reward;
        const streak = asNonNegativeInt(
          data.streakDays ?? data.streak_days ?? body.streakDays ?? body.streak_days,
        );
        if (streak !== undefined) streakDays = streak;
      } else {
        lastError =
          sanitizeMessage(msg) ??
          (claimStatusStr
            ? `Campaign claim returned status ${claimStatusStr}.`
            : `Campaign claim failed (HTTP ${claimRes.status}).`);
      }
    }

    if (claimedCount > 0) {
      const balanceAfter = await readBalanceAfterClaim(
        async () => (await fetchQoderUsageInfo(ctx, origin, headers, route)).balance,
        balanceBefore,
        ctx.deps,
      );
      const rewardAmount =
        totalReward ??
        (balanceBefore !== undefined && balanceAfter !== undefined && balanceAfter > balanceBefore
          ? roundBalance(balanceAfter - balanceBefore, 2)
          : undefined);
      return makeRecord(ctx, kind, "claimed", {
        dedupKey,
        ...(balanceBefore !== undefined ? { balanceBefore } : {}),
        ...(balanceAfter !== undefined ? { balanceAfter } : {}),
        ...(balanceBefore !== undefined || balanceAfter !== undefined ? { balanceUnit: "credits" } : {}),
        ...(rewardAmount !== undefined ? { rewardAmount, rewardUnit: "credits" } : {}),
        ...(streakDays !== undefined ? { streakDays } : {}),
        message: "Daily campaign check-in claimed.",
      });
    }
    if (!lastError && (alreadyCount > 0 || alreadyClaimed.length > 0)) {
      let alreadyReward;
      for (const c of alreadyClaimed) {
        const r = extractQoderReward(c);
        if (r !== undefined) alreadyReward = (alreadyReward ?? 0) + r;
      }
      return makeRecord(ctx, kind, "already_checked_in", {
        dedupKey,
        ...balanceSameFields,
        ...(alreadyReward !== undefined ? { rewardAmount: alreadyReward, rewardUnit: "credits" } : {}),
        message: "Already checked in today.",
      });
    }
    return makeRecord(ctx, kind, "error", {
      dedupKey,
      ...balanceSameFields,
      message: lastError ?? "Failed to claim Qoder campaign.",
    });
  } catch (err) {
    return makeRecord(ctx, kind, "error", {
      dedupKey,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

// ---------- TRAE CN ----------

function decryptTraeAuthBlob(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  const plain = tryParseJsonObject(trimmed);
  if (plain) return plain;
  let bytes;
  try {
    bytes = Buffer.from(trimmed, "base64");
  } catch {
    return null;
  }
  if (bytes.length < TRAE_HEADER_LEN + TRAE_KEY_LEN + 16) return null;

  let secret = null;
  if (
    bytes[0] === 116 &&
    bytes[1] === 99 &&
    bytes[2] === 5 &&
    bytes[3] === 16 &&
    bytes[4] === 0 &&
    bytes[5] === 0
  ) {
    secret = TRAE_AES_PUBLIC_SECRET;
  } else if (
    bytes[0] === 18 &&
    bytes[1] === 57 &&
    bytes[2] === 32 &&
    bytes[3] === 32 &&
    bytes[4] === 2 &&
    bytes[5] === 3
  ) {
    secret = TRAE_AES_PRIVATE_SECRET;
  }
  if (!secret) return null;

  const keyMaterial = bytes.subarray(TRAE_HEADER_LEN, TRAE_HEADER_LEN + TRAE_KEY_LEN);
  const ciphertext = bytes.subarray(TRAE_HEADER_LEN + TRAE_KEY_LEN);
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) return null;

  try {
    const h1 = createHash("sha512").update(keyMaterial).digest();
    const h2 = createHash("sha512").update(Buffer.concat([h1, secret])).digest();
    const decipher = createDecipheriv("aes-128-cbc", h2.subarray(0, 16), h2.subarray(16, 32));
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (decrypted.length <= TRAE_SHA512_LEN) return null;
    const expectedDigest = decrypted.subarray(0, TRAE_SHA512_LEN);
    const payload = decrypted.subarray(TRAE_SHA512_LEN);
    const actualDigest = createHash("sha512").update(payload).digest();
    if (!timingSafeEqual(expectedDigest, actualDigest)) return null;
    return tryParseJsonObject(payload.toString("utf8"));
  } catch {
    return null;
  }
}

function isEnterpriseTraeHost(rawHost) {
  const trimmed = asString(rawHost);
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
    const host = parsed.hostname.toLowerCase();
    return host !== "trae.cn" && !host.endsWith(".trae.cn");
  } catch {
    return true;
  }
}

function resolveTraeStoragePath(env, homeDir, platform, procEnv) {
  const override = asString(env.TRAE_CN_STORAGE_PATH) || asString(procEnv.TRAE_CN_STORAGE_PATH);
  if (override) return path.resolve(expandHomeWithBase(override, homeDir));
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Trae CN", "User", "globalStorage", "storage.json");
  }
  if (platform === "win32") {
    const appData = procEnv.APPDATA || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "Trae CN", "User", "globalStorage", "storage.json");
  }
  return path.join(homeDir, ".config", "Trae CN", "User", "globalStorage", "storage.json");
}

async function readTraeDeviceIdFromLogs(storagePath) {
  const appDataRoot = path.resolve(path.dirname(storagePath), "..", "..");
  const logsDir = path.join(appDataRoot, "logs");
  try {
    const entries = await readdir(logsDir);
    for (const dirName of entries.sort().reverse().slice(0, 3)) {
      for (const file of ["main.log", "sharedprocess.log"]) {
        try {
          const text = await readFile(path.join(logsDir, dirName, file), "utf8");
          const match = text.match(/(?:guaranteedDeviceId|device_id|deviceId)["'=:\s]+([a-zA-Z0-9_-]{8,64})/);
          if (match?.[1] && match[1] !== "0") return match[1];
        } catch {}
      }
    }
  } catch {}
  return undefined;
}

async function resolveTraeDesktopSession(storagePath, nowMs) {
  const storage = await readJsonFile(storagePath);
  if (!storage) return null;

  const candidates = [];
  if ("iCubeAuthInfo://icube.cloudide" in storage) candidates.push(storage["iCubeAuthInfo://icube.cloudide"]);
  for (const [key, value] of Object.entries(storage)) {
    if (
      key.startsWith("iCubeAuthInfo://") &&
      key !== "iCubeAuthInfo://icube.cloudide" &&
      key !== "iCubeAuthInfo://usertag"
    ) {
      candidates.push(value);
    }
  }
  if ("iCubeAuthInfo" in storage) candidates.push(storage.iCubeAuthInfo);
  if ("token" in storage || "accessToken" in storage) candidates.push(storage);

  let selected;
  for (const candidate of candidates) {
    const decoded =
      typeof candidate === "string"
        ? decryptTraeAuthBlob(candidate)
        : candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)
          ? candidate
          : null;
    if (!decoded) continue;
    const authObj = decoded;
    const token = asString(authObj.token) || asString(authObj.accessToken) || asString(authObj.jwt);
    if (!token) continue;
    const account = asRow(authObj.account);
    const userId = [
      authObj.userId,
      authObj.user_id,
      authObj.uid,
      account.userId,
      account.user_id,
    ]
      .map((value) =>
        typeof value === "number" && Number.isSafeInteger(value) && value > 0
          ? String(value)
          : asString(value),
      )
      .find((value) => value && value !== "0");
    const expiredAtMs = parseTimestampMs(
      authObj.expiredAt ?? authObj.expiresAt ?? authObj.expired_at ?? authObj.expires_at,
    );
    // Never switch to a different cached account when the primary login expires.
    if (selected && (!userId || userId !== selected.userId)) continue;
    selected = {
      token,
      userId,
      expiredAtMs,
      deviceId: asString(authObj.deviceId) || asString(authObj.device_id),
    };
    if (expiredAtMs === undefined || expiredAtMs > nowMs) break;
  }
  if (!selected) return null;
  const { token, expiredAtMs } = selected;
  const storedId = asString(storage.userId);
  const userId = selected.userId || (storedId !== "0" ? storedId : undefined);
  const deviceId =
    selected.deviceId ||
    asString(storage.deviceId) ||
    asString(storage.device_id) ||
    asString(storage["telemetry.devDeviceId"]) ||
    asString(storage["telemetry.machineId"]) ||
    (await readTraeDeviceIdFromLogs(storagePath));
  return { token, userId, deviceId, expiredAtMs };
}

async function fetchTraeCreditsBalance(ctx, headers, route) {
  const httpRequest = ctx.deps?.httpRequest ?? checkinHttpRequest;
  try {
    const res = await httpRequest({
      url: `${TRAE_CN_API_ORIGIN}/trae/api/v2/pay/ide_user_ent_usage`,
      method: "POST",
      headers,
      body: { require_usage: true, req_source: 1 },
      route,
    });
    if (res.status < 200 || res.status >= 300) return undefined;
    const body = asRow(res.body);
    const data = asRow(body.data);
    const payload = Object.keys(data).length > 0 ? data : body;
    const total = asNumber(payload.total_balance);
    if (total !== undefined && total >= 0) return roundBalance(total, 2);
    if (Array.isArray(payload.balance_summary)) {
      let sum = 0;
      let found = false;
      for (const entry of payload.balance_summary) {
        const bal = asNumber(asRow(entry).total_balance);
        if (bal !== undefined && bal >= 0) {
          sum += bal;
          found = true;
        }
      }
      if (found) return roundBalance(sum, 2);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// Standalone equivalent of shared/checkin-schedule.ts.
function isTraeBusy(message) {
  return /^(?:当前)?参与用户(?:太多|过多)[，,\s]*请稍后再试[。！!]?$/u.test(message?.trim() ?? "");
}

// Packaged with docker/online/trae-cn-bridge/package.ps1 (extension 1.2.1).
const vsix = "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";

// The remotely staged runner and the installed plugin can update at different times.
export const supportsTraeColdStart = true;
export const supportsTraeDesktopSession = true;
export const supportsTraeDesktopWait = true;

// Prefer this session's running IDE. For a closed IDE, look up the registered
// installation and validate the product before using its bundled CLI.
const locateTrae = String.raw`
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
if ($session -eq 0) {
  # A background logon has a user profile but no visible desktop. Only use
  # a desktop owned by the same SID, including a signed-in Remote Desktop.
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $windows = @(Get-CimInstance Win32_Process -Filter "Name='Trae CN.exe' OR Name='explorer.exe'" -ErrorAction Stop |
    Where-Object { $_.SessionId -gt 0 })
  if (!$windows.Count) { Write-Output 'no-desktop'; return }
  $sessions = @{}
  foreach ($proc in $windows) {
    $id = [int]$proc.SessionId
    if ($sessions[$id]) { continue }
    $owner = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction SilentlyContinue
    if ($owner.Sid -ne $sid) { continue }
    if ($proc.Name -eq 'Trae CN.exe' -and $proc.ExecutablePath) {
      $sessions[$id] = $proc.ExecutablePath
    } else {
      $sessions[$id] = ''
    }
  }
  if (!$sessions.Count) { Write-Output 'different-user'; return }
  $ids = @($sessions.Keys | Where-Object { $sessions[$_] })
  if (!$ids.Count) { $ids = @($sessions.Keys) }
  if ($ids.Count -ne 1) { Write-Output 'ambiguous-desktop'; return }
  $session = $ids[0]
  Write-Output ("desktop-session:" + $session)
  $live = $sessions[$session]
} else {
  $live = [System.Diagnostics.Process]::GetProcessesByName('Trae CN') |
    Where-Object { $_.SessionId -eq $session -and $_.Path } |
    Select-Object -First 1 -ExpandProperty Path
}
if ($live) { Write-Output $live; return }
foreach ($base in 'HKCU:\Software', 'HKLM:\Software', 'HKLM:\Software\WOW6432Node') {
  $windows = "$base\Microsoft\Windows\CurrentVersion"
  $app = Get-Item -LiteralPath "$windows\App Paths\Trae CN.exe" -ErrorAction SilentlyContinue
  if ($app) { Write-Output $app.GetValue('') }
  $items = Get-ChildItem -LiteralPath "$windows\Uninstall" -ErrorAction SilentlyContinue
  foreach ($item in $items) {
    if ($item.GetValue('DisplayName') -notmatch '^TRAE CN(?:\s|$)') { continue }
    $root = $item.GetValue('InstallLocation')
    if ($root) { Write-Output "$root\Trae CN.exe" }
    $icon = $item.GetValue('DisplayIcon')
    if ($icon) { Write-Output ($icon -replace ',\s*-?\d+$','') }
  }
}
`;

// Only the GUI needs to cross sessions. Task Scheduler starts the verified
// IDE with a fixed argument, as the current user, with no trigger or password.
// Deleting the registration must never close the new or existing IDE windows.
const openTraeWindow = String.raw`
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$session = [int]$env:PASEO_TRAE_SESSION
if ($session -le 0) { throw 'Invalid desktop' }
try {
  $service = New-Object -ComObject Schedule.Service
  $service.Connect()
  $folder = $service.GetFolder('\')
  $definition = $service.NewTask(0)
  $definition.Principal.RunLevel = 0
  $definition.Settings.DisallowStartIfOnBatteries = $false
  $definition.Settings.StopIfGoingOnBatteries = $false
  $definition.Settings.ExecutionTimeLimit = 'PT0S'
  $action = $definition.Actions.Create(0)
  $action.Path = $env:PASEO_TRAE_EXE
  $action.Arguments = '--new-window'
  $name = 'Paseo-TraeCN-' + [Guid]::NewGuid().ToString('N')
  # TASK_CREATE, TASK_LOGON_INTERACTIVE_TOKEN, TASK_RUN_USE_SESSION_ID
  $task = $folder.RegisterTaskDefinition($name, $definition, 2, $user, $null, 3)
  try {
    $instance = $task.RunEx($null, 4, $session, $user)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
      $instance.Refresh()
      if ($instance.State -eq 4) { Write-Output 'launched'; return }
      $task = $folder.GetTask($name)
      if ($task.State -ne 2 -and $task.LastTaskResult -eq 0) { Write-Output 'launched'; return }
      if ($task.State -notin 2,4 -and $task.LastTaskResult -notin 0x41301,0x41303) { break }
      Start-Sleep -Milliseconds 200
    } while ($timer.ElapsedMilliseconds -lt 12000)
  } finally {
    $folder.DeleteTask($name, 0)
  }
} catch {
  if ($_.Exception.HResult -eq -2147024891) { Write-Output 'denied'; return }
}
Write-Output 'failed'
`;

// Some background logons supply USERPROFILE without the shell's LOCALAPPDATA.
// Keep CLI discovery, bridge lookup and the local dedup key on the same profile.
function traeLocalAppData(procEnv) {
  if (procEnv.LOCALAPPDATA) return procEnv.LOCALAPPDATA;
  const profile = procEnv.USERPROFILE;
  return profile && path.isAbsolute(profile) ? path.join(profile, "AppData", "Local") : undefined;
}

function desktopPowerShell(procEnv) {
  const root = procEnv.SystemRoot || procEnv.SYSTEMROOT || procEnv.windir;
  return path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

async function findTraeDesktop(procEnv, run) {
  const { stdout } = await run(desktopPowerShell(procEnv),
    ["-NoProfile", "-NonInteractive", "-Command", locateTrae],
    { windowsHide: true, timeout: 15000 });
  const candidates = stdout.split(/\r?\n/).map((file) => file.trim().replace(/^"|"$/g, ""));
  const first = candidates[0];
  if (first === "no-desktop") return { error: "未找到已登录的 Windows 桌面，请先登录这台电脑。" };
  if (first === "different-user") return { error: "请用同一个 Windows 账号运行 Paseo 并登录 TRAE CN 桌面。" };
  if (first === "ambiguous-desktop") return { error: "同一账号有多个 Windows 桌面，无法确定 TRAE CN 所在的会话。" };
  let session;
  if (first.startsWith("desktop-session:")) {
    session = first.slice("desktop-session:".length);
    if (!/^[1-9]\d{0,9}$/.test(session) || Number(session) > 0x7fffffff)
      return { error: "Windows 桌面会话无效，请重新登录后重试。" };
    candidates.shift();
  }
  const local = traeLocalAppData(procEnv);
  if (local) candidates.push(path.join(local, "Programs", "Trae CN", "Trae CN.exe"));
  for (const root of [procEnv.ProgramFiles, procEnv["ProgramFiles(x86)"]]) {
    if (root) candidates.push(path.join(root, "Trae CN", "Trae CN.exe"));
  }
  for (const file of new Set(candidates)) {
    if (!path.isAbsolute(file) || path.basename(file).toLowerCase() !== "trae cn.exe") continue;
    if (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(file)) continue;
    const exe = path.normalize(file);
    const app = path.join(path.dirname(exe), "resources", "app");
    const product = await readJsonFile(path.join(app, "product.json"));
    const cli = path.join(app, "out", "cli.js");
    if (product?.applicationName === "trae-cn" && existsSync(exe) && existsSync(cli)) return { exe, cli, session };
  }
  return {};
}

function currentBridgeVersion(output) {
  const m = /^\s*paseo-local\.trae-cn-desktop@(\d+)\.(\d+)\.(\d+)\s*$/im.exec(output);
  if (!m || +m[1] < 1 || (+m[1] === 1 && (+m[2] < 2 || (+m[2] === 2 && +m[3] < 1)))) return;
  return m.slice(1).join(".");
}

function desktopSetupError(stage, error) {
  // Never forward CLI arguments, profile paths or raw command output.
  const prefix = "TRAE CN " + stage;
  if (error?.killed || error?.code === "ETIMEDOUT") return prefix + "超时，请稍后重试。";
  const output = String(error?.stderr || "") + " " + String(error?.stdout || "");
  if (["EPERM", "EACCES"].includes(error?.code) || /access is denied|permission denied|拒绝访问/i.test(output))
    return prefix + "失败，权限不足。请用登录 TRAE CN 的 Windows 用户运行 Paseo。";
  if (/not compatible|incompatible|不兼容/i.test(output)) return prefix + "失败，请升级 TRAE CN 桌面版。";
  if (error?.code === "ENOENT") return prefix + "失败，找不到所需的程序或文件。";
  const code = Number.isInteger(error?.code) ? "（退出码 " + error.code + "）" : "";
  return prefix + "失败" + code + "，请检查桌面程序和扩展状态。";
}

async function installBridge(cli) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "paseo-trae-"));
  const file = path.join(tmp, "trae-cn-desktop.vsix");
  try {
    await writeFile(file, Buffer.from(vsix, "base64"), { flag: "wx" });
    await cli("--install-extension", file);
  } finally {
    await rm(file, { force: true });
    await rmdir(tmp);
  }
}

// Keep setup in the host runner so it also works without an interactive Paseo
// terminal. This function never claims credits, closes windows or reloads work.
export async function installTraeDesktop(procEnv, activate = false, run = execFileAsync) {
  let stage = "查找桌面程序";
  try {
    const app = await findTraeDesktop(procEnv, run);
    if (app.error) return { ok: false, message: app.error };
    if (!app.exe) return { ok: false, message: "未在这台 Windows 电脑上找到 TRAE CN 国内版，请检查安装位置。" };
    const env = { ...procEnv, ELECTRON_RUN_AS_NODE: "1" };
    delete env.VSCODE_DEV;
    delete env.VSCODE_IPC_HOOK_CLI;
    const cli = (...args) => run(app.exe, [app.cli, ...args], {
      windowsHide: true, timeout: 30000, env,
    });
    stage = "检查扩展版本";
    const installed = async () => currentBridgeVersion((await cli("--list-extensions", "--show-versions")).stdout);
    let version = await installed();
    if (!version) {
      stage = "安装签到扩展";
      await installBridge(cli);
      stage = "验证签到扩展";
      version = await installed();
      if (!version) return { ok: false, message: "安装后未检测到 TRAE CN 签到扩展 1.2.1 或更高版本。" };
    }
    if (activate) {
      stage = "打开新窗口";
      if (app.session) {
        const { stdout } = await run(desktopPowerShell(procEnv),
          ["-NoProfile", "-NonInteractive", "-Command", openTraeWindow],
          { windowsHide: true, timeout: 20000, env: {
            ...procEnv, PASEO_TRAE_SESSION: app.session, PASEO_TRAE_EXE: app.exe,
          } });
        if (stdout.trim() === "denied")
          return { ok: false, message: "扩展已验证，Windows 拒绝打开新窗口。请在 TRAE CN 中新建窗口后重试。" };
        if (stdout.trim() !== "launched")
          return { ok: false, message: "扩展已验证，未能在已登录的桌面打开 TRAE CN 新窗口，请手动新建窗口后重试。" };
      } else {
        await cli("--new-window");
      }
    }
    return { ok: true, version };
  } catch (error) {
    return { ok: false, message: desktopSetupError(stage, error) };
  }
}

const desktopDisconnected = "TRAE CN 窗口已关闭或连接已断开。请重新点击全机一键签到，保留窗口直到显示签到结果。";

// A missing pipe can mean either a slow launch or a window the user closed.
// Never reopen a dismissed window, and allow the full startup time when we
// cannot determine whether the application is still running.
async function traeExited(procEnv, run) {
  try {
    const root = procEnv.SystemRoot || procEnv.SYSTEMROOT || procEnv.windir;
    const { stdout } = await run(path.join(root, "System32", "tasklist.exe"),
      ["/FI", "IMAGENAME eq Trae CN.exe", "/FO", "CSV", "/NH"],
      { windowsHide: true, timeout: 4000 });
    return !!stdout.trim() && !/Trae CN\.exe/i.test(stdout);
  } catch {
    return false;
  }
}

async function desktopLoginGroup(procEnv) {
  if (!procEnv.APPDATA && !procEnv.USERPROFILE) return {};
  const storage = resolveTraeStoragePath({}, procEnv.USERPROFILE || os.homedir(), "win32", procEnv);
  const session = await resolveTraeDesktopSession(storage, Date.now()).catch(() => null);
  // Match logins across hosts without exporting the session or the user ID.
  return session ? { loginGroup: sha256Short(String(session.userId || session.token)) } : {};
}

async function probeRunningDesktop(procEnv, run, startedAt) {
  const dir = traeLocalAppData(procEnv);
  let snapshot = await checkinViaTraeDesktop(dir, "inspect");
  if (snapshot || !Number.isFinite(startedAt)) return { snapshot };
  if (Date.now() - startedAt > 12000 && await traeExited(procEnv, run)) return { closed: true };
  for (let i = 0; i < 14 && !snapshot; i++) {
    await new Promise(resolve => setTimeout(resolve, 250));
    snapshot = await checkinViaTraeDesktop(dir, "inspect");
  }
  return { snapshot };
}

function usesNativeDesktop(config, procEnv) {
  const provider = (config.agents?.providers ?? config.providers)?.["desktop-trae-cn"];
  return provider && provider.enabled !== false && !provider.env?.TRAE_CN_STORAGE_PATH &&
    !procEnv.TRAE_CN_STORAGE_PATH && !isEnterpriseTraeHost(provider.env?.TRAECLI_HOST);
}

// Look for a booting IDE on the target. Waiting for a new remote round trip
// for each poll could miss a window that connects for only a few seconds.
export async function prepareTraeProbe(config, phase, procEnv = process.env, run = execFileAsync, startedAt) {
  if (!usesNativeDesktop(config, procEnv)) return {};
  const { snapshot, closed } = await probeRunningDesktop(procEnv, run, phase === "wait" ? startedAt : undefined);
  if (closed) return { error: desktopDisconnected };
  const group = phase === "start" ? await desktopLoginGroup(procEnv) : {};
  if (snapshot && (snapshot.status !== "error" || phase === "finish")) return group;
  if (phase === "finish") return { error: "TRAE CN 窗口未连接签到扩展，请保持窗口打开并检查扩展是否已启用。" };
  if (!snapshot && phase === "start") {
    const setup = await installTraeDesktop(procEnv, true, run);
    if (!setup.ok) return { error: setup.message };
  }
  return { waitingForTrae: true, ...group };
}

async function startDesktopCheckin(ctx, procEnv, mode) {
  const setup = await installTraeDesktop(procEnv, true, ctx.deps?.desktopExec);
  if (!setup.ok) return { status: "error", message: setup.message };
  // The extension host and the signed-in IDE become ready independently. Only
  // retry read-only checks. The final claim has its own eligibility check.
  const sleep = ctx.deps?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + 120_000;
  let snapshot;
  let warmupChecks = 0;
  for (let i = 0; i < 120 && Date.now() < deadline; i++) {
    await sleep(snapshot ? 3000 : 1000);
    snapshot = await checkinViaTraeDesktop(traeLocalAppData(procEnv), "inspect");
    if (!snapshot) continue;
    if (snapshot.status === "error" && ++warmupChecks < 10) continue;
    if (snapshot.status !== "pending" || mode === "inspect") return snapshot;
    return (await checkinViaTraeDesktop(traeLocalAppData(procEnv), "claim")) ??
      { status: "error", message: desktopDisconnected };
  }
  return snapshot ?? { status: "error", message: "TRAE CN 窗口未连接签到扩展，请检查扩展是否已启用。" };
}

// The extension owns the signed-in IDE session. Only the operation and its
// receipt cross the local pipe. Never retry a claim after handing it off.
async function sendDesktopCheckin(id, token, mode) {
  const uncertain = {
    status: "error",
    awaitingConfirmation: mode === "claim",
    message: "TRAE CN desktop did not confirm check-in.",
  };
  const socket = createConnection("\\\\.\\pipe\\paseo-trae-" + id);
  const timer = setTimeout(() => socket.destroy(new Error("Desktop timeout")), 25000);
  let sent = false;
  try {
    await once(socket, "connect");
    socket.setEncoding("utf8");
    sent = true;
    socket.write(JSON.stringify({ token, mode }) + "\n");
    let data = "";
    for await (const chunk of socket) {
      data += chunk;
      if (data.length > 4096) return uncertain;
    }
    const reply = JSON.parse(data);
    if (reply.status === "unsupported")
      return { status: "unsupported", message: "当前 TRAE CN 版本不支持桌面签到命令，请升级桌面版。" };
    if (!["already_checked_in", "claimed", "pending", "blocked", "no_campaign", "error"].includes(reply.status))
      return uncertain;
    return reply;
  } catch {
    return sent ? uncertain : null;
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

async function checkinViaTraeDesktop(localAppData, mode) {
  if (!localAppData) return null;
  const dir = path.join(localAppData, "Paseo", "trae-cn", "checkin");
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  for (const name of await readdir(dir).catch(() => [])) {
    if (!name.endsWith(".json") || !uuid.test(name.slice(0, -5))) continue;
    const entry = await readJsonFile(path.join(dir, name));
    if (entry?.id !== name.slice(0, -5) || !uuid.test(entry.token)) continue;
    const reply = await sendDesktopCheckin(entry.id, entry.token, mode);
    if (!reply) continue;
    return {
      status: reply.status,
      message: sanitizeMessage(asString(reply.message)),
      ...(Number.isFinite(reply.credits) ? { rewardAmount: reply.credits, rewardUnit: "credits" } : {}),
      ...(reply.awaitingConfirmation === true ? { awaitingConfirmation: true } : {}),
    };
  }
  return null;
}

async function desktopReceipt(ctx, procEnv, mode, confirmed) {
  const desktop = await checkinViaTraeDesktop(traeLocalAppData(procEnv), mode);
  if (confirmed) return desktop;
  if (desktop || !ctx.manualFleet || ctx.mode !== "claim" || ctx.account.id !== "desktop-trae-cn")
    return desktop;
  if (ctx.desktopProbe) {
    return { status: "error", message: ctx.desktopProbe.error || desktopDisconnected };
  }
  return startDesktopCheckin(ctx, procEnv, mode);
}

function usesTraeBridge(id, env, platform, procEnv) {
  return (
    platform === "win32" &&
    ["desktop-trae-cn", "trae-cn"].includes(id) &&
    !env.TRAE_CN_STORAGE_PATH &&
    !procEnv.TRAE_CN_STORAGE_PATH &&
    !!traeLocalAppData(procEnv)
  );
}

export async function executeTraeDesktop(ctx, env, platform, procEnv, accountKey, reused) {
  if (!usesTraeBridge(ctx.account.id, env, platform, procEnv)) return null;
  const local = traeLocalAppData(procEnv);

  // The IDE can still be signed in when local storage has not yet been flushed.
  const localKey = "trae-cn:desktop:" + sha256Short(os.hostname() + local);
  const dedupKey = accountKey ?? localKey;
  const confirming = [dedupKey, localKey].some(
    (key) => ctx.completedByDedupKey?.get(key)?.awaitingConfirmation,
  );
  const mode = confirming || reused ? "inspect" : ctx.mode ?? "claim";
  // A second sweep can reach the PC after the user closed a confirmed IDE.
  // Only reuse a same-day account receipt, never a machine-only fallback key.
  const confirmed = !!accountKey && reused?.status === "already_checked_in" && !confirming;
  const desktop = await desktopReceipt(ctx, procEnv, mode, confirmed);
  if (confirmed && (!desktop || desktop.status === "error")) return reused;
  if (!desktop) return null;
  const { status, awaitingConfirmation, ...fields } = desktop;
  if (awaitingConfirmation || (confirming && status !== "already_checked_in")) {
    return {
      ...makeRecord(ctx, "trae-cn", "error", { dedupKey, message: desktop.message }),
      awaitingConfirmation: true,
    };
  }
  if (status === "pending" && reused && isTraeBusy(reused.message)) return reused;
  return makeRecord(ctx, "trae-cn", status, { dedupKey, ...fields });
}

async function executeTrae(ctx, env) {
  if (isEnterpriseTraeHost(env.TRAECLI_HOST)) {
    return makeRecord(ctx, "trae-cn", "unsupported", {
      message: "Daily check-in is not supported for enterprise TRAE hosts.",
    });
  }
  const homeDir = ctx.deps?.homedir ? ctx.deps.homedir() : os.homedir();
  const platform = ctx.deps?.platform ?? process.platform;
  const procEnv = ctx.deps?.env ?? process.env;
  const storagePath = resolveTraeStoragePath(env, homeDir, platform, procEnv);
  const nowMs = ctx.deps?.now ? ctx.deps.now().getTime() : Date.now();
  const session = await resolveTraeDesktopSession(storagePath, nowMs);
  const dedupKey = session ? `trae-cn:${session.userId || sha256Short(session.token)}` : undefined;
  const reused = dedupKey ? reuseDedupRecord(ctx, "trae-cn", dedupKey) : null;
  const native = await executeTraeDesktop(ctx, env, platform, procEnv, dedupKey, reused);
  if (native) return native;
  if (!session || !dedupKey) {
    return makeRecord(ctx, "trae-cn", "auth_expired", {
      message: "TRAE CN desktop sign-in is required for daily check-in.",
    });
  }

  if (session.expiredAtMs !== undefined && session.expiredAtMs <= nowMs) {
    return makeRecord(ctx, "trae-cn", "auth_expired", {
      dedupKey,
      message: "TRAE CN desktop session has expired. Please sign in again.",
    });
  }

  if (reused) return reused;

  const headers = { Authorization: `Cloud-IDE-JWT ${session.token}` };
  if (session.deviceId) headers["x-device-id"] = session.deviceId;
  const httpRequest = ctx.deps?.httpRequest ?? checkinHttpRequest;
  const route = resolveRoute(ctx.account, env);
  const inspectOnly = ctx.mode === "inspect";

  try {
    const readStatus = () =>
      httpRequest({
        url: `${TRAE_CN_API_ORIGIN}/trae/api/v2/ug/checkin_credits/status`,
        method: "POST",
        headers,
        body: { req_source: 1 },
        route,
      });
    const [statusRes, balanceBefore] = await Promise.all([
      readStatus(),
      fetchTraeCreditsBalance(ctx, headers, route),
    ]);
    const balanceSameFields =
      balanceBefore !== undefined ? { balanceBefore, balanceAfter: balanceBefore, balanceUnit: "credits" } : {};

    if (statusRes.isChallenge) {
      return makeRecord(ctx, "trae-cn", "blocked", {
        dedupKey,
        ...balanceSameFields,
        message: "TRAE CN check-in blocked by anti-bot challenge.",
      });
    }
    if (statusRes.status === 401 || statusRes.status === 403) {
      return makeRecord(ctx, "trae-cn", "auth_expired", {
        dedupKey,
        message: "TRAE CN session expired. Please sign in again in Trae CN desktop.",
      });
    }

    const statusHasJson =
      statusRes.body !== null && typeof statusRes.body === "object" && !Array.isArray(statusRes.body);
    const statusBody = asRow(statusRes.body);
    const statusInner = asRow(statusBody.data);
    const statusPayload = Object.keys(statusInner).length > 0 ? statusInner : statusBody;
    const statusCode = asNumber(statusBody.code ?? statusPayload.code);
    const statusMsg =
      asString(statusBody.message) ||
      asString(statusBody.msg) ||
      asString(statusPayload.message) ||
      asString(statusPayload.msg) ||
      asString(statusRes.rawText);

    if (statusCode === 1001 || statusCode === 1002) {
      return makeRecord(ctx, "trae-cn", "auth_expired", {
        dedupKey,
        message: statusMsg ?? "TRAE CN session expired. Please sign in again.",
      });
    }
    if (isTraeBusy(statusMsg)) {
      return makeRecord(ctx, "trae-cn", "error", {
        dedupKey,
        ...balanceSameFields,
        message: statusMsg,
      });
    }
    if (
      statusCode === 9090 ||
      (statusPayload.enable === false && !statusCode && statusPayload.checked_in !== true)
    ) {
      return makeRecord(ctx, "trae-cn", "no_campaign", {
        dedupKey,
        ...balanceSameFields,
        message: statusMsg ?? "TRAE CN check-in campaign is not active.",
      });
    }
    if (statusCode === 9095 || statusCode === 9074) {
      return makeRecord(ctx, "trae-cn", "blocked", {
        dedupKey,
        ...balanceSameFields,
        message: statusMsg ?? "Device daily check-in limit reached.",
      });
    }
    if (
      !statusHasJson ||
      statusBody.success === false ||
      statusPayload.success === false ||
      statusRes.status < 200 ||
      statusRes.status >= 300 ||
      (statusCode !== undefined && statusCode !== 0)
    ) {
      return makeRecord(ctx, "trae-cn", "error", {
        dedupKey,
        ...balanceSameFields,
        message:
          sanitizeMessage(statusMsg) ??
          `TRAE CN status check failed (HTTP ${statusRes.status}${statusCode !== undefined ? `, code ${statusCode}` : ""}).`,
      });
    }

    const statusCredits = asNumber(statusPayload.credits ?? statusBody.credits);
    if (statusPayload.checked_in === true) {
      return makeRecord(ctx, "trae-cn", "already_checked_in", {
        dedupKey,
        ...balanceSameFields,
        ...(statusCredits !== undefined ? { rewardAmount: statusCredits, rewardUnit: "credits" } : {}),
        message: "Already checked in today.",
      });
    }
    if (statusPayload.checked_in !== false) {
      return makeRecord(ctx, "trae-cn", "error", {
        dedupKey,
        ...balanceSameFields,
        message: "TRAE CN did not return a check-in status.",
      });
    }
    if (ctx.completedByDedupKey?.get(dedupKey)?.awaitingConfirmation) {
      return {
        ...makeRecord(ctx, "trae-cn", "error", { dedupKey, ...balanceSameFields }),
        awaitingConfirmation: true,
      };
    }
    if (statusPayload.did_checked_in === true) {
      return makeRecord(ctx, "trae-cn", "blocked", {
        dedupKey,
        ...balanceSameFields,
        message: "Device daily check-in limit reached.",
      });
    }
    if (inspectOnly) {
      return makeRecord(ctx, "trae-cn", "pending", {
        dedupKey,
        ...balanceSameFields,
        ...(statusCredits !== undefined
          ? { rewardAmount: statusCredits, rewardUnit: "credits" }
          : {}),
        message: "Ready to claim today's check-in.",
      });
    }

    const claimRes = await httpRequest({
      url: `${TRAE_CN_API_ORIGIN}/trae/api/v2/ug/checkin_credits/claim`,
      method: "POST",
      headers,
      body: { req_source: 1 },
      route,
    }).catch(() => ({
      status: 0,
      isChallenge: false,
      rawText: "TRAE CN claim response was lost.",
      body: null,
    }));
    if (claimRes.isChallenge) {
      return makeRecord(ctx, "trae-cn", "blocked", {
        dedupKey,
        ...balanceSameFields,
        message: "TRAE CN check-in blocked by anti-bot challenge.",
      });
    }
    if (claimRes.status === 401 || claimRes.status === 403) {
      return makeRecord(ctx, "trae-cn", "auth_expired", {
        dedupKey,
        message: "TRAE CN session expired. Please sign in again in Trae CN desktop.",
      });
    }

    const claimHasJson =
      claimRes.body !== null && typeof claimRes.body === "object" && !Array.isArray(claimRes.body);
    const claimBody = asRow(claimRes.body);
    const claimInner = asRow(claimBody.data);
    const claimPayload = Object.keys(claimInner).length > 0 ? claimInner : claimBody;
    const claimCode = asNumber(claimBody.code ?? claimPayload.code);
    const claimMsg =
      asString(claimBody.message) ||
      asString(claimBody.msg) ||
      asString(claimPayload.message) ||
      asString(claimPayload.msg) ||
      asString(claimRes.rawText);

    if (claimCode === 1001 || claimCode === 1002) {
      return makeRecord(ctx, "trae-cn", "auth_expired", {
        dedupKey,
        message: claimMsg ?? "TRAE CN session expired. Please sign in again.",
      });
    }
    if (claimCode === 9090) {
      return makeRecord(ctx, "trae-cn", "no_campaign", {
        dedupKey,
        ...balanceSameFields,
        message: claimMsg ?? "TRAE CN check-in campaign is not active.",
      });
    }
    const busy = isTraeBusy(claimMsg);
    if (!busy && (claimCode === 9095 || claimCode === 9074)) {
      return makeRecord(ctx, "trae-cn", "blocked", {
        dedupKey,
        ...balanceSameFields,
        message: claimMsg ?? "Device daily check-in limit reached.",
      });
    }
    const accepted =
      claimHasJson &&
      claimRes.status >= 200 &&
      claimRes.status < 300 &&
      !busy &&
      claimPayload.success !== false &&
      claimBody.success !== false &&
      claimPayload.checked_in !== false &&
      (claimCode === 0 ||
        (claimBody.code === undefined &&
          claimPayload.code === undefined &&
          (claimPayload.checked_in === true || claimPayload.success === true)));
    const balanceAfter = accepted
      ? await readBalanceAfterClaim(
          () => fetchTraeCreditsBalance(ctx, headers, route),
          balanceBefore,
          ctx.deps,
        )
      : undefined;
    const balanceIncreased =
      balanceBefore !== undefined && balanceAfter !== undefined && balanceAfter > balanceBefore;
    const needsStatus = accepted
      ? claimPayload.checked_in !== true && !balanceIncreased
      : busy || claimCode === undefined || claimCode === 0;
    if (needsStatus) {
      // A concurrent desktop or host may have claimed it. Only query status here.
      const check = await readStatus().catch(() => null);
      if (!check) {
        return {
          ...makeRecord(ctx, "trae-cn", "error", {
            dedupKey,
            ...balanceSameFields,
            message: claimMsg,
          }),
          awaitingConfirmation: !busy,
        };
      }
      if (check.isChallenge) {
        return makeRecord(ctx, "trae-cn", "blocked", {
          dedupKey,
          message: "TRAE CN check-in blocked by anti-bot challenge.",
        });
      }
      const body = asRow(check.body);
      const data = asRow(body.data);
      const payload = Object.keys(data).length ? data : body;
      const code = body.code ?? payload.code;
      if (
        check.status >= 200 &&
        check.status < 300 &&
        (code === undefined || asNumber(code) === 0) &&
        body.success !== false &&
        payload.success !== false &&
        payload.checked_in === true
      ) {
        const credits = asNumber(
          payload.credits ?? body.credits ?? claimPayload.credits ?? statusCredits,
        );
        return makeRecord(ctx, "trae-cn", accepted ? "claimed" : "already_checked_in", {
          dedupKey,
          ...(credits !== undefined ? { rewardAmount: credits, rewardUnit: "credits" } : {}),
          ...balanceSameFields,
          message: accepted ? "Daily check-in claimed." : "Already checked in today.",
        });
      }
    }
    if (needsStatus && !busy && (accepted || claimCode === undefined || claimRes.status >= 500)) {
      return {
        ...makeRecord(ctx, "trae-cn", "error", { dedupKey, ...balanceSameFields }),
        awaitingConfirmation: true,
      };
    }
    if (accepted) {
      const rawReward = asNumber(claimPayload.credits ?? claimBody.credits ?? statusCredits);
      const rewardAmount =
        rawReward ??
        (balanceBefore !== undefined && balanceAfter !== undefined && balanceAfter > balanceBefore
          ? roundBalance(balanceAfter - balanceBefore, 2)
          : undefined);
      return makeRecord(ctx, "trae-cn", "claimed", {
        dedupKey,
        ...(balanceBefore !== undefined ? { balanceBefore } : {}),
        ...(balanceAfter !== undefined ? { balanceAfter } : {}),
        ...(balanceBefore !== undefined || balanceAfter !== undefined ? { balanceUnit: "credits" } : {}),
        ...(rewardAmount !== undefined ? { rewardAmount, rewardUnit: "credits" } : {}),
        message: "Daily check-in claimed.",
      });
    }

    return makeRecord(ctx, "trae-cn", "error", {
      dedupKey,
      ...balanceSameFields,
      message:
        sanitizeMessage(claimMsg) ??
        `TRAE CN check-in failed (HTTP ${claimRes.status}${claimCode !== undefined ? `, code ${claimCode}` : ""}).`,
    });
  } catch (err) {
    return makeRecord(ctx, "trae-cn", "error", {
      dedupKey,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

// ---------- Compatible Relay ----------

function normalizeRelayCheckinPath(rawPath) {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return null;
  if (
    trimmed.includes("://") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\0") ||
    /[\r\n\\]/.test(trimmed)
  ) {
    throw new Error("Check-in path must be a relative path starting with /");
  }
  const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (normalized.split("/").some((seg) => seg === "..")) {
    throw new Error("Check-in path cannot contain parent directory segments");
  }
  return normalized;
}

function buildRelayAuthHeader(rawToken) {
  const trimmed = rawToken.trim();
  if (/^bearer\s+/i.test(trimmed)) {
    return { Authorization: `Bearer ${trimmed.replace(/^bearer\s+/i, "").trim()}` };
  }
  if (/^cookie\s*:/i.test(trimmed)) {
    return { Cookie: trimmed.replace(/^cookie\s*:/i, "").trim() };
  }
  if (trimmed.includes(";") && /(?:^|;\s*)[a-zA-Z0-9_.-]+=[^;]/.test(trimmed)) {
    return { Cookie: trimmed };
  }
  const eqIdx = trimmed.indexOf("=");
  if (
    eqIdx > 0 &&
    eqIdx < trimmed.length - 1 &&
    !/^sk-/i.test(trimmed) &&
    /^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(trimmed.slice(0, eqIdx)) &&
    !/^=+$/.test(trimmed.slice(eqIdx))
  ) {
    return { Cookie: trimmed };
  }
  return { Authorization: `Bearer ${trimmed}` };
}

function extractRelayReward(body, data) {
  const quotaVal = asNumber(data.quota_awarded ?? data.quota ?? body.quota_awarded ?? body.quota);
  if (quotaVal !== undefined) return { amount: quotaVal, unit: "quota" };
  const creditVal = asNumber(
    data.reward ?? data.points ?? data.amount ?? body.reward ?? body.points ?? body.amount,
  );
  if (creditVal !== undefined) return { amount: creditVal, unit: "credits" };
  return undefined;
}

async function fetchRelaySelfInfo(ctx, origin, headers, allowHttp, route) {
  const httpRequest = ctx.deps?.httpRequest ?? checkinHttpRequest;
  try {
    const res = await httpRequest({
      url: `${origin}/api/user/self`,
      method: "GET",
      headers,
      allowHttp,
      route,
    });
    if (res.isChallenge) return { status: res.status, isChallenge: true };
    if (res.status < 200 || res.status >= 300) return { status: res.status, isChallenge: false };
    const body = asRow(res.body);
    if (body.success === false) return { status: res.status, isChallenge: false };
    const data = asRow(body.data);
    const quota = asNumber(data.quota);
    const balanceUsd =
      quota !== undefined && quota >= 0 ? roundBalance(quota / ONE_API_QUOTA_PER_USD, 4) : undefined;
    const alreadyCheckedIn =
      data.checked_in === true ||
      data.today_checked_in === true ||
      data.has_checked_in === true ||
      data.checkin_today === true;
    const rawUserId = data.id ?? data.user_id ?? data.username;
    const userId =
      typeof rawUserId === "number" && Number.isFinite(rawUserId)
        ? String(rawUserId)
        : asString(rawUserId);
    return {
      status: res.status,
      isChallenge: false,
      ...(balanceUsd !== undefined ? { balanceUsd } : {}),
      ...(alreadyCheckedIn ? { alreadyCheckedIn: true } : {}),
      ...(userId ? { userId } : {}),
    };
  } catch {
    return null;
  }
}

async function executeRelay(ctx, env) {
  const rawBaseUrl = asString(ctx.account.baseUrl);
  const token = asString(env[RELAY_CHECKIN_TOKEN_ENV]);
  if (!rawBaseUrl || !token) {
    return makeRecord(ctx, "relay", "unsupported", {
      message: "Relay check-in requires both a base URL and check-in token or cookie.",
    });
  }

  let origin;
  let allowHttp;
  try {
    const parsed = new URL(rawBaseUrl);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username ||
      parsed.password
    ) {
      return makeRecord(ctx, "relay", "unsupported", {
        message: "Relay base URL is not a valid HTTP(S) origin.",
      });
    }
    origin = parsed.origin;
    allowHttp = parsed.protocol === "http:";
  } catch {
    return makeRecord(ctx, "relay", "unsupported", { message: "Relay base URL is invalid." });
  }

  let customPath = null;
  try {
    customPath = normalizeRelayCheckinPath(env[RELAY_CHECKIN_PATH_ENV] ?? ctx.account.relayCheckinPath);
  } catch (err) {
    return makeRecord(ctx, "relay", "error", {
      message: err instanceof Error ? err.message : "Invalid relay check-in path.",
    });
  }

  const userId = asString(env[RELAY_CHECKIN_USER_ENV]) || asString(ctx.account.relayCheckinUser);
  const initialDedupKey = `relay:${origin}:${userId || sha256Short(token)}`;
  let dedupKey = initialDedupKey;
  const reused = reuseDedupRecord(ctx, "relay", dedupKey);
  if (reused) return reused;

  const headers = { ...buildRelayAuthHeader(token) };
  if (userId) {
    headers["New-Api-User"] = userId;
    headers["Rix-Api-User"] = userId;
    headers["Veloera-User"] = userId;
  }

  const candidatePaths = customPath ? [customPath] : [...DEFAULT_RELAY_CHECKIN_PATHS];
  const httpRequest = ctx.deps?.httpRequest ?? checkinHttpRequest;
  const route = resolveRoute(ctx.account, env);
  const inspectOnly = ctx.mode === "inspect";

  try {
    const selfBefore = await fetchRelaySelfInfo(ctx, origin, headers, allowHttp, route);
    if (!userId && selfBefore?.userId) {
      dedupKey = `relay:${origin}:${selfBefore.userId}`;
    }
    const balanceBefore = selfBefore?.balanceUsd;
    const balanceSameFields =
      balanceBefore !== undefined ? { balanceBefore, balanceAfter: balanceBefore, balanceUnit: "USD" } : {};

    if (dedupKey !== initialDedupKey) {
      const reusedCanonical = reuseDedupRecord(ctx, "relay", dedupKey);
      if (reusedCanonical) return reusedCanonical;
    }

    if (selfBefore?.isChallenge) {
      return makeRecord(ctx, "relay", "blocked", {
        dedupKey,
        message: "Relay check-in blocked by Cloudflare/CAPTCHA challenge.",
      });
    }
    if (selfBefore && (selfBefore.status === 401 || selfBefore.status === 403)) {
      return makeRecord(ctx, "relay", "auth_expired", {
        dedupKey,
        message: "Relay check-in credentials expired or unauthorized.",
      });
    }
    if (selfBefore?.alreadyCheckedIn) {
      return makeRecord(ctx, "relay", "already_checked_in", {
        dedupKey,
        ...balanceSameFields,
        message: "Already checked in today.",
      });
    }
    if (inspectOnly) {
      return makeRecord(ctx, "relay", "pending", {
        dedupKey,
        ...balanceSameFields,
        message: "Ready to claim today's check-in.",
      });
    }

    let sawNotFound = false;
    for (const candidatePath of candidatePaths) {
      const res = await httpRequest({
        url: `${origin}${candidatePath}`,
        method: "POST",
        headers,
        body: {},
        allowHttp,
        route,
      });
      if (res.isChallenge) {
        return makeRecord(ctx, "relay", "blocked", {
          dedupKey,
          ...balanceSameFields,
          message: "Relay check-in blocked by Cloudflare/CAPTCHA challenge.",
        });
      }
      if (res.status === 404 || res.status === 405) {
        sawNotFound = true;
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        return makeRecord(ctx, "relay", "auth_expired", {
          dedupKey,
          message: "Relay check-in credentials expired or unauthorized.",
        });
      }

      const body = asRow(res.body);
      const data = asRow(body.data);
      const msg =
        asString(body.message) ||
        asString(body.msg) ||
        asString(data.message) ||
        asString(data.msg) ||
        asString(res.rawText);
      const reward = extractRelayReward(body, data);
      const streakDays = asNonNegativeInt(
        data.streak_days ?? data.streakDays ?? data.continuous_days ?? body.streak_days ?? body.streakDays,
      );

      if (msg && RELAY_ALREADY_PATTERN.test(msg)) {
        return makeRecord(ctx, "relay", "already_checked_in", {
          dedupKey,
          ...balanceSameFields,
          ...(reward ? { rewardAmount: reward.amount, rewardUnit: reward.unit } : {}),
          ...(streakDays !== undefined ? { streakDays } : {}),
          message: msg,
        });
      }
      if (msg && RELAY_AUTH_EXPIRED_PATTERN.test(msg) && body.success === false) {
        return makeRecord(ctx, "relay", "auth_expired", { dedupKey, message: msg });
      }

      if (res.body === null && /^\s*<(?:!doctype|html)\b/i.test(res.rawText)) {
        sawNotFound = true;
        continue;
      }

      const hasJsonBody =
        res.body !== null && typeof res.body === "object" && !Array.isArray(res.body);
      const code = asNumber(body.code);
      const isOk =
        res.status >= 200 &&
        res.status < 300 &&
        (hasJsonBody || res.status === 204 || res.rawText.trim().length === 0) &&
        body.success !== false &&
        (code === undefined || code === 0 || code === 200);
      if (isOk) {
        const balanceAfter =
          balanceBefore !== undefined
            ? await readBalanceAfterClaim(
                async () => (await fetchRelaySelfInfo(ctx, origin, headers, allowHttp, route))?.balanceUsd,
                balanceBefore,
                ctx.deps,
              )
            : undefined;
        const derivedReward =
          reward ??
          (balanceBefore !== undefined && balanceAfter !== undefined && balanceAfter > balanceBefore
            ? { amount: roundBalance(balanceAfter - balanceBefore, 4), unit: "USD" }
            : undefined);
        return makeRecord(ctx, "relay", "claimed", {
          dedupKey,
          ...(balanceBefore !== undefined ? { balanceBefore } : {}),
          ...(balanceAfter !== undefined ? { balanceAfter } : {}),
          ...(balanceBefore !== undefined || balanceAfter !== undefined ? { balanceUnit: "USD" } : {}),
          ...(derivedReward ? { rewardAmount: derivedReward.amount, rewardUnit: derivedReward.unit } : {}),
          ...(streakDays !== undefined ? { streakDays } : {}),
          message: sanitizeMessage(msg) ?? "Daily check-in claimed.",
        });
      }
      return makeRecord(ctx, "relay", "error", {
        dedupKey,
        ...balanceSameFields,
        message: sanitizeMessage(msg) ?? `Relay check-in failed (HTTP ${res.status}).`,
      });
    }

    if (sawNotFound) {
      return makeRecord(ctx, "relay", "unsupported", {
        dedupKey,
        ...balanceSameFields,
        message: "Relay does not expose a supported check-in endpoint.",
      });
    }
    return makeRecord(ctx, "relay", "error", {
      dedupKey,
      ...balanceSameFields,
      message: "Relay check-in failed.",
    });
  } catch (err) {
    return makeRecord(ctx, "relay", "error", {
      dedupKey,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function executeSingleRemoteAccount(ctx, env) {
  const cap = getAccountCheckinCapability(ctx.account, env);
  if (!cap.supported || !cap.kind) {
    return makeRecord(ctx, null, "unsupported", {
      message: "Daily check-in is not supported for this account.",
    });
  }
  switch (cap.kind) {
    case "codebuddy":
      return executeCodeBuddy(ctx, env);
    case "minimax":
      return executeMiniMax(ctx, env);
    case "qoder":
    case "qoder-cn":
      return executeQoder(ctx, env);
    case "trae-cn":
      if (ctx.manualFleet && ctx.deps?.oncePerDesktopClaim)
        return ctx.deps.oncePerDesktopClaim(() => executeTrae(ctx, env));
      return executeTrae(ctx, env);
    case "relay":
      return executeRelay(ctx, env);
    default:
      return makeRecord(ctx, null, "unsupported", {
        message: "Daily check-in is not supported for this account.",
      });
  }
}

// The desktop flag only describes TRAE. Ordinary fleet dispatch sends
// mode=claim without that flag, and scheduled jobs identify their source.
function isManualClaim(payload) {
  return (
    !payload.scheduledBy &&
    !payload.replicaOf &&
    payload.mode !== "inspect" &&
    (payload.mode === "claim" || payload.manualFleet === true || Boolean(payload.providerId))
  );
}

function manualDesktopSweep(payload, mode, account, providers) {
  return payload.manualFleet === true && mode === "claim" && !payload.providerId &&
    !payload.scheduledBy && !payload.replicaOf && account.id === "desktop-trae-cn" &&
    Object.hasOwn(providers, account.id) && providers[account.id]?.enabled !== false;
}

function readCheckinSeed(seed) {
  const completed = new Map();
  for (const [key, value] of Object.entries(asRow(seed))) {
    if (!value || typeof value !== "object") continue;
    if (key.startsWith("minimax:") && isLegacyMiniMaxReceipt(value, "minimax")) continue;
    completed.set(key, value);
  }
  return completed;
}

/**
 * Standalone entry point executed on remote hosts (via terminal runner or one-shot provider)
 * without requiring the plugin to be installed on the target host.
 */
export async function runRemoteCheckin(payload, deps) {
  const now = deps?.now ? deps.now() : new Date();
  const timezone = asString(payload?.timezone) || checkinSchedule.timezone;
  const dayKey = asString(payload?.dayKey) || formatDayKey(now, timezone);
  const mode = payload?.mode === "inspect" ? "inspect" : "claim";
  const hostLabel = asString(payload?.hostLabel);
  const providers = asRow(payload?.providers);
  const rawAccounts = Array.isArray(payload?.accounts) ? payload.accounts : [];
  const targetProviderId = asString(payload?.providerId);

  const completedByDedupKey = readCheckinSeed(payload?.completedByDedupKey);

  const targets = targetProviderId
    ? rawAccounts.filter((acc) => acc && acc.id === targetProviderId)
    : rawAccounts.filter((acc) => acc && acc.enabled !== false);

  const results = [];
  for (const account of targets) {
    if (account.nativeLogin && !(await hasNativeCheckinLogin(account, deps, providers))) continue;
    const providerCfg = asRow(providers[account.id]);
    if (providerCfg.enabled === false) continue;
    const env = asStringRecord(providerCfg.env);
    const ctx = {
      account,
      config: providerCfg,
      desktopProbe: payload.desktopProbe,
      manualFleet: manualDesktopSweep(payload, mode, account, providers),
      manualClaim: isManualClaim(payload),
      scheduled: Boolean(payload.scheduledBy),
      dayKey,
      timezone,
      mode,
      hostLabel,
      completedByDedupKey,
      deps,
    };
    let record;
    try {
      record = await executeSingleRemoteAccount(ctx, env);
    } catch (err) {
      const cap = getAccountCheckinCapability(account, env);
      record = makeRecord(ctx, cap.kind, "error", {
        message: err instanceof Error ? err.message : String(err),
      });
    }
    if (
      record.dedupKey &&
      (["pending", "claimed", "already_checked_in", "no_campaign"].includes(record.status) ||
        record.awaitingConfirmation ||
        (record.providerKind === "trae-cn" && isTraeBusy(record.message))) &&
      completedByDedupKey.get(record.dedupKey)?.status !== "claimed"
    ) {
      completedByDedupKey.set(record.dedupKey, { ...record, ...(hostLabel ? { hostLabel } : {}) });
    }
    if (mode === "claim") await deps?.onRecord?.(record);
    results.push(record);
  }
  return results;
}

// A terminal job, an ACP one-shot retry and the local scheduler are separate
// processes. Serialize them on the target, including reads of prior receipts.
async function lockOwnerGone(lock) {
  const pid = Number(await readFile(lock, "utf8").catch(() => ""));
  if (!Number.isSafeInteger(pid) || pid < 1) {
    const info = await stat(lock).catch(() => null);
    return info && Date.now() - info.mtimeMs > 60000;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

export async function withCheckinLock(home, run) {
  return withHostLock(home, "checkin.lock", 15_000, run);
}

// Registering a temporary provider and refreshing its snapshot can start two
// processes. Keep a bounded set of receipts so late probes do not reinstall,
// open a second window or replay a claim before the IDE flushes its account ID.
// A new manual request always rechecks the current IDE.
export async function withDesktopSetup(home, requestId, run) {
  return withHostLock(home, "trae-setup.lock", 135_000, async () => {
    const file = path.join(home, "plugin-data", "provider-accounts", "trae-setup.json");
    const recent = await readJsonFile(file);
    const entries = Array.isArray(recent?.entries) ? recent.entries.slice(-8) : [];
    const existing = entries.find((entry) => entry?.id === requestId);
    if (existing) return existing.result;
    const result = await run();
    await writeJsonAtomic(file, { entries: [...entries.slice(-7), { id: requestId, result }] });
    return result;
  });
}

async function withHostLock(home, name, timeoutMs, run) {
  const dir = path.join(home, "plugin-data", "provider-accounts");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, name);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (await lockOwnerGone(lock)) {
        await rm(lock, { force: true });
        continue;
      }
      if (Date.now() > deadline)
        throw new Error("Another check-in is still running.", { cause: error });
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  try {
    return await run();
  } finally {
    await rm(lock, { force: true });
  }
}

function scheduledTargets(config, state, payload, now) {
  const inst = config.plugins?.["provider-accounts"];
  if (config.pluginsEnabled === false || inst?.enabled === false) return [];
  if (state.enabled === false) return [];
  const disabled = state.disabledAccountIds ?? [];
  const allowed = (account) =>
    !disabled.includes(account.id) &&
    (!account.nativeLogin || !nativeLoginPaused(account, disabled));
  // Standalone machines have no plugin settings. An abandoned provider can
  // still be probed on restart and must never rewrite today's receipt file.
  if (!inst) {
    const timezone = payload.timezone || checkinSchedule.timezone;
    return formatDayKey(now, timezone) === payload.dayKey ? payload.accounts.filter(allowed) : [];
  }
  const owner = inst.distribution;
  if (owner?.kind !== "replica" || owner.sourceServerId !== payload.scheduledBy) return [];
  const timezone = state.timezone || checkinSchedule.timezone;
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).format(now);
  if (time < (state.scheduleTime || checkinSchedule.schedule) || formatDayKey(now, timezone) !== payload.dayKey)
    return [];
  return payload.accounts.filter(allowed);
}

// v1.4.23 could set verified from POST alone. Its aliases were saved as
// already_checked_in, so both forms need a fresh independent status read.
function isLegacyMiniMaxReceipt(record, kind = record.providerKind) {
  return (
    kind === "minimax" &&
    !record.miniMaxStatusConfirmed &&
    (record.status === "claimed" || record.status === "already_checked_in")
  );
}

// Same precedence as preferConfirmation in shared/checkin-schedule.ts. This
// runner is also deployed as a standalone file on hosts without the plugin.
function preferConfirmation(previous, next) {
  if (!previous) return true;
  if (next.providerKind !== "minimax" || !previous.awaitingConfirmation) return false;
  if (previous.miniMaxRetryAt === null && next.miniMaxRetryAt !== null) return false;
  if (next.miniMaxRetryAt === null && previous.miniMaxRetryAt !== null) return true;
  if (next.miniMaxRetryAt === undefined && previous.miniMaxRetryAt !== undefined) return false;
  if (next.miniMaxRetryAt !== undefined && previous.miniMaxRetryAt === undefined) return true;
  if (next.miniMaxManualRetryAt !== previous.miniMaxManualRetryAt) {
    return (next.miniMaxManualRetryAt ?? "") > (previous.miniMaxManualRetryAt ?? "");
  }
  return next.checkedAt > (previous.checkedAt ?? "");
}

// A protected WorkBuddy profile can still prove its UID. Both runners
// resolve the current identity before consulting this map.
export function canUseCheckinReceipt(record, mode) {
  if (isLegacyMiniMaxReceipt(record)) return false;
  return (
    mode !== "inspect" ||
    record.providerKind === "codebuddy" ||
    record.miniMaxStatusConfirmed === true
  );
}

function hasPendingSubmission(record) {
  return (
    record.awaitingConfirmation ||
    (isLegacyMiniMaxReceipt(record) && record.status === "claimed" && !record.verified)
  );
}

function addReceipt(seed, record, mode, scheduledAt) {
  if (!record.dedupKey) return;
  if (hasPendingSubmission(record)) {
    if (preferConfirmation(seed[record.dedupKey], record)) {
      seed[record.dedupKey] = {
        status: "error",
        awaitingConfirmation: true,
        dayKey: record.dayKey,
        checkedAt: record.checkedAt,
        miniMaxRetryAt: record.miniMaxRetryAt,
        miniMaxManualRetryAt: record.miniMaxManualRetryAt,
        miniMaxDesktopPending: record.miniMaxDesktopPending,
        message:
          record.status === "error" ? (record.miniMaxClaimMessage ?? record.message) : undefined,
      };
    }
    return;
  }
  if (!canUseCheckinReceipt(record, mode)) return;
  if (
    scheduledAt !== undefined &&
    record.providerKind === "trae-cn" &&
    isTraeBusy(record.message)
  ) {
    const age = scheduledAt - Date.parse(record.checkedAt);
    if (age >= 0 && age < checkinSchedule.manualMinutes * 60_000) seed[record.dedupKey] ??= record;
    return;
  }
  if (
    record.status === "already_checked_in" &&
    record.providerKind?.startsWith("qoder") &&
    record.rewardAmount === undefined
  )
    return;
  if (record.status === "claimed" || record.status === "already_checked_in")
    seed[record.dedupKey] = record;
}

async function writeReceipt(file, records, result) {
  const prior = records[result.providerId];
  if (
    prior?.status === "claimed" &&
    !isLegacyMiniMaxReceipt(prior) &&
    result.status === "already_checked_in" &&
    prior.dedupKey === result.dedupKey
  )
    return;
  records[result.providerId] = result;
  await writeJsonAtomic(file, records);
}

async function writeJsonAtomic(file, records) {
  const tmp = file + "." + process.pid + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(records), { mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

function isExpiredCheckinProbe(payload, deps) {
  const env = deps?.env ?? process.env;
  const marker = /^PASEO_CK_B_([a-z0-9]{8})[a-z0-9]{6}:$/.exec(env.PASEO_CK_B ?? "");
  if (!marker && payload.expiresAt === undefined) return false;
  // Pre-upgrade commands already stored in config.json have no explicit expiry.
  const expires =
    marker && payload.expiresAt === undefined
      ? Number.parseInt(marker[1], 36) + 15 * 60_000
      : payload.expiresAt;
  const now = deps?.now?.() ?? new Date();
  return (
    !Number.isFinite(expires) ||
    now.getTime() >= expires ||
    (payload.dayKey && payload.dayKey !== formatDayKey(now, payload.timezone))
  );
}

export async function runRemoteCheckinOnHost(home, payload, deps) {
  if (isExpiredCheckinProbe(payload, deps)) return [];
  return withCheckinLock(home, async () => {
    const dir = path.join(home, "plugin-data", "provider-accounts");
    const file = path.join(dir, "checkin-remote.json");
    const config = JSON.parse(await readFile(path.join(home, "config.json"), "utf8"));
    const stateFile = path.join(dir, "checkin-state.json");
    const state = existsSync(stateFile) ? JSON.parse(await readFile(stateFile, "utf8")) : {};
    const now = deps?.now?.() ?? new Date();
    if (isExpiredCheckinProbe(payload, deps)) return [];
    const accounts = payload.scheduledBy
      ? scheduledTargets(config, state, payload, now)
      : payload.accounts;
    if (!accounts.length) return [];
    const providers = config.agents?.providers ?? config.providers ?? {};
    const records = Object.create(null);
    const completedByDedupKey = { ...payload.completedByDedupKey };
    for (const record of [
      ...Object.values(asRow(state.records)),
      ...Object.values(asRow(await readJsonFile(file))),
    ]) {
      if (record?.dayKey !== payload.dayKey) continue;
      addReceipt(
        completedByDedupKey,
        record,
        payload.mode,
        payload.scheduledBy ? now.getTime() : undefined,
      );
      if (!records[record.providerId] || record.checkedAt > records[record.providerId].checkedAt) {
        records[record.providerId] = record;
      }
    }
    return runRemoteCheckin(
      { ...payload, accounts, providers, completedByDedupKey },
      {
        ...deps,
        oncePerDesktopClaim: /^claim-[a-z0-9]{1,40}$/i.test(payload.desktopRequestId ?? "")
          ? (run) => withDesktopSetup(home, payload.desktopRequestId, run)
          : undefined,
        onRecord: (result) => writeReceipt(file, records, result),
      },
    );
  });
}
