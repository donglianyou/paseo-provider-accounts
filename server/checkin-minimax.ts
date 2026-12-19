import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { parseSimpleYaml } from "./simple-yaml";
import type { AccountCheckinRecord } from "../shared/contracts";
import { asStringRecord } from "./accounts";
import {
  accountHttpRoute,
  asNonNegativeInt,
  asNumber,
  asRow,
  asString,
  decodePortableLoginPayload,
  expandHomeWithBase,
  makeRecord,
  parseTimestampMs,
  readBalanceAfterClaim,
  readJsonFile,
  resolveHomeDir,
  resolveHttpRequest,
  resolveNow,
  resolvePlatform,
  reuseDedupRecord,
  roundBalance,
  sanitizeMessage,
  sha256Short,
  type CheckinExecutionContext,
  type Row,
} from "./checkin-utils";

type MiniMaxRegion = "cn" | "global";

interface MiniMaxOAuthCredentials {
  accessToken: string;
  refreshToken?: string;
  expiresAtMs?: number;
  region: MiniMaxRegion;
}

function inferRegionFromUrl(rawUrl: string | undefined): MiniMaxRegion | null {
  const trimmed = asString(rawUrl);
  if (!trimmed) return null;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    if (host === "agent.minimax.io" || host === "api.minimax.io" || host.endsWith(".minimax.io")) {
      return "global";
    }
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

async function readMiniMaxConfigYaml(
  dir: string,
): Promise<{ baseURL?: string; apiKey?: string } | null> {
  try {
    const filePath = path.join(dir, "config.yaml");
    const info = await stat(filePath);
    if (info.size > 1024 * 1024) return null;
    const raw = await readFile(filePath, "utf8");
    const parsed = asRow(parseSimpleYaml(raw));
    const options = asRow(asRow(asRow(parsed.provider).minimax).options);
    return {
      baseURL: asString(options.baseURL),
      apiKey: asString(options.apiKey),
    };
  } catch {
    return null;
  }
}

function extractTokenEntry(
  row: Row,
  fallbackRegion: MiniMaxRegion,
): MiniMaxOAuthCredentials | null {
  const accessToken = asString(row.accessToken) || asString(row.access_token);
  if (!accessToken) return null;
  const refreshToken = asString(row.refreshToken) || asString(row.refresh_token);
  const expiresAtMs = parseTimestampMs(
    row.expiresAtMs ?? row.expires_at_ms ?? row.expiresAt ?? row.expires_at,
  );
  const rawRegion = asString(row.region)?.toLowerCase();
  const region: MiniMaxRegion =
    rawRegion === "global" || rawRegion === "en" || rawRegion === "io"
      ? "global"
      : rawRegion === "cn"
        ? "cn"
        : fallbackRegion;
  return { accessToken, refreshToken, expiresAtMs, region };
}

function extractFromAuthJson(
  json: Row,
  pathRegion: MiniMaxRegion | null,
  defaultRegion: MiniMaxRegion,
): MiniMaxOAuthCredentials | null {
  const records = asRow(json.records);
  for (const [key, value] of Object.entries(records)) {
    const entry = asRow(value);
    const keyLower = key.toLowerCase();
    const keyRegion: MiniMaxRegion | null =
      keyLower.includes(".en") || keyLower.includes("global")
        ? "global"
        : keyLower.includes(".cn")
          ? "cn"
          : null;
    const creds = extractTokenEntry(entry, keyRegion ?? pathRegion ?? defaultRegion);
    if (creds) return creds;
  }
  return extractTokenEntry(json, pathRegion ?? defaultRegion);
}

async function readPreferredRegion(dir: string): Promise<MiniMaxRegion | null> {
  const pref = await readJsonFile(path.join(dir, "preferences", "mcode-region.json"));
  const prod = asString(asRow(pref?.regions).prod)?.toLowerCase();
  if (prod === "en" || prod === "global") return "global";
  if (prod === "cn") return "cn";
  return null;
}

async function readMiniMaxKeychainOAuth(
  dir: string,
  sub: string,
  reg: MiniMaxRegion,
  ctx: CheckinExecutionContext,
): Promise<MiniMaxOAuthCredentials | null> {
  if (resolvePlatform(ctx.deps) !== "darwin") return null;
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
    return extractFromAuthJson(asRow(parsed), reg, reg);
  } catch {
    return null;
  }
}

async function resolveMiniMaxCredentials(
  ctx: CheckinExecutionContext,
  env: Record<string, string>,
): Promise<{ creds: MiniMaxOAuthCredentials | null; hasApiKeyOnly: boolean }> {
  const homeDir = resolveHomeDir(ctx.deps);

  const dataDirs: string[] = [];
  const pushDir = (raw: string | null | undefined) => {
    const trimmed = asString(raw);
    if (!trimmed) return;
    const resolved = path.resolve(expandHomeWithBase(trimmed, homeDir));
    if (!dataDirs.includes(resolved)) dataDirs.push(resolved);
  };
  pushDir(env.MINIMAX_DATA_DIR);
  pushDir(ctx.account.isolatedDir);
  if (dataDirs.length === 0) {
    pushDir(path.join(homeDir, ".minimax"));
  }

  let yamlBaseUrl: string | undefined;
  let yamlApiKey: string | undefined;
  let preferredRegion: MiniMaxRegion | null = null;
  for (const dir of dataDirs) {
    const cfg = await readMiniMaxConfigYaml(dir);
    if (cfg?.baseURL && !yamlBaseUrl) yamlBaseUrl = cfg.baseURL;
    if (cfg?.apiKey && !yamlApiKey) yamlApiKey = cfg.apiKey;
    if (!preferredRegion) preferredRegion = await readPreferredRegion(dir);
  }

  const configuredRegion: MiniMaxRegion =
    inferRegionFromUrl(env.MINIMAX_BASE_URL) ??
    inferRegionFromUrl(ctx.account.baseUrl ?? undefined) ??
    inferRegionFromUrl(yamlBaseUrl) ??
    preferredRegion ??
    "cn";

  // 1) Portable login payload via PASEO_ACCOUNT_LOGIN
  const portable = decodePortableLoginPayload(env.PASEO_ACCOUNT_LOGIN);
  if (portable) {
    const fromRecord = extractTokenEntry(asRow(portable.record), configuredRegion);
    if (fromRecord) return { creds: fromRecord, hasApiKeyOnly: false };
    const fromRoot = extractTokenEntry(portable, configuredRegion);
    if (fromRoot) return { creds: fromRoot, hasApiKeyOnly: false };
  }

  // 2) Auth files and macOS Keychain under dataDirs
  const regionDirs: Array<readonly [string, MiniMaxRegion]> =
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
      const filePath = path.join(dir, "auth", "prod", sub, "mcode-public", "auth.json");
      const json = await readJsonFile(filePath);
      if (json) {
        const creds = extractFromAuthJson(json, reg, configuredRegion);
        if (creds) return { creds, hasApiKeyOnly: false };
      }
    }
    for (const [sub, reg] of regionDirs) {
      if (sub === "global") continue;
      const kc = await readMiniMaxKeychainOAuth(dir, sub, reg, ctx);
      if (kc) return { creds: kc, hasApiKeyOnly: false };
    }
    const directJson = await readJsonFile(path.join(dir, "auth.json"));
    if (directJson) {
      const creds = extractFromAuthJson(directJson, null, configuredRegion);
      if (creds) return { creds, hasApiKeyOnly: false };
    }
  }

  const apiKey = asString(env.MINIMAX_API_KEY) || yamlApiKey;
  return { creds: null, hasApiKeyOnly: Boolean(apiKey) };
}

function md5Hex(value: string): string {
  return createHash("md5").update(value).digest("hex");
}

function buildMiniMaxAgentUrl(
  region: MiniMaxRegion,
  pathname: string,
  nowMs: number,
  platform: NodeJS.Platform,
  userId = "0",
): URL {
  const agentApi = region === "global" ? "https://agent.minimax.io" : "https://agent.minimaxi.com";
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

async function fetchMiniMaxAccountInfo(
  ctx: CheckinExecutionContext,
  creds: MiniMaxOAuthCredentials,
): Promise<{ balance?: number; userId?: string }> {
  const httpRequest = resolveHttpRequest(ctx.deps);
  const route = accountHttpRoute(ctx.account);
  const platform = resolvePlatform(ctx.deps);
  const nowMs = resolveNow(ctx.deps).getTime();
  let realUserId: string | undefined;
  try {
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
    if (reuseDedupRecord(ctx, "minimax", `minimax:${creds.region}:${realUserId}`)) {
      return { userId: realUserId };
    }

    const extraNow = resolveNow(ctx.deps).getTime();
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
    if (extraRes.status < 200 || extraRes.status >= 300) return { userId: realUserId };
    const extraBody = asRow(extraRes.body);
    const extraData = asRow(extraBody.data);
    const workspaces = Array.isArray(extraBody.workspaces)
      ? extraBody.workspaces
      : Array.isArray(extraData.workspaces)
        ? extraData.workspaces
        : [];
    const personal = workspaces.map(asRow).find((ws) => Number(ws.workspace_type) === 0);
    if (!personal) return { userId: realUserId };
    const creditNum = asNumber(
      asRow(personal.op_credit_summary).total_remaining_amount ??
        personal.opcredit_balance ??
        personal.total_remains_credit,
    );
    return {
      userId: realUserId,
      ...(creditNum !== undefined && creditNum >= 0 ? { balance: roundBalance(creditNum, 2) } : {}),
    };
  } catch {
    return { userId: realUserId };
  }
}

export async function executeMiniMaxCheckin(
  ctx: CheckinExecutionContext,
): Promise<AccountCheckinRecord> {
  const env = asStringRecord(ctx.config.env);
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

  if (creds.expiresAtMs !== undefined && creds.expiresAtMs <= resolveNow(ctx.deps).getTime()) {
    return makeRecord(ctx, "minimax", "auth_expired", {
      dedupKey,
      message: "MiniMax OAuth token has expired. Please sign in again.",
    });
  }

  const reused = reuseDedupRecord(ctx, "minimax", dedupKey);
  if (reused) return reused;

  const httpRequest = resolveHttpRequest(ctx.deps);
  const route = accountHttpRoute(ctx.account);
  const headers = { Authorization: `Bearer ${creds.accessToken}` };
  const inspectOnly = ctx.mode === "inspect";

  try {
    // 1) Check status and capture pre-claim credits balance + stable realUserId
    const accountInfo = await fetchMiniMaxAccountInfo(ctx, creds);
    if (accountInfo.userId) {
      dedupKey = `minimax:${creds.region}:${accountInfo.userId}`;
      const shared = reuseDedupRecord(ctx, "minimax", dedupKey);
      if (shared) return shared;
    }
    const signIn = (action: "claim" | "status") => {
      const requestTime = resolveNow(ctx.deps).getTime();
      const url = buildMiniMaxAgentUrl(
        creds.region,
        `/minimax-cloud/api/v1/signin/${action}`,
        requestTime,
        resolvePlatform(ctx.deps),
        accountInfo.userId,
      );
      url.searchParams.set("device_platform", "web");
      url.searchParams.set("is_desktop", "1");
      url.searchParams.set("desktop_version", "0.8.4");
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
    const readStatus = () => signIn("status");
    const statusRes = await readStatus();
    const balanceBefore = accountInfo.balance;
    const balanceSameFields =
      balanceBefore !== undefined
        ? { balanceBefore, balanceAfter: balanceBefore, balanceUnit: "credits" }
        : {};

    if (statusRes.isChallenge) {
      return makeRecord(ctx, "minimax", "blocked", {
        dedupKey,
        ...balanceSameFields,
        message: "MiniMax check-in blocked by anti-bot challenge.",
      });
    }

    const statusHasJson =
      statusRes.body !== null && typeof statusRes.body === "object" && !Array.isArray(statusRes.body);
    const statusBody = asRow(statusRes.body);
    const statusBaseResp = asRow(statusBody.base_resp);
    const statusRespCode = asNumber(statusBaseResp.status_code);
    const statusMsg =
      asString(statusBaseResp.status_msg) ||
      asString(statusBody.message) ||
      asString(statusRes.rawText);

    if (statusRes.status === 401 || statusRes.status === 403 || statusRespCode === 1004) {
      return makeRecord(ctx, "minimax", "auth_expired", {
        dedupKey,
        message: "MiniMax OAuth session expired. Please sign in again.",
      });
    }
    if (
      !statusHasJson ||
      statusRes.status < 200 ||
      statusRes.status >= 300 ||
      (statusRespCode !== undefined && statusRespCode !== 0)
    ) {
      return makeRecord(ctx, "minimax", "error", {
        dedupKey,
        ...balanceSameFields,
        message:
          sanitizeMessage(statusMsg) ??
          `MiniMax status check failed (HTTP ${statusRes.status}${statusRespCode !== undefined ? `, code ${statusRespCode}` : ""}).`,
      });
    }

    const statusData = asRow(statusBody.data);
    const days = Array.isArray(statusData.days) ? statusData.days.map(asRow) : [];

    const claimableDay = days.find((d) => d.is_today === true && asNumber(d.status) === 2);

    if (!claimableDay) {
      const alreadyDay = days.find((d) => d.is_today === true && asNumber(d.status) === 3);
      if (alreadyDay) {
        const points = asNumber(alreadyDay.points);
        const bonus = asNumber(alreadyDay.bonus_points);
        const total =
          points !== undefined || bonus !== undefined ? (points ?? 0) + (bonus ?? 0) : undefined;
        const streakDays = asNonNegativeInt(alreadyDay.day_no);
        return makeRecord(ctx, "minimax", "already_checked_in", {
          dedupKey,
          ...balanceSameFields,
          ...(total !== undefined ? { rewardAmount: total, rewardUnit: "credits" } : {}),
          ...(streakDays !== undefined ? { streakDays } : {}),
          message: "Already checked in today.",
        });
      }
      return makeRecord(ctx, "minimax", "no_campaign", {
        dedupKey,
        ...balanceSameFields,
        message: "No claimable MiniMax check-in campaign today.",
      });
    }

    // A positive claim response followed by a stale panel must never cause
    // another submission. Keep querying until the provider confirms the day.
    const awaiting = () => ({
      ...makeRecord(ctx, "minimax", "error", {
        dedupKey,
        ...balanceSameFields,
        message: "MiniMax has not confirmed today's reward. Check the status again later.",
      }),
      awaitingConfirmation: true,
    });
    if (ctx.completedByDedupKey?.get(dedupKey)?.awaitingConfirmation) return awaiting();

    if (inspectOnly) {
      const points = asNumber(claimableDay.points);
      const bonus = asNumber(claimableDay.bonus_points);
      const expectedReward =
        points !== undefined || bonus !== undefined ? (points ?? 0) + (bonus ?? 0) : undefined;
      const streakDays = asNonNegativeInt(claimableDay.day_no);
      return makeRecord(ctx, "minimax", "pending", {
        dedupKey,
        ...balanceSameFields,
        ...(expectedReward !== undefined ? { rewardAmount: expectedReward, rewardUnit: "credits" } : {}),
        ...(streakDays !== undefined ? { streakDays } : {}),
        message: "Ready to claim today's check-in.",
      });
    }

    // 2) Claim today's check-in
    if (!accountInfo.userId) {
      return makeRecord(ctx, "minimax", "error", {
        dedupKey,
        message: "Could not verify the MiniMax account. Please sign in again.",
      });
    }
    const claimRes = await signIn("claim").catch(() => null);
    if (!claimRes) return awaiting();
    if (claimRes.isChallenge) {
      return makeRecord(ctx, "minimax", "blocked", {
        dedupKey,
        ...balanceSameFields,
        message: "MiniMax check-in blocked by anti-bot challenge.",
      });
    }

    const claimHasJson =
      claimRes.body !== null && typeof claimRes.body === "object" && !Array.isArray(claimRes.body);
    const claimBody = asRow(claimRes.body);
    const claimBaseResp = asRow(claimBody.base_resp);
    const claimRespCode = asNumber(claimBaseResp.status_code);
    const claimMsg =
      asString(claimBaseResp.status_msg) ||
      asString(claimBody.message) ||
      asString(claimRes.rawText);

    if (claimRes.status === 401 || claimRes.status === 403 || claimRespCode === 1004) {
      return makeRecord(ctx, "minimax", "auth_expired", {
        dedupKey,
        message: "MiniMax OAuth session expired. Please sign in again.",
      });
    }
    if (
      !claimHasJson ||
      claimRes.status < 200 ||
      claimRes.status >= 300 ||
      (claimRespCode !== undefined && claimRespCode !== 0)
    ) {
      return makeRecord(ctx, "minimax", "error", {
        dedupKey,
        ...balanceSameFields,
        message:
          sanitizeMessage(claimMsg) ??
          `MiniMax check-in failed (HTTP ${claimRes.status}${claimRespCode !== undefined ? `, code ${claimRespCode}` : ""}).`,
      });
    }

    const claimData = asRow(claimBody.data);
    const claimResult = asNumber(claimData.claim_result);
    const claimPoints = asNumber(claimData.points ?? claimableDay.points);
    const claimBonus = asNumber(claimData.bonus_points);
    const rewardAmount =
      claimPoints !== undefined || claimBonus !== undefined
        ? (claimPoints ?? 0) + (claimBonus ?? 0)
        : undefined;
    const streakDays = asNonNegativeInt(claimData.day_no ?? claimableDay.day_no);

    if (claimResult === 2) {
      return makeRecord(ctx, "minimax", "already_checked_in", {
        dedupKey,
        ...balanceSameFields,
        ...(rewardAmount !== undefined ? { rewardAmount, rewardUnit: "credits" } : {}),
        ...(streakDays !== undefined ? { streakDays } : {}),
        message: "Already checked in today.",
      });
    }
    if (claimResult !== undefined && claimResult !== 1) {
      return makeRecord(ctx, "minimax", "error", {
        dedupKey,
        ...balanceSameFields,
        message:
          sanitizeMessage(claimMsg) ?? `MiniMax check-in returned unexpected result (${claimResult}).`,
      });
    }

    const balanceAfter = await readBalanceAfterClaim(
      async () => (await fetchMiniMaxAccountInfo(ctx, creds)).balance,
      balanceBefore,
      ctx.deps,
    );
    // A successful HTTP response can still leave today's reward unclaimed.
    if (
      claimResult !== 1 ||
      balanceBefore === undefined ||
      balanceAfter === undefined ||
      balanceAfter <= balanceBefore
    ) {
      const check = await readStatus().catch(() => null);
      if (!check) return awaiting();
      const body = asRow(check.body);
      const code = asRow(body.base_resp).status_code;
      const updated = asRow(body.data).days;
      const confirmed =
        !check.isChallenge &&
        check.status >= 200 &&
        check.status < 300 &&
        (code === undefined || asNumber(code) === 0) &&
        Array.isArray(updated) &&
        updated.map(asRow).some((day) => day.is_today === true && asNumber(day.status) === 3);
      if (!confirmed) return awaiting();
    }
    const derivedReward =
      rewardAmount ??
      (balanceBefore !== undefined && balanceAfter !== undefined && balanceAfter > balanceBefore
        ? roundBalance(balanceAfter - balanceBefore, 2)
        : undefined);

    return makeRecord(ctx, "minimax", "claimed", {
      verified: true,
      dedupKey,
      ...(balanceBefore !== undefined ? { balanceBefore } : {}),
      ...(balanceAfter !== undefined ? { balanceAfter } : {}),
      ...(balanceBefore !== undefined || balanceAfter !== undefined ? { balanceUnit: "credits" } : {}),
      ...(derivedReward !== undefined ? { rewardAmount: derivedReward, rewardUnit: "credits" } : {}),
      ...(streakDays !== undefined ? { streakDays } : {}),
      message: "Daily check-in claimed.",
    });
  } catch (err) {
    return makeRecord(ctx, "minimax", "error", {
      dedupKey,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
