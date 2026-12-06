import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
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
  readJsonFile,
  resolveHomeDir,
  resolveHttpRequest,
  resolveNow,
  reuseDedupRecord,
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
    const parsed = asRow(parseYaml(raw, { maxAliasCount: 0, logLevel: "silent" }));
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
    rawRegion === "global" || rawRegion === "io"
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
    const keyRegion: MiniMaxRegion | null = key.toLowerCase().includes("global")
      ? "global"
      : key.toLowerCase().includes(".cn")
        ? "cn"
        : null;
    const creds = extractTokenEntry(entry, keyRegion ?? pathRegion ?? defaultRegion);
    if (creds) return creds;
  }
  return extractTokenEntry(json, pathRegion ?? defaultRegion);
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
  for (const dir of dataDirs) {
    const cfg = await readMiniMaxConfigYaml(dir);
    if (cfg?.baseURL && !yamlBaseUrl) yamlBaseUrl = cfg.baseURL;
    if (cfg?.apiKey && !yamlApiKey) yamlApiKey = cfg.apiKey;
  }

  const configuredRegion: MiniMaxRegion =
    inferRegionFromUrl(env.MINIMAX_BASE_URL) ??
    inferRegionFromUrl(ctx.account.baseUrl ?? undefined) ??
    inferRegionFromUrl(yamlBaseUrl) ??
    "cn";

  // 1) Portable login payload via PASEO_ACCOUNT_LOGIN
  const portable = decodePortableLoginPayload(env.PASEO_ACCOUNT_LOGIN);
  if (portable) {
    const fromRecord = extractTokenEntry(asRow(portable.record), configuredRegion);
    if (fromRecord) return { creds: fromRecord, hasApiKeyOnly: false };
    const fromRoot = extractTokenEntry(portable, configuredRegion);
    if (fromRoot) return { creds: fromRoot, hasApiKeyOnly: false };
  }

  // 2) Auth files under dataDirs
  const regionOrder: MiniMaxRegion[] =
    configuredRegion === "global" ? ["global", "cn"] : ["cn", "global"];

  for (const dir of dataDirs) {
    for (const region of regionOrder) {
      const filePath = path.join(dir, "auth", "prod", region, "mcode-public", "auth.json");
      const json = await readJsonFile(filePath);
      if (json) {
        const creds = extractFromAuthJson(json, region, configuredRegion);
        if (creds) return { creds, hasApiKeyOnly: false };
      }
    }
    const directJson = await readJsonFile(path.join(dir, "auth.json"));
    if (directJson) {
      const creds = extractFromAuthJson(directJson, null, configuredRegion);
      if (creds) return { creds, hasApiKeyOnly: false };
    }
  }

  const apiKey = asString(env.MINIMAX_API_KEY) || yamlApiKey;
  return { creds: null, hasApiKeyOnly: Boolean(apiKey && apiKey.startsWith("sk-cp-")) };
}

export async function executeMiniMaxCheckin(
  ctx: CheckinExecutionContext,
): Promise<AccountCheckinRecord> {
  const env = asStringRecord(ctx.config.env);
  const { creds, hasApiKeyOnly } = await resolveMiniMaxCredentials(ctx, env);

  if (!creds) {
    return makeRecord(ctx, "minimax", "unsupported", {
      message: hasApiKeyOnly
        ? "MiniMax daily check-in requires an OAuth login (API key accounts are unsupported)."
        : "No MiniMax OAuth credentials found.",
    });
  }

  const dedupKey = `minimax:${creds.region}:${sha256Short(creds.refreshToken || creds.accessToken)}`;

  if (creds.expiresAtMs !== undefined && creds.expiresAtMs <= resolveNow(ctx.deps).getTime()) {
    return makeRecord(ctx, "minimax", "auth_expired", {
      dedupKey,
      message: "MiniMax OAuth token has expired. Please sign in again.",
    });
  }

  const reused = reuseDedupRecord(ctx, "minimax", dedupKey);
  if (reused) return reused;

  const origin = creds.region === "global" ? "https://agent.minimax.io" : "https://agent.minimax.cn";
  const tz = encodeURIComponent(ctx.timezone || "Asia/Shanghai");
  const httpRequest = resolveHttpRequest(ctx.deps);
  const route = accountHttpRoute(ctx.account);
  const headers = { Authorization: `Bearer ${creds.accessToken}` };

  try {
    // 1) Check status
    const statusRes = await httpRequest({
      url: `${origin}/minimax-cloud/api/v1/signin/status?timezone_id=${tz}`,
      method: "GET",
      headers,
      route,
    });
    if (statusRes.isChallenge) {
      return makeRecord(ctx, "minimax", "blocked", {
        dedupKey,
        message: "MiniMax check-in blocked by anti-bot challenge.",
      });
    }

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
      statusRes.status < 200 ||
      statusRes.status >= 300 ||
      (statusRespCode !== undefined && statusRespCode !== 0)
    ) {
      return makeRecord(ctx, "minimax", "error", {
        dedupKey,
        message:
          sanitizeMessage(statusMsg) ??
          `MiniMax status check failed (HTTP ${statusRes.status}${statusRespCode !== undefined ? `, code ${statusRespCode}` : ""}).`,
      });
    }

    const statusData = asRow(statusBody.data);
    const days = Array.isArray(statusData.days) ? statusData.days.map(asRow) : [];

    const claimableDay =
      days.find((d) => d.is_today === true && asNumber(d.status) === 2) ??
      days.find((d) => asNumber(d.status) === 2);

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
          ...(total !== undefined ? { rewardAmount: total, rewardUnit: "credits" } : {}),
          ...(streakDays !== undefined ? { streakDays } : {}),
          message: "Already checked in today.",
        });
      }
      return makeRecord(ctx, "minimax", "no_campaign", {
        dedupKey,
        message: "No claimable MiniMax check-in campaign today.",
      });
    }

    // 2) Claim today's check-in
    const claimRes = await httpRequest({
      url: `${origin}/minimax-cloud/api/v1/signin/claim?timezone_id=${tz}`,
      method: "POST",
      headers,
      body: {},
      route,
    });
    if (claimRes.isChallenge) {
      return makeRecord(ctx, "minimax", "blocked", {
        dedupKey,
        message: "MiniMax check-in blocked by anti-bot challenge.",
      });
    }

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
      claimRes.status < 200 ||
      claimRes.status >= 300 ||
      (claimRespCode !== undefined && claimRespCode !== 0)
    ) {
      return makeRecord(ctx, "minimax", "error", {
        dedupKey,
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
        ...(rewardAmount !== undefined ? { rewardAmount, rewardUnit: "credits" } : {}),
        ...(streakDays !== undefined ? { streakDays } : {}),
        message: "Already checked in today.",
      });
    }

    return makeRecord(ctx, "minimax", "claimed", {
      dedupKey,
      ...(rewardAmount !== undefined ? { rewardAmount, rewardUnit: "credits" } : {}),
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
