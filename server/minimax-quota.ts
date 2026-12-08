import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { parseSimpleYaml } from "./simple-yaml";
import { z } from "zod";
import type { AccountQuotaResult, ManagedAccount } from "../shared/contracts";
import { asStringRecord, expandUserPath, type RawProviderConfig } from "./accounts";
import { decodePortableLoginPayload } from "./checkin-utils";
import { syncMiniMaxAuthFromSource } from "./domestic-launcher.mjs";
import { getQuotaJson } from "./quota-http";

type Region = "cn" | "global";
const regions = {
  cn: {
    api: "https://api.minimaxi.com",
    agentApi: "https://agent.minimaxi.com",
    oauthQuota: "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode",
    usage: "https://platform.minimaxi.com/user-center/payment/token-plan",
  },
  global: {
    api: "https://api.minimax.io",
    agentApi: "https://agent.minimax.io",
    oauthQuota: "https://platform.minimax.io/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode",
    usage: "https://platform.minimax.io/user-center/payment/token-plan",
  },
};
const officialOrigins = new Map<string, Region>([
  [regions.cn.api, "cn"],
  [regions.global.api, "global"],
  ["https://agent.minimax.cn", "cn"],
  ["https://agent.minimaxi.com", "cn"],
  ["https://www.minimaxi.com", "cn"],
  ["https://platform.minimaxi.com", "cn"],
  ["https://agent.minimax.io", "global"],
  ["https://platform.minimax.io", "global"],
]);
const configSchema = z.object({
  defaultModel: z.string().optional(),
  provider: z.object({
    minimax: z.object({
      options: z.object({ baseURL: z.string().optional(), apiKey: z.string().optional() }),
    }),
  }),
});
const empty = (status: AccountQuotaResult["status"], usageUrl?: string): AccountQuotaResult => ({
  status,
  remainingPct: null,
  resetsAt: null,
  ...(usageUrl ? { usageUrl } : {}),
});

async function profile(dir: string | null) {
  if (!dir) return;
  try {
    const file = path.join(expandUserPath(dir), "config.yaml");
    if ((await stat(file)).size > 1024 * 1024) return;
    const config = configSchema.safeParse(parseSimpleYaml(await readFile(file, "utf8")));
    if (
      !config.success ||
      (config.data.defaultModel && !config.data.defaultModel.startsWith("minimax/"))
    )
      return;
    return config.data.provider.minimax.options;
  } catch {
    return;
  }
}

function originOf(raw: string) {
  try {
    const url = new URL(raw);
    if (!url.username && !url.password && officialOrigins.has(url.origin)) return url.origin;
  } catch {
    /* A regionless or third-party profile cannot identify a MiniMax billing account. */
  }
  return null;
}
const numeric = z.union([
  z.number().finite(),
  z
    .string()
    .regex(/^\d+(?:\.\d+)?$/)
    .transform(Number)
    .pipe(z.number().finite()),
]);
const model = z.object({
  model_name: z.string().optional(),
  current_interval_remaining_percent: numeric.nullish(),
  current_weekly_remaining_percent: numeric.nullish(),
  current_interval_total_count: numeric.nullish(),
  current_interval_usage_count: numeric.nullish(),
  current_weekly_total_count: numeric.nullish(),
  current_weekly_usage_count: numeric.nullish(),
  current_interval_status: numeric.nullish(),
  current_weekly_status: numeric.nullish(),
  end_time: numeric.nullish(),
  weekly_end_time: numeric.nullish(),
});
const responseSchema = z.object({
  base_resp: z.object({ status_code: numeric.optional() }).nullish(),
  model_remains: z.array(z.unknown()).nullish(),
});
function window(
  label: string,
  pct: number | null | undefined,
  timestamp: number | null | undefined,
) {
  if (pct == null || pct < 0 || pct > 100) return null;
  const date =
    timestamp && timestamp > 0 && timestamp <= 8.64e15 ? new Date(timestamp).toISOString() : null;
  return { label, remainingPct: Math.round(pct * 100) / 100, ...(date ? { resetsAt: date } : {}) };
}
function summarize(
  body: unknown,
  usageUrl: string,
  options: { allowUsageCountAsRemaining?: boolean } = {},
): AccountQuotaResult {
  const response = responseSchema.safeParse(body);
  if (!response.success) return empty("unknown", usageUrl);
  const code = response.data.base_resp?.status_code;
  if (code === 2062) return empty("unsupported", usageUrl);
  if (code) return empty("unknown", usageUrl);
  const groups = (response.data.model_remains ?? []).flatMap((row) => {
    const data = model.safeParse(row);
    if (!data.success) return [];
    const r = data.data;
    const name = r.model_name || "MiniMax";
    // Different MiniMax endpoints have used usage_count for opposite directions.
    // The API-key /v1/token_plan/remains endpoint keeps counts ambiguous; OAuth /coding_plan/remains
    // explicitly treats usage_count / total_count * 100 as remainingPct (verified in mcode 0.8.2).
    const intervalPct =
      r.current_interval_remaining_percent ??
      (options.allowUsageCountAsRemaining &&
      r.current_interval_total_count != null &&
      r.current_interval_total_count > 0 &&
      r.current_interval_usage_count != null
        ? Math.max(0, Math.min(100, (r.current_interval_usage_count * 100) / r.current_interval_total_count))
        : null);
    const weeklyPct =
      r.current_weekly_remaining_percent ??
      (options.allowUsageCountAsRemaining &&
      r.current_weekly_total_count != null &&
      r.current_weekly_total_count > 0 &&
      r.current_weekly_usage_count != null
        ? Math.max(0, Math.min(100, (r.current_weekly_usage_count * 100) / r.current_weekly_total_count))
        : null);
    const windows = [
      r.current_interval_status === 3
        ? null
        : window(name + " · 5h", intervalPct, r.end_time),
      r.current_weekly_status === 3
        ? null
        : window(name + " · 7d", weeklyPct, r.weekly_end_time),
    ].filter((w) => w != null);
    const unlimited = r.current_interval_status === 3 && r.current_weekly_status === 3;
    return [{ windows, unlimited }];
  });
  const windows = groups.flatMap((g) => g.windows);
  if (!windows.length && !groups.some((g) => g.unlimited)) return empty("unknown", usageUrl);
  const exhausted =
    groups.length > 0 && groups.every((g) => g.windows.some((w) => w.remainingPct === 0));
  const knownAvailable = groups.some(
    (g) => g.unlimited || (g.windows.length > 0 && g.windows.every((w) => w.remainingPct > 0)),
  );
  const total =
    groups.length === 1 && windows.length ? Math.min(...windows.map((w) => w.remainingPct)) : null;
  const limiting = windows.filter((w) => w.remainingPct === total);
  const resetsAt =
    limiting.length > 0 && limiting.every((w) => w.resetsAt)
      ? (limiting
          .map((w) => w.resetsAt!)
          .sort()
          .at(-1) ?? null)
      : null;
  const status = exhausted ? "exhausted" : "available";
  return {
    status: !exhausted && !knownAvailable ? "unknown" : status,
    remainingPct: exhausted ? 0 : total,
    resetsAt,
    windows,
    usageUrl,
  };
}

interface MiniMaxOAuthCreds {
  accessToken: string;
  region: Region;
  expiresAtMs?: number;
}

function asRow(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function extractOAuthEntry(
  raw: Record<string, unknown>,
  fallbackRegion: Region,
): MiniMaxOAuthCreds | null {
  const token =
    (typeof raw.accessToken === "string" && raw.accessToken.trim()) ||
    (typeof raw.access_token === "string" && raw.access_token.trim()) ||
    "";
  if (!token) return null;
  const rawRegion = typeof raw.region === "string" ? raw.region.trim().toLowerCase() : "";
  const region: Region =
    rawRegion === "global" || rawRegion === "en" || rawRegion === "io"
      ? "global"
      : rawRegion === "cn"
        ? "cn"
        : fallbackRegion;
  const exp = raw.expiresAtMs ?? raw.expires_at_ms;
  const expiresAtMs = typeof exp === "number" && Number.isFinite(exp) ? exp : undefined;
  return { accessToken: token, region, expiresAtMs };
}

function extractOAuthFromAuthJson(
  raw: unknown,
  pathRegion: Region | null,
  fallbackRegion: Region,
): MiniMaxOAuthCreds | null {
  const doc = asRow(raw);
  const records = asRow(doc.records);
  for (const [key, value] of Object.entries(records)) {
    const entry = asRow(value);
    const keyLower = key.toLowerCase();
    const keyRegion: Region | null =
      keyLower.includes(".en") || keyLower.includes("global")
        ? "global"
        : keyLower.includes(".cn")
          ? "cn"
          : null;
    const creds = extractOAuthEntry(entry, keyRegion ?? pathRegion ?? fallbackRegion);
    if (creds) return creds;
  }
  return extractOAuthEntry(doc, pathRegion ?? fallbackRegion);
}

async function readJsonSafe(filePath: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function readPreferredRegion(dir: string): Promise<Region | null> {
  const pref = asRow(await readJsonSafe(path.join(dir, "preferences", "mcode-region.json")));
  const prod = asRow(pref.regions).prod;
  if (prod === "en" || prod === "global") return "global";
  if (prod === "cn") return "cn";
  return null;
}

async function readMiniMaxKeychainOAuth(
  dir: string,
  sub: string,
  reg: Region,
): Promise<MiniMaxOAuthCreds | null> {
  if (process.platform !== "darwin") return null;
  const resolvedAuthHome = path.join(path.resolve(dir), "auth");
  const service = `com.minimax.mcode.oauth.prod.${sub}`;
  const account = createHash("sha256").update(`${resolvedAuthHome}\0mcode-public`).digest("base64url");
  try {
    const { stdout } = await execCommand(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      { timeout: 2500, maxBuffer: 64 * 1024 },
    );
    const parsed = JSON.parse(stdout.trim());
    return extractOAuthFromAuthJson(parsed, reg, reg);
  } catch {
    return null;
  }
}

async function readMiniMaxAuthStatus(dir: string): Promise<string | null> {
  for (const sub of ["cn", "en", "global"]) {
    const state = asRow(
      await readJsonSafe(path.join(dir, "auth", "prod", sub, "mcode-public", "auth-state.json")),
    );
    if (typeof state.status === "string" && state.status.trim()) {
      return state.status.trim().toLowerCase();
    }
  }
  return null;
}

async function readMiniMaxOAuthFromDir(
  dir: string,
  fallbackRegion: Region,
): Promise<MiniMaxOAuthCreds | null> {
  const regionDirs: Array<readonly [string, Region]> =
    fallbackRegion === "global"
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
  for (const [sub, reg] of regionDirs) {
    const doc = await readJsonSafe(path.join(dir, "auth", "prod", sub, "mcode-public", "auth.json"));
    const creds = extractOAuthFromAuthJson(doc, reg, fallbackRegion);
    if (creds) return creds;
  }
  for (const [sub, reg] of regionDirs) {
    if (sub === "global") continue;
    const kc = await readMiniMaxKeychainOAuth(dir, sub, reg);
    if (kc) return kc;
  }
  const direct = await readJsonSafe(path.join(dir, "auth.json"));
  return extractOAuthFromAuthJson(direct, null, fallbackRegion);
}

function md5Hex(value: string): string {
  return createHash("md5").update(value).digest("hex");
}

function buildMiniMaxAgentUrl(region: Region, pathname: string, nowMs: number, userId = "0"): URL {
  const url = new URL(pathname, regions[region].agentApi);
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
    os_name: process.platform,
    browser_name: "mcode",
    user_id: userId,
    client: "mcode",
  }).toString();
  return url;
}

function miniMaxSignedHeaders(
  url: URL,
  nowMs: number,
  bodyStr = "{}",
  includeBodyInSig = false,
): Record<string, string> {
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

interface MiniMaxBillingContext {
  authExpired?: boolean;
  opGroupId?: string;
  hasTokenPlan?: boolean;
  creditBalance?: number;
}

async function resolveMiniMaxBillingContext(
  account: ManagedAccount,
  oauth: MiniMaxOAuthCreds,
): Promise<MiniMaxBillingContext> {
  const nowMs = Date.now();
  try {
    const infoUrl = buildMiniMaxAgentUrl(oauth.region, "/v1/api/user/info", nowMs);
    const infoRes = await getQuotaJson(
      infoUrl.href,
      oauth.accessToken,
      account,
      miniMaxSignedHeaders(infoUrl, nowMs, "{}", false),
      "GET",
    );
    if (infoRes.status === 401 || infoRes.status === 403) return { authExpired: true };
    if (infoRes.status < 200 || infoRes.status >= 300) return {};
    const infoBody = asRow(infoRes.body);
    if (asRow(infoBody.statusInfo).code === 1000048) return { authExpired: true };
    const infoData = asRow(infoBody.data);
    const userInfo = asRow(
      infoData.userInfo ?? infoData.user_info ?? infoBody.userInfo ?? infoBody.user_info,
    );
    const realUserId =
      (typeof userInfo.realUserID === "string" && userInfo.realUserID.trim()) ||
      (typeof userInfo.real_user_id === "string" && userInfo.real_user_id.trim()) ||
      "";
    if (!realUserId) return {};

    const extraNow = Date.now();
    const extraUrl = buildMiniMaxAgentUrl(
      oauth.region,
      "/matrix/api/v1/user/get_user_extra_info",
      extraNow,
      realUserId,
    );
    const extraRes = await getQuotaJson(
      extraUrl.href,
      oauth.accessToken,
      account,
      miniMaxSignedHeaders(extraUrl, extraNow, "{}", true),
      "POST",
      {},
    );
    if (extraRes.status === 401 || extraRes.status === 403) return { authExpired: true };
    if (extraRes.status < 200 || extraRes.status >= 300) return {};
    const extraBody = asRow(extraRes.body);
    const extraData = asRow(extraBody.data);
    const workspaces = Array.isArray(extraBody.workspaces)
      ? extraBody.workspaces
      : Array.isArray(extraData.workspaces)
        ? extraData.workspaces
        : [];
    const personal = workspaces.map(asRow).find((ws) => Number(ws.workspace_type) === 0);
    if (!personal) return {};
    const opGroupId =
      typeof personal.op_group_id === "string" && personal.op_group_id.trim()
        ? personal.op_group_id.trim()
        : undefined;
    const hasTokenPlan =
      typeof personal.has_token_plan === "boolean" ? personal.has_token_plan : undefined;
    const creditRaw =
      asRow(personal.op_credit_summary).total_remaining_amount ?? personal.opcredit_balance;
    const creditNum =
      typeof creditRaw === "number"
        ? creditRaw
        : typeof creditRaw === "string" && creditRaw.trim()
          ? Number(creditRaw.trim())
          : undefined;
    return {
      opGroupId,
      hasTokenPlan,
      ...(creditNum !== undefined && Number.isFinite(creditNum) ? { creditBalance: creditNum } : {}),
    };
  } catch {
    return {};
  }
}

async function resolveMiniMaxOAuth(
  env: Record<string, string>,
  dataDir: string | null,
  fallbackRegion: Region,
): Promise<MiniMaxOAuthCreds | null> {
  const portable = decodePortableLoginPayload(env.PASEO_ACCOUNT_LOGIN);
  if (portable) {
    const fromRecord = extractOAuthEntry(asRow(portable.record), fallbackRegion);
    if (fromRecord) return fromRecord;
    const fromRoot = extractOAuthEntry(portable, fallbackRegion);
    if (fromRoot) return fromRoot;
  }
  if (!dataDir) return null;
  const resolvedDir = expandUserPath(dataDir);
  let creds = await readMiniMaxOAuthFromDir(resolvedDir, fallbackRegion);
  const now = Date.now();
  const isFresh = Boolean(creds && (!creds.expiresAtMs || creds.expiresAtMs > now + 60_000));
  if (!isFresh && env.PASEO_MINIMAX_AUTH_SOURCE_SERVER?.trim()) {
    try {
      const synced = syncMiniMaxAuthFromSource({
        dataDir: resolvedDir,
        sourceServerId: env.PASEO_MINIMAX_AUTH_SOURCE_SERVER.trim(),
        sourceDataDir: env.PASEO_MINIMAX_AUTH_SOURCE_DIR?.trim() || "",
      });
      if (synced.updated) {
        creds = await readMiniMaxOAuthFromDir(resolvedDir, synced.region === "en" ? "global" : "cn");
      }
    } catch {
      // Ignore SSH refresh errors and fall back to existing local credentials.
    }
  }
  return creds;
}

export async function readMiniMaxQuota(
  account: ManagedAccount,
  config: RawProviderConfig,
): Promise<AccountQuotaResult> {
  const env = asStringRecord(config.env);
  const configuredDir = env.MINIMAX_DATA_DIR || account.isolatedDir || null;
  const stored = await profile(configuredDir);
  const rawUrl = env.MINIMAX_BASE_URL || account.baseUrl || stored?.baseURL;
  const origin = rawUrl ? originOf(rawUrl) : null;
  const explicitRegion = origin ? officialOrigins.get(origin) : undefined;

  // 1) Explicit subscription API key (`sk-cp-*`) against the selected regional endpoint.
  if (explicitRegion) {
    const { api, usage } = regions[explicitRegion];
    const storedOrigin = stored?.baseURL ? originOf(stored.baseURL) : null;
    const storedKey =
      storedOrigin && officialOrigins.get(storedOrigin) === explicitRegion
        ? stored?.apiKey
        : undefined;
    const key = env.MINIMAX_API_KEY || storedKey;
    if (key && key.startsWith("sk-cp-")) {
      try {
        const res = await getQuotaJson(api + "/v1/token_plan/remains", key, account);
        if (res.status === 401 || res.status === 403) return empty("unavailable", usage);
        return res.status === 200 ? summarize(res.body, usage) : empty("unknown", usage);
      } catch {
        return empty("unknown", usage);
      }
    }
  }

  // If the caller explicitly provided a non-official URL or only an API key with no region, do not fall through to OAuth.
  if (rawUrl && !explicitRegion) return empty("unsupported");
  if (env.MINIMAX_API_KEY && !explicitRegion) return empty("unsupported");

  // 2) MiniMax Code OAuth login (`mcode login`) via the official MCode quota API.
  const oauthDir = configuredDir || (account.id ? path.join(os.homedir(), ".minimax") : null);
  const resolvedOauthDir = oauthDir ? expandUserPath(oauthDir) : null;
  const prefRegion = resolvedOauthDir ? await readPreferredRegion(resolvedOauthDir) : null;
  const fallbackRegion: Region = explicitRegion ?? prefRegion ?? "cn";
  const oauth = await resolveMiniMaxOAuth(env, oauthDir, fallbackRegion);
  if (oauth) {
    const { oauthQuota, usage } = regions[oauth.region];
    if (oauth.expiresAtMs && oauth.expiresAtMs <= Date.now()) {
      return empty("unavailable", usage);
    }
    const billing = await resolveMiniMaxBillingContext(account, oauth);
    if (billing.authExpired) {
      return empty("unavailable", usage);
    }
    const headers: Record<string, string> = billing.opGroupId
      ? { "X-Group-Id": billing.opGroupId }
      : {};
    try {
      const res = await getQuotaJson(oauthQuota, oauth.accessToken, account, headers);
      if (res.status === 401 || res.status === 403) return empty("unavailable", usage);
      if (res.status === 200) {
        const parsed = summarize(res.body, usage, { allowUsageCountAsRemaining: true });
        if (parsed.status !== "unsupported" && parsed.status !== "unknown") {
          return parsed;
        }
        if (billing.creditBalance !== undefined) {
          return {
            status: billing.creditBalance > 0 ? "available" : "exhausted",
            remainingPct: null,
            resetsAt: null,
            balances: [
              { currency: oauth.region === "cn" ? "CNY" : "USD", amount: billing.creditBalance },
            ],
            usageUrl: usage,
          };
        }
        return parsed;
      }
      if (billing.creditBalance !== undefined) {
        return {
          status: billing.creditBalance > 0 ? "available" : "exhausted",
          remainingPct: null,
          resetsAt: null,
          balances: [
            { currency: oauth.region === "cn" ? "CNY" : "USD", amount: billing.creditBalance },
          ],
          usageUrl: usage,
        };
      }
      return empty("unknown", usage);
    } catch {
      return empty("unknown", usage);
    }
  }

  // If the local OAuth store explicitly reports signed-out (`anonymous`), report unavailable
  // instead of unsupported (mcode writes placeholder `apiKey: sk-xxx` into config.yaml for OAuth).
  const isRealStoredApiKey = Boolean(
    stored?.apiKey && !/^sk-x+$/i.test(stored.apiKey.trim()),
  );
  if (!isRealStoredApiKey && resolvedOauthDir) {
    const authStatus = await readMiniMaxAuthStatus(resolvedOauthDir);
    if (authStatus === "anonymous" || authStatus === "unauthenticated" || authStatus === "signed_out") {
      return empty("unavailable", regions[fallbackRegion].usage);
    }
  }

  return explicitRegion ? empty("unsupported", regions[explicitRegion].usage) : empty("unsupported");
}
