import vendorEndpoints from "../shared/vendor-endpoints.json";
import { executeTraeDesktop } from "./remote-checkin.mjs";
import { isTraeBusy } from "../shared/checkin-schedule";
import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { AccountCheckinRecord } from "../shared/contracts";
import { asStringRecord } from "./accounts";
import {
  accountHttpRoute,
  asNumber,
  asRow,
  asString,
  expandHomeWithBase,
  makeRecord,
  parseTimestampMs,
  readBalanceAfterClaim,
  readJsonFile,
  resolveHomeDir,
  resolveHttpRequest,
  resolveNow,
  resolvePlatform,
  resolveProcessEnv,
  reuseDedupRecord,
  roundBalance,
  sanitizeMessage,
  sha256Short,
  type CheckinExecutionContext,
  type Row,
} from "./checkin-utils";

const TRAE_CN_API_ORIGIN = vendorEndpoints.trae.api;
const TRAE_HEADER_LEN = 6;
const TRAE_KEY_LEN = 32;
const TRAE_SHA512_LEN = 64;

// Trae CN byteCrypto.js XOR key tables (64 bytes each)
const AES_PRIVATE_A = [
  191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176,
  135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156,
  51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6,
  18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209,
];
const AES_PRIVATE_B = [
  246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145,
  50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106,
  175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154,
  86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170,
];
const AES_PUBLIC_A = [
  82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251,
  124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203,
  84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78,
  8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37,
];
const AES_PUBLIC_B = [
  31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95,
  96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239,
  160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97,
  23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125,
];

const AES_PUBLIC_SECRET = Buffer.from(AES_PUBLIC_A.map((v, i) => v ^ AES_PUBLIC_B[i]!));
const AES_PRIVATE_SECRET = Buffer.from(AES_PRIVATE_A.map((v, i) => v ^ AES_PRIVATE_B[i]!));

function tryParseJsonObject(raw: string): Row | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Row)
      : null;
  } catch {
    return null;
  }
}

export function decryptTraeAuthBlob(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Support plaintext JSON directly
  const plain = tryParseJsonObject(trimmed);
  if (plain) return plain;

  let bytes: Buffer;
  try {
    bytes = Buffer.from(trimmed, "base64");
  } catch {
    return null;
  }
  if (bytes.length < TRAE_HEADER_LEN + TRAE_KEY_LEN + 16) {
    return null;
  }

  let secret: Buffer | null = null;
  if (
    bytes[0] === 116 &&
    bytes[1] === 99 &&
    bytes[2] === 5 &&
    bytes[3] === 16 &&
    bytes[4] === 0 &&
    bytes[5] === 0
  ) {
    secret = AES_PUBLIC_SECRET;
  } else if (
    bytes[0] === 18 &&
    bytes[1] === 57 &&
    bytes[2] === 32 &&
    bytes[3] === 32 &&
    bytes[4] === 2 &&
    bytes[5] === 3
  ) {
    secret = AES_PRIVATE_SECRET;
  }
  if (!secret) return null;

  const keyMaterial = bytes.subarray(TRAE_HEADER_LEN, TRAE_HEADER_LEN + TRAE_KEY_LEN);
  const ciphertext = bytes.subarray(TRAE_HEADER_LEN + TRAE_KEY_LEN);
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    return null;
  }

  try {
    const h1 = createHash("sha512").update(keyMaterial).digest();
    const h2 = createHash("sha512").update(Buffer.concat([h1, secret])).digest();
    const aesKey = h2.subarray(0, 16);
    const iv = h2.subarray(16, 32);

    const decipher = createDecipheriv("aes-128-cbc", aesKey, iv);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (decrypted.length <= TRAE_SHA512_LEN) return null;

    const expectedDigest = decrypted.subarray(0, TRAE_SHA512_LEN);
    const payload = decrypted.subarray(TRAE_SHA512_LEN);
    const actualDigest = createHash("sha512").update(payload).digest();
    if (!timingSafeEqual(expectedDigest, actualDigest)) {
      return null;
    }

    return tryParseJsonObject(payload.toString("utf8"));
  } catch {
    return null;
  }
}

function isEnterpriseTraeHost(rawHost: string | undefined): boolean {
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

function resolveTraeStoragePath(
  env: Record<string, string>,
  homeDir: string,
  platform: NodeJS.Platform,
  procEnv: NodeJS.ProcessEnv,
): string {
  const override = asString(env.TRAE_CN_STORAGE_PATH) || asString(procEnv.TRAE_CN_STORAGE_PATH);
  if (override) {
    return path.resolve(expandHomeWithBase(override, homeDir));
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Trae CN", "User", "globalStorage", "storage.json");
  }
  if (platform === "win32") {
    const appData = procEnv.APPDATA || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "Trae CN", "User", "globalStorage", "storage.json");
  }
  return path.join(homeDir, ".config", "Trae CN", "User", "globalStorage", "storage.json");
}

async function readDeviceIdFromRecentLogs(storagePath: string): Promise<string | undefined> {
  // Expected layout: <Trae CN>/User/globalStorage/storage.json -> <Trae CN>/logs/<latest>/main.log
  const appDataRoot = path.resolve(path.dirname(storagePath), "..", "..");
  const logsDir = path.join(appDataRoot, "logs");
  try {
    const entries = await readdir(logsDir);
    const sorted = entries.sort().reverse().slice(0, 3);
    for (const dirName of sorted) {
      const candidates = [
        path.join(logsDir, dirName, "main.log"),
        path.join(logsDir, dirName, "sharedprocess.log"),
      ];
      for (const logFile of candidates) {
        try {
          const text = await readFile(logFile, "utf8");
          const match = text.match(/(?:guaranteedDeviceId|device_id|deviceId)["'=:\s]+([a-zA-Z0-9_-]{8,64})/);
          if (match?.[1] && match[1] !== "0") {
            return match[1];
          }
        } catch {
          // Try next log file
        }
      }
    }
  } catch {
    // No logs directory available
  }
  return undefined;
}

interface TraeDesktopSession {
  token: string;
  userId?: string;
  deviceId?: string;
  expiredAtMs?: number;
}

function decodeStorageAuthCandidate(value: unknown): Row | null {
  if (typeof value === "string") {
    return decryptTraeAuthBlob(value);
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Row;
  }
  return null;
}

async function resolveTraeDesktopSession(
  storagePath: string,
  nowMs: number,
): Promise<TraeDesktopSession | null> {
  const storage = await readJsonFile(storagePath);
  if (!storage) return null;

  const candidates: unknown[] = [];
  if ("iCubeAuthInfo://icube.cloudide" in storage) {
    candidates.push(storage["iCubeAuthInfo://icube.cloudide"]);
  }
  for (const [key, value] of Object.entries(storage)) {
    if (
      key.startsWith("iCubeAuthInfo://") &&
      key !== "iCubeAuthInfo://icube.cloudide" &&
      key !== "iCubeAuthInfo://usertag"
    ) {
      candidates.push(value);
    }
  }
  if ("iCubeAuthInfo" in storage) {
    candidates.push(storage.iCubeAuthInfo);
  }
  if ("token" in storage || "accessToken" in storage) {
    candidates.push(storage);
  }

  let selected: TraeDesktopSession | undefined;
  for (const candidate of candidates) {
    const decoded = decodeStorageAuthCandidate(candidate);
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
    (await readDeviceIdFromRecentLogs(storagePath));

  return { token, userId, deviceId, expiredAtMs };
}

async function fetchTraeCreditsBalance(
  ctx: CheckinExecutionContext,
  headers: Record<string, string>,
): Promise<number | undefined> {
  const httpRequest = resolveHttpRequest(ctx.deps);
  const route = accountHttpRoute(ctx.account);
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
    if (total !== undefined && total >= 0) {
      return roundBalance(total, 2);
    }
    if (Array.isArray(payload.balance_summary)) {
      let sum = 0;
      let found = false;
      for (const entry of payload.balance_summary) {
        const item = asRow(entry);
        const bal = asNumber(item.total_balance);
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

export async function executeTraeCheckin(
  ctx: CheckinExecutionContext,
): Promise<AccountCheckinRecord> {
  const env = asStringRecord(ctx.config.env);

  if (isEnterpriseTraeHost(env.TRAECLI_HOST)) {
    return makeRecord(ctx, "trae-cn", "unsupported", {
      message: "Daily check-in is not supported for enterprise TRAE hosts.",
    });
  }

  const homeDir = resolveHomeDir(ctx.deps);
  const platform = resolvePlatform(ctx.deps);
  const procEnv = resolveProcessEnv(ctx.deps);
  const storagePath = resolveTraeStoragePath(env, homeDir, platform, procEnv);

  const nowMs = resolveNow(ctx.deps).getTime();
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

  const headers: Record<string, string> = {
    Authorization: `Cloud-IDE-JWT ${session.token}`,
  };
  if (session.deviceId) {
    headers["x-device-id"] = session.deviceId;
  }

  const httpRequest = resolveHttpRequest(ctx.deps);
  const route = accountHttpRoute(ctx.account);
  const inspectOnly = ctx.mode === "inspect";

  try {
    // 1) Status check + pre-claim credits balance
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
      fetchTraeCreditsBalance(ctx, headers),
    ]);
    const balanceSameFields =
      balanceBefore !== undefined
        ? { balanceBefore, balanceAfter: balanceBefore, balanceUnit: "credits" }
        : {};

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

    // 2) Claim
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
          () => fetchTraeCreditsBalance(ctx, headers),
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
