import path from "node:path";
import type { AccountCheckinRecord } from "../shared/contracts";
import { asStringRecord } from "./accounts";
import type { CheckinHttpResponse } from "./checkin-http";
import {
  accountHttpRoute,
  asNonNegativeInt,
  asNumber,
  asRow,
  asString,
  decodePortableLoginPayload,
  expandHomeWithBase,
  makeRecord,
  readBalanceAfterClaim,
  readJsonFile,
  resolveHomeDir,
  resolveHttpRequest,
  resolvePlatform,
  resolveProcessEnv,
  reuseDedupRecord,
  roundBalance,
  sanitizeMessage,
  sha256Short,
  type CheckinExecutionContext,
  type Row,
} from "./checkin-utils";

const CODEBUDDY_ORIGIN = "https://www.codebuddy.cn";

const ACCEPTED_DOMAINS = new Set([
  "www.codebuddy.cn",
  "https://www.codebuddy.cn",
  "https://www.codebuddy.cn/",
  "www.workbuddy.cn",
  "https://www.workbuddy.cn",
  "https://www.workbuddy.cn/",
]);

const RISK_BLOCK_PATTERN = /risk|device|turing|风控|设备|风险/i;

function hasPlainAccessToken(session: Row | null): session is Row {
  if (!session) return false;
  const auth = asRow(session.auth);
  return Boolean(asString(auth.accessToken));
}

function getDesktopAuthDir(
  homeDir: string,
  platform: NodeJS.Platform,
  procEnv: NodeJS.ProcessEnv,
): string {
  const base =
    platform === "darwin"
      ? path.join(homeDir, "Library", "Application Support")
      : platform === "win32"
        ? procEnv.LOCALAPPDATA || path.join(homeDir, "AppData", "Local")
        : path.join(homeDir, ".local", "share");
  return path.join(base, "CodeBuddyExtension", "Data", "Public", "auth");
}

async function resolveCodeBuddySession(
  ctx: CheckinExecutionContext,
  env: Record<string, string>,
): Promise<Row | null> {
  const homeDir = resolveHomeDir(ctx.deps);
  const platform = resolvePlatform(ctx.deps);
  const procEnv = resolveProcessEnv(ctx.deps);

  const idLower = ctx.account.id.toLowerCase();
  const isWorkBuddy =
    ctx.account.domesticPreset === "workbuddy" ||
    idLower === "workbuddy" ||
    idLower.startsWith("workbuddy-");
  const defaultDir = path.resolve(homeDir, isWorkBuddy ? ".workbuddy" : ".codebuddy");
  const configuredDir = env.CODEBUDDY_CONFIG_DIR || ctx.account.isolatedDir || defaultDir;
  const dir = path.resolve(expandHomeWithBase(configuredDir, homeDir));

  // 1) Explicit snapshot path or <dir>/paseo-auth-snapshot.json
  const snapshotPath = env.CODEBUDDY_AUTH_SNAPSHOT_PATH
    ? expandHomeWithBase(env.CODEBUDDY_AUTH_SNAPSHOT_PATH, homeDir)
    : path.join(dir, "paseo-auth-snapshot.json");
  const snapshot = await readJsonFile(snapshotPath);
  if (snapshot) {
    const nested = asRow(snapshot.session);
    if (hasPlainAccessToken(nested)) return nested;
    if (hasPlainAccessToken(snapshot)) return snapshot;
  }

  // 2) Portable login payload via PASEO_ACCOUNT_LOGIN
  const portable = decodePortableLoginPayload(env.PASEO_ACCOUNT_LOGIN);
  if (portable) {
    const nested = asRow(portable.session);
    if (hasPlainAccessToken(nested)) return nested;
    if (hasPlainAccessToken(portable)) return portable;
  }

  // 3) OS desktop auth files when using the default directory (and no explicit snapshot override)
  if (!env.CODEBUDDY_AUTH_SNAPSHOT_PATH && dir === defaultDir) {
    const authDir = getDesktopAuthDir(homeDir, platform, procEnv);
    const filenames = isWorkBuddy
      ? ["workbuddy-desktop.info", "Tencent-Cloud.coding-copilot.info"]
      : ["Tencent-Cloud.coding-copilot.info", "workbuddy-desktop.info"];
    for (const filename of filenames) {
      const candidate = await readJsonFile(path.join(authDir, filename));
      if (hasPlainAccessToken(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

function extractMessage(body: Row, data: Row, rawText: string): string | undefined {
  return (
    asString(body.message) ||
    asString(body.msg) ||
    asString(data.message) ||
    asString(data.msg) ||
    asString(rawText)
  );
}

async function postCodeBuddyWithFallback(
  ctx: CheckinExecutionContext,
  accessToken: string,
  primaryPath: string,
  fallbackPath: string,
): Promise<CheckinHttpResponse> {
  const httpRequest = resolveHttpRequest(ctx.deps);
  const route = accountHttpRoute(ctx.account);
  const headers = { Authorization: `Bearer ${accessToken}` };

  const primaryRes = await httpRequest({
    url: `${CODEBUDDY_ORIGIN}${primaryPath}`,
    method: "POST",
    headers,
    body: {},
    route,
  });
  if (primaryRes.status !== 404) {
    return primaryRes;
  }
  return httpRequest({
    url: `${CODEBUDDY_ORIGIN}${fallbackPath}`,
    method: "POST",
    headers,
    body: {},
    route,
  });
}

async function fetchCodeBuddyCreditsBalance(
  ctx: CheckinExecutionContext,
  accessToken: string,
): Promise<number | undefined> {
  const httpRequest = resolveHttpRequest(ctx.deps);
  const route = accountHttpRoute(ctx.account);
  try {
    const res = await httpRequest({
      url: `${CODEBUDDY_ORIGIN}/billing/meter/get-user-resource-summary`,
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
      const pack = asRow(entry);
      const remain = asNumber(pack.CycleRemainCapacity);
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

export async function executeCodeBuddyCheckin(
  ctx: CheckinExecutionContext,
): Promise<AccountCheckinRecord> {
  const env = asStringRecord(ctx.config.env);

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

  const auth = asRow(session.auth);
  const selectedAccount = asRow(session.account);
  const user = asRow(session.user);

  const accessToken = asString(auth.accessToken);
  if (!accessToken) {
    return makeRecord(ctx, "codebuddy", "unsupported", {
      message: "CodeBuddy / WorkBuddy OAuth access token is missing.",
    });
  }

  const domain = asString(auth.domain);
  if (!domain || !ACCEPTED_DOMAINS.has(domain)) {
    return makeRecord(ctx, "codebuddy", "unsupported", {
      message: "Daily check-in is only supported for CodeBuddy CN / WorkBuddy CN accounts.",
    });
  }

  const enterpriseId = asString(selectedAccount.enterpriseId) || asString(selectedAccount.enterprise_id);
  if (asString(selectedAccount.type) !== "personal" || enterpriseId) {
    return makeRecord(ctx, "codebuddy", "unsupported", {
      message: "Daily check-in is only supported for personal accounts.",
    });
  }

  const uid = asString(selectedAccount.uid) || asString(auth.uid) || asString(user.uid);
  const dedupKey = `codebuddy:${uid || sha256Short(accessToken)}`;

  const reused = reuseDedupRecord(ctx, "codebuddy", dedupKey);
  if (reused) return reused;

  const inspectOnly = ctx.mode === "inspect";

  try {
    // 1) Check status and capture pre-claim credits balance
    const [statusRes, balanceBefore] = await Promise.all([
      postCodeBuddyWithFallback(
        ctx,
        accessToken,
        "/v2/billing/meter/checkin-activity-status",
        "/billing/meter/checkin-activity-status",
      ),
      fetchCodeBuddyCreditsBalance(ctx, accessToken),
    ]);
    const balanceSameFields =
      balanceBefore !== undefined
        ? { balanceBefore, balanceAfter: balanceBefore, balanceUnit: "credits" }
        : {};

    if (statusRes.isChallenge) {
      return makeRecord(ctx, "codebuddy", "blocked", {
        dedupKey,
        ...balanceSameFields,
        message: "Check-in blocked by anti-bot challenge.",
      });
    }
    if (statusRes.status === 401 || statusRes.status === 403) {
      return makeRecord(ctx, "codebuddy", "auth_expired", {
        dedupKey,
        message: "CodeBuddy session expired. Please sign in again.",
      });
    }

    const statusHasJson =
      statusRes.body !== null && typeof statusRes.body === "object" && !Array.isArray(statusRes.body);
    const statusBody = asRow(statusRes.body);
    const statusData = asRow(statusBody.data);
    const statusCode = asNumber(statusBody.code);
    const statusMsg = extractMessage(statusBody, statusData, statusRes.rawText);

    if (!statusHasJson || statusRes.status < 200 || statusRes.status >= 300) {
      return makeRecord(ctx, "codebuddy", "error", {
        dedupKey,
        ...balanceSameFields,
        message: sanitizeMessage(statusMsg) ?? `Status check failed (HTTP ${statusRes.status}).`,
      });
    }

    if (statusCode === 0 || statusCode === undefined) {
      if (statusData.active === false) {
        return makeRecord(ctx, "codebuddy", "no_campaign", {
          dedupKey,
          ...balanceSameFields,
          message: "No active check-in campaign.",
        });
      }
      if (statusData.today_checked_in === true) {
        const rewardAmount = asNumber(
          statusData.today_credit ?? statusData.daily_credit ?? statusData.credit,
        );
        const streakDays = asNonNegativeInt(statusData.streak_days);
        return makeRecord(ctx, "codebuddy", "already_checked_in", {
          dedupKey,
          ...balanceSameFields,
          ...(rewardAmount !== undefined ? { rewardAmount, rewardUnit: "credits" } : {}),
          ...(streakDays !== undefined ? { streakDays } : {}),
          message: "Already checked in today.",
        });
      }
      if (inspectOnly) {
        const rewardAmount = asNumber(statusData.daily_credit ?? statusData.today_credit);
        const streakDays = asNonNegativeInt(statusData.streak_days);
        return makeRecord(ctx, "codebuddy", "pending", {
          dedupKey,
          ...balanceSameFields,
          ...(rewardAmount !== undefined ? { rewardAmount, rewardUnit: "credits" } : {}),
          ...(streakDays !== undefined ? { streakDays } : {}),
          message: "Ready to claim today's check-in.",
        });
      }
    } else if (statusCode === 1003) {
      return makeRecord(ctx, "codebuddy", "no_campaign", {
        dedupKey,
        ...balanceSameFields,
        message: statusMsg ?? "No active check-in campaign.",
      });
    } else if (statusCode === 1002 || (statusMsg && RISK_BLOCK_PATTERN.test(statusMsg))) {
      return makeRecord(ctx, "codebuddy", "blocked", {
        dedupKey,
        ...balanceSameFields,
        message: statusMsg ?? "Check-in blocked by risk control.",
      });
    } else if (statusCode === 1001) {
      return makeRecord(ctx, "codebuddy", "already_checked_in", {
        dedupKey,
        ...balanceSameFields,
        message: statusMsg ?? "Already checked in today.",
      });
    } else {
      return makeRecord(ctx, "codebuddy", "error", {
        dedupKey,
        ...balanceSameFields,
        message: statusMsg ?? `Unexpected status code (${statusCode}).`,
      });
    }

    // 2) Claim daily check-in
    const claimRes = await postCodeBuddyWithFallback(
      ctx,
      accessToken,
      "/v2/billing/meter/daily-checkin",
      "/billing/meter/daily-checkin",
    );
    if (claimRes.isChallenge) {
      return makeRecord(ctx, "codebuddy", "blocked", {
        dedupKey,
        ...balanceSameFields,
        message: "Check-in blocked by anti-bot challenge.",
      });
    }
    if (claimRes.status === 401 || claimRes.status === 403) {
      return makeRecord(ctx, "codebuddy", "auth_expired", {
        dedupKey,
        message: "CodeBuddy session expired. Please sign in again.",
      });
    }

    const claimHasJson =
      claimRes.body !== null && typeof claimRes.body === "object" && !Array.isArray(claimRes.body);
    const claimBody = asRow(claimRes.body);
    const claimData = asRow(claimBody.data);
    const claimCode = asNumber(claimBody.code);
    const claimMsg = extractMessage(claimBody, claimData, claimRes.rawText);

    if (claimCode === 1001) {
      const rewardAmount = asNumber(
        claimData.credit ?? claimData.today_credit ?? statusData.today_credit ?? statusData.daily_credit,
      );
      const streakDays = asNonNegativeInt(claimData.streak_days ?? statusData.streak_days);
      return makeRecord(ctx, "codebuddy", "already_checked_in", {
        dedupKey,
        ...balanceSameFields,
        ...(rewardAmount !== undefined ? { rewardAmount, rewardUnit: "credits" } : {}),
        ...(streakDays !== undefined ? { streakDays } : {}),
        message: claimMsg ?? "Already checked in today.",
      });
    }
    if (claimCode === 1002 || (claimMsg && RISK_BLOCK_PATTERN.test(claimMsg))) {
      return makeRecord(ctx, "codebuddy", "blocked", {
        dedupKey,
        ...balanceSameFields,
        message: claimMsg ?? "Check-in blocked by risk control.",
      });
    }
    if (claimCode === 1003) {
      return makeRecord(ctx, "codebuddy", "no_campaign", {
        dedupKey,
        ...balanceSameFields,
        message: claimMsg ?? "No active check-in campaign.",
      });
    }

    if (
      claimHasJson &&
      claimRes.status >= 200 &&
      claimRes.status < 300 &&
      (claimCode === 0 || claimCode === undefined)
    ) {
      const balanceAfter = await readBalanceAfterClaim(
        () => fetchCodeBuddyCreditsBalance(ctx, accessToken),
        balanceBefore,
        ctx.deps,
      );
      const rawReward = asNumber(claimData.credit ?? claimData.today_credit ?? claimBody.credit);
      const derivedReward =
        rawReward ??
        (balanceBefore !== undefined && balanceAfter !== undefined && balanceAfter > balanceBefore
          ? roundBalance(balanceAfter - balanceBefore, 2)
          : undefined);
      const streakDays = asNonNegativeInt(claimData.streak_days ?? claimBody.streak_days);
      return makeRecord(ctx, "codebuddy", "claimed", {
        dedupKey,
        ...(balanceBefore !== undefined ? { balanceBefore } : {}),
        ...(balanceAfter !== undefined ? { balanceAfter } : {}),
        ...(balanceBefore !== undefined || balanceAfter !== undefined ? { balanceUnit: "credits" } : {}),
        ...(derivedReward !== undefined ? { rewardAmount: derivedReward, rewardUnit: "credits" } : {}),
        ...(streakDays !== undefined ? { streakDays } : {}),
        message: "Daily check-in claimed.",
      });
    }

    return makeRecord(ctx, "codebuddy", "error", {
      dedupKey,
      ...balanceSameFields,
      message:
        sanitizeMessage(claimMsg) ??
        `Check-in failed (HTTP ${claimRes.status}${claimCode !== undefined ? `, code ${claimCode}` : ""}).`,
    });
  } catch (err) {
    return makeRecord(ctx, "codebuddy", "error", {
      dedupKey,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
