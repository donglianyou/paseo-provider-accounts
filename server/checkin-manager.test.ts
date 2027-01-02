import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AccountCheckinRecord, ListAccountsOutput, ManagedAccount } from "../shared/contracts";
import { CheckinManager, computeNextRunAt, formatDayKey } from "./checkin-manager";
import type { CheckinExecutionContext } from "./checkin-providers";

type PaseoApi = PluginHandlerContext["paseo"];
const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-checkin-mgr-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeAccount(id: string, overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id,
    label: id,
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

function makeFakePaseo(providers: Record<string, Record<string, unknown>> = {}): PaseoApi {
  return {
    config: {
      get: async () => ({ config: { providers } }),
    },
  } as unknown as PaseoApi;
}

function makeListed(accounts: ManagedAccount[]): ListAccountsOutput {
  return {
    hostHome: "/tmp",
    platform: "darwin",
    detectedProxy: null,
    suggestedNextCodexId: "codex-2",
    suggestedNextClaudeId: "claude-2",
    accounts,
  };
}

describe("CheckinManager", () => {
  test.each(["manual", "scheduled"])(
    "%s checks configured accounts even while snapshots are incomplete",
    async (mode) => {
      const home = await makeTempHome();
      const paseo = makeFakePaseo({
        "codebuddy-code": {},
        "qoder-cn": { enabled: true },
        "minimax-code": { enabled: false },
      });
      const manager = new CheckinManager({
        paseoHome: () => home,
        now: () => new Date("2027-01-01T03:00:00Z"),
        staggerMaxMs: 0,
        listAccounts: async () =>
          makeListed([
            makeAccount("qoder-cn", { domesticPreset: "qoder-cn" }),
            makeAccount("minimax-code", { domesticPreset: "minimax-code" }),
          ]),
        executeCheckin: async ({ account, dayKey }) => ({
          providerId: account.id,
          providerKind: null,
          status: "claimed",
          dayKey,
          checkedAt: new Date().toISOString(),
        }),
      });
      manager.attachPaseo(paseo);
      try {
        const records =
          mode === "manual"
            ? (await manager.runCheckin(paseo, { force: true })).results
            : await manager.runScheduledTick();
        expect(records.map((r) => r.providerId).sort()).toEqual(["codebuddy-code", "qoder-cn"]);
      } finally {
        await manager.dispose();
      }
    },
  );

  test("Windows standalone logins work without configured providers, including scheduled and individual claims", async () => {
    const home = await makeTempHome();
    const now = () => new Date("2026-12-06T03:00:00Z");
    const paseo = makeFakePaseo();
    const calls: string[] = [];
    const manager = new CheckinManager({
      paseoHome: () => home,
      now,
      staggerMaxMs: 0,
      listAccounts: async () => makeListed([]),
      providerDeps: {
        homedir: () => home,
        platform: "win32",
        env: {},
        now,
        httpRequest: async ({ url }) => {
          const json = (body: unknown) => ({ status: 200, body, rawText: "", isChallenge: false });
          if (url.includes("checkin-activity-status"))
            return json({ code: 0, data: { active: true, today_checked_in: false } });
          if (url.includes("get-user-resource-summary"))
            return json({
              code: 0,
              data: { Packages: [{ CycleRemainCapacity: calls.includes("wb") ? 70 : 20 }] },
            });
          if (url.includes("daily-checkin")) {
            calls.push("wb");
            return json({ code: 0, data: { credit: 50 } });
          }
          if (url.includes("/user/info"))
            return json({ data: { userInfo: { realUserID: "mm-user" } } });
          if (url.includes("get_user_extra_info"))
            return json({
              workspaces: [
                {
                  workspace_type: 0,
                  op_credit_summary: { total_remaining_amount: calls.includes("mm") ? 300 : 200 },
                },
              ],
            });
          if (url.includes("/signin/status"))
            return json({
              data: {
                days: [{ is_today: true, status: calls.includes("mm") ? 3 : 2, points: 100 }],
              },
            });
          if (url.includes("/signin/claim")) {
            calls.push("mm");
            return json({ data: { claim_result: 1, points: 100 } });
          }
          throw Error("Unexpected request");
        },
      },
    });
    try {
      expect((await manager.runCheckin(paseo, { force: true })).results).toEqual([]);
      const wb = path.join(home, ".workbuddy", "auth");
      const mm = path.join(home, ".minimax", "auth", "prod", "cn", "mcode-public");
      await mkdir(wb, { recursive: true });
      await mkdir(mm, { recursive: true });
      await writeFile(
        path.join(wb, "workbuddy-desktop.info"),
        JSON.stringify({
          account: { type: "personal", uid: "desktop-user" },
          auth: { accessToken: "wb-secret", domain: "www.workbuddy.cn" },
        }),
      );
      await writeFile(path.join(mm, "auth.json"), JSON.stringify({ accessToken: "mm-secret" }));
      const inspection = await manager.runCheckin(paseo, { mode: "inspect" });
      expect(inspection.results.map((r) => r.status)).toEqual(["pending", "pending"]);
      expect(calls).toEqual([]);
      await manager.updateSettings({ accountId: "cli-minimax-code", accountEnabled: false });
      expect(await manager.runScheduledTick()).toMatchObject([
        { providerId: "desktop-workbuddy", status: "claimed" },
      ]);
      expect(calls).toEqual(["wb"]);
      const manual = await manager.runCheckin(paseo, { provider: "cli-minimax-code", force: true });
      expect(manual.results).toMatchObject([{ providerId: "cli-minimax-code", status: "claimed" }]);
      expect(JSON.stringify(manual.state)).not.toContain("secret");
      expect(
        (await manager.runCheckin(paseo, { force: true })).results.map((r) => r.status),
      ).toEqual(["already_checked_in", "already_checked_in"]);
      expect(calls).toEqual(["wb", "mm"]);
      await writeFile(
        path.join(wb, "workbuddy-desktop.info"),
        JSON.stringify({
          account: { uid: "desktop-user", type: "" },
          auth: { accessToken: { $wbEncrypted: true }, domain: "www.workbuddy.cn" },
        }),
      );
      const refreshed = await manager.runCheckin(paseo, { mode: "inspect" });
      expect(refreshed.results.map((rec) => rec.status)).toEqual([
        "already_checked_in",
        "already_checked_in",
      ]);
      expect(refreshed.state.records["desktop-workbuddy"]?.rewardAmount).toBe(50);
      expect(calls).toEqual(["wb", "mm"]);
      expect(await manager.runScheduledTick()).toEqual([]);
    } finally {
      await manager.dispose();
    }
  });

  test.each(["scheduled", "manual"])(
    "Windows MiniMax recovers an unconfirmed claim via %s check-in",
    async (mode) => {
      const home = await makeTempHome();
      const cli = path.join(home, ".minimax");
      await mkdir(cli);
      await writeFile(path.join(cli, "auth.json"), JSON.stringify({ accessToken: "fixture" }));
      let time = Date.parse("2026-12-29T03:00:00Z");
      const now = () => new Date(time);
      const paseo = makeFakePaseo();
      let submissions = 0;
      const manager = new CheckinManager({
        paseoHome: () => home,
        now,
        staggerMaxMs: 0,
        listAccounts: async () => makeListed([]),
        providerDeps: {
          homedir: () => home,
          platform: "win32",
          env: {},
          now,
          httpRequest: async ({ url }) => {
            let body: unknown = {};
            if (url.includes("/user/info")) body = { data: { userInfo: { realUserID: "low" } } };
            if (url.includes("get_user_extra_info"))
              body = { workspaces: [{ workspace_type: 0, opcredit_balance: 0 }] };
            if (url.includes("/signin/status"))
              body = {
                data: {
                  days: [{ is_today: true, status: submissions === 2 ? 3 : 2, points: 400 }],
                },
              };
            if (url.includes("/signin/claim")) {
              submissions++;
              body = { data: { claim_result: 1, points: 400 } };
            }
            return { status: 200, body, rawText: "", isChallenge: false };
          },
        },
      });
      const manual = async () =>
        (await manager.runCheckin(paseo, { provider: "cli-minimax-code", force: true })).results;
      try {
        expect(await manual()).toMatchObject([{ status: "error", awaitingConfirmation: true }]);
        time += 4 * 60_000;
        await manager.runCheckin(paseo, { mode: "inspect" });
        await manual();
        expect(submissions).toBe(1);
        time += 60_000;
        const result = mode === "scheduled" ? await manager.runScheduledTick() : await manual();
        expect(result).toMatchObject([{ status: "claimed", verified: true, rewardAmount: 400 }]);
        expect(await manual()).toMatchObject([{ status: "already_checked_in" }]);
        expect(submissions).toBe(2);
      } finally {
        await manager.dispose();
      }
    },
  );

  test("a manual MiniMax check ignores both 1.4.23 success forms and persists status proof", async () => {
    const home = await makeTempHome();
    const now = () => new Date("2026-12-30T01:00:10Z");
    const id = "cli-minimax-code";
    const dir = path.join(home, "plugin-data", "provider-accounts");
    await mkdir(dir, { recursive: true });
    await mkdir(path.join(home, ".minimax"));
    await writeFile(
      path.join(home, ".minimax", "auth.json"),
      JSON.stringify({ accessToken: "fixture" }),
    );
    const old = {
      providerId: id,
      providerKind: "minimax",
      dedupKey: "minimax:cn:42",
      dayKey: "2026-12-30",
      checkedAt: "2026-12-30T01:00:00Z",
      status: "claimed",
      verified: true,
      rewardAmount: 1000,
    };
    const alias = {
      ...old,
      providerId: "minimax-code",
      status: "already_checked_in",
      verified: undefined,
    };
    await writeFile(
      path.join(dir, "checkin-remote.json"),
      JSON.stringify({ [id]: old, [alias.providerId]: alias }),
    );
    const events: string[] = [];
    const manager = new CheckinManager({
      paseoHome: () => home,
      now,
      listAccounts: async () => makeListed([]),
      providerDeps: {
        homedir: () => home,
        platform: "win32",
        env: { SystemRoot: "C:\\Windows" },
        now,
        desktopExec: async () => {
          events.push("desktop");
          return { stdout: "9" };
        },
        httpRequest: async ({ url }) => {
          let data: object = {};
          if (url.includes("/user/info")) data = { userInfo: { realUserID: "42" } };
          if (url.includes("/signin/claim")) events.push("post");
          if (url.includes("/signin/status")) {
            events.push("status");
            const status = events.includes("desktop") ? 3 : 2;
            data = { days: [{ is_today: true, status, day_no: 4, points: 1000 }] };
          }
          return { status: 200, body: { data }, rawText: "", isChallenge: false };
        },
      },
    });
    try {
      const paseo = makeFakePaseo();
      const first = await manager.runCheckin(paseo, { mode: "claim", force: true });
      expect(first.results).toMatchObject([{ status: "claimed", miniMaxStatusConfirmed: true }]);
      const second = await manager.runCheckin(paseo, { mode: "claim", force: true });
      expect(second.results).toMatchObject([
        { status: "already_checked_in", miniMaxStatusConfirmed: true },
      ]);
      expect(second.state.records[id]).toMatchObject({
        status: "claimed",
        miniMaxStatusConfirmed: true,
      });
      expect(events).toEqual(["status", "desktop", "status"]);
    } finally {
      await manager.dispose();
    }
  });

  test.each(["fleet", "account"])(
    "Windows MiniMax restores a 1.4.17 receipt and confirms a manual %s retry only once",
    async (mode) => {
      const home = await makeTempHome();
      const now = () => new Date("2026-12-29T09:30:00Z");
      const id = "cli-minimax-code";
      const dir = path.join(home, "plugin-data", "provider-accounts");
      await mkdir(dir, { recursive: true });
      await mkdir(path.join(home, ".minimax"));
      await writeFile(
        path.join(home, ".minimax", "auth.json"),
        JSON.stringify({ accessToken: "fixture" }),
      );
      const saved = {
        providerId: id,
        providerKind: "minimax",
        dayKey: "2026-12-29",
        checkedAt: "2026-12-29T08:00:00.000Z",
        status: "error",
        awaitingConfirmation: true,
        miniMaxRetryAt: null,
        dedupKey: "minimax:cn:42",
      };
      await writeFile(path.join(dir, "checkin-remote.json"), JSON.stringify({ [id]: saved }));
      const paseo = makeFakePaseo();
      const calls: string[] = [];
      const manager = new CheckinManager({
        paseoHome: () => home,
        now,
        listAccounts: async () => makeListed([]),
        providerDeps: {
          homedir: () => home,
          platform: "win32",
          env: {},
          now,
          httpRequest: async ({ url }) => {
            let body: unknown = {};
            if (url.includes("/user/info")) body = { data: { userInfo: { realUserID: "42" } } };
            if (url.includes("/signin/claim")) {
              calls.push("claim");
              body = { data: { claim_result: 1, points: 400 } };
            }
            if (url.includes("/signin/status")) {
              calls.push("status");
              body = {
                data: {
                  days: [{ is_today: true, status: calls.includes("claim") ? 3 : 2, points: 400 }],
                },
              };
            }
            return { status: 200, body, rawText: "", isChallenge: false };
          },
        },
      });
      const run = () =>
        manager.runCheckin(paseo, {
          force: true,
          mode: "claim",
          ...(mode === "account" ? { provider: id } : {}),
        });
      try {
        await manager.runScheduledTick();
        await manager.runCheckin(paseo, { mode: "inspect", force: true });
        expect(calls).toEqual(["status", "status"]);
        const [first, second] = await Promise.all([run(), run()]);
        expect(first.results).toMatchObject([
          { status: "claimed", verified: true, rewardAmount: 400 },
        ]);
        expect(second.state.records[id]?.status).toBe("claimed");
        expect(calls).toEqual(["status", "status", "status", "claim", "status"]);
        expect((await manager.getState()).records[id]?.awaitingConfirmation).toBeUndefined();
      } finally {
        await manager.dispose();
      }
    },
  );

  test("computes timezone dayKey and nextRunAt before/after schedule time", () => {
    // 2026-12-06 09:30 Asia/Shanghai == 2026-12-06T01:30:00Z
    const morning = new Date("2026-12-06T01:30:00.000Z");
    expect(formatDayKey(morning, "Asia/Shanghai")).toBe("2026-12-06");
    expect(computeNextRunAt(morning, true, "10:05", "Asia/Shanghai", false)).toBe(
      "2026-12-06T02:05:00.000Z",
    );

    // 2026-12-06 11:00 Asia/Shanghai == 2026-12-06T03:00:00Z -> next day 10:05 CST
    const lateMorning = new Date("2026-12-06T03:00:00.000Z");
    expect(computeNextRunAt(lateMorning, true, "10:05", "Asia/Shanghai", false)).toBe(
      "2026-12-07T02:05:00.000Z",
    );

    expect(computeNextRunAt(morning, false, "10:05", "Asia/Shanghai", false)).toBeNull();
  });

  test("persists settings and per-account disable flags across restarts", async () => {
    const home = await makeTempHome();
    const now = () => new Date("2026-12-06T01:00:00.000Z");
    const mgr1 = new CheckinManager({ paseoHome: () => home, now });
    const updated = await mgr1.updateSettings({
      enabled: true,
      scheduleTime: "09:30",
      accountId: "workbuddy",
      accountEnabled: false,
    });
    expect(updated.scheduleTime).toBe("09:30");
    expect(updated.disabledAccountIds).toEqual(["workbuddy"]);
    await mgr1.dispose();

    const mgr2 = new CheckinManager({ paseoHome: () => home, now });
    const reloaded = await mgr2.getState();
    expect(reloaded.scheduleTime).toBe("09:30");
    expect(reloaded.disabledAccountIds).toEqual(["workbuddy"]);
    await mgr2.dispose();
  });

  test("catches up on scheduled tick after wake, respects disabledAccountIds, and shares dedupKey", async () => {
    const home = await makeTempHome();
    let currentNow = new Date("2026-12-06T01:00:00.000Z"); // 09:00 CST (before 10:05)
    const accounts = [
      makeAccount("workbuddy", { domesticPreset: "workbuddy" }),
      makeAccount("codebuddy-code", { domesticPreset: "codebuddy" }),
      makeAccount("minimax-code", { domesticPreset: "minimax-code", codebuddyRegion: null }),
    ];

    const executed: string[] = [];
    const executeCheckin = vi.fn(async (ctx: CheckinExecutionContext): Promise<AccountCheckinRecord> => {
      executed.push(ctx.account.id);
      if (ctx.account.id === "workbuddy") {
        return {
          providerId: "workbuddy",
          providerKind: "codebuddy",
          status: "claimed",
          checkedAt: currentNow.toISOString(),
          dayKey: ctx.dayKey,
          rewardAmount: 100,
          rewardUnit: "credits",
          dedupKey: "codebuddy:shared-uid",
        };
      }
      if (ctx.account.id === "codebuddy-code") {
        const reused = ctx.completedByDedupKey?.get("codebuddy:shared-uid");
        expect(reused?.status).toBe("claimed");
        return {
          providerId: "codebuddy-code",
          providerKind: "codebuddy",
          status: "already_checked_in",
          checkedAt: currentNow.toISOString(),
          dayKey: ctx.dayKey,
          rewardAmount: reused?.rewardAmount,
          rewardUnit: reused?.rewardUnit,
          dedupKey: "codebuddy:shared-uid",
        };
      }
      return {
        providerId: ctx.account.id,
        providerKind: "minimax",
        status: "claimed",
        checkedAt: currentNow.toISOString(),
        dayKey: ctx.dayKey,
      };
    });

    const mgr = new CheckinManager({
      paseoHome: () => home,
      now: () => currentNow,
      listAccounts: async () => makeListed(accounts),
      executeCheckin,
      staggerMaxMs: 0,
      pollIntervalMs: 999_999,
      startupDelayMs: 999_999,
    });

    await mgr.updateSettings({ accountId: "minimax-code", accountEnabled: false });
    mgr.attachPaseo(makeFakePaseo());

    // Before 10:05 CST -> does not run
    expect(await mgr.runScheduledTick()).toEqual([]);
    expect(executed).toEqual([]);

    // Wake up at 11:30 CST (03:30Z) -> catches up on workbuddy & codebuddy-code, skips disabled minimax-code
    currentNow = new Date("2026-12-06T03:30:00.000Z");
    const results = await mgr.runScheduledTick();
    expect(executed).toEqual(["workbuddy", "codebuddy-code"]);
    expect(results.map((r) => `${r.providerId}:${r.status}`)).toEqual([
      "workbuddy:claimed",
      "codebuddy-code:already_checked_in",
    ]);

    // Subsequent tick on the same day skips already-done accounts
    expect(await mgr.runScheduledTick()).toEqual([]);

    // Manual forced single-account run still executes immediately
    const forced = await mgr.runCheckin(makeFakePaseo(), { provider: "workbuddy", force: true });
    expect(forced.results).toHaveLength(1);
    expect(executed).toEqual(["workbuddy", "codebuddy-code", "workbuddy"]);

    await mgr.dispose();
  });

  test("schedules the TRAE CN desktop bridge alongside other providers without matching arbitrary ACPs", async () => {
    const home = await makeTempHome();
    const mgr = new CheckinManager({
      paseoHome: () => home,
      now: () => new Date("2026-12-06T03:00:00Z"),
      staggerMaxMs: 0,
      providerDeps: { homedir: () => home, env: {} },
      executeCheckin: async ({ account, dayKey }) => ({
        providerId: account.id,
        providerKind: null,
        status: "claimed",
        checkedAt: "2026-12-06T03:00:00Z",
        dayKey,
      }),
    });
    mgr.attachPaseo(
      makeFakePaseo({
        "codebuddy-code": { extends: "acp" },
        "minimax-code": { extends: "acp" },
        "desktop-trae-cn": {
          extends: "acp",
          env: { PASEO_TRAE_CN_DESKTOP: "1", PASEO_ACP_PRESET: "custom-acp" },
        },
        "other-desktop": { extends: "acp", env: { PASEO_ACP_PRESET: "custom-acp" } },
      }),
    );
    try {
      expect((await mgr.runScheduledTick()).map((r) => r.providerId).sort()).toEqual([
        "codebuddy-code",
        "desktop-trae-cn",
        "minimax-code",
      ]);
      expect(await mgr.runScheduledTick()).toEqual([]);
    } finally {
      await mgr.dispose();
    }
  });

  test("retries temporary failures after cooldown without retrying risk blocks or successes", async () => {
    const home = await makeTempHome();
    let now = new Date("2026-12-06T03:00:00Z");
    const statuses = [
      "blocked",
      "blocked",
      "auth_expired",
      "unsupported",
      "no_campaign",
      "claimed",
    ] as const;
    const accounts = statuses.map((_, i) => makeAccount("trae-" + i, { domesticPreset: "trae" }));
    const mgr = new CheckinManager({
      paseoHome: () => home,
      now: () => now,
      staggerMaxMs: 0,
      listAccounts: async () => makeListed(accounts),
      executeCheckin: async ({ account, dayKey }) => ({
        providerId: account.id,
        providerKind: "trae-cn",
        dayKey,
        checkedAt: now.toISOString(),
        status: statuses[accounts.findIndex((item) => item.id === account.id)]!,
        message: account === accounts[0] ? "当前参与用户太多，请稍后再试" : "device limit reached",
      }),
    });
    expect(await mgr.runScheduledTick()).toHaveLength(6);
    expect(await mgr.runScheduledTick()).toEqual([]);
    now = new Date("2026-12-06T04:00:00Z");
    expect((await mgr.runScheduledTick()).map((r) => r.providerId)).toEqual([
      "trae-0",
      "trae-2",
      "trae-3",
      "trae-4",
    ]);
    await mgr.dispose();
  });

  test("reserves each online host once per interval after the configured local time", async () => {
    const home = await makeTempHome();
    let now = new Date("2026-12-06T02:04:00Z");
    const mgr = new CheckinManager({ paseoHome: () => home, now: () => now });
    expect(await mgr.reserveRemoteCheckin("mac")).toBeNull();
    now = new Date("2026-12-06T02:05:00Z");
    const attempts = await Promise.all(
      ["mac", "mac", "win"].map((id) => mgr.reserveRemoteCheckin(id)),
    );
    expect(attempts.map(Boolean)).toEqual([true, false, true]);
    now = new Date("2026-12-06T02:10:00Z");
    expect(await mgr.reserveRemoteCheckin("mac")).toBeTruthy();
    await mgr.updateSettings({ enabled: false });
    expect(await mgr.reserveRemoteCheckin("linux")).toBeNull();
    await mgr.dispose();
  });

  test("manual host jobs survive repeat polls, skip disabled hosts and release each client", async () => {
    const home = await makeTempHome();
    const dispose = vi.fn(async () => {});
    const get = vi.fn(async () => ({ config: { providers: {} } }));
    const client = vi.fn(async () => ({ config: { get }, dispose }));
    const paseo = {
      ...makeFakePaseo(),
      hosts: {
        client,
        list: async () => ({
          self: { serverId: "home", label: "Home" },
          hosts: ["home", "saved", "paused", "down"].map((serverId) => ({
            serverId,
            enabled: serverId !== "paused",
            status: serverId === "down" ? "offline" : "online",
          })),
        }),
      },
    } as unknown as PaseoApi;
    const mgr = new CheckinManager({ paseoHome: () => home });
    const runId = mgr.beginFleetRun()!;
    const job = { runId, serverId: "saved", mode: "claim" as const };
    try {
      expect((await mgr.connectedHosts(paseo)).map((h) => h.serverId)).toEqual(["saved", "down"]);
      await expect(mgr.pollFleetJob(paseo, { ...job, serverId: "paused" })).rejects.toThrow();
      await expect(mgr.pollFleetJob(paseo, { ...job, serverId: "down" })).rejects.toThrow();
      const [one, two] = await Promise.all([
        mgr.pollFleetJob(paseo, job),
        mgr.pollFleetJob(paseo, job),
      ]);
      expect(one).toMatchObject({ snapshot: { serverId: "saved", status: "ok" } });
      expect(two).toEqual(one);
      expect(client).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
      mgr.endFleetRun(runId);
      await expect(mgr.pollFleetJob(paseo, job)).rejects.toThrow();
    } finally {
      await mgr.dispose();
    }
  });

  test("a failed scheduled discovery releases the host to an independent app connection", async () => {
    const home = await makeTempHome();
    const mgr = new CheckinManager({
      paseoHome: () => home,
      now: () => new Date("2026-12-06T03:00:00Z"),
      listAccounts: async () => makeListed([]),
    });
    const dispose = vi.fn(async () => {});
    const paseo = {
      ...makeFakePaseo(),
      hosts: {
        list: async () => ({
          self: { serverId: "home", label: "Home" },
          hosts: [{ serverId: "mac", enabled: true, status: "online" }],
        }),
        client: async () => ({
          config: {
            get: async () => {
              throw Error("connection lost");
            },
          },
          dispose,
        }),
      },
    } as unknown as PaseoApi;
    mgr.attachPaseo(paseo);
    try {
      await mgr.runScheduledTick();
      expect(dispose).toHaveBeenCalledOnce();
      expect(await mgr.reserveRemoteCheckin("mac")).toBeTruthy();
    } finally {
      await mgr.dispose();
    }
  });

  test("sweeps saved hosts without a client, isolates failures and releases remote clients", async () => {
    const home = await makeTempHome();
    const get = vi.fn(async () => ({ config: { providers: {} } }));
    const dispose = vi.fn(async () => undefined);
    const client = vi.fn(async (id: string) => {
      if (id === "bad") throw new Error("connection lost");
      return { config: { get }, dispose };
    });
    const paseo = {
      ...makeFakePaseo(),
      hosts: {
        client,
        list: async () => ({
          self: { serverId: "self", label: "Local" },
          hosts: ["self", "bad", "mac", "paused", "offline"].map((serverId) => ({
            serverId,
            enabled: serverId !== "paused",
            status: serverId === "offline" ? "offline" : "online",
          })),
        }),
      },
    } as unknown as PaseoApi;
    const mgr = new CheckinManager({
      paseoHome: () => home,
      now: () => new Date("2026-12-06T03:00:00Z"),
      listAccounts: async () => {
        throw new Error("local provider list unavailable");
      },
    });
    mgr.attachPaseo(paseo);
    await expect(mgr.runScheduledTick()).rejects.toThrow("local provider list unavailable");
    expect(client.mock.calls.flat()).toEqual(["bad", "mac"]);
    expect(get).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(await mgr.reserveRemoteCheckin("mac")).toBeNull();
    expect(await mgr.reserveRemoteCheckin("bad")).toBeTruthy();
    await mgr.dispose();
  });

  test("coalesces concurrent batch sweeps with single-flight protection", async () => {
    const home = await makeTempHome();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const executeCheckin = vi.fn(async (ctx: CheckinExecutionContext): Promise<AccountCheckinRecord> => {
      await gate;
      return {
        providerId: ctx.account.id,
        providerKind: "minimax",
        status: "claimed",
        checkedAt: "2026-12-06T03:00:00.000Z",
        dayKey: ctx.dayKey,
      };
    });

    const mgr = new CheckinManager({
      paseoHome: () => home,
      now: () => new Date("2026-12-06T03:00:00.000Z"),
      listAccounts: async () =>
        makeListed([makeAccount("minimax-code", { domesticPreset: "minimax-code", codebuddyRegion: null })]),
      executeCheckin,
      staggerMaxMs: 0,
      pollIntervalMs: 999_999,
      startupDelayMs: 999_999,
    });

    const fakePaseo = makeFakePaseo();
    const p1 = mgr.runCheckin(fakePaseo, { force: false });
    const p2 = mgr.runCheckin(fakePaseo, { force: false });
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(executeCheckin).toHaveBeenCalledTimes(1);
    expect(r1.results).toHaveLength(1);
    expect(r2.results).toHaveLength(1);
    await mgr.dispose();
  });

  test.each(["nested", "flat"])(
    "runs unattended scheduled ticks from %s disk config before any RPC attaches",
    async (layout) => {
      const home = await makeTempHome();
      const providers = {
        "minimax-code": {
          extends: "acp",
          label: "MiniMax Code",
          command: ["mcode", "acp"],
          env: { PASEO_ACP_PRESET: "minimax-code" },
        },
      };
      await writeFile(
        path.join(home, "config.json"),
        JSON.stringify(layout === "nested" ? { agents: { providers } } : { providers }),
      );

      const executeCheckin = vi.fn(
        async (ctx: CheckinExecutionContext): Promise<AccountCheckinRecord> => ({
          providerId: ctx.account.id,
          providerKind: "minimax",
          status: "claimed",
          checkedAt: "2026-12-06T03:00:00.000Z",
          dayKey: ctx.dayKey,
          rewardAmount: 400,
          rewardUnit: "credits",
        }),
      );

      const mgr = new CheckinManager({
        paseoHome: () => home,
        now: () => new Date("2026-12-06T03:00:00.000Z"),
        executeCheckin,
        staggerMaxMs: 0,
        pollIntervalMs: 999_999,
        startupDelayMs: 999_999,
        providerDeps: { homedir: () => home, env: {} },
      });
      mgr.start(); // No PaseoApi passed!
      const results = await mgr.runScheduledTick();
      expect(results).toHaveLength(1);
      expect(results[0]?.providerId).toBe("minimax-code");
      expect(results[0]?.status).toBe("claimed");
      await mgr.dispose();
    },
  );

  test("inspect mode records pending without setting lastSweepAt, allows subsequent claim, and preserves claimed delta on re-inspect", async () => {
    const home = await makeTempHome();
    const accounts = [
      makeAccount("workbuddy", { domesticPreset: "workbuddy" }),
      makeAccount("minimax-code", { domesticPreset: "minimax-code", codebuddyRegion: null }),
    ];

    let wbClaimed = false;
    const seenModes: Array<{ id: string; mode: string | undefined }> = [];
    const executeCheckin = vi.fn(async (ctx: CheckinExecutionContext): Promise<AccountCheckinRecord> => {
      seenModes.push({ id: ctx.account.id, mode: ctx.mode });
      if (ctx.account.id === "workbuddy") {
        if (ctx.mode === "inspect") {
          return wbClaimed
            ? {
                providerId: "workbuddy",
                providerKind: "codebuddy",
                status: "already_checked_in",
                checkedAt: "2026-12-06T03:10:00.000Z",
                dayKey: ctx.dayKey,
                balanceBefore: 620,
                balanceAfter: 620,
                balanceUnit: "credits",
              }
            : {
                providerId: "workbuddy",
                providerKind: "codebuddy",
                status: "pending",
                checkedAt: "2026-12-06T03:00:00.000Z",
                dayKey: ctx.dayKey,
                rewardAmount: 100,
                rewardUnit: "credits",
                balanceBefore: 500,
                balanceAfter: 500,
                balanceUnit: "credits",
              };
        }
        wbClaimed = true;
        return {
          providerId: "workbuddy",
          providerKind: "codebuddy",
          status: "claimed",
          checkedAt: "2026-12-06T03:05:00.000Z",
          dayKey: ctx.dayKey,
          rewardAmount: 100,
          rewardUnit: "credits",
          balanceBefore: 500,
          balanceAfter: 600,
          balanceUnit: "credits",
        };
      }
      return {
        providerId: "minimax-code",
        providerKind: "minimax",
        status: ctx.mode === "inspect" ? "pending" : "claimed",
        checkedAt: "2026-12-06T03:00:00.000Z",
        dayKey: ctx.dayKey,
        rewardAmount: 400,
        rewardUnit: "credits",
      };
    });

    const mgr = new CheckinManager({
      paseoHome: () => home,
      now: () => new Date("2026-12-06T03:00:00.000Z"),
      listAccounts: async () => makeListed(accounts),
      executeCheckin,
      staggerMaxMs: 0,
      pollIntervalMs: 999_999,
      startupDelayMs: 999_999,
    });
    const fakePaseo = makeFakePaseo();

    // Disable minimax-code for auto/claim sweeps; inspect should still query live status for it.
    await mgr.updateSettings({ accountId: "minimax-code", accountEnabled: false });

    const inspected = await mgr.runCheckin(fakePaseo, { mode: "inspect", force: true });
    expect(inspected.results.map((r) => `${r.providerId}:${r.status}`)).toEqual([
      "workbuddy:pending",
      "minimax-code:pending",
    ]);
    expect(inspected.state.lastSweepAt).toBeNull();

    // Subsequent claim sweep (force: false) DOES claim pending workbuddy and skips disabled minimax-code.
    const claimed = await mgr.runCheckin(fakePaseo, { mode: "claim", force: false });
    expect(claimed.results.map((r) => `${r.providerId}:${r.status}`)).toEqual(["workbuddy:claimed"]);
    expect(claimed.state.lastSweepAt).not.toBeNull();
    expect(claimed.state.records.workbuddy).toMatchObject({
      status: "claimed",
      balanceBefore: 500,
      balanceAfter: 600,
      rewardAmount: 100,
    });

    // Re-inspecting after claim preserves today's claimed status, balanceBefore, and rewardAmount while refreshing balanceAfter.
    const reInspected = await mgr.runCheckin(fakePaseo, { mode: "inspect", force: true });
    expect(reInspected.state.records.workbuddy).toMatchObject({
      status: "claimed",
      balanceBefore: 500,
      balanceAfter: 620,
      rewardAmount: 100,
      balanceUnit: "credits",
    });
    expect(seenModes.some((m) => m.id === "workbuddy" && m.mode === "inspect")).toBe(true);
    const forced = await mgr.runCheckin(fakePaseo, { mode: "claim", force: true });
    expect(forced.results.map((r) => r.providerId)).toContain("minimax-code");
    expect(forced.state.disabledAccountIds).toEqual(["minimax-code"]);
    await mgr.dispose();
  });

  test("persists multi-host fleet snapshots across restarts and retries errors on manual claim sweep", async () => {
    const home = await makeTempHome();
    let attempt = 0;
    const executeCheckin = vi.fn(async (ctx: CheckinExecutionContext): Promise<AccountCheckinRecord> => {
      attempt += 1;
      return {
        providerId: ctx.account.id,
        providerKind: "codebuddy",
        status: attempt === 1 ? "error" : "claimed",
        checkedAt: "2026-12-06T03:00:00.000Z",
        dayKey: ctx.dayKey,
        ...(attempt === 1 ? { message: "transient error" } : { rewardAmount: 100, rewardUnit: "credits" }),
      };
    });

    const mgr1 = new CheckinManager({
      paseoHome: () => home,
      now: () => new Date("2026-12-06T03:00:00.000Z"),
      listAccounts: async () => makeListed([makeAccount("workbuddy", { domesticPreset: "workbuddy" })]),
      executeCheckin,
      staggerMaxMs: 0,
      pollIntervalMs: 999_999,
      startupDelayMs: 999_999,
    });

    const fakePaseo = makeFakePaseo();
    const first = await mgr1.runCheckin(fakePaseo, { mode: "claim", force: false });
    expect(first.results[0]?.status).toBe("error");
    // Manual batch claim retries error immediately without needing force: true.
    const retry = await mgr1.runCheckin(fakePaseo, { mode: "claim", force: false });
    expect(retry.results[0]?.status).toBe("claimed");

    const saved = await mgr1.saveFleetSnapshot({
      checkedAt: "2026-12-06T03:05:00.000Z",
      hosts: [
        {
          serverId: "srv_idc",
          hostLabel: "IDC美国服务器",
          status: "ok",
          checkedAt: "2026-12-06T03:05:00.000Z",
          dayKey: "2026-12-06",
          records: [
            {
              providerId: "workbuddy",
              label: "WorkBuddy",
              providerKind: "codebuddy",
              status: "claimed",
              checkedAt: "2026-12-06T03:05:00.000Z",
              dayKey: "2026-12-06",
              rewardAmount: 100,
              rewardUnit: "credits",
              balanceBefore: 500,
              balanceAfter: 600,
              balanceUnit: "credits",
            },
          ],
        },
      ],
    });
    expect(saved.fleetLastRunAt).toBe("2026-12-06T03:05:00.000Z");
    expect(saved.fleetHosts?.srv_idc?.hostLabel).toBe("IDC美国服务器");
    await mgr1.dispose();

    const mgr2 = new CheckinManager({
      paseoHome: () => home,
      now: () => new Date("2026-12-06T03:10:00.000Z"),
    });
    const reloaded = await mgr2.getState();
    expect(reloaded.fleetLastRunAt).toBe("2026-12-06T03:05:00.000Z");
    expect(reloaded.fleetHosts?.srv_idc?.records[0]).toMatchObject({
      providerId: "workbuddy",
      status: "claimed",
      balanceBefore: 500,
      balanceAfter: 600,
    });
    await mgr2.dispose();
  });

  test("re-verifies legacy Qoder already_checked_in records without rewardAmount and corrects them to no_campaign", async () => {
    const home = await makeTempHome();
    const stateDir = path.join(home, "plugin-data", "provider-accounts");
    await mkdir(stateDir, { recursive: true });
    await writeFile(
      path.join(stateDir, "checkin-state.json"),
      JSON.stringify({
        version: 1,
        enabled: true,
        scheduleTime: "10:05",
        timezone: "Asia/Shanghai",
        disabledAccountIds: [],
        lastSweepAt: "2026-12-14T02:08:00.000Z",
        records: {
          qoder: {
            providerId: "qoder",
            providerKind: "qoder",
            status: "already_checked_in",
            checkedAt: "2026-12-14T02:08:00.000Z",
            dayKey: "2026-12-14",
            message: "Already checked in today.",
            dedupKey: "qoder:uid-free",
          },
        },
        fleetLastRunAt: null,
        fleetHosts: {},
      }),
    );

    const executeCheckin = vi.fn(async (ctx: CheckinExecutionContext): Promise<AccountCheckinRecord> => ({
      providerId: ctx.account.id,
      providerKind: "qoder",
      status: "no_campaign",
      checkedAt: "2026-12-14T03:00:00.000Z",
      dayKey: ctx.dayKey,
      balanceBefore: 500,
      balanceAfter: 500,
      balanceUnit: "credits",
      dedupKey: "qoder:uid-free",
      message: "No active Qoder check-in campaigns.",
    }));

    const mgr = new CheckinManager({
      paseoHome: () => home,
      now: () => new Date("2026-12-14T03:00:00.000Z"),
      listAccounts: async () =>
        makeListed([makeAccount("qoder", { domesticPreset: "qoder", codebuddyRegion: null })]),
      executeCheckin,
      staggerMaxMs: 0,
      pollIntervalMs: 999_999,
      startupDelayMs: 999_999,
    });

    const first = await mgr.runCheckin(makeFakePaseo(), { mode: "claim", force: false });
    expect(executeCheckin).toHaveBeenCalledTimes(1);
    expect(first.results[0]?.status).toBe("no_campaign");
    expect(first.state.records.qoder?.status).toBe("no_campaign");
    expect(first.state.records.qoder?.balanceAfter).toBe(500);

    // Once corrected to no_campaign, subsequent non-force runs do not re-query today.
    const second = await mgr.runCheckin(makeFakePaseo(), { mode: "claim", force: false });
    expect(second.results).toEqual([]);
    expect(executeCheckin).toHaveBeenCalledTimes(1);
    await mgr.dispose();
  });
});

test("manual and automatic runs reuse today's fleet result even after a restart", async () => {
  const home = await makeTempHome();
  const now = () => new Date("2026-12-06T04:00:00Z");
  const key = "trae-cn:42";
  const record: AccountCheckinRecord = {
    providerId: "trae-cn",
    providerKind: "trae-cn",
    status: "claimed",
    dedupKey: key,
    dayKey: "2026-12-06",
    checkedAt: now().toISOString(),
    rewardAmount: 30,
  };
  const saved = new CheckinManager({ paseoHome: () => home, now });
  await saved.saveFleetSnapshot({
    hosts: [
      {
        serverId: "mac",
        hostLabel: "Mac",
        status: "ok",
        records: [record],
        checkedAt: record.checkedAt,
        dayKey: record.dayKey,
      },
    ],
  });
  await saved.dispose();
  const mgr = new CheckinManager({
    paseoHome: () => home,
    now,
    listAccounts: async () => makeListed([makeAccount("trae", { domesticPreset: "trae" })]),
    executeCheckin: async ({ completedByDedupKey }) => ({
      ...record,
      providerId: "trae",
      status: completedByDedupKey?.has(key) ? "already_checked_in" : "error",
    }),
  });
  expect((await mgr.runScheduledTick())[0]?.status).toBe("already_checked_in");
  const manual = await mgr.runCheckin(makeFakePaseo(), { provider: "trae", force: true });
  expect(manual.results[0]?.status).toBe("already_checked_in");
  await mgr.dispose();
});

test("a click during a local startup sweep still runs the manual desktop phase and resumes scheduling", async () => {
  const home = await makeTempHome();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const list = vi.fn(async () => ({ self: { serverId: "center" }, hosts: [] }));
  const paseo = { ...makeFakePaseo(), hosts: { list } } as unknown as PaseoApi;
  const phases: string[] = [];
  const manager = new CheckinManager({
    paseoHome: () => home,
    now: () => new Date("2027-01-02T04:00:00Z"),
    listAccounts: async () =>
      makeListed([makeAccount("desktop-trae-cn", { domesticPreset: "custom-acp" })]),
    startupDelayMs: 999_999,
    executeCheckin: async ({ account, dayKey, manualFleet }) => {
      phases.push(manualFleet ? "desktop" : "scheduled");
      if (!manualFleet) await hold;
      return {
        providerId: account.id,
        providerKind: "trae-cn",
        status: manualFleet ? "claimed" : "error",
        checkedAt: "2027-01-02T04:00:00Z",
        dayKey,
        dedupKey: "trae-cn:current",
      };
    },
  });
  manager.start(paseo);
  const click = { requestId: "click" };
  try {
    const startup = manager.runScheduledTick();
    await vi.waitFor(() => expect(phases).toEqual(["scheduled"]));
    expect(manager.requestFleetRun(click)).toEqual({ waiting: true });
    release();
    await startup;
    expect(list).not.toHaveBeenCalled();
    const runId = manager.requestFleetRun(click);
    if (typeof runId !== "string") throw Error("Manual run was not granted");
    const result = await manager.pollFleetJob(paseo, { runId, mode: "claim" });
    expect(result?.results[0]?.status).toBe("claimed");
    manager.endFleetRun(runId);
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    expect(phases).toEqual(["scheduled", "desktop"]);
  } finally {
    release();
    await manager.dispose();
  }
});

test("a manual click gets the next turn after the sidebar finishes its current host", async () => {
  const home = await makeTempHome();
  const manager = new CheckinManager({
    paseoHome: () => home,
    now: () => new Date("2027-01-02T04:00:00Z"),
  });
  const click = { requestId: "click" };
  const sidebar = { requestId: "sidebar", background: true };
  try {
    const auto = manager.requestFleetRun(sidebar);
    expect(typeof auto).toBe("string");
    expect(await manager.reserveRemoteCheckin("high", String(auto))).toBeTruthy();
    expect(manager.requestFleetRun(click)).toEqual({ waiting: true });
    expect(await manager.reserveRemoteCheckin("low", String(auto))).toBeNull();
    manager.endFleetRun(String(auto));
    expect(manager.requestFleetRun(sidebar)).toBeNull();
    expect(manager.requestFleetRun({ requestId: "second" })).toBeNull();
    const manual = manager.requestFleetRun(click);
    expect(typeof manual).toBe("string");
    expect(manager.requestFleetRun(click)).toBe(manual);
    expect(manager.requestFleetRun({ requestId: "second" })).toBeNull();
    expect(await manager.reserveRemoteCheckin("low", String(auto))).toBeNull();
    manager.endFleetRun(String(manual));
    expect(await manager.reserveRemoteCheckin("low")).toBeTruthy();
  } finally {
    await manager.dispose();
  }
});

test("manual check-in waits for a daemon sweep and stops it before the next host", async () => {
  const home = await makeTempHome();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client = vi.fn(async () => {
    await hold;
    throw new Error("host disconnected");
  });
  const manager = new CheckinManager({
    paseoHome: () => home,
    now: () => new Date("2027-01-02T04:00:00Z"),
    listAccounts: async () => makeListed([]),
  });
  manager.attachPaseo({
    ...makeFakePaseo(),
    hosts: {
      client,
      list: async () => ({
        self: { serverId: "center" },
        hosts: ["high", "low"].map((serverId) => ({ serverId, enabled: true, status: "online" })),
      }),
    },
  } as unknown as PaseoApi);
  const click = { requestId: "click" };
  try {
    const tick = manager.runScheduledTick();
    await vi.waitFor(() => expect(client).toHaveBeenCalledOnce());
    expect(manager.requestFleetRun(click)).toEqual({ waiting: true });
    release();
    await tick;
    expect(client).toHaveBeenCalledOnce();
    const run = manager.requestFleetRun(click);
    expect(typeof run).toBe("string");
    manager.endFleetRun(String(run));
    await manager.runScheduledTick();
    expect(client).toHaveBeenCalledWith("low");
  } finally {
    release();
    await manager.dispose();
  }
});

test("a disconnected window cannot release a daemon job that is still saving its result", async () => {
  const home = await makeTempHome();
  let time = Date.parse("2027-01-02T04:00:00Z");
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const manager = new CheckinManager({ paseoHome: () => home, now: () => new Date(time) });
  const paseo = {
    ...makeFakePaseo(),
    hosts: {
      list: async () => {
        await hold;
        return { self: { serverId: "center" }, hosts: [] };
      },
    },
  } as unknown as PaseoApi;
  try {
    const runId = String(manager.requestFleetRun({ requestId: "window" }));
    const job = manager.pollFleetJob(paseo, { runId, serverId: "remote", mode: "claim" });
    time += 60_000;
    const click = { requestId: "next" };
    expect(manager.requestFleetRun(click)).toEqual({ waiting: true });
    release();
    await expect(job).rejects.toThrow("Connected host unavailable");
    expect(typeof manager.requestFleetRun(click)).toBe("string");
  } finally {
    release();
    await manager.dispose();
  }
});

test("only a live client can renew its reservation and abandoned requests expire", async () => {
  const home = await makeTempHome();
  let time = Date.parse("2027-01-02T04:00:00Z");
  const manager = new CheckinManager({ paseoHome: () => home, now: () => new Date(time) });
  try {
    const auto = String(manager.requestFleetRun({ requestId: "sidebar", background: true }));
    expect(manager.requestFleetRun({ requestId: "closed" })).toEqual({ waiting: true });
    time += 30_000;
    expect(manager.renewFleetRun(auto)).toBe(true);
    time += 20_000;
    const click = { requestId: "next" };
    expect(manager.requestFleetRun(click)).toEqual({ waiting: true });
    time += 30_000;
    expect(manager.renewFleetRun(auto)).toBe(false);
    const next = manager.requestFleetRun(click);
    expect(typeof next).toBe("string");
    expect(next).not.toBe(auto);
    manager.endFleetRun(auto);
    expect(manager.renewFleetRun(String(next))).toBe(true);
  } finally {
    await manager.dispose();
  }
});

test("only one client sweeps the fleet, and a disconnected client cannot stall the next schedule", async () => {
  const home = await makeTempHome();
  let now = new Date("2026-12-06T03:00:00Z");
  const listAccounts = vi.fn(async () => makeListed([]));
  const manager = new CheckinManager({ paseoHome: () => home, now: () => now, listAccounts });
  const first = manager.beginFleetRun();
  expect(first).toBeTruthy();
  expect(manager.beginFleetRun()).toBeNull();
  await manager.runScheduledTick();
  expect(listAccounts).not.toHaveBeenCalled();
  now = new Date("2026-12-06T03:15:00Z");
  const next = manager.beginFleetRun();
  expect(next).toBeTruthy();
  manager.endFleetRun(first!);
  expect(manager.beginFleetRun()).toBeNull();
  manager.endFleetRun(next!);
  await manager.runScheduledTick();
  expect(listAccounts).toHaveBeenCalledOnce();
  await manager.dispose();
});

test("a shared replica identifies its source before scheduling another computer", async () => {
  const home = await makeTempHome();
  await writeFile(
    path.join(home, "config.json"),
    JSON.stringify({
      plugins: {
        "provider-accounts": { distribution: { kind: "replica", sourceServerId: "owner" } },
      },
    }),
  );
  const manager = new CheckinManager({
    paseoHome: () => home,
    now: () => new Date("2026-12-19T03:00:00Z"),
  });
  expect(await manager.reserveRemoteCheckin("win")).toMatchObject({ replicaOf: "owner" });
  await manager.dispose();
});

test("a headless scheduler acquires its plugin session once before listing connected hosts", async () => {
  const home = await makeTempHome();
  const list = vi.fn(async () => ({ self: { serverId: "source" }, hosts: [] }));
  const paseo = { ...makeFakePaseo(), hosts: { list } } as unknown as PaseoApi;
  const requestContext = vi.fn(async () => {
    manager.attachPaseo(paseo);
  });
  const manager = new CheckinManager({
    paseoHome: () => home,
    now: () => new Date("2026-12-19T03:00:00Z"),
    listAccounts: async () => makeListed([]),
    requestContext,
    startupDelayMs: 999_999,
  });
  manager.start();
  try {
    await manager.runScheduledTick();
    await manager.runScheduledTick();
    expect(requestContext).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    await manager.dispose();
  }
});

test("the scheduler catches up after an interrupted desktop sweep without opening a window", async () => {
  const home = await makeTempHome();
  let time = Date.parse("2027-01-02T03:57:00Z");
  const now = () => new Date(time);
  const account = makeAccount("desktop-trae-cn", { domesticPreset: "custom-acp" });
  const mgr = new CheckinManager({
    paseoHome: () => home,
    now,
    listAccounts: async () => makeListed([account]),
    executeCheckin: async ({ manualFleet, scheduled, dayKey }) => ({
      providerId: account.id,
      providerKind: "trae-cn",
      dayKey,
      checkedAt: now().toISOString(),
      dedupKey: "trae-cn:current",
      status: scheduled && !manualFleet ? "claimed" : "error",
    }),
  });
  try {
    const first = await mgr.runCheckin(makeFakePaseo(), { force: true });
    expect(first.results[0]?.status).toBe("error");
    time += 4 * 60_000;
    expect(await mgr.runScheduledTick()).toEqual([]);
    time += 60_000;
    expect((await mgr.runScheduledTick())[0]?.status).toBe("claimed");
    expect(await mgr.runScheduledTick()).toEqual([]);
  } finally {
    await mgr.dispose();
  }
});

test("a scheduled sweep resolves a changed login behind the same desktop provider", async () => {
  const home = await makeTempHome();
  let now = new Date("2026-12-06T03:00:00Z");
  let login = "trae-cn:one";
  const mgr = new CheckinManager({
    paseoHome: () => home,
    now: () => now,
    listAccounts: async () => makeListed([makeAccount("desktop-trae-cn", { domesticPreset: "custom-acp" })]),
    executeCheckin: async ({ account, dayKey, completedByDedupKey }) => ({
      providerId: account.id,
      providerKind: "trae-cn",
      status: completedByDedupKey?.has(login) ? "already_checked_in" : "claimed",
      dedupKey: login,
      checkedAt: now.toISOString(),
      dayKey,
    }),
  });
  try {
    expect((await mgr.runScheduledTick())[0]?.dedupKey).toBe(login);
    expect(await mgr.runScheduledTick()).toEqual([]);
    login = "trae-cn:two";
    now = new Date("2026-12-06T04:00:00Z");
    expect((await mgr.runScheduledTick())[0]).toMatchObject({ dedupKey: login, status: "claimed" });
    now = new Date("2026-12-06T05:00:00Z");
    expect((await mgr.runScheduledTick())[0]?.status).toBe("already_checked_in");
  } finally {
    await mgr.dispose();
  }
});

test("only a forced manual fleet claim enables in-host desktop provisioning", async () => {
  const home = await makeTempHome();
  const flags: boolean[] = [];
  const mgr = new CheckinManager({
    paseoHome: () => home,
    now: () => new Date("2026-12-06T03:00:00Z"),
    listAccounts: async () => makeListed([makeAccount("desktop-trae-cn", { domesticPreset: "custom-acp" })]),
    executeCheckin: async ({ account, manualFleet, dayKey }) => {
      flags.push(manualFleet === true);
      return {
        providerId: account.id, providerKind: "trae-cn", status: "pending",
        checkedAt: "2026-12-06T03:00:00Z", dayKey,
      };
    },
  });
  try {
    await mgr.runScheduledTick();
    await mgr.runCheckin(makeFakePaseo(), { mode: "inspect", force: true });
    await mgr.runCheckin(makeFakePaseo(), { provider: "desktop-trae-cn", force: true });
    await mgr.runCheckin(makeFakePaseo(), { mode: "claim", force: true });
    expect(flags).toEqual([false, false, false, true]);
  } finally {
    await mgr.dispose();
  }
});

test("a manual fleet claim checks the local TRAE desktop before other providers", async () => {
  const home = await makeTempHome();
  const order: string[] = [];
  const mgr = new CheckinManager({
    paseoHome: () => home,
    listAccounts: async () => makeListed([
      makeAccount("workbuddy"), makeAccount("desktop-trae-cn", { domesticPreset: "custom-acp" }),
    ]),
    executeCheckin: async ({ account, dayKey }) => {
      order.push(account.id);
      return {
        providerId: account.id, providerKind: account.id === "workbuddy" ? "codebuddy" : "trae-cn",
        status: "pending", checkedAt: new Date().toISOString(), dayKey,
      };
    },
  });
  try {
    await mgr.runCheckin(makeFakePaseo(), { mode: "claim", force: true });
    expect(order).toEqual(["desktop-trae-cn", "workbuddy"]);
    order.length = 0;
    await mgr.runCheckin(makeFakePaseo(), { mode: "claim", force: true, skipDesktop: true });
    expect(order).toEqual(["workbuddy"]);
    order.length = 0;
    await mgr.runCheckin(makeFakePaseo(), { mode: "inspect", force: true, skipDesktop: true });
    expect(order).toContain("desktop-trae-cn");
  } finally {
    await mgr.dispose();
  }
});

test.each(["manual", "scheduled"])(
  "%s WorkBuddy recovers a new CLI login after expiry with one claim across aliases",
  async (mode) => {
    const home = await makeTempHome();
    let at = Date.parse("2027-01-01T03:00:00Z");
    const now = () => new Date(at);
    const login = (accessToken: string) => ({
      account: { type: "personal", uid: "low" },
      auth: { domain: "www.codebuddy.cn", accessToken },
    });
    const dir = path.join(home, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth");
    await mkdir(dir, { recursive: true });
    const cli = path.join(dir, "Tencent-Cloud.coding-copilot.info");
    await writeFile(cli, JSON.stringify(login("old")));
    const paseo = makeFakePaseo({
      workbuddy2: {
        env: {
          PASEO_ACP_PRESET: "workbuddy",
          PASEO_ACCOUNT_LOGIN: JSON.stringify({
            provider: "workbuddy",
            version: 1,
            session: login("old"),
          }),
        },
      },
      "codebuddy-code": { enabled: true },
    });
    const claims: string[] = [];
    const manager = new CheckinManager({
      paseoHome: () => home,
      now,
      staggerMaxMs: 0,
      listAccounts: async () =>
        makeListed([
          makeAccount("workbuddy2"),
          makeAccount("codebuddy-code", { domesticPreset: "codebuddy" }),
        ]),
      providerDeps: {
        homedir: () => home,
        platform: "win32",
        env: {},
        now,
        httpRequest: async ({ url, headers }) => {
          const token = headers?.Authorization;
          if (url.endsWith("daily-checkin")) claims.push(token ?? "");
          const status = token === "Bearer new" ? 200 : 401;
          const data = url.endsWith("daily-checkin")
            ? { credit: 100 }
            : { active: true, today_checked_in: false, daily_credit: 100 };
          return { status, isChallenge: false, rawText: "", body: { code: 0, data } };
        },
      },
    });
    manager.attachPaseo(paseo);
    const sweep = async () =>
      mode === "scheduled"
        ? manager.runScheduledTick()
        : (await manager.runCheckin(paseo, { force: true })).results;
    try {
      const before = await sweep();
      expect(before.length).toBeGreaterThanOrEqual(2);
      expect(before.every((record) => record.status === "auth_expired")).toBe(true);
      await writeFile(cli, JSON.stringify(login("new")));
      if (mode === "scheduled") {
        at += 60_000;
        expect(await sweep()).toEqual([]);
        at += 4 * 60_000;
      }
      const after = await sweep();
      expect(after.map((record) => record.status)).toContain("claimed");
      expect(
        after.every(
          (record) => record.status === "claimed" || record.status === "already_checked_in",
        ),
      ).toBe(true);
      await sweep();
      expect(claims).toEqual(["Bearer new"]);
    } finally {
      await manager.dispose();
    }
  },
);
