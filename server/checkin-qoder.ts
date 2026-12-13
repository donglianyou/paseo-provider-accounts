import { createDecipheriv } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AccountCheckinRecord } from "../shared/contracts";
import { asStringRecord } from "./accounts";
import {
  accountHttpRoute,
  asNonNegativeInt,
  asNumber,
  asRow,
  asString,
  expandHomeWithBase,
  makeRecord,
  parseTimestampMs,
  readBalanceAfterClaim,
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

const ALREADY_CLAIMED_PATTERN = /already\s*(?:claimed|checked|signed|completed)|已领取|已签到|重复领取/i;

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

function tryDecryptAes128Cbc(ciphertext: Buffer, key: Buffer): Row | null {
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) return null;
  try {
    const decipher = createDecipheriv("aes-128-cbc", key, key);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return tryParseJsonObject(decrypted.trim());
  } catch {
    return null;
  }
}

export function decryptQoderAuthUser(
  encryptedRaw: string,
  machineId: string,
): Record<string, unknown> | null {
  const trimmed = encryptedRaw.trim();
  if (!trimmed) return null;

  const plain = tryParseJsonObject(trimmed);
  if (plain) return plain;

  const trimmedMachineId = machineId.trim();
  if (trimmedMachineId.length < 16) return null;
  const key = Buffer.from(trimmedMachineId.slice(0, 16), "utf8");
  if (key.length !== 16) return null;

  // Try hex if string looks like valid even-length hex
  if (/^[0-9a-f]+$/i.test(trimmed) && trimmed.length % 2 === 0) {
    const fromHex = tryDecryptAes128Cbc(Buffer.from(trimmed, "hex"), key);
    if (fromHex) return fromHex;
  }

  // Try base64
  try {
    const fromBase64 = tryDecryptAes128Cbc(Buffer.from(trimmed, "base64"), key);
    if (fromBase64) return fromBase64;
  } catch {
    // Ignore decode failure
  }

  return null;
}

interface QoderCredentials {
  token: string;
  uid?: string;
  expiresAtMs?: number;
  machineId?: string;
  machineToken?: string;
  machineType?: string;
  machineCode?: string;
}

async function resolveQoderCredentials(
  ctx: CheckinExecutionContext,
  env: Record<string, string>,
  isCn: boolean,
): Promise<QoderCredentials | null> {
  const homeDir = resolveHomeDir(ctx.deps);
  const dirEnv = isCn ? "QODERCN_CONFIG_DIR" : "QODER_CONFIG_DIR";
  const tokenEnv = isCn ? "QODERCN_PERSONAL_ACCESS_TOKEN" : "QODER_PERSONAL_ACCESS_TOKEN";
  const defaultDirName = isCn ? ".qoder-cn" : ".qoder";

  const rawDir = env[dirEnv] || ctx.account.isolatedDir || path.join(homeDir, defaultDirName);
  const configDir = path.resolve(expandHomeWithBase(rawDir, homeDir));
  const authDir = path.join(configDir, ".auth");

  let machineId: string | undefined;
  let userRaw: string | undefined;
  try {
    machineId = asString(await readFile(path.join(authDir, "machine_id"), "utf8"));
  } catch {
    // Optional when PAT fallback is used
  }
  try {
    userRaw = asString(await readFile(path.join(authDir, "user"), "utf8"));
  } catch {
    // Optional when PAT fallback is used
  }

  if (userRaw) {
    const decrypted = decryptQoderAuthUser(userRaw, machineId ?? "");
    if (decrypted) {
      const token =
        asString(decrypted.accessToken) ||
        asString(decrypted.access_token) ||
        asString(decrypted.token);
      if (token) {
        return {
          token,
          uid:
            asString(decrypted.uid) ||
            asString(decrypted.userId) ||
            asString(decrypted.user_id) ||
            asString(decrypted.id),
          expiresAtMs: parseTimestampMs(
            decrypted.expiresAt ?? decrypted.expires_at ?? decrypted.expireAt ?? decrypted.expire_at,
          ),
          machineId:
            machineId || asString(decrypted.machineId) || asString(decrypted.machine_id),
          machineToken:
            asString(decrypted.machineToken) || asString(decrypted.machine_token),
          machineType:
            asString(decrypted.machineType) || asString(decrypted.machine_type),
          machineCode:
            asString(decrypted.machineCode) || asString(decrypted.machine_code),
        };
      }
    }
  }

  const pat = asString(env[tokenEnv]);
  if (pat) {
    return {
      token: pat,
      machineId,
    };
  }

  return null;
}

function extractCampaigns(body: unknown): Row[] {
  if (Array.isArray(body)) return body.map(asRow);
  const root = asRow(body);
  const data = root.data;
  if (Array.isArray(data)) return data.map(asRow);
  const dataObj = asRow(data);
  if (Array.isArray(dataObj.campaigns)) return dataObj.campaigns.map(asRow);
  if (Array.isArray(dataObj.list)) return dataObj.list.map(asRow);
  if (Array.isArray(root.campaigns)) return root.campaigns.map(asRow);
  if (Array.isArray(root.list)) return root.list.map(asRow);
  return [];
}

function isCampaignAlreadyClaimed(campaign: Row): boolean {
  if (
    campaign.claimed === true ||
    campaign.isClaimed === true ||
    campaign.todayClaimed === true ||
    campaign.checkedIn === true ||
    campaign.today_claimed === true ||
    campaign.checked_in === true
  ) {
    return true;
  }
  const status = (asString(campaign.status) || asString(campaign.claimStatus) || asString(campaign.claim_status) || "").toLowerCase();
  return status === "claimed" || status === "completed" || status === "already_claimed";
}

function isCampaignClaimable(campaign: Row): boolean {
  const id = asString(campaign.id) || asString(campaign.campaignId) || asString(campaign.campaign_id);
  if (!id) return false;
  if (isCampaignAlreadyClaimed(campaign)) return false;
  if (
    campaign.claimable === false ||
    campaign.canClaim === false ||
    campaign.can_claim === false ||
    campaign.active === false ||
    campaign.eligible === false
  ) {
    return false;
  }
  const status = (asString(campaign.status) || asString(campaign.claimStatus) || "").toLowerCase();
  if (status === "inactive" || status === "expired" || status === "ended" || status === "unavailable") {
    return false;
  }
  return true;
}

function extractCampaignReward(obj: Row): number | undefined {
  const data = asRow(obj.data);
  return asNumber(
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
  );
}

async function fetchQoderCreditsBalance(
  ctx: CheckinExecutionContext,
  origin: string,
  headers: Record<string, string>,
): Promise<number | undefined> {
  const httpRequest = resolveHttpRequest(ctx.deps);
  const route = accountHttpRoute(ctx.account);
  try {
    const res = await httpRequest({
      url: `${origin}/api/v1/me/usage`,
      method: "GET",
      headers,
      route,
    });
    if (res.status < 200 || res.status >= 300) return undefined;
    const root = asRow(res.body);
    const data = asRow(root.data);
    const usage = Object.keys(data).length > 0 ? data : root;
    let total = 0;
    let found = false;
    for (const [snake, camel] of [
      ["user_quota", "userQuota"],
      ["add_on_quota", "addOnQuota"],
      ["org_resource_package", "orgResourcePackage"],
    ] as const) {
      const bucket = asRow(usage[snake] ?? usage[camel]);
      const rem = asNumber(bucket.remaining);
      if (rem !== undefined && rem >= 0) {
        total += rem;
        found = true;
      }
    }
    return found ? roundBalance(total, 2) : undefined;
  } catch {
    return undefined;
  }
}

export async function executeQoderCheckin(
  ctx: CheckinExecutionContext,
): Promise<AccountCheckinRecord> {
  const isCn =
    ctx.account.domesticPreset === "qoder-cn" ||
    ctx.account.id.toLowerCase().startsWith("qoder-cn") ||
    ctx.account.id.toLowerCase() === "qodercn";
  const kind = isCn ? "qoder-cn" : "qoder";
  const env = asStringRecord(ctx.config.env);

  const creds = await resolveQoderCredentials(ctx, env, isCn);
  if (!creds) {
    return makeRecord(ctx, kind, "unsupported", {
      message: `No ${isCn ? "Qoder CN" : "Qoder"} credentials found.`,
    });
  }

  const dedupKey = `${kind}:${creds.uid || sha256Short(creds.token)}`;

  if (creds.expiresAtMs !== undefined && creds.expiresAtMs <= resolveNow(ctx.deps).getTime()) {
    return makeRecord(ctx, kind, "auth_expired", {
      dedupKey,
      message: `${isCn ? "Qoder CN" : "Qoder"} session expired. Please sign in again.`,
    });
  }

  const reused = reuseDedupRecord(ctx, kind, dedupKey);
  if (reused) return reused;

  const origin = isCn ? "https://openapi.qoder.com.cn" : "https://openapi.qoder.sh";
  const platform = resolvePlatform(ctx.deps);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${creds.token}`,
    "User-Agent": "Qoder",
    "Cosy-ClientType": "10",
    "Cosy-MachineOS": platform,
  };
  if (creds.machineId) headers["Cosy-MachineId"] = creds.machineId;
  if (creds.machineToken) headers["Cosy-MachineToken"] = creds.machineToken;
  if (creds.machineType) headers["Cosy-MachineType"] = creds.machineType;
  if (creds.machineCode) headers["Cosy-MachineCode"] = creds.machineCode;

  const httpRequest = resolveHttpRequest(ctx.deps);
  const route = accountHttpRoute(ctx.account);
  const inspectOnly = ctx.mode === "inspect";

  try {
    const [listRes, balanceBefore] = await Promise.all([
      httpRequest({
        url: `${origin}/sash/api/v1/me/campaigns`,
        method: "GET",
        headers,
        route,
      }),
      fetchQoderCreditsBalance(ctx, origin, headers),
    ]);
    const balanceSameFields =
      balanceBefore !== undefined
        ? { balanceBefore, balanceAfter: balanceBefore, balanceUnit: "credits" }
        : {};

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
    if (listRes.status < 200 || listRes.status >= 300) {
      const body = asRow(listRes.body);
      const msg = asString(body.message) || asString(body.msg) || asString(listRes.rawText);
      return makeRecord(ctx, kind, "error", {
        dedupKey,
        ...balanceSameFields,
        message: sanitizeMessage(msg) ?? `Failed to query campaigns (HTTP ${listRes.status}).`,
      });
    }

    const campaigns = extractCampaigns(listRes.body);
    if (campaigns.length === 0) {
      return makeRecord(ctx, kind, "no_campaign", {
        dedupKey,
        ...balanceSameFields,
        message: "No active Qoder check-in campaigns.",
      });
    }

    const claimable = campaigns.filter(isCampaignClaimable);
    const alreadyClaimed = campaigns.filter(isCampaignAlreadyClaimed);

    if (claimable.length === 0) {
      if (alreadyClaimed.length > 0) {
        let totalReward: number | undefined;
        let streakDays: number | undefined;
        for (const c of alreadyClaimed) {
          const r = extractCampaignReward(c);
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
      let pendingReward: number | undefined;
      for (const c of claimable) {
        const r = extractCampaignReward(c);
        if (r !== undefined) pendingReward = (pendingReward ?? 0) + r;
      }
      return makeRecord(ctx, kind, "pending", {
        dedupKey,
        ...balanceSameFields,
        ...(pendingReward !== undefined ? { rewardAmount: pendingReward, rewardUnit: "credits" } : {}),
        message: "Claimable campaign available today.",
      });
    }

    let claimedCount = 0;
    let alreadyCount = 0;
    let totalReward: number | undefined;
    let streakDays: number | undefined;
    let lastError: string | undefined;

    for (const campaign of claimable) {
      const id = (
        asString(campaign.id) ||
        asString(campaign.campaignId) ||
        asString(campaign.campaign_id)
      )!;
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

      const body = asRow(claimRes.body);
      const data = asRow(body.data);
      const code = asNumber(body.code);
      const msg =
        asString(body.message) ||
        asString(body.msg) ||
        asString(data.message) ||
        asString(claimRes.rawText);

      if (msg && ALREADY_CLAIMED_PATTERN.test(msg)) {
        alreadyCount++;
        continue;
      }

      const ok =
        claimRes.status >= 200 &&
        claimRes.status < 300 &&
        body.success !== false &&
        (code === undefined || code === 0 || code === 200);

      if (ok) {
        claimedCount++;
        const reward = extractCampaignReward(body) ?? extractCampaignReward(campaign);
        if (reward !== undefined) {
          totalReward = (totalReward ?? 0) + reward;
        }
        const streak = asNonNegativeInt(
          data.streakDays ?? data.streak_days ?? body.streakDays ?? body.streak_days,
        );
        if (streak !== undefined) streakDays = streak;
      } else {
        lastError = sanitizeMessage(msg) ?? `Campaign claim failed (HTTP ${claimRes.status}).`;
      }
    }

    if (claimedCount > 0) {
      const balanceAfter = await readBalanceAfterClaim(
        () => fetchQoderCreditsBalance(ctx, origin, headers),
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
    if (alreadyCount > 0 || alreadyClaimed.length > 0) {
      return makeRecord(ctx, kind, "already_checked_in", {
        dedupKey,
        ...balanceSameFields,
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
