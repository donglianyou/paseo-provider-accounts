import { quotaUnitsPerUsd } from "../shared/billing";
import {
  RELAY_CHECKIN_PATH_ENV,
  RELAY_CHECKIN_TOKEN_ENV,
  RELAY_CHECKIN_USER_ENV,
  normalizeRelayCheckinPath,
  type AccountCheckinRecord,
} from "../shared/contracts";
import { asStringRecord } from "./accounts";
import {
  accountHttpRoute,
  asNonNegativeInt,
  asNumber,
  asRow,
  asString,
  makeRecord,
  readBalanceAfterClaim,
  resolveHttpRequest,
  reuseDedupRecord,
  roundBalance,
  sanitizeMessage,
  sha256Short,
  type CheckinExecutionContext,
  type Row,
} from "./checkin-utils";

const ONE_API_QUOTA_PER_USD = quotaUnitsPerUsd;

const DEFAULT_RELAY_CHECKIN_PATHS = [
  "/api/user/checkin",
  "/api/user/sign_in",
  "/api/user/self/checkin",
] as const;

const ALREADY_CHECKED_IN_PATTERN =
  /already\s*(?:checked|signed|check[\s-]?in|claimed)|checked\s*in\s*today|已签到|已经签到|重复签到|今日已签|今天已签/i;

const AUTH_EXPIRED_PATTERN =
  /unauthorized|invalid\s*(?:token|session|cookie)|token\s*expired|not\s*logged\s*in|未登录|登录已过期|无权访问|无效的?\s*(?:令牌|token)/i;

function buildRelayAuthHeader(rawToken: string): Record<string, string> {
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

function extractRelayReward(body: Row, data: Row): { amount: number; unit: string } | undefined {
  const quotaVal = asNumber(
    data.quota_awarded ?? data.quota ?? body.quota_awarded ?? body.quota,
  );
  if (quotaVal !== undefined) {
    return { amount: quotaVal, unit: "quota" };
  }
  const creditVal = asNumber(
    data.reward ?? data.points ?? data.amount ?? body.reward ?? body.points ?? body.amount,
  );
  if (creditVal !== undefined) {
    return { amount: creditVal, unit: "credits" };
  }
  return undefined;
}

interface RelaySelfInfo {
  status: number;
  isChallenge: boolean;
  balanceUsd?: number;
  alreadyCheckedIn?: boolean;
  userId?: string;
}

async function fetchRelaySelfInfo(
  ctx: CheckinExecutionContext,
  origin: string,
  headers: Record<string, string>,
  allowHttp: boolean,
): Promise<RelaySelfInfo | null> {
  const httpRequest = resolveHttpRequest(ctx.deps);
  const route = accountHttpRoute(ctx.account);
  try {
    const res = await httpRequest({
      url: `${origin}/api/user/self`,
      method: "GET",
      headers,
      allowHttp,
      route,
    });
    if (res.isChallenge) {
      return { status: res.status, isChallenge: true };
    }
    if (res.status < 200 || res.status >= 300) {
      return { status: res.status, isChallenge: false };
    }
    const body = asRow(res.body);
    if (body.success === false) {
      return { status: res.status, isChallenge: false };
    }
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

export async function executeRelayCheckin(
  ctx: CheckinExecutionContext,
): Promise<AccountCheckinRecord> {
  const env = asStringRecord(ctx.config.env);
  const rawBaseUrl = asString(ctx.account.baseUrl);
  const token = asString(env[RELAY_CHECKIN_TOKEN_ENV]);

  if (!rawBaseUrl || !token) {
    return makeRecord(ctx, "relay", "unsupported", {
      message: "Relay check-in requires both a base URL and check-in token or cookie.",
    });
  }

  let origin: string;
  let allowHttp: boolean;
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
    return makeRecord(ctx, "relay", "unsupported", {
      message: "Relay base URL is invalid.",
    });
  }

  let customPath: string | null = null;
  try {
    customPath = normalizeRelayCheckinPath(
      env[RELAY_CHECKIN_PATH_ENV] ?? ctx.account.relayCheckinPath,
    );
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

  const headers: Record<string, string> = {
    ...buildRelayAuthHeader(token),
  };
  if (userId) {
    headers["New-Api-User"] = userId;
    headers["Rix-Api-User"] = userId;
    headers["Veloera-User"] = userId;
  }

  const candidatePaths = customPath ? [customPath] : [...DEFAULT_RELAY_CHECKIN_PATHS];
  const httpRequest = resolveHttpRequest(ctx.deps);
  const route = accountHttpRoute(ctx.account);
  const inspectOnly = ctx.mode === "inspect";

  try {
    const selfBefore = await fetchRelaySelfInfo(ctx, origin, headers, allowHttp);
    if (!userId && selfBefore?.userId) {
      dedupKey = `relay:${origin}:${selfBefore.userId}`;
    }
    const balanceBefore = selfBefore?.balanceUsd;
    const balanceSameFields =
      balanceBefore !== undefined
        ? { balanceBefore, balanceAfter: balanceBefore, balanceUnit: "USD" }
        : {};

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
        data.streak_days ??
          data.streakDays ??
          data.continuous_days ??
          body.streak_days ??
          body.streakDays,
      );

      if (msg && ALREADY_CHECKED_IN_PATTERN.test(msg)) {
        return makeRecord(ctx, "relay", "already_checked_in", {
          dedupKey,
          ...balanceSameFields,
          ...(reward ? { rewardAmount: reward.amount, rewardUnit: reward.unit } : {}),
          ...(streakDays !== undefined ? { streakDays } : {}),
          message: msg,
        });
      }

      if (msg && AUTH_EXPIRED_PATTERN.test(msg) && body.success === false) {
        return makeRecord(ctx, "relay", "auth_expired", {
          dedupKey,
          message: msg,
        });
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
                async () => (await fetchRelaySelfInfo(ctx, origin, headers, allowHttp))?.balanceUsd,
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
          ...(derivedReward
            ? { rewardAmount: derivedReward.amount, rewardUnit: derivedReward.unit }
            : {}),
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
