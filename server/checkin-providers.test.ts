import { createCipheriv } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  RELAY_CHECKIN_PATH_ENV,
  RELAY_CHECKIN_TOKEN_ENV,
  RELAY_CHECKIN_USER_ENV,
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

describe("executeAccountCheckin", () => {
  test("CodeBuddy / WorkBuddy claims daily credits and deduplicates shared Tencent UID", async () => {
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

    const calls: CheckinHttpRequest[] = [];
    const httpRequest = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      calls.push(req);
      if (req.url.includes("checkin-activity-status")) {
        return okJson({ code: 0, data: { active: true, today_checked_in: false, daily_credit: 100, streak_days: 3 } });
      }
      if (req.url.includes("daily-checkin")) {
        return okJson({ code: 0, data: { credit: 100, streak_days: 4 } });
      }
      return okJson({}, 404);
    });

    const first = await executeAccountCheckin({
      account: makeAccount({ id: "workbuddy", domesticPreset: "workbuddy", codebuddyRegion: "internal" }),
      config: { env: { CODEBUDDY_CONFIG_DIR: snapDir } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      deps: { httpRequest, homedir: () => home, now: () => new Date("2026-12-06T02:05:00Z") },
    });

    expect(first.status).toBe("claimed");
    expect(first.rewardAmount).toBe(100);
    expect(first.rewardUnit).toBe("credits");
    expect(first.streakDays).toBe(4);
    expect(first.dedupKey).toBe("codebuddy:uid-999");
    expect(calls).toHaveLength(2);

    // Shared UID on codebuddy-code reuses the completed record without making HTTP calls.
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
    expect(httpRequest).toHaveBeenCalledTimes(2);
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

  test("MiniMax Code claims reward from OAuth auth.json and rejects API-key-only accounts", async () => {
    const home = await makeTempDir("paseo-mm-");
    const authDir = path.join(home, ".minimax", "auth", "prod", "cn", "mcode-public");
    await mkdir(authDir, { recursive: true });
    await writeFile(
      path.join(authDir, "auth.json"),
      JSON.stringify({ accessToken: "mmoat_test_token", refreshToken: "mmrt_test" }),
    );

    const httpRequest = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      if (req.url.includes("/signin/status")) {
        return okJson({
          base_resp: { status_code: 0 },
          data: { days: [{ day_no: 4, is_today: true, status: 2, points: 400, bonus_points: 600 }] },
        });
      }
      if (req.url.includes("/signin/claim")) {
        return okJson({
          base_resp: { status_code: 0 },
          data: { claim_result: 1, points: 1000, day_no: 4 },
        });
      }
      return okJson({}, 404);
    });

    const res = await executeAccountCheckin({
      account: makeAccount({ id: "minimax-code", domesticPreset: "minimax-code", codebuddyRegion: null }),
      config: { env: {} },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      deps: { httpRequest, homedir: () => home, now: () => new Date("2026-12-06T02:05:00Z") },
    });

    expect(res.status).toBe("claimed");
    expect(res.rewardAmount).toBe(1000);
    expect(res.streakDays).toBe(4);
    expect(httpRequest).toHaveBeenCalledTimes(2);

    const apiKeyOnly = await executeAccountCheckin({
      account: makeAccount({ id: "minimax-api", domesticPreset: "minimax-code", codebuddyRegion: null }),
      config: { env: { MINIMAX_API_KEY: "sk-cp-only", MINIMAX_DATA_DIR: path.join(home, "empty") } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      deps: { httpRequest: vi.fn(), homedir: () => home },
    });
    expect(apiKeyOnly.status).toBe("unsupported");
  });

  test("Qoder decrypts AES-128-CBC .auth/user and claims active campaigns", async () => {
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

    const httpRequest = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      if (req.method === "GET" && req.url.endsWith("/sash/api/v1/me/campaigns")) {
        expect(req.headers?.["Cosy-MachineId"]).toBe(machineId);
        return okJson({ data: [{ id: "camp-daily", canClaim: true, claimed: false }] });
      }
      if (req.method === "POST" && req.url.endsWith("/sash/api/v1/me/campaigns/camp-daily/claim")) {
        return okJson({ success: true, data: { credits: 50 } });
      }
      return okJson({}, 404);
    });

    const res = await executeAccountCheckin({
      account: makeAccount({ id: "qoder-cn", domesticPreset: "qoder-cn", codebuddyRegion: null }),
      config: { env: {} },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      deps: { httpRequest, homedir: () => home, platform: "darwin" },
    });

    expect(res.status).toBe("claimed");
    expect(res.rewardAmount).toBe(50);
    expect(res.providerKind).toBe("qoder-cn");
  });

  test("TRAE CN reads storage.json, handles already_checked_in and device-limit 9095", async () => {
    const home = await makeTempDir("paseo-trae-");
    const storagePath = path.join(home, "storage.json");
    const authJson = JSON.stringify({ token: "trae-jwt-1", userId: "u-trae", deviceId: "dev-1" });
    expect(decryptTraeAuthBlob(authJson)).toEqual({ token: "trae-jwt-1", userId: "u-trae", deviceId: "dev-1" });
    await writeFile(storagePath, JSON.stringify({ "iCubeAuthInfo://icube.cloudide": authJson }));

    const alreadyHttp = vi.fn(async (): Promise<CheckinHttpResponse> =>
      okJson({ code: 0, enable: true, checked_in: true, credits: 20 }),
    );
    const already = await executeAccountCheckin({
      account: makeAccount({ id: "traecli", domesticPreset: "trae", codebuddyRegion: null }),
      config: { env: { TRAE_CN_STORAGE_PATH: storagePath } },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      deps: { httpRequest: alreadyHttp, homedir: () => home },
    });
    expect(already.status).toBe("already_checked_in");
    expect(already.rewardAmount).toBe(20);

    const blockedHttp = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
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
  });

  test("Relay supports cookie vs bearer, path fallback, and blocks on Cloudflare challenge", async () => {
    const calls: CheckinHttpRequest[] = [];
    const httpRequest = vi.fn(async (req: CheckinHttpRequest): Promise<CheckinHttpResponse> => {
      calls.push(req);
      if (req.url.endsWith("/api/user/checkin")) return okJson({}, 404);
      if (req.url.endsWith("/api/user/sign_in")) {
        return okJson({ success: true, data: { quota_awarded: 500, streak_days: 2 } });
      }
      return okJson({}, 404);
    });

    const claimed = await executeAccountCheckin({
      account: makeAccount({
        id: "claude-relay-1",
        kind: "claude-relay",
        domesticPreset: null,
        codebuddyRegion: null,
        baseUrl: "https://relay.example.com/v1",
        hasRelayCheckinConfig: true,
      }),
      config: {
        env: {
          [RELAY_CHECKIN_TOKEN_ENV]: "session=abc123; theme=dark",
          [RELAY_CHECKIN_USER_ENV]: "42",
        },
      },
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      deps: { httpRequest },
    });

    expect(claimed.status).toBe("claimed");
    expect(claimed.rewardAmount).toBe(500);
    expect(calls[0]?.url).toBe("https://relay.example.com/api/user/checkin");
    expect(calls[1]?.url).toBe("https://relay.example.com/api/user/sign_in");
    expect(calls[1]?.headers?.Cookie).toBe("session=abc123; theme=dark");
    expect(calls[1]?.headers?.["New-Api-User"]).toBe("42");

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
  });
});
