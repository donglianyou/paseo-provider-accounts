import { createServer } from "node:net";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { withDesktopSetup, installTraeDesktop, prepareTraeProbe, runRemoteCheckin, runRemoteCheckinOnHost, type RemoteCheckinDeps } from "./remote-checkin.mjs";
import { createCipheriv, createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  RELAY_CHECKIN_PATH_ENV,
  RELAY_CHECKIN_TOKEN_ENV,
  RELAY_CHECKIN_USER_ENV,
  getAccountCheckinCapability,
  type AccountCheckinRecord,
  type ManagedAccount,
} from "../shared/contracts";
import type { CheckinHttpRequest, CheckinHttpResponse } from "./checkin-http";
import {
  decryptQoderAuthUser,
  decryptTraeAuthBlob,
  executeAccountCheckin,
} from "./checkin-providers";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeAccount(overrides: Partial<ManagedAccount>): ManagedAccount {
  return {
    id: "test-account",
    label: "Test Account",
    description: "",
    kind: "domestic-acp",
    codexSource: null,
    proxySource: null,
    builtinRelaySource: null,
    oauthTokenConfigured: false,
    antigravityMode: null,
    domesticPreset: "workbuddy",
    codebuddyRegion: "internal",
    extendsProvider: "acp",
    enabled: true,
    isBuiltin: false,
    canDelete: true,
    canLogin: false,
    supportsDeviceLogin: false,
    authState: "logged_in",
    authSummary: "Ready",
    accountEmail: null,
    planType: null,
    isolatedDir: null,
    baseUrl: null,
    hasApiKey: false,
    maskedApiKey: null,
    proxyUrl: null,
    noProxy: null,
    disableWebSearch: false,
    models: [],
    providerStatus: "ready",
    providerError: null,
    ...overrides,
  };
}

function okJson(body: unknown, status = 200): CheckinHttpResponse {
  return { status, body, rawText: JSON.stringify(body), isChallenge: false };
}

test("encrypted WorkBuddy uses only the matching CLI login or today's matching receipt", async () => {
  const home = await makeTempDir("wb-local-");
  const profile = path.join(home, ".workbuddy", "auth");
  const auth = path.join(home, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth");
  await mkdir(profile, { recursive: true });
  await mkdir(auth, { recursive: true });
  const session = (uid: string, accessToken: unknown) =>
    JSON.stringify({
      account: { uid, type: "personal" },
      auth: { domain: "www.workbuddy.cn", accessToken },
    });
  await writeFile(
    path.join(profile, "workbuddy-desktop.info"),
    session("current", { $wbEncrypted: true }),
  );
  await writeFile(path.join(auth, "workbuddy-desktop.info"), session("stale", "old"));
  const cli = path.join(auth, "Tencent-Cloud.coding-copilot.info");
  await writeFile(cli, session("other", "wrong"));
  const account = makeAccount({ id: "desktop-workbuddy" });
  const dayKey = "2026-12-06";
  const httpRequest = vi.fn(async ({ headers }: { headers?: Record<string, string> }) => {
    expect(headers?.Authorization).toBe("Bearer matching");
    return okJson({ code: 0, data: { today_checked_in: true } });
  });
  const deps = { homedir: () => home, platform: "win32" as const, env: {}, httpRequest };
  const local = (completedByDedupKey?: Map<string, AccountCheckinRecord>) =>
    executeAccountCheckin({
      account,
      config: {},
      timezone: "Asia/Shanghai",
      dayKey,
      deps,
      completedByDedupKey,
    });
  const remote = async () => (await runRemoteCheckin({ accounts: [account], dayKey }, deps))[0];
  for (const run of [local, remote]) {
    expect(await run()).toMatchObject({ status: "auth_expired", dedupKey: "codebuddy:current" });
  }
  const prior: AccountCheckinRecord = {
    providerId: "codebuddy-code",
    providerKind: "codebuddy",
    dayKey,
    checkedAt: dayKey + "T03:00:00Z",
    status: "claimed",
    rewardAmount: 60,
  };
  expect(await local(new Map([["codebuddy:current", prior]]))).toMatchObject({
    status: "already_checked_in",
    rewardAmount: 60,
  });
  expect(httpRequest).not.toHaveBeenCalled();
  await writeFile(cli, session("current", "matching"));
  for (const run of [local, remote]) {
    expect(await run()).toMatchObject({
      status: "already_checked_in",
      dedupKey: "codebuddy:current",
    });
  }
  expect(httpRequest).toHaveBeenCalledTimes(4);
});

describe("getAccountCheckinCapability", () => {
  test("recognizes other-custom provider IDs matching supported domestic check-in providers", () => {
    expect(
      getAccountCheckinCapability(
        makeAccount({ id: "desktop-trae-cn", kind: "other-custom", domesticPreset: null }),
      ),
    ).toEqual({ supported: true, kind: "trae-cn" });
    expect(
      getAccountCheckinCapability(
        makeAccount({ id: "traecli-work", kind: "other-custom", domesticPreset: null }),
      ),
    ).toEqual({ supported: true, kind: "trae-cn" });
    expect(
      getAccountCheckinCapability(makeAccount({ id: "workbuddy", kind: "other-custom", domesticPreset: null })),
    ).toEqual({ supported: true, kind: "codebuddy" });
    expect(
      getAccountCheckinCapability(makeAccount({ id: "codebuddy-code", kind: "other-custom", domesticPreset: null })),
    ).toEqual({ supported: true, kind: "codebuddy" });
    expect(
      getAccountCheckinCapability(makeAccount({ id: "minimax-code", kind: "other-custom", domesticPreset: null })),
    ).toEqual({ supported: true, kind: "minimax" });
    expect(
      getAccountCheckinCapability(makeAccount({ id: "qoder-cn", kind: "other-custom", domesticPreset: null })),
    ).toEqual({ supported: true, kind: "qoder-cn" });
    expect(
      getAccountCheckinCapability(makeAccount({ id: "qoder", kind: "other-custom", domesticPreset: null })),
    ).toEqual({ supported: true, kind: "qoder" });
    expect(
      getAccountCheckinCapability(makeAccount({ id: "my-custom-acp", kind: "other-custom", domesticPreset: null })),
    ).toEqual({ supported: false, kind: null });
  });
});

describe("executeAccountCheckin", () => {
  test("CodeBuddy / WorkBuddy supports inspect, claims credits with before/after balance, derives omitted reward, and deduplicates shared Tencent UID", async () => {
    const home = await makeTempDir("paseo-cb-");
    const snapDir = path.join(home, ".workbuddy");
    await mkdir(snapDir, { recursive: true });
    await writeFile(
      path.join(snapDir, "paseo-auth-snapshot.json"),
      JSON.stringify({
        session: {
          auth: { domain: "www.codebuddy.cn", accessToken: "cb-token-123" },
          account: { type: "personal", uid: "uid-999" },
        },
      }),
    );

    let claimed = false;
    const calls: CheckinHttpRequest[] = [];
    const httpRequest = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      calls.push(req);
      if (req.url.includes("get-user-resource-summary")) {
        return okJson({
          code: 0,
          data: { Packages: [{ CycleRemainCapacity: claimed ? 600 : 500 }] },
        });
      }
      if (req.url.includes("checkin-activity-status")) {
        return okJson({
          code: 0,
          data: { active: true, today_checked_in: claimed, daily_credit: 100, streak_days: claimed ? 4 : 3 },
        });
      }
      if (req.url.includes("daily-checkin")) {
        claimed = true;
        // Omit credit to verify balance-delta reward derivation.
        return okJson({ code: 0, data: { streak_days: 4 } });
      }
      return okJson({}, 404);
    });

    // 1) Inspect mode checks status + balance without calling daily-checkin.
    const inspected = await executeAccountCheckin({
      account: makeAccount({ id: "workbuddy", domesticPreset: "workbuddy", codebuddyRegion: "internal" }),
      config: { env: { CODEBUDDY_CONFIG_DIR: snapDir } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      mode: "inspect",
      deps: { httpRequest, homedir: () => home, now: () => new Date("2026-12-06T02:04:00Z") },
    });
    expect(inspected.status).toBe("pending");
    expect(inspected.rewardAmount).toBe(100);
    expect(inspected.balanceBefore).toBe(500);
    expect(inspected.balanceAfter).toBe(500);
    expect(inspected.balanceUnit).toBe("credits");
    expect(calls.some((c) => c.url.includes("daily-checkin"))).toBe(false);

    // 2) Claim mode claims credits and captures balance before -> after.
    calls.length = 0;
    const first = await executeAccountCheckin({
      account: makeAccount({ id: "workbuddy", domesticPreset: "workbuddy", codebuddyRegion: "internal" }),
      config: { env: { CODEBUDDY_CONFIG_DIR: snapDir } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      mode: "claim",
      deps: { httpRequest, homedir: () => home, now: () => new Date("2026-12-06T02:05:00Z") },
    });

    expect(first.status).toBe("claimed");
    expect(first.rewardAmount).toBe(100);
    expect(first.rewardUnit).toBe("credits");
    expect(first.balanceBefore).toBe(500);
    expect(first.balanceAfter).toBe(600);
    expect(first.balanceUnit).toBe("credits");
    expect(first.streakDays).toBe(4);
    expect(first.dedupKey).toBe("codebuddy:uid-999");
    expect(calls.some((c) => c.url.includes("daily-checkin"))).toBe(true);

    // 3) Shared UID on codebuddy-code reuses the completed record without making HTTP calls.
    const callCountBeforeDedup = httpRequest.mock.calls.length;
    const completed = new Map<string, AccountCheckinRecord>([[first.dedupKey!, first]]);
    const second = await executeAccountCheckin({
      account: makeAccount({ id: "codebuddy-code", domesticPreset: "codebuddy", codebuddyRegion: "overseas" }),
      config: { env: { CODEBUDDY_CONFIG_DIR: snapDir } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      completedByDedupKey: completed,
      deps: { httpRequest, homedir: () => home, now: () => new Date("2026-12-06T02:06:00Z") },
    });

    expect(second.status).toBe("already_checked_in");
    expect(second.rewardAmount).toBe(100);
    expect(second.balanceBefore).toBe(500);
    expect(second.balanceAfter).toBe(600);
    expect(httpRequest).toHaveBeenCalledTimes(callCountBeforeDedup);
  });

  test("CodeBuddy returns unsupported for overseas domain or API key", async () => {
    const home = await makeTempDir("paseo-cb-overseas-");
    const snapDir = path.join(home, ".codebuddy");
    await mkdir(snapDir, { recursive: true });
    await writeFile(
      path.join(snapDir, "paseo-auth-snapshot.json"),
      JSON.stringify({
        session: {
          auth: { domain: "www.codebuddy.ai", accessToken: "overseas-tok" },
          account: { type: "personal", uid: "uid-intl" },
        },
      }),
    );

    const overseas = await executeAccountCheckin({
      account: makeAccount({ id: "codebuddy-intl", domesticPreset: "codebuddy", codebuddyRegion: "overseas" }),
      config: { env: { CODEBUDDY_CONFIG_DIR: snapDir } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      deps: { httpRequest: vi.fn(), homedir: () => home },
    });
    expect(overseas.status).toBe("unsupported");

    const apiKeyOnly = await executeAccountCheckin({
      account: makeAccount({ id: "workbuddy-key", domesticPreset: "workbuddy", codebuddyRegion: "internal" }),
      config: { env: { CODEBUDDY_API_KEY: "sk-test" } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      deps: { httpRequest: vi.fn(), homedir: () => home },
    });
    expect(apiKeyOnly.status).toBe("unsupported");
  });

  test.each(["local", "remote"])(
    "MiniMax %s selects the current profile instead of a stale copied record",
    async (where) => {
      const home = await makeTempDir("mm-profile-");
      const auth = path.join(home, ".minimax", "auth");
      const dir = path.join(auth, "prod", "cn", "mcode-public");
      await mkdir(dir, { recursive: true });
      const key = createHash("sha256")
        .update(auth + "\0mcode-public")
        .digest("base64url");
      await writeFile(
        path.join(dir, "auth.json"),
        JSON.stringify({
          records: {
            stale: { accessToken: "stale", expiresAtMs: 1700000000000 },
            ["com.minimax.mcode.oauth.prod.cn\0" + key]: { accessToken: "current" },
          },
        }),
      );
      const used = new Set<string | undefined>();
      const deps = {
        homedir: () => home,
        httpRequest: async (req: Pick<CheckinHttpRequest, "headers">) => {
          used.add(req.headers?.Authorization);
          return okJson({ data: { days: [{ is_today: true, status: 2, points: 100 }] } });
        },
      };
      const account = makeAccount({ id: "minimax-code", domesticPreset: "minimax-code" });
      const input = { mode: "inspect" as const, dayKey: "2027-01-01", timezone: "Asia/Shanghai" };
      const result =
        where === "local"
          ? await executeAccountCheckin({ ...input, account, config: {}, deps })
          : (await runRemoteCheckin({ ...input, accounts: [account] }, deps))[0];
      expect(result?.status).toBe("pending");
      expect([...used]).toEqual(["Bearer current"]);
    },
  );

  test("MiniMax Code supports inspect, balance capture, global en region preference, and rejects API-key-only accounts", async () => {
    const home = await makeTempDir("paseo-mm-");
    const authDir = path.join(home, ".minimax", "auth", "prod", "cn", "mcode-public");
    await mkdir(authDir, { recursive: true });
    await writeFile(
      path.join(authDir, "auth.json"),
      JSON.stringify({ accessToken: "mmoat_test_token", refreshToken: "mmrt_test" }),
    );

    let claimed = false;
    const calls: CheckinHttpRequest[] = [];
    const httpRequest = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      calls.push(req);
      if (req.url.includes("/v1/api/user/info")) {
        return okJson({ data: { userInfo: { realUserID: "mm-u-1" } } });
      }
      if (req.url.includes("/matrix/api/v1/user/get_user_extra_info")) {
        return okJson({
          workspaces: [
            {
              workspace_type: 0,
              op_credit_summary: { total_remaining_amount: claimed ? 2200 : 1200 },
            },
          ],
        });
      }
      if (req.url.includes("/signin/status")) {
        return okJson({
          base_resp: { status_code: 0 },
          data: {
            days: [
              { day_no: 4, is_today: true, status: claimed ? 3 : 2, points: 400, bonus_points: 600 },
            ],
          },
        });
      }
      if (req.url.includes("/signin/claim")) {
        claimed = true;
        return okJson({
          base_resp: { status_code: 0 },
          data: { claim_result: 1, points: 1000, day_no: 4 },
        });
      }
      return okJson({}, 404);
    });

    const inspected = await executeAccountCheckin({
      account: makeAccount({ id: "minimax-code", domesticPreset: "minimax-code", codebuddyRegion: null }),
      config: { env: {} },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      mode: "inspect",
      deps: { httpRequest, homedir: () => home, platform: "linux", now: () => new Date("2026-12-06T02:04:00Z") },
    });
    expect(inspected.status).toBe("pending");
    expect(inspected.rewardAmount).toBe(1000);
    expect(inspected.balanceBefore).toBe(1200);
    expect(inspected.balanceAfter).toBe(1200);
    expect(inspected.balanceUnit).toBe("credits");
    expect(calls.some((c) => c.url.includes("/signin/claim"))).toBe(false);

    const res = await executeAccountCheckin({
      account: makeAccount({ id: "minimax-code", domesticPreset: "minimax-code", codebuddyRegion: null }),
      config: { env: {} },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      mode: "claim",
      deps: { httpRequest, homedir: () => home, platform: "linux", now: () => new Date("2026-12-06T02:05:00Z") },
    });

    expect(res.status).toBe("claimed");
    expect(res.rewardAmount).toBe(1000);
    expect(res.balanceBefore).toBe(1200);
    expect(res.balanceAfter).toBe(2200);
    expect(res.balanceUnit).toBe("credits");
    expect(res.streakDays).toBe(4);
    expect(res.dedupKey).toBe("minimax:cn:mm-u-1");

    // Global "en" auth dir + mcode-region.json selects https://agent.minimax.io
    const globalHome = await makeTempDir("paseo-mm-en-");
    await mkdir(path.join(globalHome, ".minimax", "preferences"), { recursive: true });
    await writeFile(
      path.join(globalHome, ".minimax", "preferences", "mcode-region.json"),
      JSON.stringify({ regions: { prod: "en" } }),
    );
    await mkdir(path.join(globalHome, ".minimax", "auth", "prod", "en", "mcode-public"), {
      recursive: true,
    });
    await writeFile(
      path.join(globalHome, ".minimax", "auth", "prod", "en", "mcode-public", "auth.json"),
      JSON.stringify({ accessToken: "mmoat_global_tok" }),
    );
    const globalUrls: string[] = [];
    const globalHttp = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      globalUrls.push(req.url);
      if (req.url.includes("/signin/status")) {
        return okJson({
          base_resp: { status_code: 0 },
          data: { days: [{ day_no: 1, is_today: true, status: 2, points: 200 }] },
        });
      }
      return okJson({}, 404);
    });
    const globalInspect = await executeAccountCheckin({
      account: makeAccount({ id: "minimax-code", domesticPreset: "minimax-code", codebuddyRegion: null }),
      config: { env: {} },
      dayKey: "2026-12-06",
      timezone: "America/Los_Angeles",
      mode: "inspect",
      deps: { httpRequest: globalHttp, homedir: () => globalHome, platform: "linux" },
    });
    expect(globalInspect.status).toBe("pending");
    expect(globalUrls.some((u) => u.startsWith("https://agent.minimax.io/minimax-cloud/api/v1/signin/status"))).toBe(true);

    const apiKeyOnly = await executeAccountCheckin({
      account: makeAccount({ id: "minimax-api", domesticPreset: "minimax-code", codebuddyRegion: null }),
      config: { env: { MINIMAX_API_KEY: "sk-cp-only", MINIMAX_DATA_DIR: path.join(home, "empty") } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      deps: { httpRequest: vi.fn(), homedir: () => home, platform: "linux" },
    });
    expect(apiKeyOnly.status).toBe("unsupported");
  });

  test("Qoder decrypts AES-128-CBC .auth/user, supports inspect, and claims active campaigns with credits balance", async () => {
    const home = await makeTempDir("paseo-qoder-");
    const authDir = path.join(home, ".qoder-cn", ".auth");
    await mkdir(authDir, { recursive: true });
    const machineId = "1234567890abcdef-extra-id";
    const key = Buffer.from(machineId.slice(0, 16), "utf8");
    const cipher = createCipheriv("aes-128-cbc", key, key);
    const payload = JSON.stringify({ accessToken: "qoder-secret-tok", userId: "q-user-1" });
    const encrypted = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]).toString("base64");

    expect(decryptQoderAuthUser(encrypted, machineId)).toEqual({
      accessToken: "qoder-secret-tok",
      userId: "q-user-1",
    });

    await writeFile(path.join(authDir, "machine_id"), machineId);
    await writeFile(path.join(authDir, "user"), encrypted);

    let claimed = false;
    const calls: CheckinHttpRequest[] = [];
    const httpRequest = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      calls.push(req);
      if (req.method === "GET" && req.url.endsWith("/api/v1/me/usage")) {
        return okJson({
          data: {
            user_quota: { remaining: 150 },
            add_on_quota: { remaining: claimed ? 100 : 50 },
          },
        });
      }
      if (req.method === "GET" && req.url.endsWith("/sash/api/v1/me/campaigns")) {
        expect(req.headers?.["Cosy-MachineId"]).toBe(machineId);
        return okJson({ data: [{ id: "camp-daily", canClaim: !claimed, claimed, credits: 50 }] });
      }
      if (req.method === "POST" && req.url.endsWith("/sash/api/v1/me/campaigns/camp-daily/claim")) {
        claimed = true;
        return okJson({ success: true, data: {} });
      }
      return okJson({}, 404);
    });

    const inspected = await executeAccountCheckin({
      account: makeAccount({ id: "qoder-cn", domesticPreset: "qoder-cn", codebuddyRegion: null }),
      config: { env: {} },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      mode: "inspect",
      deps: { httpRequest, homedir: () => home, platform: "darwin" },
    });
    expect(inspected.status).toBe("pending");
    expect(inspected.balanceBefore).toBe(200);
    expect(inspected.balanceAfter).toBe(200);
    expect(inspected.rewardAmount).toBe(50);
    expect(calls.some((c) => c.url.endsWith("/claim"))).toBe(false);

    const res = await executeAccountCheckin({
      account: makeAccount({ id: "qoder-cn", domesticPreset: "qoder-cn", codebuddyRegion: null }),
      config: { env: {} },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      mode: "claim",
      deps: { httpRequest, homedir: () => home, platform: "darwin" },
    });

    expect(res.status).toBe("claimed");
    expect(res.rewardAmount).toBe(50);
    expect(res.balanceBefore).toBe(200);
    expect(res.balanceAfter).toBe(250);
    expect(res.balanceUnit).toBe("credits");
    expect(res.providerKind).toBe("qoder-cn");
  });

  test("Qoder ignores VIEW_DETAILS promo banners, validates CLAIM_BENEFIT credit campaigns, and uses real API uid", async () => {
    const home = await makeTempDir("paseo-qoder-real-");
    const now = () => new Date("2026-12-14T00:30:00+08:00");

    // 1) Real Qoder response with only VIEW_DETAILS banners marked CLAIMED -> must report no_campaign, NEVER already_checked_in.
    const promoOnlyCalls: CheckinHttpRequest[] = [];
    const promoOnlyHttp = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      promoOnlyCalls.push(req);
      if (req.url.endsWith("/api/v1/me/usage")) {
        return okJson({
          user_id: "e9f13e50-2436-405d-a90a-4586a303ab0d",
          plan_tier: "free",
          user_quota: { remaining: 0 },
          add_on_quota: { remaining: 500 },
        });
      }
      if (req.url.endsWith("/sash/api/v1/me/campaigns")) {
        return okJson({
          shouldShowCampaignPopup: false,
          uid: "e9f13e50-2436-405d-a90a-4586a303ab0d",
          showCampaign: true,
          claimable: false,
          campaigns: [
            {
              campaignId: "01a23bc1-9334-7e51-8b9a-c55903ce9a36",
              campaignKey: "act-20261203-361",
              actionType: "VIEW_DETAILS",
              startAt: 1796227200,
              endAt: 1797955140,
              claimStatus: "CLAIMED",
            },
            {
              campaignId: "01a22bce-0a0d-767f-95c3-54b9edefc711",
              campaignKey: "act-20261130-993",
              actionType: "VIEW_DETAILS",
              startAt: 1796090400,
              endAt: 1798732740,
              claimStatus: "CLAIMABLE",
            },
          ],
        });
      }
      return okJson({}, 404);
    });

    const promoRes = await executeAccountCheckin({
      account: makeAccount({ id: "qoder", domesticPreset: "qoder", codebuddyRegion: null }),
      config: { env: { QODER_PERSONAL_ACCESS_TOKEN: "qoder-pat-1" } },
      dayKey: "2026-12-14",
      timezone: "Asia/Shanghai",
      mode: "claim",
      deps: { httpRequest: promoOnlyHttp, homedir: () => home, platform: "darwin", now },
    });
    expect(promoRes.status).toBe("no_campaign");
    expect(promoRes.balanceBefore).toBe(500);
    expect(promoRes.balanceAfter).toBe(500);
    expect(promoRes.dedupKey).toBe("qoder:e9f13e50-2436-405d-a90a-4586a303ab0d");
    expect(promoOnlyCalls.some((c) => c.url.endsWith("/claim"))).toBe(false);

    // 2) Real Qoder CLAIM_BENEFIT CREDITS campaign vs NOT_ELIGIBLE / REDEMPTION_CODE / failed claim status
    let claimed = false;
    const benefitHttp = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      if (req.url.endsWith("/api/v1/me/usage")) {
        return okJson({
          user_id: "uid-pro-1",
          add_on_quota: { remaining: claimed ? 600 : 500 },
        });
      }
      if (req.url.endsWith("/sash/api/v1/me/campaigns")) {
        return okJson({
          showCampaign: true,
          claimable: !claimed,
          campaigns: [
            {
              campaignId: "camp-promo",
              actionType: "VIEW_DETAILS",
              claimStatus: "CLAIMED",
            },
            {
              campaignId: "camp-giftcard",
              actionType: "CLAIM_BENEFIT",
              claimStatus: "CLAIMABLE",
              benefit: { kind: "REDEMPTION_CODE" },
            },
            {
              campaignId: "camp-ineligible",
              actionType: "CLAIM_BENEFIT",
              claimStatus: "NOT_ELIGIBLE",
              unavailableReason: "GITHUB_VERIFICATION_REQUIRED",
              benefit: { kind: "CREDITS", amount: 200 },
            },
            {
              campaignId: "camp-daily-credits",
              actionType: "CLAIM_BENEFIT",
              claimStatus: claimed ? "CLAIMED" : "CLAIMABLE",
              startAt: 1796227200,
              endAt: 1798732740,
              benefit: { kind: "CREDITS", amount: 100 },
            },
          ],
        });
      }
      if (req.url.endsWith("/campaigns/camp-daily-credits/claim")) {
        claimed = true;
        return okJson({ status: "CLAIMED" });
      }
      return okJson({}, 404);
    });

    const inspectBenefit = await executeAccountCheckin({
      account: makeAccount({ id: "qoder", domesticPreset: "qoder", codebuddyRegion: null }),
      config: { env: { QODER_PERSONAL_ACCESS_TOKEN: "qoder-pat-2" } },
      dayKey: "2026-12-14",
      timezone: "Asia/Shanghai",
      mode: "inspect",
      deps: { httpRequest: benefitHttp, homedir: () => home, platform: "darwin", now },
    });
    expect(inspectBenefit.status).toBe("pending");
    expect(inspectBenefit.rewardAmount).toBe(100);
    expect(inspectBenefit.balanceBefore).toBe(500);

    const claimBenefit = await executeAccountCheckin({
      account: makeAccount({ id: "qoder", domesticPreset: "qoder", codebuddyRegion: null }),
      config: { env: { QODER_PERSONAL_ACCESS_TOKEN: "qoder-pat-2" } },
      dayKey: "2026-12-14",
      timezone: "Asia/Shanghai",
      mode: "claim",
      deps: { httpRequest: benefitHttp, homedir: () => home, platform: "darwin", now },
    });
    expect(claimBenefit.status).toBe("claimed");
    expect(claimBenefit.rewardAmount).toBe(100);
    expect(claimBenefit.balanceBefore).toBe(500);
    expect(claimBenefit.balanceAfter).toBe(600);

    const afterBenefit = await executeAccountCheckin({
      account: makeAccount({ id: "qoder", domesticPreset: "qoder", codebuddyRegion: null }),
      config: { env: { QODER_PERSONAL_ACCESS_TOKEN: "qoder-pat-2" } },
      dayKey: "2026-12-14",
      timezone: "Asia/Shanghai",
      mode: "inspect",
      deps: { httpRequest: benefitHttp, homedir: () => home, platform: "darwin", now },
    });
    expect(afterBenefit.status).toBe("already_checked_in");
    expect(afterBenefit.rewardAmount).toBe(100);
    expect(afterBenefit.balanceAfter).toBe(600);

    // 3) HTTP 200 claim response with non-CLAIMED status must report error, never claimed.
    const badClaimHttp = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      if (req.url.endsWith("/api/v1/me/usage")) return okJson({ user_id: "uid-err", add_on_quota: { remaining: 500 } });
      if (req.url.endsWith("/sash/api/v1/me/campaigns")) {
        return okJson({
          showCampaign: true,
          campaigns: [
            {
              campaignId: "camp-bad",
              actionType: "CLAIM_BENEFIT",
              claimStatus: "CLAIMABLE",
              benefit: { kind: "CREDITS", amount: 100 },
            },
          ],
        });
      }
      return okJson({ status: "NOT_ELIGIBLE", message: "Account not eligible" });
    });
    const badRes = await executeAccountCheckin({
      account: makeAccount({ id: "qoder", domesticPreset: "qoder", codebuddyRegion: null }),
      config: { env: { QODER_PERSONAL_ACCESS_TOKEN: "qoder-pat-3" } },
      dayKey: "2026-12-14",
      timezone: "Asia/Shanghai",
      mode: "claim",
      deps: { httpRequest: badClaimHttp, homedir: () => home, platform: "darwin", now },
    });
    expect(badRes.status).toBe("error");
    expect(badRes.message).toContain("Account not eligible");
  });

  test("TRAE CN reads storage.json, supports inspect/claim with balance delta, already_checked_in, and device-limit 9095", async () => {
    const home = await makeTempDir("paseo-trae-");
    const storagePath = path.join(home, "storage.json");
    const authJson = JSON.stringify({ token: "trae-jwt-1", userId: "u-trae", deviceId: "dev-1" });
    expect(decryptTraeAuthBlob(authJson)).toEqual({ token: "trae-jwt-1", userId: "u-trae", deviceId: "dev-1" });
    await writeFile(storagePath, JSON.stringify({ "iCubeAuthInfo://icube.cloudide": authJson }));

    let claimed = false;
    const claimCalls: CheckinHttpRequest[] = [];
    const claimFlowHttp = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      claimCalls.push(req);
      if (req.url.endsWith("/ide_user_ent_usage")) {
        return okJson({ data: { total_balance: claimed ? 320 : 300 } });
      }
      if (req.url.endsWith("/status")) {
        return okJson({ code: 0, enable: true, checked_in: claimed });
      }
      if (req.url.endsWith("/claim")) {
        claimed = true;
        return okJson({ code: 0 });
      }
      return okJson({}, 404);
    });

    const inspected = await executeAccountCheckin({
      account: makeAccount({ id: "traecli", domesticPreset: "trae", codebuddyRegion: null }),
      config: { env: { TRAE_CN_STORAGE_PATH: storagePath } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      mode: "inspect",
      deps: { httpRequest: claimFlowHttp, homedir: () => home },
    });
    expect(inspected.status).toBe("pending");
    expect(inspected.balanceBefore).toBe(300);
    expect(inspected.balanceAfter).toBe(300);
    expect(claimCalls.some((c) => c.url.endsWith("/claim"))).toBe(false);

    const claimRes = await executeAccountCheckin({
      account: makeAccount({ id: "traecli", domesticPreset: "trae", codebuddyRegion: null }),
      config: { env: { TRAE_CN_STORAGE_PATH: storagePath } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      mode: "claim",
      deps: { httpRequest: claimFlowHttp, homedir: () => home },
    });
    expect(claimRes.status).toBe("claimed");
    expect(claimRes.balanceBefore).toBe(300);
    expect(claimRes.balanceAfter).toBe(320);
    expect(claimRes.rewardAmount).toBe(20);
    expect(claimRes.balanceUnit).toBe("credits");

    const alreadyHttp = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      if (req.url.endsWith("/ide_user_ent_usage")) {
        return okJson({ data: { total_balance: 320 } });
      }
      return okJson({ code: 0, enable: true, checked_in: true, credits: 20 });
    });
    const already = await executeAccountCheckin({
      account: makeAccount({ id: "traecli", domesticPreset: "trae", codebuddyRegion: null }),
      config: { env: { TRAE_CN_STORAGE_PATH: storagePath } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      deps: { httpRequest: alreadyHttp, homedir: () => home },
    });
    expect(already.status).toBe("already_checked_in");
    expect(already.rewardAmount).toBe(20);
    expect(already.balanceAfter).toBe(320);

    const blockedHttp = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      if (req.url.endsWith("/ide_user_ent_usage")) return okJson({ data: { total_balance: 300 } });
      if (req.url.endsWith("/status")) return okJson({ code: 0, enable: true, checked_in: false });
      return okJson({ code: 9095, message: "device limit reached" });
    });
    const blocked = await executeAccountCheckin({
      account: makeAccount({ id: "traecli", domesticPreset: "trae", codebuddyRegion: null }),
      config: { env: { TRAE_CN_STORAGE_PATH: storagePath } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      deps: { httpRequest: blockedHttp, homedir: () => home },
    });
    expect(blocked.status).toBe("blocked");

    for (const verified of [true, false]) {
      let claims = 0;
      const result = await executeAccountCheckin({
        account: makeAccount({ id: "traecli", domesticPreset: "trae" }),
        config: { env: { TRAE_CN_STORAGE_PATH: storagePath } },
        dayKey: "2026-12-06",
        timezone: "Asia/Shanghai",
        deps: {
          httpRequest: async (req) => {
            if (req.url.endsWith("/status")) {
              return okJson({ code: 0, data: { checked_in: verified && claims > 0, credits: 50 } });
            }
            if (req.url.endsWith("/claim")) {
              claims++;
              return okJson({ code: 9074, message: "当前参与用户太多，请稍后再试" });
            }
            return okJson({});
          },
        },
      });
      expect(claims).toBe(1);
      expect(result.status).toBe(verified ? "already_checked_in" : "error");
      expect(result.rewardAmount).toBe(verified ? 50 : undefined);
    }
  });

  test("Relay checks the server identity and today's status before submitting a claim", async () => {
    const account = makeAccount({
      id: "relay-a",
      kind: "claude-relay",
      domesticPreset: null,
      codebuddyRegion: null,
      baseUrl: "https://relay.example.com/v1",
      hasRelayCheckinConfig: true,
    });
    const httpRequest = vi.fn(async (req: CheckinHttpRequest) =>
      okJson({
        success: true,
        data: { id: 99, quota: 500_000, checked_in: req.method === "GET" },
      }),
    );
    const input = {
      account,
      config: { env: { [RELAY_CHECKIN_TOKEN_ENV]: "first-token" } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      deps: { httpRequest },
    };
    const existing = await executeAccountCheckin(input);
    const dedupKey = "relay:https://relay.example.com:99";
    expect(existing).toMatchObject({ status: "already_checked_in", dedupKey, balanceAfter: 1 });
    httpRequest.mockImplementation(async () =>
      okJson({ success: true, data: { id: 99, checked_in: false } }),
    );
    for (const mode of ["inspect", "claim"] as const) {
      const shared = await executeAccountCheckin({
        ...input,
        mode,
        account: { ...account, id: "relay-b" },
        config: { env: { [RELAY_CHECKIN_TOKEN_ENV]: "second-token" } },
        completedByDedupKey: new Map([[dedupKey, existing]]),
      });
      expect(shared).toMatchObject({ status: "already_checked_in", dedupKey, balanceAfter: 1 });
    }
    expect(httpRequest.mock.calls.map(([req]) => req.method)).toEqual(["GET", "GET", "GET"]);
  });

  test("Relay supports inspect without POST, USD balance capture, cookie vs bearer, path fallback, and Cloudflare challenge blocking", async () => {
    let signedIn = false;
    const calls: CheckinHttpRequest[] = [];
    const httpRequest = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      calls.push(req);
      if (req.method === "GET" && req.url.endsWith("/api/user/self")) {
        return okJson({
          success: true,
          data: { quota: signedIn ? 1_250_000 : 1_000_000, checked_in: signedIn },
        });
      }
      if (req.url.endsWith("/api/user/checkin")) return okJson({}, 404);
      if (req.url.endsWith("/api/user/sign_in")) {
        signedIn = true;
        return okJson({ success: true, data: { streak_days: 2 } });
      }
      return okJson({}, 404);
    });

    const relayAccount = makeAccount({
      id: "claude-relay-1",
      kind: "claude-relay",
      domesticPreset: null,
      codebuddyRegion: null,
      baseUrl: "https://relay.example.com/v1",
      hasRelayCheckinConfig: true,
    });
    const relayConfig = {
      env: {
        [RELAY_CHECKIN_TOKEN_ENV]: "session=abc123; theme=dark",
        [RELAY_CHECKIN_USER_ENV]: "42",
      },
    };

    // 1) Inspect mode only queries /api/user/self, never sends POST.
    const inspected = await executeAccountCheckin({
      account: relayAccount,
      config: relayConfig,
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      mode: "inspect",
      deps: { httpRequest },
    });
    expect(inspected.status).toBe("pending");
    expect(inspected.balanceBefore).toBe(2);
    expect(inspected.balanceAfter).toBe(2);
    expect(inspected.balanceUnit).toBe("USD");
    expect(calls.every((c) => c.method === "GET")).toBe(true);

    // 2) Claim mode falls back from /api/user/checkin -> /api/user/sign_in and derives USD reward.
    calls.length = 0;
    const claimed = await executeAccountCheckin({
      account: relayAccount,
      config: relayConfig,
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      mode: "claim",
      deps: { httpRequest },
    });

    expect(claimed.status).toBe("claimed");
    expect(claimed.balanceBefore).toBe(2);
    expect(claimed.balanceAfter).toBe(2.5);
    expect(claimed.balanceUnit).toBe("USD");
    expect(claimed.rewardAmount).toBe(0.5);
    expect(claimed.rewardUnit).toBe("USD");
    expect(claimed.streakDays).toBe(2);
    const postCalls = calls.filter((c) => c.method === "POST");
    expect(postCalls[0]?.url).toBe("https://relay.example.com/api/user/checkin");
    expect(postCalls[1]?.url).toBe("https://relay.example.com/api/user/sign_in");
    expect(postCalls[1]?.headers?.Cookie).toBe("session=abc123; theme=dark");
    expect(postCalls[1]?.headers?.["New-Api-User"]).toBe("42");

    // 3) Challenge blocks check-in and preserves Bearer auth header.
    const challengeHttp = vi.fn(async (_req: CheckinHttpRequest): Promise<CheckinHttpResponse> => ({
      status: 403,
      body: null,
      rawText: "<html>Just a moment... cf-turnstile</html>",
      isChallenge: true,
    }));
    const blocked = await executeAccountCheckin({
      account: makeAccount({
        id: "claude-relay-2",
        kind: "claude-relay",
        domesticPreset: null,
        codebuddyRegion: null,
        baseUrl: "https://relay.example.com",
        hasRelayCheckinConfig: true,
      }),
      config: {
        env: {
          [RELAY_CHECKIN_TOKEN_ENV]: "sys-token-xyz",
          [RELAY_CHECKIN_PATH_ENV]: "/api/custom/checkin",
        },
      },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      deps: { httpRequest: challengeHttp },
    });
    expect(blocked.status).toBe("blocked");
    expect(challengeHttp.mock.calls[0]?.[0].headers?.Authorization).toBe("Bearer sys-token-xyz");

    // 4) SPA HTML 200 fallback on relay check-in paths must NOT falsely report claimed.
    const spaFallbackHttp = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      if (req.url.endsWith("/api/user/self")) {
        return okJson({ success: true, data: { id: 99, quota: 500_000 } });
      }
      return {
        status: 200,
        body: null,
        rawText: "<!doctype html><html><body>SPA Index</body></html>",
        isChallenge: false,
      };
    });
    const spaRes = await executeAccountCheckin({
      account: relayAccount,
      config: { env: { [RELAY_CHECKIN_TOKEN_ENV]: "sys-tok" } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      mode: "claim",
      deps: { httpRequest: spaFallbackHttp },
    });
    expect(spaRes.status).toBe("unsupported");
    expect(spaRes.dedupKey).toBe("relay:https://relay.example.com:99");
  });
});

test("MiniMax confirms today's status when the balance does not move and ignores other days", async () => {
  const home = await makeTempDir("checkin-minimax-");
  const dir = path.join(home, ".minimax");
  await mkdir(dir);
  await writeFile(path.join(dir, "auth.json"), JSON.stringify({ accessToken: "fixture" }));
  let claimed = false;
  let claims = 0;
  const httpRequest = async (req: CheckinHttpRequest) => {
    if (req.url.includes("/user/info"))
      return okJson({ data: { userInfo: { realUserID: "123" } } });
    if (req.url.includes("/signin/status"))
      return okJson({
        data: {
          days: [
            { is_today: true, status: claimed ? 3 : 2, points: 400 },
            { is_today: false, status: 2 },
          ],
        },
      });
    if (req.url.includes("/signin/claim")) {
      claims++;
      return okJson({ base_resp: { status_code: 0 }, data: {} });
    }
    return okJson({});
  };
  const run = () =>
    executeAccountCheckin({
      account: makeAccount({ id: "minimax-code", domesticPreset: "minimax-code" }),
      config: {},
      dayKey: "2026-12-19",
      timezone: "Asia/Shanghai",
      deps: { httpRequest, homedir: () => home, platform: "linux" },
    });
  const result = await run();
  expect(result.status).toBe("error");
  expect(result.rewardAmount).toBeUndefined();
  claimed = true;
  expect((await run()).status).toBe("already_checked_in");
  expect(claims).toBe(1);
});

test.each(["local", "remote"])(
  "MiniMax %s confirms a delayed reward after a lost response",
  async (runner) => {
    const home = await makeTempDir("minimax-late-");
    await mkdir(path.join(home, ".minimax"));
    await writeFile(
      path.join(home, ".minimax", "auth.json"),
      JSON.stringify({ accessToken: "fixture" }),
    );
    const account = makeAccount({ id: "minimax-code", domesticPreset: "minimax-code" });
    let submitted = 0;
    let settled = false;
    let waits = 0;
    const deps = {
      homedir: () => home,
      platform: "win32" as const,
      sleep: async () => {
        settled = ++waits === 2;
      },
      httpRequest: async ({ url }: { url: string }) => {
        if (url.includes("/user/info")) return okJson({ data: { userInfo: { realUserID: "42" } } });
        if (url.includes("/signin/claim")) {
          submitted++;
          throw Error("connection lost");
        }
        if (url.includes("/signin/status"))
          return okJson({
            data: {
              days: [{ is_today: true, status: settled ? 3 : 2, points: 400, bonus_points: 100 }],
            },
          });
        return okJson({});
      },
    };
    const dayKey = "2026-12-29";
    const result =
      runner === "local"
        ? await executeAccountCheckin({
            account,
            config: {},
            dayKey,
            timezone: "Asia/Shanghai",
            deps,
          })
        : (await runRemoteCheckin({ accounts: [{ ...account }], dayKey }, deps))[0];
    expect(result).toMatchObject({
      status: "already_checked_in",
      dedupKey: "minimax:cn:42",
      rewardAmount: 500,
    });
    expect(submitted).toBe(1);
  },
);

test.each(["local", "remote"])(
  "MiniMax %s requires today's confirmed status even after a balance increase or an already-claimed reply",
  async (runner) => {
    const home = await makeTempDir("minimax-confirm-");
    await mkdir(path.join(home, ".minimax"));
    await writeFile(
      path.join(home, ".minimax", "auth.json"),
      JSON.stringify({ accessToken: "fixture" }),
    );
    const account = makeAccount({ id: "minimax-code", domesticPreset: "minimax-code" });
    const dayKey = "2026-12-29";
    let submitted = 0;
    let result = 1;
    let reads = 0;
    const deps = {
      homedir: () => home,
      platform: "win32" as const,
      httpRequest: async ({ url }: { url: string }) => {
        if (url.includes("/user/info")) return okJson({ data: { userInfo: { realUserID: "42" } } });
        if (url.includes("get_user_extra_info"))
          return okJson({ workspaces: [{ workspace_type: 0, opcredit_balance: submitted * 400 }] });
        if (url.includes("/signin/claim")) {
          submitted++;
          return okJson({ data: { claim_result: result, points: 400 } });
        }
        if (url.includes("/signin/status")) {
          reads++;
          return okJson({
            data: {
              days: [
                { is_today: false, status: 3, points: 400 },
                { is_today: true, status: 2, points: 400 },
              ],
            },
          });
        }
        return okJson({}, 404);
      },
    };
    for (result of [1, 2]) {
      const record =
        runner === "local"
          ? await executeAccountCheckin({
              account,
              config: {},
              dayKey,
              timezone: "Asia/Shanghai",
              deps,
            })
          : (await runRemoteCheckin({ accounts: [{ ...account }], dayKey }, deps))[0];
      expect(record).toMatchObject({ status: "error", awaitingConfirmation: true });
      expect(record?.message).toContain("claim_result " + result);
      expect(record?.message).toContain("status 2");
      expect(record?.rewardAmount).toBeUndefined();
      expect(record?.verified).toBeUndefined();
      expect(reads).toBe(submitted * 2);
    }
    expect(submitted).toBe(2);
  },
);

test("MiniMax only submits a manual retry for an identified account with one claimable day", async () => {
  const home = await makeTempDir("minimax-status-");
  await mkdir(path.join(home, ".minimax"));
  await writeFile(
    path.join(home, ".minimax", "auth.json"),
    JSON.stringify({ accessToken: "fixture" }),
  );
  const dayKey = "2026-12-29";
  const key = "minimax:cn:42";
  const claimable = { is_today: true, status: 2 };
  const signed = { is_today: true, status: 3 };
  let submitted = 0;
  const cases = [
    { response: okJson({ data: { days: [signed] } }), expected: "already_checked_in" },
    { response: okJson({ data: { days: [signed, claimable] } }), expected: "error" },
    { response: okJson({ data: { days: [{ is_today: false, status: 2 }] } }), expected: "error" },
    { response: okJson({ data: { days: [claimable] } }, 503), expected: "error" },
    {
      response: okJson({ base_resp: { status_code: 1004 }, data: { days: [claimable] } }),
      expected: "auth_expired",
    },
    {
      response: { ...okJson({ data: { days: [claimable] } }), isChallenge: true },
      expected: "blocked",
    },
    { response: okJson({ data: { days: [claimable] } }), missingId: true, expected: "error" },
  ];
  for (const { response, missingId, expected } of cases) {
    const [result] = await runRemoteCheckin(
      {
        dayKey,
        providerId: "minimax-code",
        mode: "claim",
        accounts: [{ id: "minimax-code", kind: "other-custom" }],
        completedByDedupKey: {
          [key]: { status: "error", dayKey, awaitingConfirmation: true, miniMaxRetryAt: null },
        },
      },
      {
        homedir: () => home,
        platform: "win32",
        httpRequest: async ({ url }) => {
          if (url.includes("/user/info") && !missingId)
            return okJson({ data: { userInfo: { realUserID: "42" } } });
          if (url.includes("/signin/status")) return response;
          if (url.includes("/signin/claim")) submitted++;
          return okJson({});
        },
      },
    );
    expect(result?.status).toBe(expected);
    expect(submitted).toBe(0);
  }
});

test("MiniMax keeps provider error codes and safe details without leaking login data", async () => {
  const home = await makeTempDir("minimax-error-");
  await mkdir(path.join(home, ".minimax"));
  await writeFile(
    path.join(home, ".minimax", "auth.json"),
    JSON.stringify({ accessToken: "fixture" }),
  );
  const record = await executeAccountCheckin({
    account: makeAccount({ id: "minimax-code", domesticPreset: "minimax-code" }),
    config: {},
    dayKey: "2026-12-29",
    timezone: "Asia/Shanghai",
    deps: {
      platform: "win32",
      homedir: () => home,
      httpRequest: async ({ url }) => {
        if (url.includes("/user/info")) return okJson({ data: { userInfo: { realUserID: "42" } } });
        if (url.includes("/signin/status"))
          return okJson({ data: { days: [{ is_today: true, status: 2 }] } });
        if (url.includes("/signin/claim"))
          return okJson(
            {
              base_resp: {
                status_code: 4321,
                status_msg:
                  "Try later. Authorization: Bearer secret-value token=secret2 https://example.org/?key=secret3",
              },
              accessToken: "secret4",
            },
            503,
          );
        return okJson({});
      },
    },
  });
  expect(record.status).toBe("error");
  expect(record.message).toContain("HTTP 503");
  expect(record.message).toContain("4321");
  expect(record.message).toContain("Try later");
  expect(JSON.stringify(record)).not.toMatch(/secret|example\.org/);
});

test("TRAE reconciles a lost claim response once without resubmitting", async () => {
  const home = await makeTempDir("checkin-trae-");
  const storage = path.join(home, "storage.json");
  await writeFile(storage, JSON.stringify({ token: "fixture", userId: 42 }));
  let submissions = 0;
  const result = await executeAccountCheckin({
    account: makeAccount({ id: "trae-cn", domesticPreset: "trae" }),
    config: { env: { TRAE_CN_STORAGE_PATH: storage } },
    dayKey: "2026-12-19",
    timezone: "Asia/Shanghai",
    deps: {
      httpRequest: async (req) => {
        if (req.url.endsWith("/claim")) {
          submissions++;
          throw new Error("connection lost");
        }
        if (req.url.endsWith("/status"))
          return okJson({ checked_in: submissions === 1, credits: 50 });
        return okJson({ total_balance: 300 });
      },
    },
  });
  expect(result).toMatchObject({
    status: "already_checked_in",
    rewardAmount: 50,
    dedupKey: "trae-cn:42",
  });
  expect(submissions).toBe(1);
});

test("TRAE does not count a zero code alone as received or repeat an ambiguous submission", async () => {
  const home = await makeTempDir("checkin-trae-ack-");
  const storage = path.join(home, "storage.json");
  await writeFile(storage, JSON.stringify({ token: "fixture", userId: 42 }));
  let submissions = 0;
  let checked = false;
  const run = (previous?: AccountCheckinRecord) =>
    executeAccountCheckin({
      account: makeAccount({ id: "trae-cn", domesticPreset: "trae" }),
      config: { env: { TRAE_CN_STORAGE_PATH: storage } },
      dayKey: "2026-12-19",
      timezone: "Asia/Shanghai",
      mode: previous ? "inspect" : "claim",
      completedByDedupKey: previous ? new Map([["trae-cn:42", previous]]) : undefined,
      deps: {
        httpRequest: async (req) => {
          if (req.url.endsWith("/claim")) {
            submissions++;
            return okJson({ code: 0 });
          }
          if (req.url.endsWith("/status")) return okJson({ checked_in: checked, credits: 50 });
          return okJson({ total_balance: 300 });
        },
      },
    });
  const first = await run();
  expect(first).toMatchObject({ status: "error", awaitingConfirmation: true });
  expect((await run(first)).awaitingConfirmation).toBe(true);
  checked = true;
  expect(await run(first)).toMatchObject({ status: "already_checked_in", rewardAmount: 50 });
  expect(submissions).toBe(1);
});

test("TRAE can use a fresh desktop session for the same user only", async () => {
  const storage = path.join(await makeTempDir("trae-renewed-"), "storage.json");
  const run = async (userId: string) => {
    await writeFile(storage, JSON.stringify({
      "iCubeAuthInfo://icube.cloudide": { token: "old", userId: "42", expiredAt: 1600000000 },
      "iCubeAuthInfo://icube-dc": { token: "new", userId, expiredAt: 2000000000 },
    }));
    return executeAccountCheckin({
      account: makeAccount({ id: "desktop-trae-cn", domesticPreset: "custom-acp" }),
      config: { env: { TRAE_CN_STORAGE_PATH: storage } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      mode: "inspect",
      deps: {
        now: () => new Date("2026-12-06T03:00:00Z"),
        httpRequest: async () => okJson({ code: 0, checked_in: true, credits: 20 }),
      },
    });
  };
  expect((await run("43")).status).toBe("auth_expired");
  expect(await run("42")).toMatchObject({ status: "already_checked_in", dedupKey: "trae-cn:42" });
});

test("local and fleet TRAE desktop check-in use the IDE and never retry a lost claim over HTTP", async () => {
  const root = await makeTempDir("trae-ide-");
  const dir = path.join(root, "Paseo", "trae-cn", "checkin");
  await mkdir(dir, { recursive: true });
  const id = randomUUID();
  const token = randomUUID();
  await writeFile(path.join(dir, id + ".json"), JSON.stringify({ id, token }));
  const storage = path.join(root, "Trae CN", "User", "globalStorage");
  await mkdir(storage, { recursive: true });
  await writeFile(path.join(storage, "storage.json"), JSON.stringify({ token: "test", userId: "42" }));
  const modes: string[] = [];
  let drop = false;
  const server = createServer((socket) => {
    let input = "";
    socket.on("data", (chunk) => {
      input += chunk;
      if (!input.includes("\n")) return;
      const request = JSON.parse(input);
      expect(request.token).toBe(token);
      modes.push(request.mode);
      if (drop && request.mode === "claim") return socket.destroy();
      socket.end(JSON.stringify({
        status: request.mode === "inspect" ? "pending" : "claimed",
        credits: 50,
      }));
    });
  });
  server.listen("\\\\.\\pipe\\paseo-trae-" + id);
  await once(server, "listening");
  try {
    const account = makeAccount({ id: "desktop-trae-cn", domesticPreset: "custom-acp" });
    const httpRequest = vi.fn(async () => okJson({ checked_in: false }));
    const deps = {
      platform: "win32" as const,
      env: { APPDATA: root, LOCALAPPDATA: root },
      httpRequest,
      desktopExec: vi.fn(async () => ({ stdout: "" })),
    };
    const ctx = { account, config: {}, dayKey: "2026-12-27", timezone: "Asia/Shanghai", deps };
    expect(await executeAccountCheckin({ ...ctx, mode: "inspect" })).toMatchObject({ status: "pending" });
    const payload = {
      dayKey: ctx.dayKey, accounts: [{ ...account }], mode: "claim" as const,
      manualFleet: true, providers: { [account.id]: { enabled: true } },
    };
    expect((await runRemoteCheckin(payload, deps))[0]).toMatchObject({
      status: "claimed", rewardAmount: 50, rewardUnit: "credits", dedupKey: "trae-cn:42",
    });
    drop = true;
    const lost = await executeAccountCheckin({ ...ctx, mode: "claim" });
    expect(lost).toMatchObject({ status: "error", awaitingConfirmation: true });
    expect((await runRemoteCheckin({
      ...payload, completedByDedupKey: { "trae-cn:42": { ...lost } },
    }, deps))[0]).toMatchObject({ status: "error", awaitingConfirmation: true });
    expect(modes).toEqual(["inspect", "claim", "claim", "inspect"]);
    expect(httpRequest).not.toHaveBeenCalled();
    expect(deps.desktopExec).not.toHaveBeenCalled();
  } finally {
    server.close();
  }
});

async function makeDesktopInstallation(root: string, applicationName = "trae-cn") {
  const app = path.join(root, "resources", "app");
  await mkdir(path.join(app, "out"), { recursive: true });
  const exe = path.join(root, "Trae CN.exe");
  await writeFile(exe, "");
  await writeFile(path.join(app, "out", "cli.js"), "");
  await writeFile(path.join(app, "product.json"), JSON.stringify({ applicationName }));
  return exe;
}

test("two provider probes for a single install share one result, but a new click rechecks", async () => {
  const home = await makeTempDir("trae-setup-dedup-");
  const install = vi.fn(async () => ({ ok: true, version: "1.2.1" }));
  const results = await Promise.all([
    withDesktopSetup(home, "install-first", install),
    withDesktopSetup(home, "install-first", install),
  ]);
  expect(results).toEqual([{ ok: true, version: "1.2.1" }, { ok: true, version: "1.2.1" }]);
  expect(install).toHaveBeenCalledOnce();
  await withDesktopSetup(home, "install-second", install);
  await withDesktopSetup(home, "install-first", install);
  expect(install).toHaveBeenCalledTimes(2);
});

test("desktop install reports CLI failures without exposing arguments or login data", async () => {
  const home = await makeTempDir("trae-error-");
  const exe = await makeDesktopInstallation(path.join(home, "Trae CN"));
  const env = { SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: home };
  for (const [error, expected] of [
    [{ code: "EACCES" }, "权限不足"],
    [{ killed: true }, "超时"],
    [{ code: 1, stderr: "Extension not compatible" }, "升级"],
    [{ code: 2 }, "退出码 2"],
  ] as const) {
    const result = await installTraeDesktop(env, false, async (file, args) => {
      if (file.endsWith("powershell.exe")) return { stdout: exe };
      if (args[1] === "--list-extensions") return { stdout: "" };
      throw Object.assign(new Error("private-command"), { stdout: "token=secret", ...error });
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("安装签到扩展");
    expect(result.message).toContain(expected);
    expect(result.message).not.toMatch(/private-command|secret/);
  }
});

test.each(["interactive", "background"])("%s desktop starts at the default location, waits for the IDE and claims once", async (session) => {
  const home = await makeTempDir("trae-slow-host-");
  const background = session === "background";
  const local = background ? path.join(home, "AppData", "Local") : home;
  await makeDesktopInstallation(path.join(local, "Programs", "Trae CN"));
  const id = randomUUID();
  const token = randomUUID();
  const dir = path.join(local, "Paseo", "trae-cn", "checkin");
  await mkdir(dir, { recursive: true });
  const account = makeAccount({ id: "desktop-trae-cn", domesticPreset: "custom-acp" });
  const providers = { [account.id]: { enabled: true } };
  await writeFile(path.join(home, "config.json"), JSON.stringify({ agents: { providers } }));
  const payload = { mode: "claim" as const, manualFleet: true, desktopRequestId: "claim-first", dayKey: "2026-12-27", accounts: [{ ...account }] };
  const actions: string[] = [];
  const requests: string[] = [];
  const server = createServer((socket) => {
    socket.once("data", (chunk) => {
      const req = JSON.parse(chunk.toString());
      expect(req.token).toBe(token);
      requests.push(req.mode);
      let status = req.mode === "inspect" ? "pending" : "claimed";
      if (requests.length <= 6) status = "error";
      socket.end(JSON.stringify({ status, credits: 50 }));
    });
  });
  let ticks = 0;
  let version = "1.1.0";
  const httpRequest = vi.fn(async () => okJson({ checked_in: false }));
  const deps: RemoteCheckinDeps = {
    env: { USERPROFILE: home, LOCALAPPDATA: background ? undefined : local, APPDATA: home, SystemRoot: "C:\\Windows" },
    platform: "win32",
    httpRequest,
    desktopExec: async (exe, args, opts) => {
      if (opts.env?.PASEO_TRAE_SESSION === "2") {
        actions.push("desktop");
        return { stdout: "launched" };
      }
      if (exe.endsWith("powershell.exe")) return { stdout: background ? "desktop-session:2" : "" };
      if (args[1] === "--list-extensions") return { stdout: "paseo-local.trae-cn-desktop@" + version };
      actions.push(args[1]!);
      if (args[1] === "--install-extension") version = "1.2.1";
      return { stdout: "" };
    },
    sleep: async () => {
      if (++ticks !== 75) return;
      server.listen("\\\\.\\pipe\\paseo-trae-" + id);
      await once(server, "listening");
      await writeFile(path.join(dir, id + ".json"), JSON.stringify({ id, token }));
    },
  };
  try {
    const [first, replay] = await Promise.all([
      runRemoteCheckinOnHost(home, payload, deps),
      runRemoteCheckinOnHost(home, payload, deps),
    ]);
    const [record] = first;
    expect(replay).toEqual(first);
    expect(record).toMatchObject({ status: "claimed", rewardAmount: 50 });
    expect(actions).toEqual(["--install-extension", background ? "desktop" : "--new-window"]);
    expect(requests).toEqual([...Array(7).fill("inspect"), "claim"]);
    // A new click can check a different IDE login, even before storage.json is flushed.
    await runRemoteCheckinOnHost(home, { ...payload, desktopRequestId: "claim-next" }, deps);
    expect(requests).toHaveLength(9);
    expect(httpRequest).not.toHaveBeenCalled();
  } finally {
    server.close();
  }
});

test("TRAE keeps a confirmed receipt when the window closes, only for the same login and day", async () => {
  const home = await makeTempDir("trae-confirmed-");
  const storage = path.join(home, "Trae CN", "User", "globalStorage");
  await mkdir(storage, { recursive: true });
  const login = (userId: string) =>
    writeFile(path.join(storage, "storage.json"), JSON.stringify({ userId, token: "test" }));
  await login("42");
  const account = makeAccount({ id: "desktop-trae-cn", domesticPreset: "custom-acp" });
  const dayKey = "2027-01-02";
  const prior = {
    providerId: account.id,
    providerKind: "trae-cn",
    dayKey,
    checkedAt: "2027-01-02T03:55:49Z",
    status: "already_checked_in",
    dedupKey: "trae-cn:42",
    rewardAmount: 50,
  } as const;
  const deps = {
    platform: "win32" as const,
    env: { APPDATA: home, LOCALAPPDATA: home, SystemRoot: "C:\\Windows" },
    httpRequest: vi.fn(),
    desktopExec: vi.fn(async () => ({ stdout: "" })),
  };
  const payload = {
    dayKey,
    mode: "claim" as const,
    manualFleet: true,
    accounts: [account],
    providers: { [account.id]: { enabled: true } },
    desktopProbe: { prepared: true },
    completedByDedupKey: { [prior.dedupKey]: prior },
  };
  expect((await runRemoteCheckin(payload, deps))[0]).toMatchObject({
    status: "already_checked_in",
    rewardAmount: 50,
  });
  const local = await executeAccountCheckin({
    account,
    config: {},
    mode: "claim",
    dayKey,
    timezone: "Asia/Shanghai",
    deps,
    completedByDedupKey: new Map([[prior.dedupKey, prior]]),
  });
  expect(local.status).toBe("already_checked_in");
  expect((await runRemoteCheckin({ ...payload, dayKey: "2027-01-03" }, deps))[0]?.status).toBe(
    "error",
  );
  await login("43");
  expect((await runRemoteCheckin(payload, deps))[0]).toMatchObject({
    status: "error",
    dedupKey: "trae-cn:43",
  });
  expect(deps.httpRequest).not.toHaveBeenCalled();
  expect(deps.desktopExec).not.toHaveBeenCalled();
});

test("manual desktop failures are actionable and never fall back to a second HTTP claim", async () => {
  const home = await makeTempDir("trae-offline-");
  const account = makeAccount({ id: "desktop-trae-cn", domesticPreset: "custom-acp" });
  const providers = { [account.id]: { enabled: true } };
  const payload = { manualFleet: true, mode: "claim" as const, accounts: [{ ...account }], providers };
  const storage = path.join(home, "Trae CN", "User", "globalStorage");
  await mkdir(storage, { recursive: true });
  await writeFile(path.join(storage, "storage.json"), JSON.stringify({ userId: "42", token: "test" }));
  const desktopExec = vi.fn(async () => ({ stdout: "" }));
  const httpRequest = vi.fn(async () => okJson({ checked_in: true }));
  const deps = {
    env: { LOCALAPPDATA: home, APPDATA: home, SystemRoot: "C:\\Windows" },
    platform: "win32" as const, httpRequest, desktopExec,
  };
  const [record] = await runRemoteCheckin(payload, deps);
  expect(record).toMatchObject({ status: "error", message: expect.stringContaining("Windows") });
  expect(httpRequest).not.toHaveBeenCalled();
  expect(desktopExec).toHaveBeenCalledOnce();
  desktopExec.mockClear();
  for (const extra of [{ mode: "inspect" as const }, { providerId: account.id }, { manualFleet: false },
    { scheduledBy: "source" }, { providers: { [account.id]: { enabled: false } } }]) {
    await runRemoteCheckin({ ...payload, ...extra }, deps);
  }
  expect(desktopExec).not.toHaveBeenCalled();
});

test("desktop setup uses only the CN installation and keeps the signed-in profile and windows", async () => {
  const home = await makeTempDir("trae-custom-");
  const other = await makeDesktopInstallation(path.join(home, "Other"), "trae");
  const cn = await makeDesktopInstallation(path.join(home, "应用", "Trae CN"));
  const env = {
    SystemRoot: "C:\\Windows",
    APPDATA: home,
    VSCODE_DEV: "1",
    VSCODE_IPC_HOOK_CLI: "unrelated-editor",
  };
  const actions: { exe: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  const setup = await installTraeDesktop(env, true, async (exe, args, options) => {
    if (exe.endsWith("powershell.exe")) return { stdout: [other, '"' + cn + '"'].join("\r\n") };
    actions.push({ exe, args, env: options.env });
    return { stdout: "paseo-local.trae-cn-desktop@2.0.0" };
  });
  expect(setup.ok).toBe(true);
  const cli = path.join(path.dirname(cn), "resources", "app", "out", "cli.js");
  const profile = { SystemRoot: env.SystemRoot, APPDATA: home, ELECTRON_RUN_AS_NODE: "1" };
  expect(actions).toEqual([
    { exe: cn, args: [cli, "--list-extensions", "--show-versions"], env: profile },
    { exe: cn, args: [cli, "--new-window"], env: profile },
  ]);
  expect(env.VSCODE_DEV).toBe("1");
});

test("install-only setup finds a system installation without opening a window", async () => {
  const home = await makeTempDir("trae-system-");
  const cn = await makeDesktopInstallation(path.join(home, "Trae CN"));
  const actions: string[] = [];
  const setup = await installTraeDesktop({ SystemRoot: "C:\\Windows", ProgramFiles: home }, false,
    async (exe, args) => {
      if (exe === cn) actions.push(args[1]!);
      return { stdout: exe === cn ? "paseo-local.trae-cn-desktop@1.2.1" : "" };
    },
  );
  expect(setup.ok).toBe(true);
  expect(actions).toEqual(["--list-extensions"]);
});

test.runIf(process.platform === "win32")("Windows session selection checks the owner and prefers the user's running IDE", async () => {
  const home = await makeTempDir("trae-win-owners-");
  const cn = await makeDesktopInstallation(path.join(home, "用户's Apps", "Trae CN"));
  let discovery = "";
  await installTraeDesktop(process.env, false, async (_, args) => {
    discovery = args.at(-1)!;
    return { stdout: "no-desktop" };
  });
  const script = discovery
    .replace("[System.Diagnostics.Process]::GetCurrentProcess().SessionId", "0")
    .replace("Get-CimInstance Win32_Process", "Get-FixtureWindows")
    .replace("Invoke-CimMethod", "Read-FixtureOwner");
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
    "function Get-FixtureWindows { $windowsForTest }",
    "function Read-FixtureOwner { param($InputObject) @{ Sid = $InputObject.Owner } }",
    "$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "$find = {", script, "}",
    "$windowsForTest = @(@{Name='Trae CN.exe'; SessionId=0; Owner=$me; ExecutablePath='invisible'})",
    "& $find",
    "$windowsForTest += @{Name='Trae CN.exe'; SessionId=3; Owner='other'; ExecutablePath='other'}",
    "& $find",
    "$windowsForTest += @{Name='explorer.exe'; SessionId=6; Owner=$me}",
    "$windowsForTest += @{Name='Trae CN.exe'; SessionId=7; Owner=$me; ExecutablePath=$env:TEST_TRAE_CN}",
    "& $find",
    "$windowsForTest += @{Name='Trae CN.exe'; SessionId=6; Owner=$me; ExecutablePath='duplicate'}",
    "& $find",
  ].join("\n")], { windowsHide: true, encoding: "utf8", timeout: 15000, env: { ...process.env, TEST_TRAE_CN: cn } });
  expect(output.trim().split(/\r?\n/)).toEqual(["no-desktop", "different-user", "desktop-session:7", cn, "ambiguous-desktop"]);
}, 20000);

test("background install upgrades and verifies the desktop user's extension without a window", async () => {
  const home = await makeTempDir("trae-session-install-");
  const cn = await makeDesktopInstallation(path.join(home, "Custom", "Trae CN"));
  const env = { SystemRoot: "C:\\Windows", LOCALAPPDATA: home };
  const actions: string[] = [];
  let version = "1.1.0";
  const setup = await installTraeDesktop(env, false, async (exe, args) => {
    if (exe.endsWith("powershell.exe")) {
      expect(args.at(-1)).toContain("GetOwnerSid");
      return { stdout: "desktop-session:7\r\n" + cn };
    }
    expect(exe).toBe(cn);
    actions.push(args[1]!);
    if (args[1] === "--install-extension") version = "1.2.1";
    return { stdout: "paseo-local.trae-cn-desktop@" + version };
  });
  expect(setup).toEqual({ ok: true, version: "1.2.1" });
  expect(actions).toEqual(["--list-extensions", "--install-extension", "--list-extensions"]);
});

test("background fleet startup sends only --new-window to the matching Windows desktop", async () => {
  const home = await makeTempDir("trae-session-start-");
  const cn = await makeDesktopInstallation(path.join(home, "用户's 程序", "Trae CN"));
  const env = { SystemRoot: "C:\\Windows", LOCALAPPDATA: home };
  const actions: string[] = [];
  const config = { providers: { "desktop-trae-cn": { enabled: true } } };
  const run: NonNullable<RemoteCheckinDeps["desktopExec"]> = async (exe, args, options) => {
    if (exe === cn) {
      actions.push(args[1]!);
      return { stdout: "paseo-local.trae-cn-desktop@1.2.1" };
    }
    expect(exe).toMatch(/powershell\.exe$/);
    if (!options.env?.PASEO_TRAE_EXE) return { stdout: "desktop-session:9\r\n" + cn };
    const script = args.at(-1)!;
    expect(options.windowsHide).toBe(true);
    expect(options.env.PASEO_TRAE_EXE).toBe(cn);
    expect(options.env.PASEO_TRAE_SESSION).toBe("9");
    expect(script).toContain("RunEx(");
    expect(script).toContain("DeleteTask(");
    expect(script).toContain("RunLevel = 0");
    expect(script).not.toContain(cn);
    expect(script).not.toMatch(/\.Triggers|RunLevel\s*=\s*1|Stop-Process|--reuse-window/);
    actions.push("desktop");
    return { stdout: "launched\r\n" };
  };
  expect(await prepareTraeProbe(config, "start", env, run)).toEqual({ waitingForTrae: true });
  expect(await prepareTraeProbe(config, "wait", env, run)).toEqual({ waitingForTrae: true });
  expect(actions).toEqual(["--list-extensions", "desktop"]);
});

test.each([
  ["no-desktop", "登录"],
  ["different-user", "同一个 Windows"],
  ["ambiguous-desktop", "多个"],
  ["desktop-session:0", "会话"],
])("desktop detection fails closed for %s even when a default installation exists", async (reason, text) => {
  const home = await makeTempDir("trae-no-session-");
  await makeDesktopInstallation(path.join(home, "Programs", "Trae CN"));
  const run = vi.fn(async () => ({ stdout: reason + "\r\n" }));
  const setup = await installTraeDesktop({ SystemRoot: "C:\\Windows", LOCALAPPDATA: home }, true, run);
  expect(setup).toMatchObject({ ok: false, message: expect.stringContaining(text) });
  expect(run).toHaveBeenCalledOnce();
});

test("a failed desktop launch never falls back to an invisible window or discloses the host path", async () => {
  const home = await makeTempDir("trae-session-blocked-");
  const cn = await makeDesktopInstallation(path.join(home, "Trae CN"));
  const cli: string[] = [];
  const result = await installTraeDesktop({ SystemRoot: "C:\\Windows", LOCALAPPDATA: home }, true, async (exe, args, opts) => {
    if (exe === cn) {
      cli.push(args[1]!);
      return { stdout: "paseo-local.trae-cn-desktop@1.2.1" };
    }
    if (opts.env?.PASEO_TRAE_EXE) return { stdout: "denied " + home };
    return { stdout: "desktop-session:3\n" + cn };
  });
  expect(result).toMatchObject({ ok: false, message: expect.stringContaining("新窗口") });
  expect(result.message).not.toContain(home);
  expect(cli).toEqual(["--list-extensions"]);
});

test("no-workspace startup opens one new window and subsequent probes never relaunch or submit", async () => {
  const home = await makeTempDir("trae-probe-");
  const cn = await makeDesktopInstallation(path.join(home, "Trae CN"));
  const env = { SystemRoot: "C:\\Windows", LOCALAPPDATA: home };
  const config = { agents: { providers: { "desktop-trae-cn": { enabled: true } } } };
  const actions: string[] = [];
  const exec = async (exe: string, args: string[]) => {
    if (exe.endsWith("powershell.exe")) return { stdout: cn };
    actions.push(args[1]!);
    return { stdout: "paseo-local.trae-cn-desktop@1.2.1" };
  };
  expect(await prepareTraeProbe({}, "start", env, exec)).toEqual({});
  expect(await prepareTraeProbe(config, "start", env, exec)).toEqual({ waitingForTrae: true });
  expect(await prepareTraeProbe(config, "wait", env, exec)).toEqual({ waitingForTrae: true });
  expect((await prepareTraeProbe(config, "finish", env, exec)).error).toContain("TRAE CN");
  expect(actions).toEqual(["--list-extensions", "--new-window"]);
});

test("a dismissed window ends the wait without launching or claiming again", async () => {
  const home = await makeTempDir("trae-dismissed-");
  const env = { SystemRoot: "C:\\Windows", LOCALAPPDATA: home };
  const config = { providers: { "desktop-trae-cn": { enabled: true } } };
  const run = vi.fn(async (exe: string, args: string[]) => {
    expect(exe.endsWith("tasklist.exe")).toBe(true);
    expect(args).toContain("IMAGENAME eq Trae CN.exe");
    return { stdout: "No matching tasks." };
  });
  const closed = await prepareTraeProbe(config, "wait", env, run, Date.now() - 15000);
  expect(closed.error).toContain("保留窗口");
  expect(run).toHaveBeenCalledOnce();
});

test("a waiting probe connects locally without reopening the IDE and never claims on its own", async () => {
  const home = await makeTempDir("trae-warmup-");
  const dir = path.join(home, "Paseo", "trae-cn", "checkin");
  const id = randomUUID();
  const token = randomUUID();
  const commands: string[] = [];
  const server = createServer(socket => socket.once("data", data => {
    const request = JSON.parse(data.toString());
    commands.push(request.mode);
    socket.end(JSON.stringify({ status: "pending", credits: 50 }));
  }));
  const config = { providers: { "desktop-trae-cn": { enabled: true } } };
  const exec = vi.fn(async () => ({ stdout: "" }));
  await mkdir(dir, { recursive: true });
  server.listen("\\\\.\\pipe\\paseo-trae-" + id);
  await once(server, "listening");
  try {
    const probe = prepareTraeProbe(config, "wait", { LOCALAPPDATA: home }, exec, Date.now());
    await new Promise(resolve => setTimeout(resolve, 60));
    await writeFile(path.join(dir, id + ".json"), JSON.stringify({ id, token }));
    expect(await probe).toEqual({});
    expect(commands).toEqual(["inspect"]);
    expect(exec).not.toHaveBeenCalled();
  } finally {
    server.close();
  }
});

// Execute only the panel readiness loop against synthetic UI Automation elements.
function testMiniMaxPanel(script: string) {
  const start = script.indexOf("function Wait-CodeButton");
  const end = script.indexOf("$opened = $false", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const wait = script.slice(start, end);
  expect(wait).not.toContain(".Invoke()");
  const output = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      [
        "$ErrorActionPreference = 'Stop'",
        "Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes",
        "$day = 4",
        "$points = 1000",
        "function Start-Sleep {}",
        "function Test-CodeIdle { $script:idle }",
        "function Get-CodeCard {",
        "  $script:reads++",
        "  if ($script:reads -eq 1) { return }",
        "  if ($script:already) { return @{ Current = @{ Name = '今日已签到' } } }",
        "  $label = if ($script:reads -eq 2) { '第 3 天，今日可签到' } else { $script:label }",
        "  @{ Current = @{ ClassName = 'signin-day'; Name = $label } }",
        "  $text = if ($script:reads -eq 4) { '签到得 400' } else { $script:button }",
        "  @{ Current = @{ ClassName = 'signin-claim-button'; Name = $text;",
        "    ControlType = [Windows.Automation.ControlType]::Button; IsEnabled = $script:reads -ne 3 } }",
        "}",
        wait,
        "$idle = $true",
        "foreach ($pair in @(@('第 4 天，今日可签到，1,000 积分','签到得 1,000'),@('Day 4, available today, 1000 Credits','Check in for 1000 Credits'))) {",
        "  $label,$button = $pair",
        "  $reads = 0",
        "  (Wait-CodeButton).Current.ClassName",
        "  $reads",
        "}",
        "$already = $true",
        "Wait-CodeButton",
        "$idle = $false",
        "Wait-CodeButton",
      ].join("\n"),
    ],
    { windowsHide: true, encoding: "utf8", timeout: 5000 },
  );
  expect(output.trim().split(/\r?\n/)).toEqual([
    "signin-claim-button",
    "5",
    "signin-claim-button",
    "5",
    "10",
    "12",
  ]);
}

test.each(["local", "remote"])(
  "MiniMax %s verifies a manual Windows desktop claim without a second submission",
  async (runner) => {
    const home = await makeTempDir("minimax-desktop-");
    await mkdir(path.join(home, ".minimax"));
    await writeFile(
      path.join(home, ".minimax", "auth.json"),
      JSON.stringify({ accessToken: "private-oauth-token" }),
    );
    const account = makeAccount({ id: "minimax-code", domesticPreset: "minimax-code" });
    const dayKey = "2026-12-30";
    const uid = "123456789012345678";
    const events: string[] = [];
    let exit = 9;
    let status = 2;
    let day = 4;
    let challenge = false;
    let attempted = false;
    let script = "";
    const deps = {
      now: () => new Date("2026-12-30T01:06:00Z"),
      homedir: () => home,
      env: { SystemRoot: "C:\\Windows" },
      platform: "win32" as const,
      desktopExec: async (_exe: string, args: string[]) => {
        events.push("desktop");
        script = args.at(-1)!;
        attempted = true;
        if (exit === -1) throw new Error("timeout with private-oauth-token");
        return { stdout: exit + "\r\n" };
      },
      httpRequest: async ({ url }: { url: string }) => {
        if (url.includes("/user/info")) return okJson({ data: { userInfo: { realUserID: uid } } });
        if (url.includes("get_user_extra_info")) return okJson({});
        if (url.includes("/signin/status")) {
          events.push("status");
          const today = {
            is_today: true,
            day_no: attempted ? day : 4,
            status: attempted ? status : 2,
            points: 1000,
          };
          return { ...okJson({ data: { days: [today] } }), isChallenge: challenge };
        }
        if (url.includes("/signin/claim")) {
          events.push("post");
          attempted = true;
          return okJson({ data: { claim_result: 1, points: 1000 } });
        }
        return okJson({}, 404);
      },
    };
    const prior = {
      dayKey,
      providerKind: "minimax",
      providerId: account.id,
      status: "error",
      checkedAt: "2026-12-30T01:00:00Z",
      awaitingConfirmation: true,
      miniMaxRetryAt: "2026-12-30T01:05:00Z",
    } as const;
    const key = "minimax:cn:" + uid;
    const run = async (mode: "claim" | "inspect" = "claim", scheduled = false, retry = false) => {
      events.length = 0;
      attempted = false;
      if (runner === "local") {
        return executeAccountCheckin({
          account,
          config: {},
          dayKey,
          mode,
          timezone: "Asia/Shanghai",
          deps,
          manualClaim: mode === "claim" && !scheduled,
          scheduled,
          completedByDedupKey: retry ? new Map([[key, prior]]) : undefined,
        });
      }
      return (
        await runRemoteCheckin(
          {
            accounts: [account],
            dayKey,
            mode,
            scheduledBy: scheduled ? "source" : undefined,
            completedByDedupKey: retry ? { [key]: prior } : undefined,
          },
          deps,
        )
      )[0]!;
    };

    expect((await run("inspect")).status).toBe("pending");
    expect(events).toEqual(["status"]);
    challenge = true;
    expect((await run()).status).toBe("blocked");
    expect(events).toEqual(["status"]);
    challenge = false;
    expect(await run()).toMatchObject({ status: "error", awaitingConfirmation: true });
    expect(events).toEqual(["status", "desktop", "status"]);
    expect(script).not.toContain(uid);
    expect(script).not.toContain("private-oauth-token");
    expect(script).toContain("$day = 4");
    expect(script).toContain("$points = 1000");
    expect(script).toContain("Open-CodeTray");
    expect(script).toContain("GetWindowThreadProcessId");
    expect(script).not.toMatch(/__[A-Z_]+__/);
    expect(script.length).toBeLessThan(30_000);
    expect(script).toContain("$manual = $true");
    if (runner === "local" && process.platform === "win32") testMiniMaxPanel(script);

    status = 3;
    day = 5;
    expect(await run()).toMatchObject({ status: "error", awaitingConfirmation: true });
    expect(events).toEqual(["status", "desktop", "status"]);
    day = 4;
    expect(await run()).toMatchObject({
      status: "claimed",
      miniMaxStatusConfirmed: true,
      verified: true,
      rewardAmount: 1000,
      streakDays: 4,
    });
    expect(events).toEqual(["status", "desktop", "status"]);
    exit = 10;
    expect(await run()).toMatchObject({
      status: "already_checked_in",
      miniMaxStatusConfirmed: true,
    });
    expect(events).toEqual(["status", "desktop", "status"]);

    exit = -1;
    status = 2;
    const uncertain = await run();
    expect(uncertain).toMatchObject({ status: "error", awaitingConfirmation: true });
    expect(uncertain.message).not.toContain("private-oauth-token");
    expect(events).toEqual(["status", "desktop", "status"]);
    exit = 14;
    const mismatch = await run();
    expect(mismatch.status).toBe("error");
    expect(mismatch.message).toContain("账号");
    expect(events).toEqual(["status", "desktop", "post", "status"]);

    exit = 11;
    status = 3;
    expect((await run()).status).toBe("claimed");
    expect(events).toEqual(["status", "desktop", "post", "status"]);
    expect((await run("claim", true)).status).toBe("claimed");
    expect(events).toEqual(["status", "post", "status"]);
    exit = 9;
    expect((await run("claim", true, true)).status).toBe("claimed");
    expect(events).toEqual(["status", "desktop", "status"]);
    expect(script).toContain("$manual = $false");
    expect((await run("inspect", true, true)).status).toBe("error");
    expect(events).toEqual(["status"]);

    const exhausted: AccountCheckinRecord = {
      ...prior,
      miniMaxRetryAt: null,
      miniMaxManualRetryAt: "2026-12-30T01:05:00.000Z",
      message:
        "MiniMax Code 桌面未显示当天的签到按钮。 · MiniMax claim HTTP 200 · claim_result 1 · Today's status 2",
    };
    const recover = async (entry: AccountCheckinRecord, mode: "claim" | "inspect" = "claim") => {
      events.length = 0;
      attempted = false;
      if (runner === "local") {
        return executeAccountCheckin({
          account,
          config: {},
          dayKey,
          mode,
          timezone: "Asia/Shanghai",
          deps,
          scheduled: true,
          completedByDedupKey: new Map([[key, entry]]),
        });
      }
      return (
        await runRemoteCheckin(
          {
            accounts: [account],
            dayKey,
            mode,
            scheduledBy: "source",
            completedByDedupKey: { [key]: entry },
          },
          deps,
        )
      )[0]!;
    };
    expect(await recover(exhausted, "inspect")).toMatchObject({ status: "error" });
    expect(events).toEqual(["status"]);
    await recover({ ...exhausted, miniMaxManualRetryAt: "2026-12-30T01:08:00.000Z" });
    expect(events).toEqual(["status"]);
    await recover({ ...exhausted, message: "MiniMax claim · No response" });
    expect(events).toEqual(["status"]);
    exit = 12;
    const locked = await recover(exhausted);
    expect(locked).toMatchObject({ status: "error", miniMaxDesktopPending: true });
    expect(events).toEqual(["status", "desktop"]);
    exit = 9;
    expect(await recover(locked)).toMatchObject({
      status: "claimed",
      miniMaxStatusConfirmed: true,
      verified: true,
    });
    expect(events).toEqual(["status", "desktop", "status"]);
    status = 2;
    const outstanding = await recover(locked);
    expect(events).toEqual(["status", "desktop", "status"]);
    expect(outstanding.miniMaxDesktopPending).toBeUndefined();
    await recover({ ...outstanding, miniMaxManualRetryAt: exhausted.miniMaxManualRetryAt });
    expect(events).toEqual(["status"]);
    exit = 11;
    const uncredited = await run("claim");
    expect(uncredited.miniMaxDesktopPending).toBe(true);
    expect(events).toEqual(["status", "desktop", "post", "status"]);
  },
);

test.each(["local", "remote"])(
  "MiniMax %s rejects even a matching claim panel when GET still shows available",
  async (runner) => {
    const home = await makeTempDir("minimax-panel-");
    await mkdir(path.join(home, ".minimax"));
    await writeFile(
      path.join(home, ".minimax", "auth.json"),
      JSON.stringify({ accessToken: "fixture" }),
    );
    const account = makeAccount({ id: "minimax-code", domesticPreset: "minimax-code" });
    const dayKey = "2026-12-30";
    const today = { is_today: true, day_no: 4, status: 3, points: 1000, bonus_points: 0 };
    let days: object[] = [today];
    let claimId = "private-receipt";
    let claimResult = 1;
    let claims = 0;
    const deps = {
      homedir: () => home,
      platform: "win32" as const,
      httpRequest: async ({ url }: { url: string }) => {
        if (url.includes("/user/info")) return okJson({ data: { userInfo: { realUserID: "42" } } });
        if (url.includes("get_user_extra_info"))
          return okJson({ workspaces: [{ workspace_type: 0, opcredit_balance: 0 }] });
        if (url.includes("/signin/status"))
          return okJson({ data: { scene: 2, days: [{ ...today, status: 2 }] } });
        if (url.includes("/signin/claim")) {
          claims++;
          return okJson({
            data: {
              claim_id: claimId,
              claim_result: claimResult,
              day_no: 4,
              points: 1000,
              expire_at_ms: 1801155435113,
              panel: { scene: 2, days },
            },
          });
        }
        return okJson({}, 404);
      },
    };
    const run = async () =>
      runner === "local"
        ? executeAccountCheckin({ account, config: {}, dayKey, timezone: "Asia/Shanghai", deps })
        : (await runRemoteCheckin({ accounts: [account], dayKey }, deps))[0];
    const result = await run();
    expect(result).toMatchObject({ status: "error", awaitingConfirmation: true });
    expect(result.verified).toBeUndefined();
    expect(result.rewardAmount).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("private-receipt");
    expect(claims).toBe(1);
    claimResult = 2;
    expect(await run()).toMatchObject({ status: "error", awaitingConfirmation: true });
    claimResult = 1;
    claimId = "";
    expect(await run()).toMatchObject({ status: "error", awaitingConfirmation: true });
    claimId = "private-receipt";
    for (days of [
      [{ ...today, day_no: 3 }],
      [{ ...today, is_today: false }],
      [today, today],
      [{ ...today, status: 2 }],
    ]) {
      expect(await run()).toMatchObject({ status: "error", awaitingConfirmation: true });
    }
  },
);

test.each(["local", "remote"])(
  "WorkBuddy %s uses the active Windows profile and only a matching personal login",
  async (runner) => {
    const home = await makeTempDir("wb-profile-");
    const profile = path.join(home, ".workbuddy", "auth");
    const auth = path.join(
      home,
      "AppData",
      "Local",
      "CodeBuddyExtension",
      "Data",
      "Public",
      "auth",
    );
    await mkdir(profile, { recursive: true });
    await mkdir(auth, { recursive: true });
    const login = (uid: string, token: unknown, type = "") =>
      JSON.stringify({
        account: { uid, type },
        auth: { domain: "www.workbuddy.cn", accessToken: token },
      });
    const desktop = path.join(profile, "workbuddy-desktop.info");
    const cli = path.join(auth, "Tencent-Cloud.coding-copilot.info");
    const account = makeAccount({ id: "desktop-workbuddy" });
    const dayKey = "2026-12-30";
    const claims: string[] = [];
    const deps = {
      homedir: () => home,
      platform: "win32" as const,
      env: {},
      httpRequest: async ({ url, headers }: Pick<CheckinHttpRequest, "url" | "headers">) => {
        if (url.includes("daily-checkin")) {
          claims.push(headers?.Authorization ?? "");
          return okJson({ code: 0, data: { credit: 100 } });
        }
        return okJson({ code: 0, data: { active: true, today_checked_in: false } });
      },
    };
    const run = async (env: Record<string, string> = {}) =>
      runner === "local"
        ? executeAccountCheckin({
            account,
            config: { env },
            dayKey,
            timezone: "Asia/Shanghai",
            deps,
          })
        : (
            await runRemoteCheckin(
              { accounts: [account], providers: { [account.id]: { env } }, dayKey },
              deps,
            )
          )[0];
    await writeFile(desktop, login("current", "desktop"));
    await writeFile(cli, login("other", "wrong", "personal"));
    expect(await run()).toMatchObject({ status: "claimed", dedupKey: "codebuddy:current" });
    expect(claims).toEqual(["Bearer desktop"]);
    await writeFile(desktop, login("current", { $wbEncrypted: true }));
    await writeFile(cli, login("current", "enterprise", "enterprise"));
    expect(await run()).toMatchObject({ status: "auth_expired" });
    await writeFile(cli, login("current", "matching", "personal"));
    expect(await run()).toMatchObject({ status: "claimed", dedupKey: "codebuddy:current" });
    await writeFile(
      desktop,
      JSON.stringify({
        account: { uid: "current", type: "" },
        auth: { domain: "www.workbuddy.cn", accessToken: "expired", expiresAt: 1700000000 },
      }),
    );
    expect(await run()).toMatchObject({ status: "claimed", dedupKey: "codebuddy:current" });
    const isolated = path.join(home, "isolated");
    await mkdir(path.join(isolated, "auth"), { recursive: true });
    const env = { CODEBUDDY_CONFIG_DIR: isolated };
    expect(await run(env)).toMatchObject({ status: "unsupported" });
    await writeFile(
      path.join(isolated, "auth", "workbuddy-desktop.info"),
      login("separate", "own", "personal"),
    );
    expect(await run(env)).toMatchObject({ status: "claimed", dedupKey: "codebuddy:separate" });
    await writeFile(desktop, login("current", "company", "enterprise"));
    expect(await run()).toMatchObject({ status: "unsupported" });
    expect(claims).toEqual(["Bearer desktop", "Bearer matching", "Bearer matching", "Bearer own"]);
  },
);

function testWorkBuddyRewardCard(script: string, home: string) {
  const start = script.indexOf("function Get-BuddyReward");
  const end = script.indexOf("function Read-BuddyReward", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const selector = script.slice(start, end);
  expect(selector).not.toContain("PostMessage");
  const readLog = script
    .slice(script.indexOf("function Read-CheckinLog"), start)
    .replaceAll("$HOME", "$testHome")
    .replaceAll("[DateTime]::UtcNow", "$currentTime");
  expect(readLog).toContain("Test-CheckinAvailable");
  expect(readLog).not.toContain("PostMessage");
  const output = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      [
        "$ErrorActionPreference='Stop'",
        selector,
        readLog,
        "$testHome=$env:CHECKIN_TEST_HOME",
        "$day='2027-01-01'",
        "$currentTime=[DateTimeOffset]::Parse('2027-01-01T06:00:00Z').UtcDateTime",
        "function Test-ActiveUser { $true }",
        "if (!(Test-CheckinAvailable) -or $script:credit -ne 100) {throw 'Missed available status'}",
        "$currentTime=$currentTime.AddMinutes(30)",
        "if (Test-CheckinAvailable) {throw 'Used an outdated status'}",
        "$height=1080",
        "function Line($text,$x,$bottom) { [PSCustomObject]@{text=$text;x=[int]($x*$scale);y=$height-[int]($bottom*$scale)} }",
        "foreach ($scale in 1,1.25,1.5,2) {",
        "  $title=Line 'Buddy加油站' 70 145",
        "  $amount=Line '每日可领100积分，有效期为领取之日' 140 124",
        "  $button=Line '立即领取' 220 80",
        "  $card=@($title,$amount,$button)",
        "  (Get-BuddyReward $card 100).x",
        "  if (Get-BuddyReward $card 200) {throw 'different amount'}",
        "  if (Get-BuddyReward @($amount,$button) 100) {throw 'no title'}",
        "  if (Get-BuddyReward @($title,$button) 100) {throw 'no daily reward'}",
        "  if (Get-BuddyReward ($card + $button) 100) {throw 'ambiguous'}",
        "  if (Get-BuddyReward ($card + (Line '已领取' 100 105)) 100) {throw 'already claimed'}",
        "  if (Get-BuddyReward ($card + (Line '安全验证' 100 105)) 100) {throw 'challenge'}",
        "  if (Get-BuddyReward @($title,$amount,(Line '立即领取' 600 80)) 100) {throw 'outside card'}",
        "  if (Get-BuddyReward @($title,$amount,(Line '立即购买' 220 80)) 100) {throw 'purchase'}",
        "}",
      ].join("\n"),
    ],
    {
      windowsHide: true,
      encoding: "utf8",
      timeout: 8000,
      env: { ...process.env, CHECKIN_TEST_HOME: home },
    },
  );
  expect(output.trim().split(/\r?\n/)).toEqual(["220", "275", "330", "440"]);
}

function buddyLogin(uid: string, token: unknown, domain = "www.codebuddy.cn") {
  return {
    account: { uid, type: "personal" },
    auth: { domain, accessToken: token, expiresAt: 2_000_000_000 },
  };
}

function workBuddyStatusLog(uid: string, timestamp: string, checked: boolean) {
  const result = { today_checked_in: checked, streak_days: 2 };
  return [
    ["[Checkin] refreshStatus start", { accountUid: uid }],
    ["[Checkin] fetchCheckinStatus start", {}],
    ["[Checkin] fetchCheckinStatus success", { ...result, today_credit: 100 }],
    ["[Checkin] refreshStatus -> active", { ...result, uiState: checked ? "claimed" : "pending" }],
  ]
    .map((message) => JSON.stringify({ timestamp, scope: "queue-diag", level: "info", message }))
    .join("\n");
}

test.each(["local", "remote"])(
  "%s recovers a revoked WorkBuddy login only before submission and only for the same CN user",
  async (runner) => {
    const home = await makeTempDir("wb-revoked-");
    const dir = path.join(home, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "Tencent-Cloud.coding-copilot.info");
    const account = makeAccount({ id: "workbuddy2" });
    const dayKey = "2027-01-01";
    const env = {
      PASEO_ACP_PRESET: "workbuddy",
      PASEO_ACCOUNT_LOGIN: JSON.stringify({
        provider: "workbuddy",
        version: 1,
        session: buddyLogin("same", "stale"),
      }),
    };
    const calls: string[] = [];
    let rejected = okJson({}, 401);
    let rejectClaim = false;
    const deps = {
      homedir: () => home,
      platform: "win32" as const,
      env: {},
      now: () => new Date(dayKey + "T04:00:00Z"),
      httpRequest: async ({ url, headers }: Pick<CheckinHttpRequest, "url" | "headers">) => {
        const token = headers?.Authorization?.slice(7);
        if (url.endsWith("get-user-resource-summary")) return okJson({});
        const claim = url.endsWith("daily-checkin");
        calls.push([new URL(url).hostname, token, claim ? "claim" : "status"].join(" "));
        if (token === "stale" && claim === rejectClaim) return rejected;
        if (claim) return okJson({ code: 0, data: { credit: 100 } });
        return okJson({
          code: 0,
          data: { active: true, today_checked_in: false, daily_credit: 100 },
        });
      },
    };
    const run = async (mode: "claim" | "inspect" = "claim") => {
      calls.length = 0;
      if (runner === "local") {
        return executeAccountCheckin({
          account,
          config: { env },
          dayKey,
          mode,
          timezone: "Asia/Shanghai",
          deps,
        });
      }
      return (
        await runRemoteCheckin(
          { accounts: [account], providers: { [account.id]: { env } }, mode, dayKey },
          deps,
        )
      )[0];
    };

    for (const other of [
      buddyLogin("different", "wrong"),
      buddyLogin("same", "overseas", "www.codebuddy.ai"),
      {
        ...buddyLogin("same", "org"),
        account: { type: "personal", uid: "same", isCurrentOneIdEnterprise: true },
      },
      {
        account: { type: "personal", uid: "same" },
        auth: { domain: "www.codebuddy.cn", accessToken: "too-old", expiresAt: 1 },
      },
      buddyLogin("same", "stale"),
    ]) {
      await writeFile(file, JSON.stringify(other));
      expect(await run()).toMatchObject({ status: "auth_expired" });
      expect(calls).toEqual(["www.codebuddy.cn stale status"]);
    }
    await writeFile(file, JSON.stringify(buddyLogin("same", "fresh", "www.workbuddy.cn")));
    expect(await run("inspect")).toMatchObject({ status: "pending" });
    expect(calls).toEqual(["www.codebuddy.cn stale status", "www.workbuddy.cn fresh status"]);
    const result = await run();
    expect(result).toMatchObject({
      status: "claimed",
      dedupKey: "codebuddy:same",
      rewardAmount: 100,
    });
    expect(calls).toEqual([
      "www.codebuddy.cn stale status",
      "www.workbuddy.cn fresh status",
      "www.workbuddy.cn fresh claim",
    ]);
    expect(JSON.stringify(result)).not.toMatch(/stale|fresh|Bearer/);
    rejected = okJson({ message: "Session expired" }, 403);
    expect(await run("inspect")).toMatchObject({ status: "pending" });
    expect(calls).toEqual(["www.codebuddy.cn stale status", "www.workbuddy.cn fresh status"]);
    rejected = okJson({}, 401);
    rejectClaim = true;
    expect(await run()).toMatchObject({ status: "auth_expired" });
    expect(calls).toEqual(["www.codebuddy.cn stale status", "www.codebuddy.cn stale claim"]);
    rejected = okJson({ code: 0, data: { today_checked_in: false } });
    expect(await run()).toMatchObject({ status: "error" });
    expect(calls).toEqual(["www.codebuddy.cn stale status", "www.codebuddy.cn stale claim"]);
    rejectClaim = false;
    for (rejected of [
      okJson({ code: 1002 }, 401),
      okJson({ message: "risk control" }, 403),
      { ...okJson({}, 401), isChallenge: true },
    ]) {
      expect(await run()).toMatchObject({ status: "blocked" });
      expect(calls).toHaveLength(1);
    }
    for (rejected of [okJson({}, 500), okJson({}), okJson({ code: 0, data: {} })]) {
      expect(await run()).toMatchObject({ status: "error" });
      expect(calls).toHaveLength(1);
    }
    rejected = okJson({}, 401);
    const digest = createHash("sha256")
      .update(env.PASEO_ACCOUNT_LOGIN)
      .digest("base64url")
      .slice(0, 24);
    const own = path.join(home, ".paseo-provider-accounts", "workbuddy", "account-" + digest);
    await mkdir(own, { recursive: true });
    await writeFile(
      path.join(own, "snapshot.json"),
      JSON.stringify({ session: buddyLogin("same", "updated") }),
    );
    expect(await run()).toMatchObject({ status: "claimed" });
    expect(calls.slice(1)).toEqual([
      "www.codebuddy.cn updated status",
      "www.codebuddy.cn updated claim",
    ]);
  },
);

test("WorkBuddy desktop ignores stale snapshots and only accepts a complete status for today's active UID", async () => {
  const home = await makeTempDir("wb-status-");
  const dir = path.join(home, ".workbuddy");
  await mkdir(path.join(dir, "logs"), { recursive: true });
  await mkdir(path.join(dir, "auth"));
  const profile = buddyLogin("active", { $wbEncrypted: true }, "www.workbuddy.cn");
  profile.account.type = "";
  await writeFile(path.join(dir, "auth", "workbuddy-desktop.info"), JSON.stringify(profile));
  await writeFile(
    path.join(dir, "paseo-auth-snapshot.json"),
    JSON.stringify({ session: buddyLogin("old", "stale") }),
  );
  const file = path.join(dir, "logs", "main.log");
  const now = () => new Date("2027-01-01T06:00:00Z");
  const today = "2027-01-01T05:00:00Z";
  const status = workBuddyStatusLog("active", today, true);
  const account = { ...makeAccount({ id: "desktop-workbuddy" }), nativeLogin: true };
  const deps = {
    homedir: () => home,
    platform: "win32" as const,
    now,
    env: {},
    httpRequest: vi.fn(),
    desktopExec: vi.fn(),
  };
  const run = async (lines: string) => {
    await writeFile(file, lines);
    const payload = { accounts: [account], mode: "inspect" as const, dayKey: "2027-01-01" };
    return (await runRemoteCheckin(payload, deps))[0];
  };
  for (const lines of [
    workBuddyStatusLog("other", today, true),
    workBuddyStatusLog("active", "2026-12-31T15:58:00Z", true),
    workBuddyStatusLog("active", "2027-01-01T15:58:00Z", true),
    status.split("\n").slice(1).join("\n"),
    status.split("\n").slice(0, -1).join("\n"),
    status.replace('"today_checked_in":true', '"today_checked_in":false'),
    status + "\n" + workBuddyStatusLog("other", today, true),
    status.replaceAll("queue-diag", "assistant"),
  ]) {
    expect(await run(lines)).toMatchObject({
      status: "auth_expired",
      dedupKey: "codebuddy:active",
    });
  }
  const receipt = await run("x".repeat(600_000) + "\n" + status);
  expect(receipt).toMatchObject({
    status: "already_checked_in",
    dedupKey: "codebuddy:active",
    rewardAmount: 100,
    verified: true,
  });
  expect(deps.httpRequest).not.toHaveBeenCalled();
  expect(deps.desktopExec).not.toHaveBeenCalled();
});

test.each(["local", "manual", "scheduled"])(
  "WorkBuddy %s requires a fresh confirmation after a desktop claim",
  async (runner) => {
    const home = await makeTempDir("wb-desktop-");
    const dir = path.join(home, ".workbuddy");
    await mkdir(path.join(dir, "logs"), { recursive: true });
    await mkdir(path.join(dir, "auth"));
    const uid = "private-desktop-uid";
    const session = buddyLogin(uid, { $wbEncrypted: "encrypted-profile" }, "www.workbuddy.cn");
    const profile = path.join(dir, "auth", "workbuddy-desktop.info");
    await writeFile(profile, JSON.stringify(session));
    const now = () => new Date("2027-01-01T06:00:00Z");
    const file = path.join(dir, "logs", "main.log");
    const account = { ...makeAccount({ id: "desktop-workbuddy" }), nativeLogin: true };
    const dayKey = "2027-01-01";
    const pending = workBuddyStatusLog(uid, "2027-01-01T05:57:00Z", false);
    const confirmed = workBuddyStatusLog(uid, "2027-01-01T05:59:59Z", true);
    await writeFile(file, pending);
    const desktopExec = vi.fn(async (_exe: string, args: string[]) => {
      expect(args.at(-1)).toContain(runner === "scheduled" ? "$manual=$false" : "$manual=$true");
      expect(args.join(" ")).not.toMatch(/private-desktop-uid|encrypted-profile/);
      await writeFile(file, pending + "\n" + confirmed);
      return { stdout: "submitted" };
    });
    const deps = {
      homedir: () => home,
      platform: "win32" as const,
      env: { SystemRoot: "C:\\Windows" },
      now,
      desktopExec,
      httpRequest: vi.fn(),
      sleep: vi.fn(),
    };
    const run = async (mode: "claim" | "inspect", prior?: AccountCheckinRecord) => {
      const seed = prior ? { ["codebuddy:" + uid]: prior } : {};
      if (runner === "local") {
        return executeAccountCheckin({
          account,
          config: {},
          mode,
          dayKey,
          timezone: "Asia/Shanghai",
          manualClaim: true,
          deps,
          completedByDedupKey: new Map(Object.entries(seed)),
        });
      }
      return (
        await runRemoteCheckin(
          {
            accounts: [account],
            mode,
            dayKey,
            completedByDedupKey: seed,
            ...(runner === "scheduled" ? { scheduledBy: "source" } : { manualFleet: true }),
          },
          deps,
        )
      )[0]!;
    };
    expect(await run("inspect")).toMatchObject({ status: "pending" });
    expect(desktopExec).not.toHaveBeenCalled();
    expect(await run("claim")).toMatchObject({
      status: "claimed",
      verified: true,
      rewardAmount: 100,
      dedupKey: "codebuddy:" + uid,
    });
    expect(await run("claim")).toMatchObject({ status: "already_checked_in" });
    expect(desktopExec).toHaveBeenCalledOnce();
    const script = desktopExec.mock.calls[0]![1].at(-1)!;
    expect(script).not.toContain("-Tail 350");
    expect(script).toContain("Paseo-WorkBuddy-");
    if (runner === "local" && process.platform === "win32") {
      await writeFile(file, pending + "\n" + "unrelated log line\n".repeat(600));
      testWorkBuddyRewardCard(script, home);
    }
    await writeFile(file, pending);
    desktopExec.mockResolvedValueOnce({ stdout: "unavailable" });
    expect(await run("claim")).toMatchObject({ status: "auth_expired" });
    desktopExec.mockRejectedValueOnce(new Error("no private desktop path in errors"));
    const unknown = await run("claim");
    expect(unknown).toMatchObject({ status: "error", awaitingConfirmation: true });
    expect(unknown.message).not.toContain("private desktop path");
    expect(unknown.rewardAmount).toBeUndefined();
    expect(await run("claim", unknown)).toMatchObject({
      status: "error",
      awaitingConfirmation: true,
    });
    expect(desktopExec).toHaveBeenCalledTimes(3);
    desktopExec.mockResolvedValueOnce({ stdout: "refresh" });
    const later = { ...unknown, checkedAt: "2027-01-01T05:54:00Z" };
    expect(await run("claim", later)).toMatchObject({
      status: "error",
      awaitingConfirmation: true,
    });
    expect(desktopExec.mock.calls.at(-1)?.[1].at(-1)).toContain("$refreshOnly=$true");
    desktopExec.mockResolvedValueOnce({ stdout: "15" });
    const unavailable = await run("claim");
    expect(unavailable).toMatchObject({ status: "error" });
    expect(unavailable.message).toContain("Buddy 加油站");
    expect(unavailable.awaitingConfirmation).toBeUndefined();
    await writeFile(file, confirmed);
    expect(await run("inspect", unknown)).toMatchObject({
      status: "already_checked_in",
      verified: true,
    });
    expect(deps.httpRequest).not.toHaveBeenCalled();
  },
);
