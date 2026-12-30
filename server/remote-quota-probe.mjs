import { ensureSyncedAntigravityAuth } from "./antigravity-storage.mjs";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ONE_API_QUOTA_PER_USD = 500_000;
const RELAY_CHECKIN_TOKEN_ENV = "PASEO_RELAY_CHECKIN_TOKEN";
const RELAY_CHECKIN_USER_ENV = "PASEO_RELAY_CHECKIN_USER";

const CLAUDE_PAGE = "https://claude.ai/settings/usage";
const CLAUDE_CONSOLE_PAGE = "https://platform.claude.com/usage";
const GOOGLE_PAGE = "https://antigravity.google/docs/cli/commands/usage";
const STUDIO_PAGE = "https://aistudio.google.com/rate-limit";
const OPENAI_BILLING_PAGE = "https://platform.openai.com/settings/organization/billing/overview";

const KIMI_AI_SLOT = `kimi-code-env-${createHash("sha256")
  .update(JSON.stringify({ oauthHost: "https://auth.kimi.ai", baseUrl: "https://api.kimi.ai/coding/v1" }))
  .digest("hex")
  .slice(0, 16)}`;

const MINIMAX_REGIONS = {
  cn: {
    api: "https://api.minimaxi.com",
    agentApi: "https://agent.minimaxi.com",
    oauthQuota:
      "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode",
    usage: "https://platform.minimaxi.com/user-center/payment/token-plan",
  },
  global: {
    api: "https://api.minimax.io",
    agentApi: "https://agent.minimax.io",
    oauthQuota:
      "https://platform.minimax.io/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode",
    usage: "https://platform.minimax.io/user-center/payment/token-plan",
  },
};

const MINIMAX_OFFICIAL_ORIGINS = new Map([
  [MINIMAX_REGIONS.cn.api, "cn"],
  [MINIMAX_REGIONS.global.api, "global"],
  ["https://agent.minimax.cn", "cn"],
  ["https://agent.minimaxi.com", "cn"],
  ["https://www.minimaxi.com", "cn"],
  ["https://platform.minimaxi.com", "cn"],
  ["https://agent.minimax.io", "global"],
  ["https://platform.minimax.io", "global"],
]);

const noValue = { remainingPct: null, resetsAt: null };

function empty(status, usageUrl) {
  return { status, remainingPct: null, resetsAt: null, ...(usageUrl ? { usageUrl } : {}) };
}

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

function asNum(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function asPct(value) {
  const n = asNum(value);
  return n !== undefined && n >= 0 && n <= 100 ? n : undefined;
}

function roundUsd(value) {
  return Number(Math.max(0, value).toFixed(4));
}

function parseIsoDate(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value > 1e12 ? value : value * 1000).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  }
  return undefined;
}

const MIN_PLAN_EXPIRY_MS = Date.UTC(2000, 0, 1);

function parsePlanExpiryDate(value) {
  const iso = parseIsoDate(value);
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms >= MIN_PLAN_EXPIRY_MS ? iso : undefined;
}

function decodeJwtPayload(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const norm = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(
      Buffer.from(norm + "=".repeat((4 - (norm.length % 4)) % 4), "base64").toString("utf8"),
    );
  } catch {
    return null;
  }
}

function pickBestZaiSubscription(data) {
  if (!Array.isArray(data) || data.length === 0) return null;
  let best = null;
  for (const item of data) {
    const sub = asRow(item);
    if (!Object.keys(sub).length) continue;
    const statusText = typeof sub.status === "string" ? sub.status.trim().toUpperCase() : "";
    const inactive =
      statusText === "EXPIRED" ||
      statusText === "INVALID" ||
      statusText === "CANCELLED" ||
      statusText === "CANCELED" ||
      statusText === "INACTIVE";
    const planExpiresAt = parsePlanExpiryDate(
      sub.endTime ??
        sub.expireTime ??
        sub.validUntil ??
        sub.end_time ??
        sub.expires_at ??
        sub.expire_at,
    );
    const expiryMs = planExpiresAt ? Date.parse(planExpiresAt) : -Infinity;
    if (
      !best ||
      (best.inactive && !inactive) ||
      (best.inactive === inactive && expiryMs > best.expiryMs)
    ) {
      best = { inactive, expiryMs, planExpiresAt };
    }
  }
  if (!best) return null;
  return {
    expired: best.inactive,
    ...(best.planExpiresAt ? { planExpiresAt: best.planExpiresAt } : {}),
  };
}

function expandHome(rawPath) {
  const trimmed = (rawPath || "").trim();
  if (!trimmed) return "";
  const home = os.homedir();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(home, trimmed.slice(2));
  }
  return trimmed;
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

function decodePortableLoginPayload(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const json = Buffer.from(raw.trim(), "base64").toString("utf8");
    const parsed = JSON.parse(json);
    return asRow(parsed);
  } catch {
    return null;
  }
}

function parseJsonFromStdout(stdout) {
  const trimmed = String(stdout || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error("No JSON payload found in stdout");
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

async function getThroughProxy(endpoint, headers, proxy, method, serializedBody) {
  if (
    !["https:", "http:", "socks:", "socks5:", "socks5h:", "socks4:", "socks4a:"].includes(
      new URL(proxy).protocol,
    )
  ) {
    throw new Error("Invalid account proxy");
  }
  const launch = execFileAsync(
    process.platform === "win32" ? "curl.exe" : "curl",
    [
      "--disable",
      "--proto",
      "=https",
      "--silent",
      "--max-time",
      "9",
      "--noproxy",
      "",
      "--header",
      "@-",
      ...(method === "POST" ? ["--data-binary", serializedBody ?? "{}"] : []),
      "--write-out",
      "\n%{http_code}",
      endpoint,
    ],
    {
      env: { ...process.env, https_proxy: proxy, HTTPS_PROXY: proxy },
      timeout: 11000,
      maxBuffer: 256 * 1024,
    },
  );
  launch.child?.stdin?.on("error", () => {});
  launch.child?.stdin?.end(
    Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}\n`)
      .join(""),
  );
  const { stdout } = await launch;
  const end = stdout.lastIndexOf("\n");
  const status = Number(stdout.slice(end + 1));
  if (status < 200 || status >= 300) return { status, body: null };
  try {
    return { status, body: JSON.parse(stdout.slice(0, end)) };
  } catch {
    return { status, body: null };
  }
}

async function getQuotaJson(
  endpoint,
  token,
  route,
  extraHeaders = {},
  method = "GET",
  body = undefined,
) {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Invalid quota endpoint");
  }
  const headers = {
    ...extraHeaders,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    Accept: "application/json",
  };
  const serializedBody =
    method === "POST" ? (body === undefined ? "{}" : JSON.stringify(body)) : undefined;
  if (method === "POST") headers["Content-Type"] = "application/json";
  const proxy = await resolveAccountProxy(route);
  if (proxy) return getThroughProxy(endpoint, headers, proxy, method, serializedBody);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8500);
  try {
    const response = await fetch(endpoint, {
      redirect: "error",
      signal: controller.signal,
      method,
      ...(method === "POST" ? { body: serializedBody } : {}),
      headers,
    });
    if (!response.ok) return { status: response.status, body: null };
    try {
      return { status: response.status, body: await response.json() };
    } catch {
      return { status: response.status, body: null };
    }
  } finally {
    clearTimeout(timeout);
  }
}

function summarizeWindows(windows, usageUrl) {
  const pcts = windows.flatMap((w) => (w.remainingPct === undefined ? [] : [w.remainingPct]));
  if (!pcts.length) return empty("unknown", usageUrl);
  const remainingPct = Math.min(...pcts);
  const limiting = windows.filter((w) => w.remainingPct === remainingPct);
  const resetsAt =
    limiting.length > 0 && limiting.every((w) => w.resetsAt)
      ? (limiting
          .map((w) => w.resetsAt)
          .sort()
          .at(-1) ?? null)
      : null;
  return {
    status: remainingPct === 0 ? "exhausted" : "available",
    remainingPct,
    resetsAt,
    windows,
    ...(usageUrl ? { usageUrl } : {}),
  };
}

function parseGlmLimitWindows(body) {
  const root = asRow(body);
  if (root.success !== true) return null;
  const data = asRow(root.data);
  if (!Array.isArray(data.limits)) return null;
  const windows = [];
  for (const rawEntry of data.limits) {
    const entry = asRow(rawEntry);
    const usage = asNum(entry.usage);
    const remaining = asNum(entry.remaining);
    const currentValue = asNum(entry.currentValue);
    const totalFromParts =
      remaining !== undefined && currentValue !== undefined ? remaining + currentValue : undefined;
    const total = totalFromParts !== undefined && totalFromParts > 0 ? totalFromParts : usage;
    let remainingPct;
    if (total !== undefined && total > 0) {
      if (remaining !== undefined && remaining >= 0 && remaining <= total) {
        remainingPct = Math.max(0, Math.min(100, Number(((remaining * 100) / total).toFixed(2))));
      } else if (currentValue !== undefined && currentValue >= 0 && currentValue <= total) {
        remainingPct = Math.max(
          0,
          Math.min(100, Number((((total - currentValue) * 100) / total).toFixed(2))),
        );
      }
    }
    if (remainingPct === undefined) {
      const usedPct = asNum(entry.percentage);
      if (usedPct !== undefined && usedPct >= 0 && usedPct <= 100) {
        remainingPct = Math.max(0, Math.min(100, Number((100 - usedPct).toFixed(2))));
      }
    }
    if (remainingPct === undefined) continue;
    const type = typeof entry.type === "string" ? entry.type : "";
    const num = asNum(entry.number);
    let label = type || "GLM";
    if (type === "TOKENS_LIMIT") {
      label = num === 5 ? "5h" : num === 7 ? "7d" : num !== undefined ? `${num}h` : "Tokens";
    } else if (type === "MCP_LIMIT" || type === "TIME_LIMIT") {
      label = "MCP";
    }
    const resetsAt = parseIsoDate(entry.nextResetTime);
    const computedRemaining =
      remaining !== undefined && remaining >= 0
        ? remaining
        : total !== undefined && currentValue !== undefined && currentValue >= 0 && currentValue <= total
          ? total - currentValue
          : undefined;
    windows.push({
      label,
      remainingPct,
      ...(computedRemaining !== undefined && total !== undefined && total > 0
        ? { remaining: computedRemaining, limit: total }
        : {}),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return windows;
}

async function readGlmOrZaiQuota(route, token, region) {
  const origin = region === "intl" ? "https://api.z.ai" : "https://open.bigmodel.cn";
  const usageUrl =
    region === "intl"
      ? "https://z.ai/manage-apikey/subscription"
      : "https://bigmodel.cn/usercenter/glm-coding/usage";
  let limitResult = null;
  try {
    const res = await getQuotaJson(`${origin}/api/monitor/usage/quota/limit`, token, route);
    if (res.status === 401 || res.status === 403) return empty("unavailable", usageUrl);
    if (res.status >= 200 && res.status < 300) {
      const root = asRow(res.body);
      if (root.success === false) {
        const code = asNum(root.code);
        const msg = typeof root.msg === "string" ? root.msg : "";
        if (code === 401 || code === 1001 || /auth|token|鉴权|授权|未登录/i.test(msg)) {
          return empty("unavailable", usageUrl);
        }
      }
      const windows = parseGlmLimitWindows(res.body);
      if (windows && windows.length > 0) limitResult = summarizeWindows(windows, usageUrl);
    }
  } catch {
    // Fall through to Z.AI subscription list fallback.
  }
  if (region === "intl") {
    try {
      const subRes = await getQuotaJson("https://api.z.ai/api/biz/subscription/list", token, route);
      if (subRes.status === 401 || subRes.status === 403) {
        return limitResult ?? empty("unavailable", usageUrl);
      }
      if (subRes.status >= 200 && subRes.status < 300) {
        const picked = pickBestZaiSubscription(asRow(subRes.body).data);
        if (limitResult) {
          return picked?.planExpiresAt
            ? { ...limitResult, planExpiresAt: picked.planExpiresAt }
            : limitResult;
        }
        if (!picked) return empty("unavailable", usageUrl);
        return {
          ...empty(picked.expired ? "exhausted" : "available", usageUrl),
          ...(picked.planExpiresAt ? { planExpiresAt: picked.planExpiresAt } : {}),
        };
      }
    } catch {
      if (limitResult) return limitResult;
      return empty("unknown", usageUrl);
    }
  }
  if (limitResult) return limitResult;
  return empty("unknown", usageUrl);
}

function parseKimiCodingQuotaBody(body, usageUrl) {
  const data = asRow(body);
  const limits = Array.isArray(data.limits) ? data.limits : [];
  const entries = [...(data.usage ? [{ detail: data.usage }] : []), ...limits];
  const windows = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = asRow(entries[i]);
    const detail = asRow(entry.detail);
    const source = asNum(detail.limit) !== undefined ? detail : entry;
    const limit = asNum(source.limit);
    const used = asNum(source.used);
    const remaining =
      asNum(source.remaining) ?? (limit !== undefined && used !== undefined ? limit - used : undefined);
    if (
      limit === undefined ||
      limit <= 0 ||
      remaining === undefined ||
      remaining < 0 ||
      remaining > limit
    ) {
      continue;
    }
    const win = asRow(entry.window);
    const duration = asNum(win.duration ?? entry.duration ?? source.duration);
    const unit =
      typeof win.timeUnit === "string"
        ? win.timeUnit
        : typeof entry.timeUnit === "string"
          ? entry.timeUnit
          : undefined;
    const label =
      duration && unit
        ? `${duration} ${unit.replace(/^TIME_UNIT_/i, "").toLowerCase()}`
        : i === 0 && data.usage
          ? "Kimi Code"
          : `Limit ${i + 1}`;
    const resetsAt = parseIsoDate(source.resetTime ?? source.reset_time ?? source.resetAt ?? source.reset_at);
    windows.push({
      label,
      remainingPct: Number(((remaining * 100) / limit).toFixed(2)),
      remaining,
      limit,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return summarizeWindows(windows, usageUrl);
}

function summarizeMiniMax(body, usageUrl, allowUsageCountAsRemaining = false) {
  const root = asRow(body);
  const code = asNum(asRow(root.base_resp).status_code);
  if (code === 2062) return empty("unsupported", usageUrl);
  if (code && code !== 0) return empty("unknown", usageUrl);
  const remains = Array.isArray(root.model_remains) ? root.model_remains : [];
  const groups = [];
  for (const rawRow of remains) {
    const r = asRow(rawRow);
    const name = typeof r.model_name === "string" && r.model_name.trim() ? r.model_name.trim() : "MiniMax";
    const intervalStatus = asNum(r.current_interval_status);
    const weeklyStatus = asNum(r.current_weekly_status);
    const intervalTotal = asNum(r.current_interval_total_count);
    const intervalUsage = asNum(r.current_interval_usage_count);
    const weeklyTotal = asNum(r.current_weekly_total_count);
    const weeklyUsage = asNum(r.current_weekly_usage_count);
    const intervalPct =
      asNum(r.current_interval_remaining_percent) ??
      (allowUsageCountAsRemaining && intervalTotal && intervalTotal > 0 && intervalUsage !== undefined
        ? Math.max(0, Math.min(100, (intervalUsage * 100) / intervalTotal))
        : undefined);
    const weeklyPct =
      asNum(r.current_weekly_remaining_percent) ??
      (allowUsageCountAsRemaining && weeklyTotal && weeklyTotal > 0 && weeklyUsage !== undefined
        ? Math.max(0, Math.min(100, (weeklyUsage * 100) / weeklyTotal))
        : undefined);
    const endTime = asNum(r.end_time);
    const weeklyEndTime = asNum(r.weekly_end_time);
    const gWindows = [];
    if (intervalStatus !== 3 && intervalPct !== undefined && intervalPct >= 0 && intervalPct <= 100) {
      gWindows.push({
        label: `${name} · 5h`,
        remainingPct: Math.round(intervalPct * 100) / 100,
        ...(endTime && endTime > 0 && endTime <= 8.64e15
          ? { resetsAt: new Date(endTime).toISOString() }
          : {}),
      });
    }
    if (weeklyStatus !== 3 && weeklyPct !== undefined && weeklyPct >= 0 && weeklyPct <= 100) {
      gWindows.push({
        label: `${name} · 7d`,
        remainingPct: Math.round(weeklyPct * 100) / 100,
        ...(weeklyEndTime && weeklyEndTime > 0 && weeklyEndTime <= 8.64e15
          ? { resetsAt: new Date(weeklyEndTime).toISOString() }
          : {}),
      });
    }
    groups.push({ windows: gWindows, unlimited: intervalStatus === 3 && weeklyStatus === 3 });
  }
  const windows = groups.flatMap((g) => g.windows);
  if (!windows.length && !groups.some((g) => g.unlimited)) return empty("unknown", usageUrl);
  const exhausted = groups.length > 0 && groups.every((g) => g.windows.some((w) => w.remainingPct === 0));
  const knownAvailable = groups.some(
    (g) => g.unlimited || (g.windows.length > 0 && g.windows.every((w) => (w.remainingPct ?? 0) > 0)),
  );
  const total =
    groups.length === 1 && windows.length ? Math.min(...windows.map((w) => w.remainingPct)) : null;
  const limiting = windows.filter((w) => w.remainingPct === total);
  const resetsAt =
    limiting.length > 0 && limiting.every((w) => w.resetsAt)
      ? (limiting
          .map((w) => w.resetsAt)
          .sort()
          .at(-1) ?? null)
      : null;
  return {
    status: exhausted ? "exhausted" : knownAvailable ? "available" : "unknown",
    remainingPct: exhausted ? 0 : total,
    resetsAt,
    windows,
    usageUrl,
  };
}

async function readApiBalance(baseUrl, apiKey, route) {
  if (!baseUrl || !apiKey) return null;
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  const host = url.hostname;
  if (host === "open.bigmodel.cn") return readGlmOrZaiQuota(route, apiKey, "cn");
  if (host === "api.z.ai") return readGlmOrZaiQuota(route, apiKey, "intl");
  if ((host === "api.minimaxi.com" || host === "api.minimax.io") && apiKey.startsWith("sk-cp-")) {
    const usageUrl =
      host === "api.minimaxi.com" ? MINIMAX_REGIONS.cn.usage : MINIMAX_REGIONS.global.usage;
    try {
      const res = await getQuotaJson(new URL("/v1/token_plan/remains", url.origin).href, apiKey, route);
      if (res.status === 401 || res.status === 403) return empty("unavailable", usageUrl);
      return res.status === 200 ? summarizeMiniMax(res.body, usageUrl, false) : empty("unknown", usageUrl);
    } catch {
      return empty("unknown", usageUrl);
    }
  }
  if ((host === "api.kimi.com" || host === "api.kimi.ai") && /^\/coding(?:\/|$)/.test(url.pathname)) {
    const usageUrl = "https://www.kimi.com/code/console";
    try {
      const res = await getQuotaJson(new URL("/coding/v1/usages", url.origin).href, apiKey, route);
      if (res.status === 401 || res.status === 403) return empty("unavailable", usageUrl);
      return res.status === 200 ? parseKimiCodingQuotaBody(res.body, usageUrl) : empty("unknown", usageUrl);
    } catch {
      return empty("unknown", usageUrl);
    }
  }
  let endpoint;
  let usageUrl;
  if (host === "api.deepseek.com") {
    endpoint = "/user/balance";
    usageUrl = "https://platform.deepseek.com/usage";
  } else if (host === "api.moonshot.cn" || host === "api.moonshot.ai") {
    endpoint = "/v1/users/me/balance";
    usageUrl = host.endsWith(".cn")
      ? "https://platform.kimi.com/console/account"
      : "https://platform.kimi.ai/console/account";
  } else if (host === "openrouter.ai") {
    endpoint = "/api/v1/credits";
    usageUrl = "https://openrouter.ai/settings/credits";
  } else if (host === "api.siliconflow.cn" || host === "api.siliconflow.com") {
    endpoint = "/v1/user/info";
    usageUrl = host.endsWith(".cn")
      ? "https://cloud.siliconflow.cn/account/ak"
      : "https://cloud.siliconflow.com/account/ak";
  } else {
    return null;
  }
  try {
    const res = await getQuotaJson(new URL(endpoint, url.origin).href, apiKey, route);
    if (res.status < 200 || res.status >= 300) {
      const errStatus =
        res.status === 401 || res.status === 403
          ? host === "openrouter.ai"
            ? "unsupported"
            : "unavailable"
          : "unknown";
      return empty(errStatus, usageUrl);
    }
    const body = asRow(res.body);
    if (host === "api.deepseek.com") {
      const infos = Array.isArray(body.balance_infos) ? body.balance_infos : [];
      const balances = infos
        .map((b) => {
          const item = asRow(b);
          const amount = asNum(item.total_balance);
          const currency = item.currency === "CNY" || item.currency === "USD" ? item.currency : null;
          return currency && amount !== undefined ? { currency, amount } : null;
        })
        .filter(Boolean);
      if (!balances.length) return empty("unknown", usageUrl);
      const available =
        typeof body.is_available === "boolean"
          ? body.is_available
          : balances.some((b) => b.amount > 0);
      return { ...noValue, status: available ? "available" : "exhausted", balances };
    }
    if (host === "openrouter.ai") {
      const d = asRow(body.data);
      const totalCredits = asNum(d.total_credits);
      const totalUsage = asNum(d.total_usage);
      if (totalCredits === undefined || totalUsage === undefined) return empty("unknown", usageUrl);
      const amount = Number((totalCredits - totalUsage).toPrecision(15));
      return {
        ...noValue,
        status: amount > 0 ? "available" : "exhausted",
        balances: [{ currency: "USD", amount }],
      };
    }
    if (host === "api.siliconflow.cn" || host === "api.siliconflow.com") {
      const d = asRow(body.data);
      const val = asNum(d.totalBalance ?? d.balance);
      if (val === undefined) return empty("unknown", usageUrl);
      return {
        ...noValue,
        status: val > 0 ? "available" : "exhausted",
        balances: [{ currency: host.endsWith(".cn") ? "CNY" : "USD", amount: val }],
      };
    }
    if (body.code !== 0) return empty("unknown", usageUrl);
    const avail = asNum(asRow(body.data).available_balance);
    if (avail === undefined) return empty("unknown", usageUrl);
    return {
      ...noValue,
      status: avail > 0 ? "available" : "exhausted",
      balances: [{ currency: host.endsWith(".cn") ? "CNY" : "USD", amount: avail }],
    };
  } catch {
    return empty("unknown", usageUrl);
  }
}

function buildRelayCheckinAuth(rawToken) {
  const trimmed = rawToken.trim();
  if (/^bearer\s+/i.test(trimmed)) {
    return { token: trimmed.replace(/^bearer\s+/i, "").trim(), extraHeaders: {} };
  }
  if (/^cookie\s*:/i.test(trimmed)) {
    return { token: "", extraHeaders: { Cookie: trimmed.replace(/^cookie\s*:/i, "").trim() } };
  }
  if (trimmed.includes(";") && /(?:^|;\s*)[a-zA-Z0-9_.-]+=[^;]/.test(trimmed)) {
    return { token: "", extraHeaders: { Cookie: trimmed } };
  }
  const eqIdx = trimmed.indexOf("=");
  if (
    eqIdx > 0 &&
    eqIdx < trimmed.length - 1 &&
    !/^sk-/i.test(trimmed) &&
    /^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(trimmed.slice(0, eqIdx)) &&
    !/^=+$/.test(trimmed.slice(eqIdx))
  ) {
    return { token: "", extraHeaders: { Cookie: trimmed } };
  }
  return { token: trimmed, extraHeaders: {} };
}

function parseRelayTokenUsage(body, usageUrl) {
  const root = asRow(body);
  if (root.code === false || root.success === false) return null;
  const data = asRow(root.data ?? root);
  const planExpiresAt = parsePlanExpiryDate(data.expires_at);
  if (data.unlimited_quota === true) {
    return {
      ...empty("available", usageUrl),
      ...(planExpiresAt ? { resetsAt: planExpiresAt, planExpiresAt } : {}),
    };
  }
  const available = asNum(data.total_available);
  const granted = asNum(data.total_granted);
  const used = asNum(data.total_used);
  const remainingUnits =
    available !== undefined
      ? available
      : granted !== undefined && used !== undefined
        ? Math.max(0, granted - used)
        : undefined;
  if (remainingUnits === undefined || remainingUnits < 0) return null;
  const usd = roundUsd(remainingUnits / ONE_API_QUOTA_PER_USD);
  const remainingPct =
    granted !== undefined && granted > 0
      ? Math.max(0, Math.min(100, Number(((remainingUnits * 100) / granted).toFixed(2))))
      : null;
  const resetsAt = planExpiresAt ?? null;
  return {
    status: remainingUnits > 0 ? "available" : "exhausted",
    remainingPct,
    resetsAt,
    balances: [{ currency: "USD", amount: usd }],
    usageUrl,
    ...(planExpiresAt ? { planExpiresAt } : {}),
  };
}

function parseRelaySelfQuota(body, usageUrl) {
  const root = asRow(body);
  if (root.success === false) return null;
  const data = asRow(root.data);
  const quota = asNum(data.quota);
  if (quota === undefined || quota < 0) return null;
  const used = asNum(data.used_quota);
  const usd = roundUsd(quota / ONE_API_QUOTA_PER_USD);
  const total = used !== undefined && used >= 0 ? quota + used : undefined;
  const remainingPct =
    total && total > 0 ? Math.max(0, Math.min(100, Number(((quota * 100) / total).toFixed(2)))) : null;
  const planExpiresAt = parsePlanExpiryDate(data.expires_at ?? data.expired_time);
  return {
    status: quota > 0 ? "available" : "exhausted",
    remainingPct,
    resetsAt: null,
    balances: [{ currency: "USD", amount: usd }],
    usageUrl,
    ...(planExpiresAt ? { planExpiresAt } : {}),
  };
}

function parseSub2ApiUsage(body, usageUrl) {
  const root = asRow(body);
  if (root.success === false || root.code === false) return null;
  const data =
    root.data && typeof root.data === "object" && !Array.isArray(root.data) ? asRow(root.data) : root;
  const sub = asRow(data.subscription);
  const windows = [];
  for (const [prefix, label] of [
    ["daily", "Daily"],
    ["weekly", "Weekly"],
    ["monthly", "Monthly"],
  ]) {
    const limit = asNum(sub[`${prefix}_limit_usd`]);
    const used = asNum(sub[`${prefix}_usage_usd`]);
    if (limit !== undefined && limit > 0 && used !== undefined && used >= 0) {
      const rem = roundUsd(limit - used);
      const remainingPct = Math.max(0, Math.min(100, Number(((rem * 100) / limit).toFixed(2))));
      const resetsAt = parseIsoDate(sub[`${prefix}_window_resets_at`]);
      windows.push({
        label,
        remaining: rem,
        limit: roundUsd(limit),
        unit: "USD",
        remainingPct,
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
  }
  const remaining = asNum(data.remaining ?? data.balance ?? data.wallet_balance);
  if (remaining === undefined && windows.length === 0) return null;
  const balances =
    remaining !== undefined && remaining >= 0
      ? [{ currency: "USD", amount: roundUsd(remaining) }]
      : undefined;
  const pcts = windows.map((w) => w.remainingPct).filter((v) => v !== undefined);
  const remainingPct = pcts.length ? Math.min(...pcts) : null;
  const limiting = windows.filter((w) => w.remainingPct === remainingPct);
  const resetsAt =
    limiting.length > 0 && limiting.every((w) => w.resetsAt)
      ? (limiting
          .map((w) => w.resetsAt)
          .sort()
          .at(-1) ?? null)
      : null;
  const exhausted =
    (remaining !== undefined && remaining <= 0) ||
    (remaining === undefined && remainingPct === 0);
  const planExpiresAt = parsePlanExpiryDate(
    sub.expires_at ??
      sub.expire_at ??
      sub.end_time ??
      sub.valid_until ??
      data.expires_at ??
      data.expire_at,
  );
  return {
    status: exhausted ? "exhausted" : "available",
    remainingPct,
    resetsAt,
    ...(balances ? { balances } : {}),
    ...(windows.length ? { windows } : {}),
    usageUrl,
    ...(planExpiresAt ? { planExpiresAt } : {}),
  };
}

function formatDurationWindowLabel(mins, fallback) {
  if (!mins || !Number.isFinite(mins) || mins <= 0) return fallback;
  if (mins === 300) return "5h";
  if (mins === 10080) return "7d";
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

function parseWhamUsageBody(body, usageUrl) {
  const root = asRow(body);
  const rateLimit = asRow(root.rate_limit);
  const windows = [];
  for (const [key, fallback] of [
    ["primary_window", "5h"],
    ["secondary_window", "7d"],
  ]) {
    const win = asRow(rateLimit[key]);
    const usedPct = asPct(win.used_percent);
    if (usedPct === undefined) continue;
    const secs = asNum(win.limit_window_seconds);
    const label = formatDurationWindowLabel(secs ? Math.round(secs / 60) : undefined, fallback);
    const resetsAt = parseIsoDate(win.reset_at);
    windows.push({
      label,
      remainingPct: Math.max(0, Math.min(100, Number((100 - usedPct).toFixed(2)))),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  if (!windows.length) return null;
  const remainingPct = Math.min(...windows.map((w) => w.remainingPct));
  const limiting = windows.filter((w) => w.remainingPct === remainingPct);
  const resetsAt =
    limiting.length > 0 && limiting.every((w) => w.resetsAt)
      ? (limiting
          .map((w) => w.resetsAt)
          .sort()
          .at(-1) ?? null)
      : null;
  const credits = asRow(root.credits);
  const exhausted = remainingPct === 0 && !credits.has_credits && !credits.unlimited;
  return {
    status: exhausted ? "exhausted" : "available",
    remainingPct,
    resetsAt,
    windows,
    ...(usageUrl ? { usageUrl } : {}),
  };
}

async function readRelayAccountQuota(baseUrl, apiKey, route, env = {}) {
  if (!baseUrl) return empty("unsupported");
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    return empty("unsupported");
  }
  if (url.protocol !== "https:" || url.username || url.password) return empty("unsupported");
  const usageUrl = url.origin;

  const checkinToken = (env[RELAY_CHECKIN_TOKEN_ENV] || "").trim();
  const checkinUser = (env[RELAY_CHECKIN_USER_ENV] || "").trim();
  if (checkinToken) {
    try {
      const auth = buildRelayCheckinAuth(checkinToken);
      const headers = {
        ...auth.extraHeaders,
        ...(checkinUser
          ? {
              "New-Api-User": checkinUser,
              "Rix-Api-User": checkinUser,
              "Veloera-User": checkinUser,
            }
          : {}),
      };
      const res = await getQuotaJson(new URL("/api/user/self", url.origin).href, auth.token, route, headers);
      if (res.status >= 200 && res.status < 300) {
        const parsed = parseRelaySelfQuota(res.body, usageUrl);
        if (parsed) return parsed;
      }
    } catch {
      // Fall through to API key endpoints.
    }
  }

  if (!apiKey) return empty("unsupported", usageUrl);

  try {
    const res = await getQuotaJson(new URL("/api/usage/token", url.origin).href, apiKey, route);
    if (res.status >= 200 && res.status < 300) {
      const parsed = parseRelayTokenUsage(res.body, usageUrl);
      if (parsed) return parsed;
    }
  } catch {
    // Next endpoint.
  }

  try {
    const res = await getQuotaJson(new URL("/v1/usage", url.origin).href, apiKey, route);
    if (res.status >= 200 && res.status < 300) {
      const parsed = parseSub2ApiUsage(res.body, usageUrl);
      if (parsed) return parsed;
    }
  } catch {
    // Next endpoint.
  }

  for (const prefix of ["/v1/dashboard/billing", "/dashboard/billing"]) {
    try {
      const subRes = await getQuotaJson(new URL(`${prefix}/subscription`, url.origin).href, apiKey, route);
      if (subRes.status >= 200 && subRes.status < 300) {
        const sub = asRow(subRes.body);
        const hardLimit = asNum(sub.hard_limit_usd ?? sub.system_hard_limit_usd);
        const planExpiresAt = parsePlanExpiryDate(sub.access_until ?? sub.expires_at ?? sub.expire_at);
        if (hardLimit !== undefined && hardLimit >= 0) {
          if (hardLimit >= 1e8) {
            return {
              ...empty("available", usageUrl),
              ...(planExpiresAt ? { planExpiresAt } : {}),
            };
          }
          const now = new Date();
          const start = new Date(now.getTime() - 99 * 86400_000).toISOString().slice(0, 10);
          const end = new Date(now.getTime() + 86400_000).toISOString().slice(0, 10);
          const usageRes = await getQuotaJson(
            new URL(`${prefix}/usage?start_date=${start}&end_date=${end}`, url.origin).href,
            apiKey,
            route,
          ).catch(() => null);
          const totalCents =
            usageRes && usageRes.status >= 200 && usageRes.status < 300
              ? asNum(asRow(usageRes.body).total_usage)
              : undefined;
          const usedUsd = totalCents !== undefined && totalCents >= 0 ? totalCents / 100 : 0;
          const remainingUsd = roundUsd(hardLimit - usedUsd);
          const remainingPct =
            hardLimit > 0
              ? Math.max(0, Math.min(100, Number(((remainingUsd * 100) / hardLimit).toFixed(2))))
              : null;
          return {
            status: remainingUsd > 0 ? "available" : "exhausted",
            remainingPct,
            resetsAt: null,
            balances: [{ currency: "USD", amount: remainingUsd }],
            usageUrl,
            ...(planExpiresAt ? { planExpiresAt } : {}),
          };
        }
      }
    } catch {
      // Next path.
    }
  }

  for (const grantPath of ["/v1/dashboard/billing/credit_grants", "/dashboard/billing/credit_grants"]) {
    try {
      const grantsRes = await getQuotaJson(new URL(grantPath, url.origin).href, apiKey, route);
      if (grantsRes.status >= 200 && grantsRes.status < 300) {
        const grants = asRow(grantsRes.body);
        const granted = asNum(grants.total_granted);
        const used = asNum(grants.total_used);
        const available = asNum(grants.total_available);
        const remainingUsd =
          available !== undefined
            ? roundUsd(available)
            : granted !== undefined && used !== undefined
              ? roundUsd(granted - used)
              : undefined;
        if (remainingUsd !== undefined) {
          const remainingPct =
            granted !== undefined && granted > 0
              ? Math.max(0, Math.min(100, Number(((remainingUsd * 100) / granted).toFixed(2))))
              : null;
          return {
            status: remainingUsd > 0 ? "available" : "exhausted",
            remainingPct,
            resetsAt: null,
            balances: [{ currency: "USD", amount: remainingUsd }],
            usageUrl,
          };
        }
      }
    } catch {
      // Next path.
    }
  }

  try {
    const whamRes = await getQuotaJson(new URL("/backend-api/wham/usage", url.origin).href, apiKey, route);
    if (whamRes.status >= 200 && whamRes.status < 300) {
      const parsed = parseWhamUsageBody(whamRes.body, usageUrl);
      if (parsed) return parsed;
    }
  } catch {
    // Unsupported.
  }

  return empty("unsupported", usageUrl);
}

function findCli(names, extraDirs = []) {
  const isWin = process.platform === "win32";
  const pathDirs = (process.env.PATH || process.env.Path || "")
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  const home = os.homedir();
  const defaults = isWin
    ? [
        path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Dongliyun", "Paseo", "npm-global"),
        path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Paseo", "npm-global"),
        path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm"),
        path.join(home, ".local", "bin"),
      ]
    : [
        path.join(home, ".local", "bin"),
        path.join(home, ".npm-global", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
      ];
  const dirs = [...extraDirs, ...pathDirs, ...defaults];
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (existsSync(full)) return full;
    }
  }
  return names[0];
}

function spawnQuotaChild(command, args, opts) {
  const isWin = process.platform === "win32";
  const shell = isWin && /\.(?:cmd|bat)$/i.test(command);
  const cmd = shell && command.includes(" ") ? `"${command}"` : command;
  return spawn(cmd, args, { ...opts, windowsHide: true, shell });
}

async function runJsonLineControl(command, env, first, handle, usageUrl, cwd, timeoutMs = 22_000) {
  const child = spawnQuotaChild(command[0], command.slice(1), { cwd, env, stdio: "pipe" });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stderr?.resume();
  const stop = () => lines.close();
  child.once("error", stop);
  child.stdin?.on("error", stop);
  const timer = setTimeout(stop, timeoutMs);
  const send = (msg) => {
    try {
      child.stdin?.write(JSON.stringify(msg) + "\n");
    } catch {
      stop();
    }
  };
  try {
    send(first);
    for await (const line of lines) {
      let parsed;
      try {
        parsed = asRow(JSON.parse(line));
      } catch {
        continue;
      }
      const res = handle(parsed, send);
      if (res) return res;
    }
    return empty("unknown", usageUrl);
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin?.end();
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore termination race.
      }
    }
  }
}

function extractCodexTomlBaseUrl(toml) {
  const top = toml.split(/^\s*\[/m)[0] ?? toml;
  const provMatch = top.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m);
  const topBase = top.match(/^\s*openai_base_url\s*=\s*["']([^"']+)["']/m);
  if (topBase?.[1]) return topBase[1].trim();
  const provider = provMatch?.[1]?.trim();
  if (!provider || provider === "openai") return null;
  const escaped = provider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sectionRe = new RegExp(`^\\s*\\[model_providers\\.${escaped}\\]([\\s\\S]*?)(?=^\\s*\\[|\\s*$)`, "m");
  const section = toml.match(sectionRe)?.[1];
  const baseMatch = section?.match(/^\s*base_url\s*=\s*["']([^"']+)["']/m);
  return baseMatch?.[1]?.trim() || null;
}

function summarizeCodexRateLimits(result) {
  const root = asRow(result);
  const byId = asRow(root.rateLimitsByLimitId);
  const bucket = asRow(byId.codex ?? root.rateLimits);
  if (bucket.limitId && bucket.limitId !== "codex") return empty("unknown");
  const windows = [];
  for (const [key, fallback] of [
    ["primary", "5h"],
    ["secondary", "7d"],
  ]) {
    const w = asRow(bucket[key]);
    const used = asPct(w.usedPercent);
    if (used === undefined) continue;
    const resetsAt = parseIsoDate(w.resetsAt);
    windows.push({
      label: formatDurationWindowLabel(asNum(w.windowDurationMins), fallback),
      remainingPct: Math.max(0, Math.min(100, Number((100 - used).toFixed(2)))),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  const credits = asRow(bucket.credits);
  const remainingPct = windows.length ? Math.min(...windows.map((w) => w.remainingPct)) : null;
  const limiting = windows.filter((w) => w.remainingPct === remainingPct);
  const resetsAt =
    limiting.length > 0 && limiting.every((w) => w.resetsAt)
      ? (limiting
          .map((w) => w.resetsAt)
          .sort()
          .at(-1) ?? null)
      : null;
  const extra = windows.length ? { windows } : {};
  if (bucket.rateLimitReachedType || (remainingPct === 0 && !credits.hasCredits && !credits.unlimited)) {
    return {
      status: "exhausted",
      remainingPct: 0,
      resetsAt: remainingPct === 0 ? resetsAt : null,
      ...extra,
    };
  }
  if (credits.unlimited || credits.hasCredits || remainingPct !== null) {
    return { status: "available", remainingPct, resetsAt, ...extra };
  }
  return empty("unknown");
}

async function fetchCodexLivePlanExpiry(codexHome, route) {
  const auth = asRow(await readJsonSafe(path.join(codexHome, "auth.json")));
  const tokens = asRow(auth.tokens);
  const accessToken = typeof tokens.access_token === "string" ? tokens.access_token.trim() : "";
  if (!accessToken) return { planExpiresAt: undefined, authExpired: false, accessTokenExpired: false };
  const accJwt = decodeJwtPayload(accessToken);
  const idJwt = decodeJwtPayload(tokens.id_token);
  const expSec = typeof accJwt?.exp === "number" ? accJwt.exp : null;
  const accessTokenExpired =
    expSec !== null && Number.isFinite(expSec) && expSec * 1000 <= Date.now() + 30_000;
  const accountId =
    (typeof tokens.account_id === "string" && tokens.account_id.trim()) ||
    (typeof accJwt?.["https://api.openai.com/auth"]?.chatgpt_account_id === "string" &&
      accJwt["https://api.openai.com/auth"].chatgpt_account_id.trim()) ||
    (typeof idJwt?.["https://api.openai.com/auth"]?.chatgpt_account_id === "string" &&
      idJwt["https://api.openai.com/auth"].chatgpt_account_id.trim()) ||
    "";
  const headers = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
  };
  const subUrl = accountId
    ? `https://chatgpt.com/backend-api/subscriptions?account_id=${encodeURIComponent(accountId)}`
    : "https://chatgpt.com/backend-api/subscriptions";
  try {
    const subRes = await getQuotaJson(subUrl, accessToken, route, headers);
    if (subRes.status === 401) {
      return { planExpiresAt: undefined, authExpired: true, accessTokenExpired };
    }
    if (subRes.status >= 200 && subRes.status < 300) {
      const body = asRow(subRes.body);
      const ent = asRow(body.entitlement);
      const planExpiresAt =
        parsePlanExpiryDate(body.active_until) ??
        parsePlanExpiryDate(ent.renews_at) ??
        parsePlanExpiryDate(ent.cancels_at) ??
        parsePlanExpiryDate(ent.expires_at);
      if (planExpiresAt || body.is_active === false) {
        return { planExpiresAt, authExpired: false, accessTokenExpired };
      }
    }
  } catch {
    // Fall through to accounts/check fallback.
  }
  try {
    const checkRes = await getQuotaJson(
      "https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27",
      accessToken,
      route,
      headers,
    );
    if (checkRes.status === 401) {
      return { planExpiresAt: undefined, authExpired: true, accessTokenExpired };
    }
    if (checkRes.status >= 200 && checkRes.status < 300) {
      const accounts = asRow(asRow(checkRes.body).accounts);
      const entry = asRow(
        (accountId && accounts[accountId]) || accounts.default || Object.values(accounts)[0],
      );
      const ent = asRow(entry.entitlement);
      const planExpiresAt =
        parsePlanExpiryDate(ent.renews_at) ??
        parsePlanExpiryDate(ent.cancels_at) ??
        parsePlanExpiryDate(ent.expires_at);
      return { planExpiresAt, authExpired: false, accessTokenExpired };
    }
  } catch {
    // Ignore live subscription lookup failures.
  }
  return { planExpiresAt: undefined, authExpired: false, accessTokenExpired };
}

async function runCodexAppServerProbe(baseCommand, childEnv, { refreshToken = false, includeSourceSubscription = false } = {}) {
  let rateLimitsResult = null;
  let sourcePlanExpiresAt;
  let sourceSubDone = !includeSourceSubscription;
  const res = await runJsonLineControl(
    [...baseCommand, "app-server"],
    childEnv,
    { id: 1, method: "initialize", params: { clientInfo: { name: "paseo_quota", version: "1.0" } } },
    (msg, send) => {
      if (msg.id !== 1 && msg.id !== 2 && msg.id !== 3 && msg.id !== 4) return undefined;
      if (msg.id === 4) {
        sourceSubDone = true;
        if (!msg.error) {
          sourcePlanExpiresAt = parsePlanExpiryDate(asRow(msg.result).planExpiresAt);
        }
        if (rateLimitsResult) {
          return sourcePlanExpiresAt
            ? { ...rateLimitsResult, planExpiresAt: sourcePlanExpiresAt }
            : rateLimitsResult;
        }
        return undefined;
      }
      if (msg.error) {
        const em = String(asRow(msg.error).message || "");
        return empty(
          /(?:\b401\b|not authenticated|not logged in|authentication required)/i.test(em)
            ? "unavailable"
            : "unknown",
        );
      }
      if (msg.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "account/read", params: { refreshToken } });
      } else if (msg.id === 2) {
        if (asRow(asRow(msg.result).account).type !== "chatgpt") return empty("unavailable");
        send({ id: 3, method: "account/rateLimits/read" });
        if (includeSourceSubscription) {
          send({ id: 4, method: "paseo/subscription/read" });
        }
      } else {
        rateLimitsResult = summarizeCodexRateLimits(msg.result);
        if (sourceSubDone) {
          return sourcePlanExpiresAt
            ? { ...rateLimitsResult, planExpiresAt: sourcePlanExpiresAt }
            : rateLimitsResult;
        }
      }
    },
    undefined,
    os.tmpdir(),
    18_000,
  ).catch(() => empty("unknown"));
  if (res.status === "unknown" && rateLimitsResult) {
    return sourcePlanExpiresAt
      ? { ...rateLimitsResult, planExpiresAt: sourcePlanExpiresAt }
      : rateLimitsResult;
  }
  return res;
}

async function probeCodexOfficial(providerId, account, config, providers, route) {
  const env = asStringRecord(config.env);
  const codexHome = expandHome(env.CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  const auth = asRow(await readJsonSafe(path.join(codexHome, "auth.json")));

  if (providerId === "codex" && !env.PASEO_CODEX_SOURCE_SERVER) {
    try {
      const toml = await readFile(path.join(codexHome, "config.toml"), "utf8");
      const tomlBase = extractCodexTomlBaseUrl(toml);
      if (tomlBase) {
        const key = typeof auth.OPENAI_API_KEY === "string" ? auth.OPENAI_API_KEY.trim() : "";
        if (!key) return empty("unavailable");
        const bal = await readApiBalance(tomlBase, key, route);
        return bal ?? readRelayAccountQuota(tomlBase, key, route, env);
      }
    } catch {
      // No config.toml.
    }
  }

  if (auth.auth_mode === "apikey" || account.authState === "api_key") {
    return empty("unsupported", OPENAI_BILLING_PAGE);
  }

  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (/^(?:PASEO_CODEX_SOURCE_.*|CODEX_HOME|OPENAI_BASE_URL|OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN)$/i.test(key)) {
      delete childEnv[key];
    }
  }
  Object.assign(childEnv, env);
  if (env.PASEO_CODEX_SOURCE_SERVER) {
    childEnv.PASEO_CODEX_SOURCE_QUOTA_PROBE = "1";
  } else {
    childEnv.CODEX_HOME = codexHome;
  }

  const builtin = asRow(asRow(providers).codex);
  const baseCommand =
    Array.isArray(config.command) && config.command.length
      ? config.command
      : Array.isArray(builtin.command) && builtin.command.length && !env.PASEO_CODEX_SOURCE_SERVER
        ? builtin.command
        : [findCli(process.platform === "win32" ? ["codex.exe", "codex.cmd", "codex"] : ["codex"])];

  if (env.PASEO_CODEX_SOURCE_SERVER) {
    return runCodexAppServerProbe(baseCommand, childEnv, {
      refreshToken: false,
      includeSourceSubscription: true,
    });
  }

  const preTokens = asRow(auth.tokens);
  const preAccess = typeof preTokens.access_token === "string" ? preTokens.access_token.trim() : "";
  const preExp = typeof decodeJwtPayload(preAccess)?.exp === "number" ? decodeJwtPayload(preAccess).exp : null;
  const preExpired = preExp !== null && Number.isFinite(preExp) && preExp * 1000 <= Date.now() + 30_000;

  let appServerRes;
  let subInfo;
  if (preExpired) {
    appServerRes = await runCodexAppServerProbe(baseCommand, childEnv, { refreshToken: true });
    subInfo = await fetchCodexLivePlanExpiry(codexHome, route);
  } else {
    [appServerRes, subInfo] = await Promise.all([
      runCodexAppServerProbe(baseCommand, childEnv, { refreshToken: false }),
      fetchCodexLivePlanExpiry(codexHome, route),
    ]);
    if (subInfo.authExpired) {
      const refreshed = await runCodexAppServerProbe(baseCommand, childEnv, { refreshToken: true });
      if (refreshed.status !== "unknown") appServerRes = refreshed;
      subInfo = await fetchCodexLivePlanExpiry(codexHome, route);
    }
  }

  if (appServerRes.status === "unknown") {
    const freshAuth = asRow(await readJsonSafe(path.join(codexHome, "auth.json")));
    const tokens = asRow(freshAuth.tokens);
    const accessToken = typeof tokens.access_token === "string" ? tokens.access_token.trim() : "";
    if (accessToken) {
      const accountId = typeof tokens.account_id === "string" ? tokens.account_id.trim() : "";
      try {
        const res = await getQuotaJson(
          "https://chatgpt.com/backend-api/wham/usage",
          accessToken,
          route,
          {
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
            ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
          },
        );
        if (res.status === 401 || res.status === 403) appServerRes = empty("unavailable");
        else if (res.status >= 200 && res.status < 300) {
          const parsed = parseWhamUsageBody(res.body);
          if (parsed) appServerRes = parsed;
        }
      } catch {
        // Keep appServerRes.
      }
    }
  }

  return subInfo?.planExpiresAt
    ? { ...appServerRes, planExpiresAt: subInfo.planExpiresAt }
    : appServerRes;
}

function parseClaudeUsageBody(raw) {
  const record = asRow(raw);
  const common = [];
  const scoped = new Map();
  const globalLabels = { five_hour: "5h", seven_day: "7d" };
  for (const [key, value] of Object.entries(record)) {
    const globalLabel = Object.hasOwn(globalLabels, key) ? globalLabels[key] : null;
    if (!globalLabel && !key.startsWith("seven_day_")) continue;
    const entry = asRow(value);
    const util = asPct(entry.utilization);
    if (util === undefined) continue;
    const name = key.slice("seven_day_".length).replaceAll("_", " ");
    const resetsAt = parseIsoDate(entry.resets_at);
    const w = {
      label: globalLabel || `7d · ${name}`,
      remainingPct: Number((100 - util).toFixed(2)),
      ...(resetsAt ? { resetsAt } : {}),
    };
    if (globalLabel) common.push(w);
    else scoped.set(name.toLowerCase(), w);
  }
  if (Array.isArray(record.limits)) {
    for (const rawLimit of record.limits) {
      const entry = asRow(rawLimit);
      if (entry.kind !== "weekly_scoped") continue;
      const util = asPct(entry.percent);
      if (util === undefined) continue;
      const scope = asRow(entry.scope);
      const target = asRow(scope.model ?? scope.surface);
      const name = (typeof target.display_name === "string" && target.display_name.trim()) ||
        (typeof target.id === "string" && target.id.trim()) || "";
      if (!name) continue;
      const resetsAt = parseIsoDate(entry.resets_at);
      scoped.set((typeof target.id === "string" && target.id ? target.id : name).replaceAll("_", " ").toLowerCase(), {
        label: `7d · ${name}`,
        remainingPct: Number((100 - util).toFixed(2)),
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
  }
  const windows = [...common, ...scoped.values()];
  const extra = asRow(record.extra_usage);
  const monthlyLimit = asNum(extra.monthly_limit);
  const usedCredits = asNum(extra.used_credits);
  let balances;
  if (
    extra.is_enabled !== false &&
    monthlyLimit !== undefined &&
    monthlyLimit > 0 &&
    usedCredits !== undefined &&
    usedCredits >= 0
  ) {
    const remPct = Math.max(0, Math.min(100, Number((((monthlyLimit - usedCredits) * 100) / monthlyLimit).toFixed(2))));
    if (!windows.length) windows.push({ label: "Monthly spend", remainingPct: remPct });
    if (typeof extra.currency === "string" && extra.currency.toUpperCase() === "USD") {
      balances = [{ currency: "USD", amount: Number(Math.max(0, (monthlyLimit - usedCredits) / 100).toFixed(2)) }];
    }
  }
  if (!windows.length) return empty("unknown", CLAUDE_PAGE);
  const basis = common.length ? common : windows;
  const lowest = Math.min(...basis.map((w) => w.remainingPct));
  const limiting = basis.filter((w) => w.remainingPct === lowest);
  const resetsAt =
    common.length && limiting.every((w) => w.resetsAt)
      ? (limiting
          .map((w) => w.resetsAt)
          .sort()
          .at(-1) ?? null)
      : null;
  let status = "available";
  if (common.length && lowest === 0) status = "exhausted";
  else if (!common.length && windows.every((w) => w.remainingPct === 0)) status = "unknown";
  return {
    status,
    remainingPct: common.length ? lowest : null,
    resetsAt,
    windows,
    ...(balances ? { balances } : {}),
    usageUrl: CLAUDE_PAGE,
  };
}

async function readClaudeOAuthToken(dir, explicitDir, secureStorageDir) {
  const normalizedDir = path.resolve(dir);
  if (process.platform === "darwin") {
    const keychainDir =
      secureStorageDir !== undefined
        ? secureStorageDir.trim()
          ? path.resolve(expandHome(secureStorageDir))
          : null
        : explicitDir
          ? normalizedDir
          : null;
    const suffix = keychainDir
      ? "-" + createHash("sha256").update(keychainDir.normalize("NFC")).digest("hex").slice(0, 8)
      : "";
    const service = `Claude Code-credentials${suffix}`;
    const user = os.userInfo().username;
    for (const args of [
      ["find-generic-password", "-s", service, "-a", user, "-w"],
      ["find-generic-password", "-s", service, "-w"],
    ]) {
      try {
        const { stdout } = await execFileAsync("/usr/bin/security", args, {
          timeout: 2500,
          maxBuffer: 64 * 1024,
        });
        const oauth = asRow(asRow(JSON.parse(stdout)).claudeAiOauth);
        if (typeof oauth.accessToken === "string" && oauth.accessToken.trim()) {
          const exp = asNum(oauth.expiresAt);
          return { token: oauth.accessToken.trim(), expired: Boolean(exp && exp > 0 && exp <= Date.now()) };
        }
      } catch {
        // Next lookup.
      }
    }
  }
  const oauth = asRow(asRow(await readJsonSafe(path.join(normalizedDir, ".credentials.json"))).claudeAiOauth);
  if (typeof oauth.accessToken === "string" && oauth.accessToken.trim()) {
    const exp = asNum(oauth.expiresAt);
    return { token: oauth.accessToken.trim(), expired: Boolean(exp && exp > 0 && exp <= Date.now()) };
  }
  return null;
}

async function probeClaudeOfficial(providerId, account, config, route) {
  const env = asStringRecord(config.env);
  if (account.baseUrl || env.ANTHROPIC_BASE_URL) {
    const key = env.ANTHROPIC_AUTH_TOKEN?.trim() || env.ANTHROPIC_API_KEY?.trim();
    const base = account.baseUrl || env.ANTHROPIC_BASE_URL;
    if (key && base) {
      const bal = await readApiBalance(base, key, route);
      return bal ?? readRelayAccountQuota(base, key, route, env);
    }
    return empty("unsupported");
  }
  const explicitDir = env.CLAUDE_CONFIG_DIR?.trim() || "";
  if (!explicitDir && !account.isBuiltin && !env.CLAUDE_CODE_OAUTH_TOKEN) {
    return empty("unsupported", CLAUDE_PAGE);
  }
  const dir = explicitDir ? expandHome(explicitDir) : path.join(os.homedir(), ".claude");
  const settings = asStringRecord(asRow(await readJsonSafe(path.join(dir, "settings.json"))).env);
  if (settings.ANTHROPIC_BASE_URL) {
    if (providerId === "claude") {
      const key = settings.ANTHROPIC_AUTH_TOKEN?.trim() || settings.ANTHROPIC_API_KEY?.trim();
      if (key) {
        const bal = await readApiBalance(settings.ANTHROPIC_BASE_URL, key, route);
        return bal ?? readRelayAccountQuota(settings.ANTHROPIC_BASE_URL, key, route, { ...settings, ...env });
      }
    }
    return empty("unsupported");
  }
  const explicitToken = env.CLAUDE_CODE_OAUTH_TOKEN?.trim() || settings.CLAUDE_CODE_OAUTH_TOKEN?.trim() || "";
  if (
    !explicitToken &&
    (account.authState === "api_key" ||
      env.ANTHROPIC_API_KEY ||
      env.ANTHROPIC_AUTH_TOKEN ||
      settings.ANTHROPIC_API_KEY ||
      settings.ANTHROPIC_AUTH_TOKEN)
  ) {
    return empty("unsupported", CLAUDE_CONSOLE_PAGE);
  }
  let token = explicitToken;
  if (!token) {
    const resolved = await readClaudeOAuthToken(dir, Boolean(explicitDir), env.CLAUDE_SECURESTORAGE_CONFIG_DIR);
    if (!resolved || resolved.expired) return empty("unavailable", CLAUDE_PAGE);
    token = resolved.token;
  }
  try {
    const res = await getQuotaJson("https://api.anthropic.com/api/oauth/usage", token, route, {
      "anthropic-beta": "oauth-2025-04-20",
    });
    if (res.status === 401 || res.status === 403) return empty("unavailable", CLAUDE_PAGE);
    return res.status === 200 ? parseClaudeUsageBody(res.body) : empty("unknown", CLAUDE_PAGE);
  } catch {
    return empty("unknown", CLAUDE_PAGE);
  }
}

function parseAntigravityUsageBody(raw) {
  const root = asRow(raw);
  if (root.status !== "SUCCESS") {
    const msg = String(root.error || root.response || "");
    if (/GEMINI_API_KEY|api[ _-]?key/i.test(msg)) return empty("unsupported", STUDIO_PAGE);
    if (/not (?:logged|signed) in|unauthenticated|authentication required|sign in|login required|401|403/i.test(msg)) {
      return empty("unavailable", GOOGLE_PAGE);
    }
    return empty("unknown", GOOGLE_PAGE);
  }
  const cmd = asRow(root.command);
  const groupsRaw = Array.isArray(asRow(cmd.data).groups) ? asRow(cmd.data).groups : [];
  const groups = groupsRaw
    .map((gRaw) => {
      const g = asRow(gRaw);
      const buckets = Array.isArray(g.buckets) ? g.buckets : [];
      return buckets.flatMap((bRaw) => {
        const b = asRow(bRaw);
        const frac = asNum(b.remaining_fraction);
        if (b.disabled || frac === undefined || frac < 0 || frac > 1) return [];
        const resetsAt = parseIsoDate(b.reset_time);
        return [
          {
            label: [g.name, b.window || b.name].filter(Boolean).join(" · "),
            remainingPct: Math.round(frac * 10000) / 100,
            ...(resetsAt ? { resetsAt } : {}),
          },
        ];
      });
    })
    .filter((g) => g.length > 0);
  if (!groups.length) return empty("unknown", GOOGLE_PAGE);
  const limits = groups.map((g) => {
    const lowest = Math.min(...g.map((w) => w.remainingPct));
    const lim = g.filter((w) => w.remainingPct === lowest);
    const resetsAt = lim.every((w) => w.resetsAt)
      ? lim
          .map((w) => w.resetsAt)
          .sort()
          .at(-1)
      : undefined;
    return { remainingPct: lowest, resetsAt };
  });
  const exhausted = limits.every((w) => w.remainingPct === 0);
  const total = limits.length === 1 ? limits[0] : undefined;
  let resetsAt = total?.resetsAt ?? null;
  if (exhausted && limits.every((w) => w.resetsAt)) {
    resetsAt = limits.map((w) => w.resetsAt).sort()[0] ?? null;
  }
  return {
    status: exhausted ? "exhausted" : "available",
    windows: groups.flat(),
    remainingPct: total?.remainingPct ?? (exhausted ? 0 : null),
    resetsAt,
  };
}

async function probeAntigravity(account, config, route) {
  const env = asStringRecord(config.env);
  if (account.antigravityMode === "api-key") return empty("unsupported", STUDIO_PAGE);
  if (account.antigravityMode === "relay") {
    const baseUrl = account.baseUrl || env.ANTHROPIC_BASE_URL || env.OPENAI_BASE_URL || null;
    const apiKey = env.ANTHROPIC_AUTH_TOKEN?.trim() || env.ANTHROPIC_API_KEY?.trim() || env.OPENAI_API_KEY?.trim();
    if (baseUrl && apiKey) {
      const bal = await readApiBalance(baseUrl, apiKey, route);
      return bal ?? readRelayAccountQuota(baseUrl, apiKey, route, env);
    }
    return readRelayAccountQuota(baseUrl, apiKey, route, env);
  }
  if (!account.isBuiltin && !env.ANTIGRAVITY_HOME && !account.isolatedDir) {
    return empty("unsupported", GOOGLE_PAGE);
  }
  const home = os.homedir();
  const isWin = process.platform === "win32";
  const agyExtraDirs = isWin
    ? [
        path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Dongliyun", "Paseo", "providers", "antigravity"),
        path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Paseo", "providers", "antigravity"),
        path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "agy", "bin"),
        path.join(home, ".antigravity", "bin"),
      ]
    : [path.join(home, ".antigravity", "bin")];
  const launch =
    Array.isArray(config.command) && config.command.length
      ? config.command
      : [findCli(isWin ? ["agy.exe", "agy.cmd", "agy"] : ["agy"], agyExtraDirs)];
  const acp = launch.indexOf("acp");
  const usesLauncher = launch.some((part) => typeof part === "string" && part.includes("ssh-proxy-launcher"));
  const isDirectAgy = /(?:^|[/\\])agy(?:\.exe|\.cmd)?$/i.test(String(launch[0] || ""));
  if (launch.length > 1 && acp < 0 && !usesLauncher && !isDirectAgy) {
    return empty("unsupported", GOOGLE_PAGE);
  }
  const childEnv = { ...process.env, ...env };
  delete childEnv.GEMINI_API_KEY;
  delete childEnv.GOOGLE_API_KEY;
  const isolatedHomeRaw =
    env.ANTIGRAVITY_HOME?.trim() || (!account.isBuiltin ? account.isolatedDir?.trim() : "");
  if (isolatedHomeRaw || env.PASEO_ANTIGRAVITY_USE_TOKEN_FILE === "1") {
    childEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true";
  }
  if (!usesLauncher && isolatedHomeRaw) {
    const isolatedHome = expandHome(isolatedHomeRaw);
    childEnv.HOME = isolatedHome;
    if (isWin) {
      childEnv.USERPROFILE = isolatedHome;
      delete childEnv.HOMEDRIVE;
      delete childEnv.HOMEPATH;
    }
    if (!childEnv.SSH_CONNECTION && !childEnv.SSH_CLIENT && !childEnv.SSH_TTY) {
      childEnv.SSH_CONNECTION = "127.0.0.1 1 127.0.0.1 22";
    }
  }
  const args = [
    ...launch.slice(1, acp < 0 ? undefined : acp),
    "-p",
    "/usage",
    "--output-format",
    "json",
    "--settings",
    '{"disableSlashCommands":false}',
    "--log-file",
    os.devNull,
  ];
  try {
    await ensureSyncedAntigravityAuth(env);
    const isWinCmd = isWin && /\.(?:cmd|bat)$/i.test(launch[0]);
    const { stdout } = await execFileAsync(
      isWinCmd && launch[0].includes(" ") ? `"${launch[0]}"` : launch[0],
      args,
      {
        cwd: os.tmpdir(),
        env: childEnv,
        timeout: 24_000,
        maxBuffer: 256 * 1024,
        windowsHide: true,
        shell: isWinCmd,
      },
    );
    return parseAntigravityUsageBody(parseJsonFromStdout(stdout));
  } catch {
    return empty("unknown", GOOGLE_PAGE);
  }
}

function miniMaxCreditBalance(personal) {
  const credits = asNum(
    asRow(personal.op_credit_summary).total_remaining_amount ??
      personal.opcredit_balance ??
      personal.total_remains_credit,
  );
  return credits !== undefined && credits >= 0 ? credits : undefined;
}

async function probeMiniMax(account, config, route) {
  const env = asStringRecord(config.env);
  const configuredDir = env.MINIMAX_DATA_DIR || account.isolatedDir || null;
  let storedBaseUrl = "";
  let storedApiKey = "";
  if (configuredDir) {
    try {
      const cfgPath = path.join(expandHome(configuredDir), "config.yaml");
      if ((await stat(cfgPath)).size <= 1024 * 1024) {
        const text = await readFile(cfgPath, "utf8");
        const baseMatch = text.match(/^\s*baseURL:\s*["']?([^"'\s#]+)/m);
        const keyMatch = text.match(/^\s*apiKey:\s*["']?([^"'\s#]+)/m);
        if (baseMatch?.[1]) storedBaseUrl = baseMatch[1].trim();
        if (keyMatch?.[1]) storedApiKey = keyMatch[1].trim();
      }
    } catch {
      // Ignore missing config.yaml.
    }
  }
  const originOf = (raw) => {
    try {
      const u = new URL(raw);
      return !u.username && !u.password && MINIMAX_OFFICIAL_ORIGINS.has(u.origin) ? u.origin : null;
    } catch {
      return null;
    }
  };
  const rawUrl = env.MINIMAX_BASE_URL || account.baseUrl || storedBaseUrl;
  const origin = rawUrl ? originOf(rawUrl) : null;
  const explicitRegion = origin ? MINIMAX_OFFICIAL_ORIGINS.get(origin) : undefined;
  if (explicitRegion) {
    const { api, usage } = MINIMAX_REGIONS[explicitRegion];
    const storedOrigin = storedBaseUrl ? originOf(storedBaseUrl) : null;
    const storedKey =
      storedOrigin && MINIMAX_OFFICIAL_ORIGINS.get(storedOrigin) === explicitRegion ? storedApiKey : "";
    const key = env.MINIMAX_API_KEY?.trim() || storedKey;
    if (key && key.startsWith("sk-cp-")) {
      try {
        const res = await getQuotaJson(`${api}/v1/token_plan/remains`, key, route);
        if (res.status === 401 || res.status === 403) return empty("unavailable", usage);
        return res.status === 200 ? summarizeMiniMax(res.body, usage, false) : empty("unknown", usage);
      } catch {
        return empty("unknown", usage);
      }
    }
  }
  if (rawUrl && !explicitRegion) return empty("unsupported");
  if (env.MINIMAX_API_KEY && !explicitRegion) return empty("unsupported");

  const oauthDir = configuredDir || path.join(os.homedir(), ".minimax");
  const resolvedDir = expandHome(oauthDir);
  const pref = asRow(await readJsonSafe(path.join(resolvedDir, "preferences", "mcode-region.json")));
  const prodPref = asRow(pref.regions).prod;
  const fallbackRegion =
    explicitRegion ?? (prodPref === "en" || prodPref === "global" ? "global" : "cn");

  const extractOAuth = (doc, reg) => {
    const r = asRow(doc);
    const records = asRow(r.records);
    for (const [k, v] of Object.entries(records)) {
      const e = asRow(v);
      const token =
        (typeof e.accessToken === "string" && e.accessToken.trim()) ||
        (typeof e.access_token === "string" && e.access_token.trim()) ||
        "";
      if (!token) continue;
      const kl = k.toLowerCase();
      const region = kl.includes(".en") || kl.includes("global") ? "global" : kl.includes(".cn") ? "cn" : reg;
      return { accessToken: token, region, expiresAtMs: asNum(e.expiresAtMs ?? e.expires_at_ms) };
    }
    const token =
      (typeof r.accessToken === "string" && r.accessToken.trim()) ||
      (typeof r.access_token === "string" && r.access_token.trim()) ||
      "";
    if (!token) return null;
    const rawR = typeof r.region === "string" ? r.region.toLowerCase() : "";
    const region = rawR === "global" || rawR === "en" || rawR === "io" ? "global" : rawR === "cn" ? "cn" : reg;
    return { accessToken: token, region, expiresAtMs: asNum(r.expiresAtMs ?? r.expires_at_ms) };
  };

  let oauth = null;
  const portable = decodePortableLoginPayload(env.PASEO_ACCOUNT_LOGIN);
  if (portable) oauth = extractOAuth(portable.record ?? portable, fallbackRegion);
  const readDirOAuth = async (regHint) => {
    const order = regHint === "global" ? [["en", "global"], ["global", "global"], ["cn", "cn"]] : [["cn", "cn"], ["en", "global"], ["global", "global"]];
    for (const [sub, reg] of order) {
      const found = extractOAuth(await readJsonSafe(path.join(resolvedDir, "auth", "prod", sub, "mcode-public", "auth.json")), reg);
      if (found) return found;
    }
    if (process.platform === "darwin") {
      const authHome = path.join(path.resolve(resolvedDir), "auth");
      const acct = createHash("sha256").update(`${authHome}\0mcode-public`).digest("base64url");
      for (const [sub, reg] of order) {
        if (sub === "global") continue;
        try {
          const { stdout } = await execFileAsync(
            "/usr/bin/security",
            ["find-generic-password", "-s", `com.minimax.mcode.oauth.prod.${sub}`, "-a", acct, "-w"],
            { timeout: 2500, maxBuffer: 64 * 1024 },
          );
          const found = extractOAuth(JSON.parse(stdout.trim()), reg);
          if (found) return found;
        } catch {
          // Try next region.
        }
      }
    }
    return extractOAuth(await readJsonSafe(path.join(resolvedDir, "auth.json")), regHint);
  };
  if (!oauth) oauth = await readDirOAuth(fallbackRegion);
  const isFresh = Boolean(oauth && (!oauth.expiresAtMs || oauth.expiresAtMs > Date.now() + 60_000));
  if (!isFresh && env.PASEO_MINIMAX_AUTH_SOURCE_SERVER?.trim()) {
    const domestic = await loadSiblingModule("domestic-launcher.mjs");
    if (domestic && typeof domestic.syncMiniMaxAuthFromSource === "function") {
      try {
        const synced = domestic.syncMiniMaxAuthFromSource({
          dataDir: resolvedDir,
          sourceServerId: env.PASEO_MINIMAX_AUTH_SOURCE_SERVER.trim(),
          sourceDataDir: env.PASEO_MINIMAX_AUTH_SOURCE_DIR?.trim() || "",
        });
        if (synced?.updated) oauth = await readDirOAuth(synced.region === "en" ? "global" : "cn");
      } catch {
        // Ignore SSH refresh failure.
      }
    }
  }

  if (oauth) {
    const { oauthQuota, usage, agentApi } = MINIMAX_REGIONS[oauth.region];
    if (oauth.expiresAtMs && oauth.expiresAtMs <= Date.now()) return empty("unavailable", usage);
    const md5 = (v) => createHash("md5").update(v).digest("hex");
    const makeAgentUrl = (p, nowMs, uid = "0") => {
      const u = new URL(p, agentApi);
      const lang = oauth.region === "cn" ? "zh" : "en";
      u.search = new URLSearchParams({
        device_platform: "mcode",
        biz_id: "3",
        app_id: "3001",
        version_code: "22201",
        unix: String(nowMs),
        timezone_offset: String(new Date(nowMs).getTimezoneOffset() * -60),
        sys_language: lang,
        lang,
        device_id: "0",
        os_name: process.platform,
        browser_name: "mcode",
        user_id: uid,
        client: "mcode",
      }).toString();
      return u;
    };
    const signedHeaders = (u, nowMs, bodyStr, includeBody) => {
      const sec = Math.floor(nowMs / 1000);
      return {
        "User-Agent": "MiniMaxCode",
        yy: md5(`${encodeURIComponent(`${u.pathname}${u.search}`)}_${bodyStr}${md5(String(nowMs))}ooui`),
        "x-timestamp": String(sec),
        "x-signature": md5(includeBody ? `${sec}I*7Cf%WZ#S&%1RlZJ&C2${bodyStr}` : `${sec}I*7Cf%WZ#S&%1RlZJ&C2`),
      };
    };
    let opGroupId;
    let creditBalance;
    try {
      const t1 = Date.now();
      const u1 = makeAgentUrl("/v1/api/user/info", t1);
      const r1 = await getQuotaJson(u1.href, oauth.accessToken, route, signedHeaders(u1, t1, "{}", false));
      if (r1.status === 401 || r1.status === 403) return empty("unavailable", usage);
      const b1 = asRow(r1.body);
      if (asRow(b1.statusInfo).code === 1000048) return empty("unavailable", usage);
      const ui = asRow(asRow(b1.data).userInfo ?? asRow(b1.data).user_info ?? b1.userInfo ?? b1.user_info);
      const uid = String(ui.realUserID || ui.real_user_id || "").trim();
      if (uid) {
        const t2 = Date.now();
        const u2 = makeAgentUrl("/matrix/api/v1/user/get_user_extra_info", t2, uid);
        const r2 = await getQuotaJson(u2.href, oauth.accessToken, route, signedHeaders(u2, t2, "{}", true), "POST", {});
        if (r2.status === 401 || r2.status === 403) return empty("unavailable", usage);
        const b2 = asRow(r2.body);
        const ws = Array.isArray(b2.workspaces) ? b2.workspaces : Array.isArray(asRow(b2.data).workspaces) ? asRow(b2.data).workspaces : [];
        const personal = ws.map(asRow).find((item) => Number(item.workspace_type) === 0);
        if (personal) {
          if (typeof personal.op_group_id === "string" && personal.op_group_id.trim()) {
            opGroupId = personal.op_group_id.trim();
          }
          creditBalance = miniMaxCreditBalance(personal);
        }
      }
    } catch {
      // Proceed to direct coding_plan/remains attempt.
    }
    let plan = empty("unknown", usage);
    try {
      const res = await getQuotaJson(
        oauthQuota,
        oauth.accessToken,
        route,
        opGroupId ? { "X-Group-Id": opGroupId } : {},
      );
      if (res.status === 401 || res.status === 403) return empty("unavailable", usage);
      if (res.status === 200) plan = summarizeMiniMax(res.body, usage, true);
    } catch {
      // The personal workspace can still report credits when the plan endpoint is offline.
    }
    if (creditBalance === undefined) return plan;
    if (plan.status === "unknown" || plan.status === "unsupported") {
      return { ...plan, status: creditBalance > 0 ? "available" : "exhausted", creditBalance };
    }
    return { ...plan, creditBalance };
  }

  const isRealStoredApiKey = Boolean(storedApiKey && !/^sk-x+$/i.test(storedApiKey.trim()));
  if (!isRealStoredApiKey) {
    for (const sub of ["cn", "en", "global"]) {
      const st = asRow(await readJsonSafe(path.join(resolvedDir, "auth", "prod", sub, "mcode-public", "auth-state.json")));
      if (typeof st.status === "string" && ["anonymous", "unauthenticated", "signed_out"].includes(st.status.toLowerCase())) {
        return empty("unavailable", MINIMAX_REGIONS[fallbackRegion].usage);
      }
    }
  }
  return explicitRegion ? empty("unsupported", MINIMAX_REGIONS[explicitRegion].usage) : empty("unsupported");
}

async function probeBuddy(account, config, route, usageUrl) {
  const env = asStringRecord(config.env);
  const explicitInternetEnv = (env.CODEBUDDY_INTERNET_ENVIRONMENT || "").trim().toLowerCase();
  if (
    env.CODEBUDDY_BASE_URL ||
    env.CODEBUDDY_API_KEY ||
    env.CODEBUDDY_AUTH_TOKEN ||
    account.codebuddyRegion === "ioa" ||
    account.codebuddyRegion === "self_hosted" ||
    explicitInternetEnv === "overseas" ||
    explicitInternetEnv === "ioa"
  ) {
    return empty("unsupported", usageUrl);
  }
  const home = os.homedir();
  const isWorkBuddy = account.domesticPreset === "workbuddy";
  const defaultDir = path.resolve(home, isWorkBuddy ? ".workbuddy" : ".codebuddy");
  const dir = path.resolve(expandHome(env.CODEBUDDY_CONFIG_DIR || account.isolatedDir || defaultDir));
  let session = {};
  const snap = asRow(
    await readJsonSafe(expandHome(env.CODEBUDDY_AUTH_SNAPSHOT_PATH || path.join(dir, "paseo-auth-snapshot.json"))),
  );
  if (snap.session) session = asRow(snap.session);
  else if (asRow(snap.auth).accessToken) session = snap;
  else {
    const portable = decodePortableLoginPayload(env.PASEO_ACCOUNT_LOGIN);
    if (portable?.session) session = asRow(portable.session);
    else if (portable && asRow(portable.auth).accessToken) session = portable;
    else if (!env.CODEBUDDY_AUTH_SNAPSHOT_PATH && !snap.authToken && dir === defaultDir) {
      const publicDir =
        process.platform === "darwin"
          ? path.join(home, "Library", "Application Support")
          : process.platform === "win32"
            ? process.env.LOCALAPPDATA || path.join(home, "AppData", "Local")
            : path.join(home, ".local", "share");
      const order = isWorkBuddy
        ? ["workbuddy-desktop.info", "Tencent-Cloud.coding-copilot.info"]
        : ["Tencent-Cloud.coding-copilot.info", "workbuddy-desktop.info"];
      for (const name of order) {
        const candidate = asRow(
          await readJsonSafe(path.join(publicDir, "CodeBuddyExtension", "Data", "Public", "auth", name)),
        );
        if (candidate.auth) {
          session = candidate;
          break;
        }
      }
    }
  }
  const auth = asRow(session.auth);
  const selected = asRow(session.account);
  const rawDomain = typeof auth.domain === "string" ? auth.domain.trim() : "";
  const token = typeof auth.accessToken === "string" ? auth.accessToken.trim() : "";
  if (!rawDomain && !token) return empty("unavailable", usageUrl);
  const accepted = [
    "www.codebuddy.cn",
    "https://www.codebuddy.cn",
    "https://www.codebuddy.cn/",
    "www.workbuddy.cn",
    "https://www.workbuddy.cn",
    "https://www.workbuddy.cn/",
  ].includes(rawDomain);
  if (!accepted) return empty("unsupported", usageUrl);
  if (!token) return empty("unavailable", usageUrl);
  const resolvedUsageUrl = isWorkBuddy
    ? "https://www.workbuddy.cn/docs/workbuddy/Usage"
    : "https://www.codebuddy.cn/profile/plan";
  const enterpriseId = selected.enterpriseId ?? selected.enterprise_id;
  const hasExplicitType = typeof selected.type === "string" && selected.type.trim().length > 0;
  if (hasExplicitType && selected.type !== "personal" && typeof enterpriseId !== "string") {
    return empty("unsupported", resolvedUsageUrl);
  }
  const enterprise = typeof enterpriseId === "string" && enterpriseId !== "";
  const endpoint = enterprise
    ? "https://www.codebuddy.cn/billing/meter/get-enterprise-user-usage"
    : "https://www.codebuddy.cn/billing/meter/get-user-resource-summary";
  const res = await getQuotaJson(
    endpoint,
    token,
    route,
    enterprise ? { "X-Enterprise-Id": enterpriseId } : {},
    "POST",
  );
  if (res.status === 401 || res.status === 403) return empty("unavailable", resolvedUsageUrl);
  const body = asRow(res.body);
  const data = asRow(body.data);
  if (body.code !== 0) return empty("unknown", resolvedUsageUrl);
  let remaining = 0;
  let limit = 0;
  if (enterprise) {
    const total = asNum(data.limit_num);
    const used = asNum(data.used_num);
    if (total === -1) return empty("available", resolvedUsageUrl);
    if (total === undefined || used === undefined || total < 0 || used < 0) return empty("unknown", resolvedUsageUrl);
    limit = total;
    remaining = Math.max(0, total - used);
  } else {
    if (!Array.isArray(data.Packages)) return empty("unknown", resolvedUsageUrl);
    for (const p of data.Packages) {
      const pack = asRow(p);
      const total = asNum(pack.CycleTotalCapacity);
      const left = asNum(pack.CycleRemainCapacity);
      if (total === undefined || left === undefined || total < 0 || left < 0) return empty("unknown", resolvedUsageUrl);
      remaining += left;
      limit += total;
    }
  }
  const remainingPct = limit ? (asPct((remaining * 100) / limit) ?? null) : null;
  return {
    status: remaining > 0 ? "available" : "exhausted",
    remainingPct,
    resetsAt: null,
    usageUrl: resolvedUsageUrl,
    windows: [
      {
        label: "Credits",
        remaining,
        limit,
        unit: "credits",
        ...(remainingPct !== null ? { remainingPct } : {}),
      },
    ],
  };
}

async function probeKimi(account, config, route, usageUrl) {
  const env = asStringRecord(config.env);
  const explicitRaw = (env.KIMI_BASE_URL || account.baseUrl || "").trim().replace(/\/+$/, "");
  const normalized =
    explicitRaw === "https://api.kimi.com/coding" || explicitRaw === "https://api.kimi.ai/coding"
      ? `${explicitRaw}/v1`
      : explicitRaw;
  if (normalized && !["https://api.kimi.com/coding/v1", "https://api.kimi.ai/coding/v1"].includes(normalized)) {
    return empty("unsupported");
  }
  const candidates =
    env.KIMI_CODE_HOME || env.KIMI_SHARE_DIR || account.isolatedDir
      ? [expandHome(env.KIMI_CODE_HOME || env.KIMI_SHARE_DIR || account.isolatedDir)]
      : [path.join(os.homedir(), ".kimi-code"), path.join(os.homedir(), ".kimi")];
  let base = normalized || "https://api.kimi.com/coding/v1";
  let token = (env.KIMI_API_KEY || env.KIMI_TOKEN || "").trim();
  if (!token) {
    const portable = decodePortableLoginPayload(env.PASEO_ACCOUNT_LOGIN);
    if (portable) token = String(portable.access_token || portable.accessToken || portable.token || "").trim();
  }
  const slots =
    normalized === "https://api.kimi.ai/coding/v1"
      ? [{ file: `${KIMI_AI_SLOT}.json`, baseUrl: "https://api.kimi.ai/coding/v1" }, { file: "kimi-code.json", baseUrl: "https://api.kimi.ai/coding/v1" }]
      : normalized === "https://api.kimi.com/coding/v1"
        ? [{ file: "kimi-code.json", baseUrl: "https://api.kimi.com/coding/v1" }]
        : [{ file: "kimi-code.json", baseUrl: "https://api.kimi.com/coding/v1" }, { file: `${KIMI_AI_SLOT}.json`, baseUrl: "https://api.kimi.ai/coding/v1" }];
  for (const dir of candidates) {
    if (token) break;
    for (const slot of slots) {
      const cred = asRow(await readJsonSafe(path.join(dir, "credentials", slot.file)));
      const found = String(cred.access_token || cred.accessToken || "").trim();
      if (found) {
        token = found;
        base = slot.baseUrl;
        break;
      }
    }
  }
  if (!token) return empty("unavailable", usageUrl);
  const res = await getQuotaJson(`${base}/usages`, token, route);
  if (res.status === 401 || res.status === 403) return empty("unavailable", usageUrl);
  return res.status === 200 ? parseKimiCodingQuotaBody(res.body, usageUrl) : empty("unknown", usageUrl);
}

async function probeQoder(account, config, route, usageUrl) {
  const isCn = account.domesticPreset === "qoder-cn";
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(QODER(?:CN)?_|ZCODE_|TRAE(?:CLI)?_)/i.test(key)) delete env[key];
  }
  const configured = asStringRecord(config.env);
  Object.assign(env, configured);
  const proxy = await resolveAccountProxy(route).catch(() => null);
  if (proxy) {
    Object.assign(env, {
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      ALL_PROXY: proxy,
      https_proxy: proxy,
      http_proxy: proxy,
      all_proxy: proxy,
    });
  }
  const dirKey = isCn ? "QODERCN_CONFIG_DIR" : "QODER_CONFIG_DIR";
  if (account.isolatedDir) env[dirKey] = expandHome(account.isolatedDir);
  env.QODER_AGENT_SDK_DAEMON = "1";
  let qoderCommand;
  const domestic = await loadSiblingModule("domestic-launcher.mjs");
  if (domestic && typeof domestic.resolveQoderInvocation === "function") {
    const resolved = domestic.resolveQoderInvocation(account.domesticPreset, { env });
    qoderCommand = [resolved.bin, ...resolved.prefix, "--sdk"];
  } else {
    const names =
      process.platform === "win32"
        ? isCn
          ? ["qoderclicn.exe", "qoderclicn.cmd", "qodercn.exe", "qodercn.cmd"]
          : ["qodercli.exe", "qodercli.cmd", "qoder.exe", "qoder.cmd"]
        : isCn
          ? ["qoderclicn", "qodercn"]
          : ["qodercli", "qoder"];
    qoderCommand = [findCli(names), "--sdk"];
  }
  const token = env[isCn ? "QODERCN_PERSONAL_ACCESS_TOKEN" : "QODER_PERSONAL_ACCESS_TOKEN"];
  const cwd = await mkdtemp(path.join(os.tmpdir(), "paseo-quota-"));
  try {
    return await runJsonLineControl(
      qoderCommand,
      env,
      {
        type: "control_request",
        request_id: "init",
        request: {
          type: "daemon.initialize",
          ...(proxy ? { proxy } : {}),
          daemon_protocol_version: 2,
          sdk_version: "1.0.61",
          capabilities: ["multi_session_v2", "daemon_queries_v1"],
          auth: token ? { type: "accessToken", accessToken: token } : { type: "qodercli" },
        },
      },
      (msg, send) => {
        if (msg.type !== "control_response") return undefined;
        const reply = asRow(msg.response);
        if (reply.subtype !== "success") {
          const err = asRow(reply.error);
          const reason = [reply.code, err.code, err.message, typeof reply.error === "string" ? reply.error : ""].join(" ");
          return empty(
            /auth_required|unauthenticated|not (?:logged|signed) in|no credentials|invalid (?:access )?token/i.test(reason)
              ? "unavailable"
              : "unknown",
            usageUrl,
          );
        }
        if (reply.request_id === "init") {
          send({ type: "control_request", request_id: "quota", request: { type: "daemon.get_usage_info" } });
        } else if (reply.request_id === "quota") {
          const usage = asRow(asRow(reply.response).usage);
          const windows = [];
          for (const [k, label] of [
            ["userQuota", "Plan"],
            ["addOnQuota", "Add-on"],
            ["orgResourcePackage", "Organization"],
          ]) {
            const bucket = asRow(usage[k]);
            const remaining = asNum(bucket.remaining);
            const limit = asNum(bucket.total ?? bucket.cap);
            if (remaining !== undefined && remaining >= 0 && limit !== undefined && limit > 0) {
              windows.push({
                label,
                remaining,
                limit,
                remainingPct: asPct((remaining * 100) / limit),
                unit: "credits",
              });
            }
          }
          const usedPct = asPct(usage.totalUsagePercentage);
          const remainingPct = usedPct === undefined ? null : 100 - usedPct;
          const available =
            usage.isQuotaExceeded === false ||
            (usedPct !== undefined && usedPct < 100) ||
            windows.some((w) => (w.remaining ?? 0) > 0);
          const exhausted =
            usage.isQuotaExceeded === true || (usage.isQuotaExceeded === undefined && usedPct === 100);
          if (!available && !exhausted) return empty("unknown", usageUrl);
          return {
            status: exhausted ? "exhausted" : "available",
            remainingPct: exhausted ? 0 : remainingPct,
            resetsAt: null,
            usageUrl,
            windows,
          };
        }
      },
      usageUrl,
      cwd,
      25_000,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

async function probeTrae(account, config, route, usageUrl) {
  const env = { ...process.env, ...asStringRecord(config.env) };
  const proxy = await resolveAccountProxy(route).catch(() => null);
  if (proxy) {
    Object.assign(env, {
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      ALL_PROXY: proxy,
      https_proxy: proxy,
      http_proxy: proxy,
      all_proxy: proxy,
    });
  }
  if (account.isolatedDir) env.TRAE_HOME = expandHome(account.isolatedDir);
  const home = os.homedir();
  const extraDirs =
    process.platform === "win32"
      ? [path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Programs", "TraeCLI", "bin"), path.join(home, ".trae", "bin")]
      : [path.join(home, ".trae", "bin")];
  const bin = findCli(process.platform === "win32" ? ["traecli.exe", "traecli.cmd", "traecli"] : ["traecli"], extraDirs);
  const cwd = await mkdtemp(path.join(os.tmpdir(), "paseo-quota-"));
  try {
    return await runJsonLineControl(
      [bin, "app-server"],
      env,
      { id: 1, method: "initialize", params: { clientInfo: { name: "paseo_quota", version: "1" } } },
      (msg, send) => {
        if (msg.error) {
          return empty(
            /authentication required|not logged in/i.test(String(asRow(msg.error).message || ""))
              ? "unavailable"
              : "unknown",
            usageUrl,
          );
        }
        if (msg.id === 1) {
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read", params: {} });
        }
        if (msg.id !== 2) return undefined;
        const resultObj = asRow(msg.result);
        const byId = asRow(resultObj.rateLimitsByLimitId);
        const rawLimits = asRow(resultObj.rateLimits);
        const limits =
          Object.keys(rawLimits).length > 0
            ? rawLimits
            : asRow(byId.trae ?? byId.codex ?? Object.values(byId)[0]);
        const windows = ["primary", "secondary"].flatMap((label) => {
          const w = asRow(limits[label]);
          const used = asPct(w.usedPercent);
          if (used === undefined) return [];
          const resetsAt = parseIsoDate(w.resetsAt);
          return [
            {
              label: formatDurationWindowLabel(asNum(w.windowDurationMins), label),
              remainingPct: 100 - used,
              ...(resetsAt ? { resetsAt } : {}),
            },
          ];
        });
        return summarizeWindows(windows, usageUrl);
      },
      usageUrl,
      cwd,
      20_000,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

function parseZcodeUsageBody(value, usageUrl) {
  const usage = asRow(value);
  const plan = asRow(usage.zcode);
  const glm = asRow(usage.glm);
  const windows = [];
  if (plan.kind === "success" && Array.isArray(plan.windows)) {
    for (const entry of plan.windows) {
      const w = asRow(entry);
      const remaining = asNum(w.remainingUnits);
      const limit = asNum(w.totalUnits);
      if (remaining !== undefined && limit !== undefined && remaining >= 0 && limit > 0) {
        windows.push({
          label: typeof w.label === "string" ? w.label : String(plan.planName || "ZCode"),
          remaining,
          limit,
          remainingPct: asPct((remaining * 100) / limit),
          unit: "tokens",
        });
      }
    }
  }
  if (glm.kind === "success" && Array.isArray(glm.items)) {
    for (const entry of glm.items) {
      const w = asRow(entry);
      const remainingPct = asPct(w.leftPercent);
      if (remainingPct !== undefined) {
        windows.push({
          label: typeof w.label === "string" ? w.label : "GLM",
          remainingPct,
          ...(parseIsoDate(w.nextResetTime) ? { resetsAt: parseIsoDate(w.nextResetTime) } : {}),
        });
      }
    }
  }
  if (!windows.length) return empty("unknown", usageUrl);
  if (plan.kind === "success" && windows.length > 1) {
    return {
      ...empty(windows.some((w) => (w.remainingPct ?? 0) > 0) ? "available" : "exhausted", usageUrl),
      windows,
    };
  }
  return summarizeWindows(windows, usageUrl);
}

async function probeZcode(account, config, route, usageUrl) {
  const env = asStringRecord(config.env);
  const cwd = await mkdtemp(path.join(os.tmpdir(), "paseo-quota-"));
  try {
    const childEnv = { ...process.env, ...env };
    const proxy = await resolveAccountProxy(route).catch(() => null);
    if (proxy) {
      Object.assign(childEnv, {
        HTTPS_PROXY: proxy,
        HTTP_PROXY: proxy,
        ALL_PROXY: proxy,
        https_proxy: proxy,
        http_proxy: proxy,
        all_proxy: proxy,
      });
    }
    if (account.isolatedDir) childEnv.ZCODE_HOME = expandHome(account.isolatedDir);
    childEnv.XDG_CONFIG_HOME = cwd;
    childEnv.ZCODE_ACP_REMOTE = "0";
    childEnv.npm_config_offline = "true";
    const zcodeCmd =
      Array.isArray(config.command) && config.command.length
        ? config.command
        : [
            findCli(
              process.platform === "win32"
                ? ["zcode-acp-server.cmd", "zcode-acp-server.exe"]
                : ["zcode-acp-server"],
            ),
            "server",
          ];
    const rpcRes = await runJsonLineControl(
      zcodeCmd,
      childEnv,
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
      (msg, send) => {
        if (msg.error) return empty("unknown", usageUrl);
        if (msg.id === 1) send({ jsonrpc: "2.0", id: 2, method: "account/usage_stats", params: {} });
        if (msg.id === 2) return parseZcodeUsageBody(msg.result, usageUrl);
      },
      usageUrl,
      cwd,
      18_000,
    ).catch(() => empty("unknown", usageUrl));
    if (rpcRes.status !== "unknown") return rpcRes;
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }

  let apiKey =
    env.ZCODE_CODING_PLAN_API_KEY?.trim() ||
    env.BIGMODEL_API_KEY?.trim() ||
    env.GLM_API_KEY?.trim() ||
    env.Z_AI_API_KEY?.trim() ||
    env.ZAI_API_KEY?.trim() ||
    "";
  let baseUrl = env.ZCODE_BASE_URL?.trim() || "";
  if (!apiKey) {
    const zcodeHome = expandHome(env.ZCODE_HOME || account.isolatedDir || path.join(os.homedir(), ".zcode"));
    const v2 = asRow(await readJsonSafe(path.join(zcodeHome, "v2", "config.json")));
    const providers = asRow(v2.providers);
    const activeId = typeof v2.activeProvider === "string" ? v2.activeProvider : "";
    for (const entry of [...(activeId ? [asRow(providers[activeId])] : []), ...Object.values(providers).map(asRow)]) {
      const key = String(entry.apiKey || entry.api_key || "").trim();
      if (key) {
        apiKey = key;
        if (!baseUrl) baseUrl = String(entry.baseURL || entry.baseUrl || "").trim();
        break;
      }
    }
  }
  if (apiKey) {
    const region = baseUrl.includes("api.z.ai") || Boolean(env.Z_AI_API_KEY || env.ZAI_API_KEY) ? "intl" : "cn";
    const httpRes = await readGlmOrZaiQuota(route, apiKey, region);
    if (httpRes.status !== "unknown") return httpRes;
  }
  return empty("unavailable", usageUrl);
}

async function inspectLocalDeepSeekHarness(env, isolatedDir) {
  let apiKey = env.DEEPSEEK_API_KEY?.trim() || "";
  const homeDir = expandHome(env.DSH_HOME || isolatedDir || path.join(os.homedir(), ".deepseek-harness"));
  try {
    const credsText = await readFile(path.join(homeDir, ".credentials.yaml"), "utf8");
    const m = credsText.match(/DEEPSEEK_API_KEY:\s*["']?([^"'\s#]+)/);
    if (m?.[1]) apiKey = m[1].trim();
  } catch {
    // Ignore missing .credentials.yaml.
  }
  if (!apiKey) {
    try {
      const dotenv = await readFile(path.join(homeDir, ".env"), "utf8");
      const m = dotenv.match(/^\s*DEEPSEEK_API_KEY\s*=\s*["']?([^"'\r\n#]+)/m);
      if (m?.[1]) apiKey = m[1].trim();
    } catch {
      // Ignore missing .env.
    }
  }
  return apiKey ? { apiKey, baseUrl: "https://api.deepseek.com" } : null;
}

async function probeGlmOrCustom(account, config, route) {
  const env = asStringRecord(config.env);
  const joined = [account.id, ...(Array.isArray(config.command) ? config.command : [])].join(" ").toLowerCase();

  // DeepSeek Harness
  if (env.DEEPSEEK_API_KEY || /(?:^|[/\\\s])dsh(?:\.exe|\.cmd)?(?:\s|$)|deepseek-harness/i.test(joined)) {
    const dsh = await inspectLocalDeepSeekHarness(env, account.isolatedDir);
    if (dsh) {
      const bal = await readApiBalance(dsh.baseUrl, dsh.apiKey, route);
      if (bal) return bal;
    }
    if (/deepseek-harness|(?:^|[/\\\s])dsh(?:\.exe|\.cmd)?(?:\s|$)/i.test(joined)) {
      return empty("unavailable", "https://platform.deepseek.com/usage");
    }
  }

  // GLM / Z.AI
  let glmToken = "";
  let glmRegion = "intl";
  if (env.Z_AI_API_KEY?.trim()) {
    glmToken = env.Z_AI_API_KEY.trim();
  } else if (env.ZAI_API_KEY?.trim()) {
    glmToken = env.ZAI_API_KEY.trim();
  } else if (env.BIGMODEL_API_KEY?.trim() || env.ZHIPU_API_KEY?.trim() || env.ZHIPUAI_API_KEY?.trim()) {
    glmToken = (env.BIGMODEL_API_KEY || env.ZHIPU_API_KEY || env.ZHIPUAI_API_KEY).trim();
    glmRegion = "cn";
  } else if (env.GLM_API_KEY?.trim()) {
    glmToken = env.GLM_API_KEY.trim();
    const b = (env.GLM_BASE_URL || env.OPENAI_BASE_URL || env.ANTHROPIC_BASE_URL || "").toLowerCase();
    glmRegion = b.includes("bigmodel.cn") ? "cn" : "intl";
  } else {
    const xdg = env.XDG_CONFIG_HOME?.trim() ? expandHome(env.XDG_CONFIG_HOME) : path.join(os.homedir(), ".config");
    for (const file of new Set([
      ...(account.isolatedDir ? [path.join(expandHome(account.isolatedDir), "credentials.json")] : []),
      path.join(xdg, "glm-acp-agent", "credentials.json"),
      path.join(os.homedir(), ".config", "glm-acp-agent", "credentials.json"),
    ])) {
      const parsed = asRow(await readJsonSafe(file));
      const key = String(parsed.z_ai_api_key || parsed.api_key || parsed.apiKey || parsed.token || "").trim();
      if (key) {
        glmToken = key;
        const b = String(parsed.base_url || "").toLowerCase();
        glmRegion = b.includes("bigmodel.cn") ? "cn" : "intl";
        break;
      }
    }
  }
  if (glmToken) {
    const primary = await readGlmOrZaiQuota(route, glmToken, glmRegion);
    if (primary.status !== "unavailable" && primary.status !== "unknown") return primary;
    if (env.GLM_API_KEY?.trim() && !env.Z_AI_API_KEY?.trim() && !env.ZAI_API_KEY?.trim()) {
      const alt = await readGlmOrZaiQuota(route, glmToken, glmRegion === "intl" ? "cn" : "intl");
      if (alt.status !== "unavailable" && alt.status !== "unknown") return alt;
    }
    return primary;
  }
  if (/(?:^|[^a-z])(glm-acp-agent|glm-agent|zai|z\.ai|bigmodel|zhipu)(?:[^a-z]|$)/i.test(joined)) {
    return empty("unavailable", "https://z.ai/manage-apikey/subscription");
  }

  if (env.MINIMAX_API_KEY?.trim()) {
    return probeMiniMax(account, config, route);
  }
  const vendorFallbacks = [
    [env.MOONSHOT_API_KEY?.trim(), "https://api.moonshot.cn"],
    [env.OPENROUTER_API_KEY?.trim(), "https://openrouter.ai"],
    [env.SILICONFLOW_API_KEY?.trim(), "https://api.siliconflow.cn"],
    [env.KIMI_API_KEY?.trim() || env.KIMI_TOKEN?.trim(), "https://api.kimi.com/coding/v1"],
  ];
  for (const [key, defaultBase] of vendorFallbacks) {
    if (!key) continue;
    const bal = await readApiBalance(account.baseUrl || defaultBase, key, route);
    if (bal) return bal;
  }
  const baseUrl =
    account.baseUrl ||
    env.OPENAI_BASE_URL?.trim() ||
    env.ANTHROPIC_BASE_URL?.trim() ||
    env.BASE_URL?.trim() ||
    env.API_BASE_URL?.trim() ||
    null;
  const apiKey =
    env.OPENAI_API_KEY?.trim() ||
    env.ANTHROPIC_AUTH_TOKEN?.trim() ||
    env.ANTHROPIC_API_KEY?.trim() ||
    env.API_KEY?.trim() ||
    undefined;
  if (baseUrl && apiKey) {
    const bal = await readApiBalance(baseUrl, apiKey, route);
    return bal ?? readRelayAccountQuota(baseUrl, apiKey, route, env);
  }
  return empty("unsupported");
}

export async function probeAccountQuota(input) {
  const providerId = String(input?.providerId || input?.account?.id || "");
  const account = asRow(input?.account);
  const providers = asRow(input?.providers);
  const config = asRow(input?.config ?? providers[providerId]);
  const env = asStringRecord(config.env);
  const route = {
    proxyUrl: account.proxyUrl || env.HTTPS_PROXY || env.HTTP_PROXY || env.ALL_PROXY || null,
    proxySource: account.proxySource || null,
  };

  const kind = account.kind;
  if (kind === "codex-relay" || kind === "claude-relay") {
    const baseUrl =
      account.baseUrl ||
      (kind === "codex-relay" ? env.OPENAI_BASE_URL : env.ANTHROPIC_BASE_URL) ||
      null;
    const apiKey =
      kind === "codex-relay"
        ? env.OPENAI_API_KEY?.trim()
        : env.ANTHROPIC_AUTH_TOKEN?.trim() || env.ANTHROPIC_API_KEY?.trim();
    if (baseUrl && apiKey) {
      const bal = await readApiBalance(baseUrl, apiKey, route);
      if (bal) return bal;
    }
    return readRelayAccountQuota(baseUrl, apiKey, route, env);
  }
  if (kind === "codex-official") {
    return probeCodexOfficial(providerId, account, config, providers, route);
  }
  if (kind === "claude-official") {
    return probeClaudeOfficial(providerId, account, config, route);
  }
  if (kind === "antigravity") {
    return probeAntigravity(account, config, route);
  }
  if (kind === "domestic-acp") {
    const preset = account.domesticPreset;
    if (preset === "minimax-code" || (preset === "custom-acp" && providerId === "minimax-code")) {
      return probeMiniMax(account, config, route);
    }
    if (preset === "qoder") return probeQoder(account, config, route, "https://docs.qoder.com/cli/usage");
    if (preset === "qoder-cn") return probeQoder(account, config, route, "https://docs.qoder.cn/cli/usage");
    if (preset === "trae") return probeTrae(account, config, route, "https://www.trae.cn");
    if (preset === "workbuddy") return probeBuddy(account, config, route, "https://www.workbuddy.cn/docs/workbuddy/Usage");
    if (preset === "codebuddy") {
      return probeBuddy(
        account,
        config,
        route,
        account.codebuddyRegion === "overseas"
          ? "https://www.codebuddy.ai/profile/plan"
          : "https://www.codebuddy.cn/profile/plan",
      );
    }
    if (preset === "kimi") return probeKimi(account, config, route, "https://www.kimi.com/code/console");
    if (preset === "zcode") return probeZcode(account, config, route, "https://bigmodel.cn/usercenter/glm-coding/usage");
    if (preset === "qwen-code") {
      const base = (account.baseUrl || env.OPENAI_BASE_URL || "").trim();
      const key = env.OPENAI_API_KEY?.trim() || env.DASHSCOPE_API_KEY?.trim();
      if (base && key) {
        const bal = await readApiBalance(base, key, route);
        if (bal) return bal;
        if (!/^https:\/\/[^/]*\.aliyuncs\.com(?:\/|$)/i.test(base)) {
          return readRelayAccountQuota(base, key, route, env);
        }
      }
      return empty(
        "unsupported",
        base && !/^https:\/\/coding\.dashscope\.aliyuncs\.com(?:\/|$)/.test(base)
          ? undefined
          : "https://bailian.console.aliyun.com/cn-beijing/subscription/coding-plan",
      );
    }
    return probeGlmOrCustom(account, config, route);
  }
  return probeGlmOrCustom(account, config, route);
}

export { expandHome, getQuotaJson, readClaudeOAuthToken, readJsonSafe };
