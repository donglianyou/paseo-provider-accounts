import { z } from "zod";
import { getQuotaJson, type AccountQuotaRoute } from "./quota-http";
import {
  RELAY_CHECKIN_TOKEN_ENV,
  RELAY_CHECKIN_USER_ENV,
  type AccountQuotaResult,
  type ManagedAccount,
} from "../shared/contracts";

const amount = z.union([
  z.number().finite(),
  z
    .string()
    .trim()
    .regex(/^-?\d+(?:\.\d+)?$/)
    .transform(Number)
    .pipe(z.number().finite()),
]);
const deepSeekBalance = z.object({
  is_available: z.boolean(),
  balance_infos: z
    .array(z.object({ currency: z.enum(["CNY", "USD"]), total_balance: amount }))
    .min(1),
});
const moonshotBalance = z.object({
  code: z.literal(0),
  data: z.object({ available_balance: amount }),
});
const openRouterBalance = z.object({
  data: z.object({ total_credits: amount, total_usage: amount }),
});
const siliconFlowBalance = z.object({
  code: z.number().optional(),
  status: z.boolean().optional(),
  data: z.object({
    totalBalance: amount.optional(),
    balance: amount.optional(),
  }),
});
const noValue = { remainingPct: null, resetsAt: null } as const;
type Balance = NonNullable<AccountQuotaResult["balances"]>[number];

function result(
  balances: Balance[],
  available = balances.some((b) => b.amount > 0),
): AccountQuotaResult {
  return { ...noValue, status: available ? "available" : "exhausted", balances };
}

function billingError(host: string, httpStatus: number): AccountQuotaResult["status"] {
  if (![401, 403].includes(httpStatus)) return "unknown";
  // OpenRouter reserves the account-level balance for management keys.
  return host === "openrouter.ai" ? "unsupported" : "unavailable";
}

function parseGlmLimitWindows(body: unknown): NonNullable<AccountQuotaResult["windows"]> | null {
  const root = asRow(body);
  if (root.success !== true) return null;
  const data = asRow(root.data);
  if (!Array.isArray(data.limits)) return null;
  const windows: NonNullable<AccountQuotaResult["windows"]> = [];
  for (const rawEntry of data.limits) {
    const entry = asRow(rawEntry);
    const usage = asFiniteNumber(entry.usage);
    const remaining = asFiniteNumber(entry.remaining);
    const currentValue = asFiniteNumber(entry.currentValue);
    const totalFromParts =
      remaining !== undefined && currentValue !== undefined ? remaining + currentValue : undefined;
    const total =
      totalFromParts !== undefined && totalFromParts > 0 ? totalFromParts : usage;
    let remainingPct: number | undefined;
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
      const usedPct = asFiniteNumber(entry.percentage);
      if (usedPct !== undefined && usedPct >= 0 && usedPct <= 100) {
        remainingPct = Math.max(0, Math.min(100, Number((100 - usedPct).toFixed(2))));
      }
    }
    if (remainingPct === undefined) continue;
    const type = typeof entry.type === "string" ? entry.type : "";
    const num = asFiniteNumber(entry.number);
    let label = type || "GLM";
    if (type === "TOKENS_LIMIT") {
      label = num === 5 ? "5h" : num === 7 ? "7d" : num !== undefined ? `${num}h` : "Tokens";
    } else if (type === "MCP_LIMIT" || type === "TIME_LIMIT") {
      label = "MCP";
    }
    const nextReset = asFiniteNumber(entry.nextResetTime);
    const resetsAt =
      nextReset && nextReset > 0
        ? new Date(nextReset > 1e12 ? nextReset : nextReset * 1000).toISOString()
        : undefined;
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

const MIN_PLAN_EXPIRY_MS = Date.UTC(2000, 0, 1);

function parsePlanExpiryDate(value: unknown): string | undefined {
  const iso = parseIsoDate(value);
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms >= MIN_PLAN_EXPIRY_MS ? iso : undefined;
}

function pickBestZaiSubscription(
  data: unknown,
): { expired: boolean; planExpiresAt?: string } | null {
  if (!Array.isArray(data) || data.length === 0) return null;
  let best: { inactive: boolean; expiryMs: number; planExpiresAt?: string } | null = null;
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
  return { expired: best.inactive, ...(best.planExpiresAt ? { planExpiresAt: best.planExpiresAt } : {}) };
}

export async function readGlmOrZaiQuota(
  account: AccountQuotaRoute,
  token: string,
  region: "cn" | "intl",
): Promise<AccountQuotaResult> {
  const origin = region === "intl" ? "https://api.z.ai" : "https://open.bigmodel.cn";
  const usageUrl =
    region === "intl"
      ? "https://z.ai/manage-apikey/subscription"
      : "https://bigmodel.cn/usercenter/glm-coding/usage";
  const emptyResult = { ...noValue, usageUrl };
  let limitResult: AccountQuotaResult | null = null;
  try {
    const res = await getQuotaJson(
      `${origin}/api/monitor/usage/quota/limit`,
      token,
      account,
    );
    if (res.status === 401 || res.status === 403) {
      return { ...emptyResult, status: "unavailable" };
    }
    if (res.status >= 200 && res.status < 300) {
      const root = asRow(res.body);
      if (root.success === false) {
        const code = asFiniteNumber(root.code);
        const msg = typeof root.msg === "string" ? root.msg : "";
        if (code === 401 || code === 1001 || /auth|token|鉴权|授权|未登录/i.test(msg)) {
          return { ...emptyResult, status: "unavailable" };
        }
      }
      const windows = parseGlmLimitWindows(res.body);
      if (windows && windows.length > 0) {
        const pcts = windows
          .map((w) => w.remainingPct)
          .filter((v): v is number => v !== undefined);
        const remainingPct = pcts.length ? Math.min(...pcts) : null;
        const limiting = windows.filter((w) => w.remainingPct === remainingPct);
        const resetsAt =
          limiting.length > 0 && limiting.every((w) => w.resetsAt)
            ? (limiting
                .map((w) => w.resetsAt!)
                .sort()
                .at(-1) ?? null)
            : null;
        limitResult = {
          status: remainingPct === 0 ? "exhausted" : "available",
          remainingPct,
          resetsAt,
          windows,
          usageUrl,
        };
      }
    }
  } catch {
    // Fall through to Z.AI subscription list endpoint for international accounts.
  }

  if (region === "intl") {
    try {
      const subRes = await getQuotaJson(
        "https://api.z.ai/api/biz/subscription/list",
        token,
        account,
      );
      if (subRes.status === 401 || subRes.status === 403) {
        return limitResult ?? { ...emptyResult, status: "unavailable" };
      }
      if (subRes.status >= 200 && subRes.status < 300) {
        const data = (subRes.body as { data?: unknown } | null)?.data;
        const picked = pickBestZaiSubscription(data);
        if (limitResult) {
          return picked?.planExpiresAt
            ? { ...limitResult, planExpiresAt: picked.planExpiresAt }
            : limitResult;
        }
        if (!picked) return { ...emptyResult, status: "unavailable" };
        return {
          ...emptyResult,
          status: picked.expired ? "exhausted" : "available",
          ...(picked.planExpiresAt ? { planExpiresAt: picked.planExpiresAt } : {}),
        };
      }
    } catch {
      if (limitResult) return limitResult;
      return { ...emptyResult, status: "unknown" };
    }
  }

  if (limitResult) return limitResult;
  return { ...emptyResult, status: "unknown" };
}

function parseKimiCodingQuotaBody(body: unknown, usageUrl: string): AccountQuotaResult {
  const data = asRow(body);
  const limits = Array.isArray(data.limits) ? data.limits : [];
  const entries = [...(data.usage ? [{ detail: data.usage }] : []), ...limits];
  const windows: NonNullable<AccountQuotaResult["windows"]> = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = asRow(entries[i]);
    const detail = asRow(entry.detail);
    const source = asFiniteNumber(detail.limit) !== undefined ? detail : entry;
    const limit = asFiniteNumber(source.limit);
    const used = asFiniteNumber(source.used);
    const remaining =
      asFiniteNumber(source.remaining) ??
      (limit !== undefined && used !== undefined ? limit - used : undefined);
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
    const duration = asFiniteNumber(win.duration ?? entry.duration ?? source.duration);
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
    const rawReset = source.resetTime ?? source.reset_time ?? source.resetAt ?? source.reset_at;
    const parsedReset =
      typeof rawReset === "string" || typeof rawReset === "number" ? new Date(rawReset) : null;
    const resetsAt =
      parsedReset && Number.isFinite(parsedReset.valueOf()) ? parsedReset.toISOString() : undefined;
    windows.push({
      label,
      remainingPct: Number(((remaining * 100) / limit).toFixed(2)),
      remaining,
      limit,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  if (!windows.length) return { ...noValue, status: "unknown", usageUrl };
  const remainingPct = Math.min(...windows.map((w) => w.remainingPct!));
  const limiting = windows.filter((w) => w.remainingPct === remainingPct);
  const resetsAt =
    limiting.every((w) => w.resetsAt)
      ? (limiting
          .map((w) => w.resetsAt!)
          .sort()
          .at(-1) ?? null)
      : null;
  return {
    status: remainingPct === 0 ? "exhausted" : "available",
    remainingPct,
    resetsAt,
    windows,
    usageUrl,
  };
}

function parseMiniMaxTokenPlanBody(body: unknown, usageUrl: string): AccountQuotaResult {
  const root = asRow(body);
  const baseResp = asRow(root.base_resp);
  const code = asFiniteNumber(baseResp.status_code);
  if (code === 2062) return { ...noValue, status: "unsupported", usageUrl };
  if (code && code !== 0) return { ...noValue, status: "unknown", usageUrl };
  const remains = Array.isArray(root.model_remains) ? root.model_remains : [];
  const groups: Array<{ windows: NonNullable<AccountQuotaResult["windows"]>; unlimited: boolean }> = [];
  for (const rawRow of remains) {
    const r = asRow(rawRow);
    const name = typeof r.model_name === "string" && r.model_name.trim() ? r.model_name.trim() : "MiniMax";
    const intervalStatus = asFiniteNumber(r.current_interval_status);
    const weeklyStatus = asFiniteNumber(r.current_weekly_status);
    const intervalPct = asFiniteNumber(r.current_interval_remaining_percent);
    const weeklyPct = asFiniteNumber(r.current_weekly_remaining_percent);
    const endTime = asFiniteNumber(r.end_time);
    const weeklyEndTime = asFiniteNumber(r.weekly_end_time);
    const groupWindows: NonNullable<AccountQuotaResult["windows"]> = [];
    if (intervalStatus !== 3 && intervalPct !== undefined && intervalPct >= 0 && intervalPct <= 100) {
      groupWindows.push({
        label: `${name} · 5h`,
        remainingPct: intervalPct,
        ...(endTime && endTime > 0 && endTime <= 8.64e15
          ? { resetsAt: new Date(endTime).toISOString() }
          : {}),
      });
    }
    if (weeklyStatus !== 3 && weeklyPct !== undefined && weeklyPct >= 0 && weeklyPct <= 100) {
      groupWindows.push({
        label: `${name} · 7d`,
        remainingPct: weeklyPct,
        ...(weeklyEndTime && weeklyEndTime > 0 && weeklyEndTime <= 8.64e15
          ? { resetsAt: new Date(weeklyEndTime).toISOString() }
          : {}),
      });
    }
    groups.push({ windows: groupWindows, unlimited: intervalStatus === 3 && weeklyStatus === 3 });
  }
  const windows = groups.flatMap((g) => g.windows);
  if (!windows.length && !groups.some((g) => g.unlimited)) {
    return { ...noValue, status: "unknown", usageUrl };
  }
  const exhausted =
    groups.length > 0 && groups.every((g) => g.windows.some((w) => w.remainingPct === 0));
  const knownAvailable = groups.some(
    (g) => g.unlimited || (g.windows.length > 0 && g.windows.every((w) => (w.remainingPct ?? 0) > 0)),
  );
  const total =
    groups.length === 1 && windows.length
      ? Math.min(...windows.map((w) => w.remainingPct!))
      : null;
  const limiting = windows.filter((w) => w.remainingPct === total);
  const resetsAt =
    limiting.length > 0 && limiting.every((w) => w.resetsAt)
      ? (limiting
          .map((w) => w.resetsAt!)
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

// Only use the origin the account is configured for. Regional billing accounts are independent.
export async function readApiBalance(
  account: Pick<ManagedAccount, "baseUrl" | "kind"> & AccountQuotaRoute,
  apiKey: string,
): Promise<AccountQuotaResult | null> {
  if (!account.baseUrl) return null;
  let url: URL;
  try {
    url = new URL(account.baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  const host = url.hostname;
  if (host === "open.bigmodel.cn") {
    return readGlmOrZaiQuota(account, apiKey, "cn");
  }
  if (host === "api.z.ai") {
    return readGlmOrZaiQuota(account, apiKey, "intl");
  }
  if ((host === "api.minimaxi.com" || host === "api.minimax.io") && apiKey.startsWith("sk-cp-")) {
    const usageUrl =
      host === "api.minimaxi.com"
        ? "https://platform.minimaxi.com/user-center/payment/token-plan"
        : "https://platform.minimax.io/user-center/payment/token-plan";
    try {
      const response = await getQuotaJson(
        new URL("/v1/token_plan/remains", url.origin).href,
        apiKey,
        account,
      );
      if (response.status === 401 || response.status === 403) {
        return { ...noValue, status: "unavailable", usageUrl };
      }
      return response.status === 200
        ? parseMiniMaxTokenPlanBody(response.body, usageUrl)
        : { ...noValue, status: "unknown", usageUrl };
    } catch {
      return { ...noValue, status: "unknown", usageUrl };
    }
  }
  if ((host === "api.kimi.com" || host === "api.kimi.ai") && /^\/coding(?:\/|$)/.test(url.pathname)) {
    const usageUrl = "https://www.kimi.com/code/console";
    try {
      const response = await getQuotaJson(
        new URL("/coding/v1/usages", url.origin).href,
        apiKey,
        account,
      );
      if (response.status === 401 || response.status === 403) {
        return { ...noValue, status: "unavailable", usageUrl };
      }
      return response.status === 200
        ? parseKimiCodingQuotaBody(response.body, usageUrl)
        : { ...noValue, status: "unknown", usageUrl };
    } catch {
      return { ...noValue, status: "unknown", usageUrl };
    }
  }
  let endpoint: string;
  let usageUrl: string;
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
    const response = await getQuotaJson(new URL(endpoint, url.origin).href, apiKey, account);
    if (response.status < 200 || response.status >= 300) {
      return { ...noValue, status: billingError(host, response.status), usageUrl };
    }
    const body = response.body;
    if (host === "api.deepseek.com") {
      const data = deepSeekBalance.parse(body);
      return result(
        data.balance_infos.map((b) => ({ currency: b.currency, amount: b.total_balance })),
        data.is_available,
      );
    }
    if (host === "openrouter.ai") {
      const { data } = openRouterBalance.parse(body);
      return result([
        {
          currency: "USD",
          amount: Number((data.total_credits - data.total_usage).toPrecision(15)),
        },
      ]);
    }
    if (host === "api.siliconflow.cn" || host === "api.siliconflow.com") {
      const parsed = siliconFlowBalance.parse(body);
      const val = parsed.data.totalBalance ?? parsed.data.balance;
      if (val === undefined) return { ...noValue, status: "unknown", usageUrl };
      return result([{ currency: host.endsWith(".cn") ? "CNY" : "USD", amount: val }]);
    }
    const { data } = moonshotBalance.parse(body);
    return result([
      { currency: host.endsWith(".cn") ? "CNY" : "USD", amount: data.available_balance },
    ]);
  } catch {
    return { ...noValue, status: "unknown", usageUrl };
  }
}

const ONE_API_QUOTA_PER_USD = 500_000;

function asRow(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function roundUsd(value: number): number {
  return Number(Math.max(0, value).toFixed(4));
}

function parseRelayTokenUsage(body: unknown, usageUrl: string): AccountQuotaResult | null {
  const root = asRow(body);
  if (root.code === false || root.success === false) return null;
  const data = asRow(root.data ?? root);
  const planExpiresAt = parsePlanExpiryDate(data.expires_at);
  if (data.unlimited_quota === true) {
    return {
      ...noValue,
      status: "available",
      usageUrl,
      ...(planExpiresAt ? { resetsAt: planExpiresAt, planExpiresAt } : {}),
    };
  }
  const available = asFiniteNumber(data.total_available);
  const granted = asFiniteNumber(data.total_granted);
  const used = asFiniteNumber(data.total_used);
  const remainingUnits =
    available !== undefined
      ? available
      : granted !== undefined && used !== undefined
        ? Math.max(0, granted - used)
        : undefined;
  if (remainingUnits === undefined || remainingUnits < 0) return null;
  const usd = roundUsd(remainingUnits / ONE_API_QUOTA_PER_USD);
  const totalUnits = granted !== undefined && granted > 0 ? granted : undefined;
  const remainingPct =
    totalUnits !== undefined
      ? Math.max(0, Math.min(100, Number(((remainingUnits * 100) / totalUnits).toFixed(2))))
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

function parseRelaySelfQuota(body: unknown, usageUrl: string): AccountQuotaResult | null {
  const root = asRow(body);
  if (root.success === false) return null;
  const data = asRow(root.data);
  const quota = asFiniteNumber(data.quota);
  if (quota === undefined || quota < 0) return null;
  const used = asFiniteNumber(data.used_quota);
  const usd = roundUsd(quota / ONE_API_QUOTA_PER_USD);
  const total = used !== undefined && used >= 0 ? quota + used : undefined;
  const remainingPct =
    total && total > 0
      ? Math.max(0, Math.min(100, Number(((quota * 100) / total).toFixed(2))))
      : null;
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

function buildRelayCheckinAuth(rawToken: string): { token: string; extraHeaders: Record<string, string> } {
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

function parseIsoDate(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value > 1e12 ? value : value * 1000).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  }
  return undefined;
}

function parseSub2ApiUsage(body: unknown, usageUrl: string): AccountQuotaResult | null {
  const root = asRow(body);
  if (root.success === false || root.code === false) return null;
  const data = root.data && typeof root.data === "object" && !Array.isArray(root.data) ? asRow(root.data) : root;
  const sub = asRow(data.subscription);
  const windows: NonNullable<AccountQuotaResult["windows"]> = [];
  for (const [prefix, label] of [
    ["daily", "Daily"],
    ["weekly", "Weekly"],
    ["monthly", "Monthly"],
  ] as const) {
    const limit = asFiniteNumber(sub[`${prefix}_limit_usd`]);
    const used = asFiniteNumber(sub[`${prefix}_usage_usd`]);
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
  const remaining = asFiniteNumber(data.remaining ?? data.balance ?? data.wallet_balance);
  if (remaining === undefined && windows.length === 0) return null;
  const balances =
    remaining !== undefined && remaining >= 0
      ? [{ currency: "USD" as const, amount: roundUsd(remaining) }]
      : undefined;
  const pcts = windows
    .map((w) => w.remainingPct)
    .filter((v): v is number => v !== undefined);
  const remainingPct = pcts.length ? Math.min(...pcts) : null;
  const limiting = windows.filter((w) => w.remainingPct === remainingPct);
  const resetsAt =
    limiting.length > 0 && limiting.every((w) => w.resetsAt)
      ? (limiting
          .map((w) => w.resetsAt!)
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

function parseRelayWhamUsage(body: unknown, usageUrl: string): AccountQuotaResult | null {
  const root = asRow(body);
  const rateLimit = asRow(root.rate_limit);
  const windows: NonNullable<AccountQuotaResult["windows"]> = [];
  for (const [key, fallback] of [
    ["primary_window", "5h"],
    ["secondary_window", "7d"],
  ] as const) {
    const win = asRow(rateLimit[key]);
    const usedPct = asFiniteNumber(win.used_percent);
    if (usedPct === undefined || usedPct < 0 || usedPct > 100) continue;
    const secs = asFiniteNumber(win.limit_window_seconds);
    let label: string = fallback;
    if (secs && secs > 0) {
      const mins = Math.round(secs / 60);
      if (mins === 300) label = "5h";
      else if (mins === 10080) label = "7d";
      else if (mins % 1440 === 0) label = `${mins / 1440}d`;
      else if (mins % 60 === 0) label = `${mins / 60}h`;
      else label = `${mins}m`;
    }
    const resetsAt = parseIsoDate(win.reset_at);
    windows.push({
      label,
      remainingPct: Math.max(0, Math.min(100, Number((100 - usedPct).toFixed(2)))),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  if (!windows.length) return null;
  const remainingPct = Math.min(...windows.map((w) => w.remainingPct!));
  const limiting = windows.filter((w) => w.remainingPct === remainingPct);
  const resetsAt =
    limiting.length > 0 && limiting.every((w) => w.resetsAt)
      ? (limiting
          .map((w) => w.resetsAt!)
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
    usageUrl,
  };
}

/**
 * Query remaining quota for third-party One-API / New-API / Sub2API / OpenAI-compatible relays.
 * Only sends credentials to the account's own configured HTTPS origin.
 */
export async function readRelayAccountQuota(
  account: Pick<ManagedAccount, "baseUrl" | "kind"> & AccountQuotaRoute,
  apiKey: string | undefined,
  env: Record<string, string> = {},
): Promise<AccountQuotaResult> {
  if (!account.baseUrl) return { ...noValue, status: "unsupported" };
  let url: URL;
  try {
    url = new URL(account.baseUrl);
  } catch {
    return { ...noValue, status: "unsupported" };
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    return { ...noValue, status: "unsupported" };
  }
  const usageUrl = url.origin;

  // 1) If a One-API / New-API / Veloera / Rix-API user session token is configured, query /api/user/self.
  const checkinToken = env[RELAY_CHECKIN_TOKEN_ENV]?.trim();
  const checkinUser = env[RELAY_CHECKIN_USER_ENV]?.trim();
  if (checkinToken) {
    try {
      const auth = buildRelayCheckinAuth(checkinToken);
      const headers: Record<string, string> = {
        ...auth.extraHeaders,
        ...(checkinUser
          ? {
              "New-Api-User": checkinUser,
              "Rix-Api-User": checkinUser,
              "Veloera-User": checkinUser,
            }
          : {}),
      };
      const res = await getQuotaJson(new URL("/api/user/self", url.origin).href, auth.token, account, headers);
      if (res.status >= 200 && res.status < 300) {
        const parsed = parseRelaySelfQuota(res.body, usageUrl);
        if (parsed) return parsed;
      }
    } catch {
      // Fall through to API key billing probes.
    }
  }

  if (!apiKey) {
    return { ...noValue, status: "unsupported", usageUrl };
  }

  // 2) New-API standard token quota endpoint (/api/usage/token).
  try {
    const res = await getQuotaJson(new URL("/api/usage/token", url.origin).href, apiKey, account);
    if (res.status >= 200 && res.status < 300) {
      const parsed = parseRelayTokenUsage(res.body, usageUrl);
      if (parsed) return parsed;
    }
  } catch {
    // Fall through to Sub2API and OpenAI-compatible dashboard billing endpoints.
  }

  // 3) Sub2API client usage & balance endpoint (/v1/usage).
  try {
    const res = await getQuotaJson(new URL("/v1/usage", url.origin).href, apiKey, account);
    if (res.status >= 200 && res.status < 300) {
      const parsed = parseSub2ApiUsage(res.body, usageUrl);
      if (parsed) return parsed;
    }
  } catch {
    // Fall through to OpenAI-compatible dashboard billing endpoints.
  }

  // 4) One-API / New-API / Sub2API OpenAI-compatible billing subscription + usage endpoints.
  for (const prefix of ["/v1/dashboard/billing", "/dashboard/billing"] as const) {
    try {
      const subRes = await getQuotaJson(
        new URL(`${prefix}/subscription`, url.origin).href,
        apiKey,
        account,
      );
      if (subRes.status >= 200 && subRes.status < 300) {
        const sub = asRow(subRes.body);
        const hardLimit = asFiniteNumber(sub.hard_limit_usd ?? sub.system_hard_limit_usd);
        const planExpiresAt = parsePlanExpiryDate(sub.access_until ?? sub.expires_at ?? sub.expire_at);
        if (hardLimit !== undefined && hardLimit >= 0) {
          if (hardLimit >= 1e8) {
            return {
              ...noValue,
              status: "available",
              usageUrl,
              ...(planExpiresAt ? { planExpiresAt } : {}),
            };
          }
          const now = new Date();
          const start = new Date(now.getTime() - 99 * 86400_000).toISOString().slice(0, 10);
          const end = new Date(now.getTime() + 86400_000).toISOString().slice(0, 10);
          const usageRes = await getQuotaJson(
            new URL(`${prefix}/usage?start_date=${start}&end_date=${end}`, url.origin).href,
            apiKey,
            account,
          ).catch(() => null);
          const totalUsageCents =
            usageRes && usageRes.status >= 200 && usageRes.status < 300
              ? asFiniteNumber(asRow(usageRes.body).total_usage)
              : undefined;
          const usedUsd = totalUsageCents !== undefined && totalUsageCents >= 0 ? totalUsageCents / 100 : 0;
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
      // Relay does not expose this dashboard billing path.
    }
  }

  // 5) Legacy OpenAI-compatible credit_grants endpoint (USD values directly).
  for (const grantPath of ["/v1/dashboard/billing/credit_grants", "/dashboard/billing/credit_grants"] as const) {
    try {
      const grantsRes = await getQuotaJson(
        new URL(grantPath, url.origin).href,
        apiKey,
        account,
      );
      if (grantsRes.status >= 200 && grantsRes.status < 300) {
        const grants = asRow(grantsRes.body);
        const granted = asFiniteNumber(grants.total_granted);
        const used = asFiniteNumber(grants.total_used);
        const available = asFiniteNumber(grants.total_available);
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
      // Relay does not expose credit_grants endpoint.
    }
  }

  // 6) Sub2API ChatGPT/Codex upstream-compatible rate-limit window endpoint (/backend-api/wham/usage).
  try {
    const whamRes = await getQuotaJson(
      new URL("/backend-api/wham/usage", url.origin).href,
      apiKey,
      account,
    );
    if (whamRes.status >= 200 && whamRes.status < 300) {
      const parsed = parseRelayWhamUsage(whamRes.body, usageUrl);
      if (parsed) return parsed;
    }
  } catch {
    // Relay does not expose wham usage endpoint.
  }

  return { ...noValue, status: "unsupported", usageUrl };
}
