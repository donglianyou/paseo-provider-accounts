import { spawnSync } from "node:child_process";
import { QueryClient } from "@tanstack/react-query";
import { accountListOptions, accountLoadErrorKey, accountPageNotice } from "./account-loading";
import { createCipheriv } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const { mockClient, getPaseoClientMock } = vi.hoisted(() => {
  const mockClient = {
    config: {
      get: vi.fn(),
      patch: vi.fn(),
    },
    providers: {
      refresh: vi.fn(),
      snapshot: vi.fn(),
    },
    workspaces: {
      list: vi.fn(),
    },
    projects: {
      list: vi.fn(),
    },
    terminals: {
      create: vi.fn(),
    },
  };
  return {
    mockClient,
    getPaseoClientMock: vi.fn((_serverId?: string) => mockClient),
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  getPaseoClient: getPaseoClientMock,
}));

import {
  RELAY_CHECKIN_TOKEN_ENV,
  RELAY_CHECKIN_USER_ENV,
  type CheckinStateOutput,
  type FleetAccountCheckinEntry,
  type ManagedAccount,
  type ListAccountsOutput,
} from "../shared/contracts";
import { utf8ToBase64 } from "../shared/encoding";
import { buildRuntimeBundle } from "../server/runtime-bundle";
import {
  clearStagedRuntimeCache,
  stageRuntimeBundleViaPaseoClient,
} from "./remote-exec";
import {
  acquireFleetRun,
  buildDedupSeedFromState,
  fleetCheckinHosts,
  formatLocalDayKey,
  discoverFleetCheckinCatalog,
  mergeHostCheckinRecords,
  runFleetCheckin,
  readRemoteCheckinAccounts,
  runScheduledRemoteCheckin,
  runRemoteHostCheckinViaPaseoClient,
} from "./remote-checkin";

test("one click waits for background work and keeps the same lease through slow desktop calls", async () => {
  vi.useFakeTimers();
  try {
    const begin = vi
      .fn()
      .mockResolvedValueOnce({ waiting: true })
      .mockResolvedValueOnce({ waiting: true })
      .mockResolvedValue("manual");
    const renew = vi.fn(async () => true);
    const end = vi.fn(async () => ({}));
    const onWaiting = vi.fn();
    const pending = acquireFleetRun(
      { begin, renew, end },
      { onWaiting, timeoutMessage: "timeout" },
    );
    await vi.advanceTimersByTimeAsync(2000);
    const run = await pending;
    expect(run?.runId).toBe("manual");
    expect(onWaiting).toHaveBeenCalledOnce();
    expect(begin).toHaveBeenCalledTimes(3);
    expect(begin.mock.calls[0]![0].background).toBe(false);
    expect(begin.mock.calls[2]![0]).toEqual(begin.mock.calls[0]![0]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(renew).toHaveBeenCalledTimes(6);
    await run?.release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(renew).toHaveBeenCalledTimes(6);
    expect(end).toHaveBeenCalledExactlyOnceWith({ runId: "manual" });
  } finally {
    vi.useRealTimers();
  }
});

test("a stalled background host times out visibly without submitting a check-in", async () => {
  vi.useFakeTimers();
  try {
    const begin = vi.fn(async () => ({ waiting: true as const }));
    const end = vi.fn();
    const renew = vi.fn();
    const onWaiting = vi.fn();
    const pending = acquireFleetRun(
      { begin, renew, end },
      { onWaiting, timeoutMessage: "timeout" },
    );
    const result = expect(pending).rejects.toThrow("timeout");
    await vi.advanceTimersByTimeAsync(300_000);
    await result;
    expect(onWaiting).toHaveBeenCalledOnce();
    expect(end).not.toHaveBeenCalled();
    expect(renew).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAccount(overrides: Partial<ManagedAccount>): ManagedAccount {
  return {
    id: "workbuddy",
    label: "WorkBuddy",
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

function onlyWindowsLogins(accounts?: { nativeLogin?: boolean; id: string }[]) {
  if (!accounts?.length || !accounts.every((account) => account.nativeLogin)) return false;
  expect(accounts).toHaveLength(1);
  expect(["desktop-workbuddy", "cli-minimax-code"]).toContain(accounts[0]?.id);
  return true;
}

describe("remote check-in client & standalone runner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearStagedRuntimeCache();
    getPaseoClientMock.mockImplementation(() => mockClient);
    mockClient.config.get.mockResolvedValue({ config: { providers: {} } });
    mockClient.config.patch.mockResolvedValue({ config: { providers: {} } });
    mockClient.providers.refresh.mockResolvedValue(undefined);
    mockClient.providers.snapshot.mockResolvedValue({ entries: [] });
    mockClient.workspaces.list.mockResolvedValue({ entries: [] });
    mockClient.projects.list.mockResolvedValue({ entries: [] });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("a failed runtime transfer can recover in the same click before any account is run", async () => {
    const stage = vi.fn(async () => {}).mockRejectedValueOnce(new Error("interrupted transfer"));
    let response: { provider: string; error: string } | undefined;
    const ran: string[] = [];
    const dayKey = "2027-01-02";
    mockClient.config.patch.mockImplementation(async ({ providers }) => {
      for (const [provider, { env }] of Object.entries<{ env: Record<string, string> }>(
        providers ?? {},
      )) {
        const payload = JSON.parse(Buffer.from(env.PASEO_CK_DATA!, "base64").toString());
        const id = payload.accounts[0].id;
        const ready = stage.mock.calls.length > 1;
        if (ready) ran.push(id);
        const result = ready
          ? [
              {
                providerId: id,
                providerKind: "codebuddy",
                dayKey,
                checkedAt: new Date().toISOString(),
                status: "claimed",
              },
            ]
          : { needsRuntime: true };
        response = {
          provider,
          error: env.PASEO_CK_B + utf8ToBase64(JSON.stringify(result)) + env.PASEO_CK_E,
        };
      }
    });
    mockClient.providers.snapshot.mockImplementation(async () => ({
      entries: response ? [response] : [],
    }));
    const records = await runRemoteHostCheckinViaPaseoClient({
      serverId: "low",
      hostLabel: "Low",
      accounts: ["workbuddy", "workbuddy2"].map((id) => makeAccount({ id })),
      dayKey,
      timezone: "Asia/Shanghai",
      mode: "claim",
      ensureRuntime: stage,
    });
    expect(ran).toEqual(["workbuddy", "workbuddy2"]);
    expect(records.map((r) => r.status)).toEqual(["claimed", "claimed"]);
    expect(stage).toHaveBeenCalledTimes(2);
  });

  test("a replayed scheduled probe cannot replace today's receipts on a standalone host", async () => {
    const { runRemoteCheckinOnHost } = await import("../server/remote-checkin.mjs");
    const home = await makeTempDir("replayed-checkin-");
    const dir = path.join(home, "plugin-data", "provider-accounts");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(home, "config.json"), "{}");
    const file = path.join(dir, "checkin-remote.json");
    const saved = JSON.stringify({ workbuddy: { dayKey: "2027-01-02", status: "claimed" } });
    await writeFile(file, saved);
    const deps = {
      now: () => new Date("2027-01-01T16:01:00Z"),
      env: {},
      homedir: () => home,
      httpRequest: vi.fn(),
    };
    const payload = {
      scheduledBy: "source",
      dayKey: "2027-01-01",
      timezone: "Asia/Shanghai",
      mode: "claim" as const,
      accounts: [{ id: "minimax-code", kind: "domestic-acp", domesticPreset: "minimax-code" }],
    };
    expect(await runRemoteCheckinOnHost(home, payload, deps)).toEqual([]);
    const nonce = (deps.now().getTime() - 20 * 60_000).toString(36) + "testid";
    const current = { ...payload, scheduledBy: undefined, dayKey: "2027-01-02" };
    const stale = { ...deps, env: { PASEO_CK_B: "PASEO_CK_B_" + nonce + ":" } };
    expect(await runRemoteCheckinOnHost(home, current, stale)).toEqual([]);
    const expired = { ...current, expiresAt: deps.now().getTime() - 1 };
    expect(await runRemoteCheckinOnHost(home, expired, deps)).toEqual([]);
    expect(await readFile(file, "utf8")).toBe(saved);
    expect(deps.httpRequest).not.toHaveBeenCalled();
  });

  test("a claim cleans up only expired plugin check-in probes and expires its own command", async () => {
    const old = (Date.now() - 86_400_000).toString(36) + "abcdef";
    const fresh = Date.now().toString(36) + "abcdef";
    const helper = {
      label: "Temporary Provider Accounts sync",
      extends: "acp",
      command: [
        "node.exe",
        "--input-type=module",
        "-e",
        "runRemoteCheckinOnHost(process.env.PASEO_CK_DATA)",
      ],
      env: {
        PASEO_CK_B: "PASEO_CK_B_" + old + ":",
        PASEO_CK_E: ":PASEO_CK_E_" + old,
        PASEO_CK_DATA: utf8ToBase64("{}"),
      },
    };
    const expired = "paseo-checkin-" + old;
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          [expired]: helper,
          ["paseo-checkin-" + fresh]: helper,
          [expired.slice(0, -1) + "x"]: { ...helper, command: ["custom"] },
          [expired.slice(0, -1) + "z"]: { ...helper, label: "Custom" },
          custom: helper,
        },
      },
    });
    let response: { provider: string; error: string } | undefined;
    const removed: string[] = [];
    let expiresAt = 0;
    mockClient.config.patch.mockImplementation(async ({ providers, removeProviders }) => {
      removed.push(...(removeProviders ?? []));
      for (const [provider, { env }] of Object.entries<{ env: Record<string, string> }>(
        providers ?? {},
      )) {
        const payload = JSON.parse(Buffer.from(env.PASEO_CK_DATA!, "base64").toString());
        expiresAt = payload.expiresAt;
        response = { provider, error: env.PASEO_CK_B + utf8ToBase64("[]") + env.PASEO_CK_E };
      }
    });
    mockClient.providers.snapshot.mockImplementation(async () => ({ entries: [response] }));
    await runRemoteHostCheckinViaPaseoClient({
      serverId: "high",
      hostLabel: "High",
      accounts: [makeAccount({ id: "workbuddy" })],
      dayKey: "2027-01-02",
      timezone: "Asia/Shanghai",
      mode: "claim",
    });
    expect(removed[0]).toBe(expired);
    expect(removed).toHaveLength(2);
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
  });

  test.each([undefined, "source"])(
    "discovers standalone Windows logins without a plugin (%s)",
    async (source) => {
      mockClient.config.get.mockResolvedValue({ config: { providers: {} } });
      mockClient.projects.list.mockResolvedValue({ projects: [{ rootPath: "C:/work" }] });
      const accounts = await readRemoteCheckinAccounts("win", source);
      expect(accounts.map((a) => a.id)).toEqual(["desktop-workbuddy", "cli-minimax-code"]);
      expect(mockClient.config.patch).not.toHaveBeenCalled();
    },
  );

  test("separates isolated profiles from default logins and ignores temporary helper providers", async () => {
    const providers = {
      workbuddy: {
        extends: "acp",
        env: { PASEO_ACP_PRESET: "workbuddy", PASEO_ACCOUNT_LOGIN: "copy" },
      },
      "minimax-code-2": {
        extends: "acp",
        env: { PASEO_ACP_PRESET: "minimax-code", MINIMAX_DATA_DIR: "C:/mm2" },
      },
      "paseo-checkin-temp": {
        extends: "acp",
        label: "Temporary Provider Accounts sync",
        command: ["node.exe", "--input-type=module", "-e", "/* workbuddy */"],
      },
    };
    mockClient.config.get.mockResolvedValue({ config: { providers } });
    mockClient.providers.snapshot.mockResolvedValue({
      entries: [{ provider: "workbuddy-auth-sync-x", label: "WorkBuddy Auth Sync" }],
    });
    const accounts = await readRemoteCheckinAccounts("win");
    expect(accounts.map((a) => a.id)).toEqual([
      "workbuddy",
      "minimax-code-2",
      "desktop-workbuddy",
      "cli-minimax-code",
    ]);
    const home = await makeTempDir("isolated-profiles-");
    const { hasNativeCheckinLogin } = await import("../server/remote-checkin.mjs");
    const deps = { platform: "win32" as const, homedir: () => home, env: {} };
    await mkdir(path.join(home, ".minimax"));
    await writeFile(
      path.join(home, ".minimax", "auth.json"),
      JSON.stringify({ accessToken: "test" }),
    );
    await mkdir(path.join(home, ".workbuddy", "auth"), { recursive: true });
    await writeFile(
      path.join(home, ".workbuddy", "auth", "workbuddy-desktop.info"),
      JSON.stringify({ account: { uid: "one" }, auth: { accessToken: "test" } }),
    );
    for (const account of accounts.filter((a) => a.nativeLogin)) {
      expect(await hasNativeCheckinLogin(account, deps, providers)).toBe(true);
      expect(
        await hasNativeCheckinLogin(account, deps, {
          ...providers,
          [account.domesticPreset!]: { enabled: false },
        }),
      ).toBe(false);
    }
  });

  test("one click covers daemon-only and app-only hosts, preferring direct connections", async () => {
    const host = (serverId: string, status = "online") => ({ serverId, status, label: serverId });
    const hosts = fleetCheckinHosts(
      [host("center"), host("both"), host("app"), host("fallback", "offline")],
      [host("center"), host("both"), host("daemon"), host("fallback"), host("down", "offline")],
      "center",
    );
    const runConnectedHost = vi.fn(async (serverId: string) => {
      if (serverId === "fallback") throw Error("unavailable");
      const record = {
        providerId: "workbuddy",
        providerKind: "codebuddy" as const,
        dayKey: "2027-01-01",
        checkedAt: new Date().toISOString(),
        status: "claimed" as const,
      };
      return {
        results: [record],
        snapshot: {
          serverId,
          hostLabel: serverId,
          dayKey: record.dayKey,
          status: "ok" as const,
          checkedAt: record.checkedAt,
          records: [record],
        },
      };
    });
    const state = {
      enabled: true,
      scheduleTime: "10:05",
      timezone: "Asia/Shanghai",
      todayKey: "2027-01-01",
      lastSweepAt: null,
      nextRunAt: null,
      records: {},
      disabledAccountIds: [],
    };
    mockClient.config.get.mockResolvedValue({ config: {} });
    const fleet = await runFleetCheckin({
      hosts,
      pluginHostId: "center",
      pluginHostLabel: "center",
      activeHostId: "center",
      activeHostAccounts: [],
      mode: "claim",
      currentState: state,
      runConnectedHost,
      ensureRuntime: async () => {},
      listLocalAccounts: async () => ({ accounts: [] }),
      runLocalCheckin: async () => ({ state, results: [] }),
    });
    expect(fleet.hosts.map((h) => [h.serverId, h.status])).toEqual([
      ["center", "ok"],
      ["both", "ok"],
      ["app", "ok"],
      ["fallback", "error"],
      ["daemon", "ok"],
      ["down", "offline"],
    ]);
    expect(runConnectedHost.mock.calls.flat()).toEqual(["fallback", "daemon"]);
    expect(fleet.allResults.map((r) => r.providerId)).toEqual(["workbuddy"]);
    expect(getPaseoClientMock.mock.calls.flat()).not.toContain("daemon");
  });

  test.each([
    { scheduledBy: undefined, terminal: false },
    { scheduledBy: "source", terminal: false },
    { scheduledBy: "source", terminal: true },
  ])(
    "keeps later accounts after a one-shot timeout ($scheduledBy, terminal $terminal)",
    async ({ scheduledBy, terminal }) => {
      if (terminal) {
        mockClient.workspaces.list.mockResolvedValue({
          entries: [{ id: "w1", workspaceDirectory: "/work" }],
        });
        mockClient.terminals.create.mockRejectedValue(Error("Terminal unavailable"));
      }
      const dayKey = "2027-01-01";
      const seen: string[] = [];
      const ensureRuntime = vi.fn(async () => {});
      let response: { provider: string; error: string } | undefined;
      mockClient.config.get.mockResolvedValue({ config: {} });
      mockClient.config.patch.mockImplementation(async ({ providers }) => {
        for (const [provider, { env }] of Object.entries<{ env: Record<string, string> }>(
          providers ?? {},
        )) {
          const input = JSON.parse(Buffer.from(env.PASEO_CK_DATA!, "base64").toString());
          const ids: string[] = [];
          for (const account of input.accounts) ids.push(account.id);
          seen.push(...ids);
          if (ids.includes("workbuddy-b")) throw Error("Provider timed out");
          const result = [
            {
              providerId: ids[0],
              providerKind: "codebuddy",
              dayKey,
              checkedAt: new Date().toISOString(),
              status: "claimed",
            },
          ];
          response = {
            provider,
            error: env.PASEO_CK_B + utf8ToBase64(JSON.stringify(result)) + env.PASEO_CK_E,
          };
        }
      });
      mockClient.providers.snapshot.mockImplementation(async () => ({
        entries: response ? [response] : [],
      }));
      const results = await runRemoteHostCheckinViaPaseoClient({
        serverId: "empty",
        hostLabel: "Empty",
        dayKey,
        timezone: "Asia/Shanghai",
        accounts: ["workbuddy-a", "workbuddy-b", "workbuddy-c"].map((id) => makeAccount({ id })),
        scheduledBy,
        ensureRuntime,
      });
      expect(seen).toEqual(["workbuddy-a", "workbuddy-b", "workbuddy-c"]);
      expect(results.map((r) => r.status)).toEqual(["claimed", "error", "claimed"]);
      expect(ensureRuntime).toHaveBeenCalledOnce();
    },
  );

  test("scheduled discovery follows replica ownership even for a custom installation path", async () => {
    const distribution = { kind: "replica", sourceServerId: "owner" };
    mockClient.config.get.mockResolvedValue({
      config: {
        plugins: { "provider-accounts": { distribution, path: "/custom/accounts" } },
        providers: { workbuddy: { enabled: true } },
      },
    });
    expect(await readRemoteCheckinAccounts("mac", "owner")).toMatchObject([{ id: "workbuddy" }]);
    expect(await readRemoteCheckinAccounts("mac", "other")).toEqual([]);
    distribution.sourceServerId = "other";
    expect(await readRemoteCheckinAccounts("mac", "owner")).toEqual([]);
  });

  test("Windows without providers discovers real desktop and CLI logins only on the target", async () => {
    const { runRemoteCheckinOnHost } = await import("../server/remote-checkin.mjs");
    const home = await makeTempDir("native-windows-");
    const plugin = {
      path: "C:/plugin-distribution/replicas/provider-accounts/v1",
      distribution: { kind: "replica", sourceServerId: "source" },
    };
    const config = { plugins: { "provider-accounts": plugin }, providers: {} };
    await writeFile(path.join(home, "config.json"), JSON.stringify(config));
    mockClient.config.get.mockResolvedValue({ config });
    const accounts = await readRemoteCheckinAccounts("low", "source");
    expect(accounts.map((a) => a.id)).toEqual(["desktop-workbuddy", "cli-minimax-code"]);
    const dayKey = "2026-12-12";
    const now = () => new Date(dayKey + "T04:00:00Z");
    const payload = { scheduledBy: "source", dayKey, accounts };
    const submissions: string[] = [];
    const deps = {
      homedir: () => home,
      env: {},
      platform: "win32" as const,
      now,
      httpRequest: vi.fn(async ({ url }: { url: string }) => {
        let body: unknown = {
          code: 0,
          data: { active: true, today_checked_in: submissions.includes("wb"), daily_credit: 100 },
        };
        if (url.includes("daily-checkin")) {
          submissions.push("wb");
          body = { code: 0, data: { credit: 100 } };
        }
        if (url.includes("/signin/claim")) {
          submissions.push("mm");
          body = { data: { claim_result: 1, points: 200 } };
        }
        if (url.includes("/user/info")) body = { data: { userInfo: { realUserID: "mm" } } };
        if (url.includes("/signin/status"))
          body = {
            data: {
              days: [{ is_today: true, status: submissions.includes("mm") ? 3 : 2, points: 200 }],
            },
          };
        return { status: 200, body, rawText: "", isChallenge: false };
      }),
    };
    expect(await runRemoteCheckinOnHost(home, payload, deps)).toEqual([]);
    const desktop = path.join(home, ".workbuddy", "auth");
    const cli = path.join(home, ".minimax");
    await mkdir(desktop, { recursive: true });
    await mkdir(cli);
    await writeFile(
      path.join(desktop, "workbuddy-desktop.info"),
      JSON.stringify({
        account: { uid: "wb", type: "personal" },
        auth: { domain: "www.workbuddy.cn", accessToken: "desktop-secret" },
      }),
    );
    await writeFile(path.join(cli, "auth.json"), JSON.stringify({ accessToken: "cli-secret" }));
    const state = path.join(home, "plugin-data", "provider-accounts", "checkin-state.json");
    await writeFile(state, JSON.stringify({ disabledAccountIds: ["cli-minimax-code"] }));
    expect(await runRemoteCheckinOnHost(home, { ...payload, scheduledBy: "other" }, deps)).toEqual(
      [],
    );
    expect(await runRemoteCheckinOnHost(home, payload, deps)).toMatchObject([
      { providerId: "desktop-workbuddy", status: "claimed" },
    ]);
    expect(submissions).toEqual(["wb"]);
    const results = await runRemoteCheckinOnHost(home, { accounts, dayKey }, deps);
    expect(results.map((r) => r.status)).toEqual(["already_checked_in", "claimed"]);
    expect(submissions).toEqual(["wb", "mm"]);
    await runRemoteCheckinOnHost(home, { accounts, dayKey }, deps);
    expect(submissions).toEqual(["wb", "mm"]);
    expect(results.map((r) => r.dedupKey)).toEqual(["codebuddy:wb", "minimax:cn:mm"]);
    expect(JSON.stringify(results)).not.toContain("secret");
    expect(
      await readFile(path.join(path.dirname(state), "checkin-remote.json"), "utf8"),
    ).not.toContain("secret");
    mockClient.config.get.mockResolvedValue({
      config: {
        ...config,
        providers: {
          workbuddy: { enabled: false },
          "minimax-code": { enabled: false },
        },
      },
    });
    expect(await readRemoteCheckinAccounts("low")).toEqual([]);
    expect(mockClient.config.patch).not.toHaveBeenCalled();
  });

  test("reads the same host without repairs while the upgraded plugin is unavailable, then retries RPC", async () => {
    const cache = new QueryClient();
    const listLocal = vi.fn().mockRejectedValueOnce(new Error("Plugin is not available: provider-accounts"));
    const source = { pluginHostId: "home", serverId: "home", listLocal };
    mockClient.config.get.mockResolvedValue({
      config: { providers: { codex: { label: "Home", env: { CODEX_HOME: "/Users/test/.codex" } } } },
    });
    const page = await cache.fetchQuery(accountListOptions(source));
    expect(accountPageNotice(page, false)).toBe("manager.localFallback");
    expect(page.list.accounts[0]).toMatchObject({ id: "codex", label: "Home" });
    expect(accountPageNotice({ ...page, localFallback: false, preview: true }, true)).toBe(
      "manager.detailsPending",
    );
    expect(getPaseoClientMock.mock.calls).toEqual([["home"]]);
    expect(mockClient.config.patch).not.toHaveBeenCalled();
    expect(mockClient.providers.refresh).not.toHaveBeenCalled();
    expect(mockClient.terminals.create).not.toHaveBeenCalled();
    listLocal.mockResolvedValue({ ...page.list, hostHome: "/Users/recovered" });
    const recovered = await cache.fetchQuery(accountListOptions(source, "retry"));
    expect(accountPageNotice(recovered, false)).toBeNull();
    expect(recovered.list.hostHome).toBe("/Users/recovered");
    expect(listLocal.mock.calls).toEqual([[{ quick: true }], [{ quick: true }], [{}]]);
    cache.clear();
  });

  test("a failed direct read reports host permissions and never falls back to another host", async () => {
    const cache = new QueryClient();
    const listLocal = vi.fn().mockRejectedValue(new Error("Plugin does not contribute RPC accounts.list"));
    const options = accountListOptions({ pluginHostId: "home", serverId: "home", listLocal });
    mockClient.config.get.mockRejectedValueOnce(new Error("403 Forbidden"));
    expect(await cache.fetchQuery(options).catch(accountLoadErrorKey)).toBe("manager.configDenied");
    expect(getPaseoClientMock.mock.calls).toEqual([["home"]]);
    expect(cache.getQueryData(options.queryKey)).toBeUndefined();
    cache.clear();
  });

  test("a stalled local preview falls back without letting the late RPC replace the result", async () => {
    vi.useFakeTimers();
    const cache = new QueryClient();
    try {
      let resolve!: (value: ListAccountsOutput) => void;
      const listLocal = vi.fn(
        () =>
          new Promise<ListAccountsOutput>((done) => {
            resolve = done;
          }),
      );
      const options = accountListOptions({ pluginHostId: "home", serverId: "home", listLocal });
      const pending = cache.fetchQuery(options);
      await vi.advanceTimersByTimeAsync(12_000);
      const page = await pending;
      expect(page.localFallback).toBe(true);
      resolve({ ...page.list, hostHome: "/late" });
      await vi.advanceTimersByTimeAsync(0);
      expect(cache.getQueryData(options.queryKey)).toEqual(page);
      expect(listLocal).toHaveBeenCalledTimes(1);
    } finally {
      cache.clear();
      vi.useRealTimers();
    }
  });

  test("permission errors take precedence over timeouts and never trigger a second read", async () => {
    const cache = new QueryClient();
    const error = new Error("Plugin RPC timed out", { cause: new Error("Missing daemon.read permission") });
    const listLocal = vi.fn().mockRejectedValue(error);
    const options = accountListOptions({ pluginHostId: "home", serverId: "home", listLocal });
    expect(await cache.fetchQuery(options).catch(accountLoadErrorKey)).toBe("manager.configDenied");
    expect(getPaseoClientMock).not.toHaveBeenCalled();
    cache.clear();
  });

  test("shows a local preview while status is pending and retains it on a failed detail RPC", async () => {
    const cache = new QueryClient();
    const preview = {
      accounts: [makeAccount({})],
      hostHome: "/Users/local",
      platform: "darwin",
      detectedProxy: null,
      suggestedNextCodexId: "codex-2",
      suggestedNextClaudeId: "claude-2",
    };
    const listLocal = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockImplementationOnce(async () => {
        expect(cache.getQueryData(options.queryKey)).toEqual({ list: preview, preview: true });
        throw new Error("RPC timed out");
      });
    const options = accountListOptions({ pluginHostId: "home", serverId: "home", listLocal });
    await expect(cache.fetchQuery(options)).rejects.toThrow("RPC timed out");
    expect(listLocal.mock.calls).toEqual([[{ quick: true }], [{}]]);
    expect(cache.getQueryData(options.queryKey)?.list).toEqual(preview);
    cache.clear();
  });

  test("keeps hosts separate and reuses an in-flight list while the user switches hosts", async () => {
    const cache = new QueryClient();
    const settings = { pluginHostId: "home", listLocal: vi.fn() };
    const mac = accountListOptions({ ...settings, serverId: "mac" });
    const win = accountListOptions({ ...settings, serverId: "win" });
    mockClient.config.get
      .mockResolvedValueOnce({ config: { providers: { codex: { label: "Mac" } } } })
      .mockResolvedValueOnce({ config: { providers: { claude: { label: "Windows" } } } });
    await Promise.all([cache.fetchQuery(mac), cache.fetchQuery(win), cache.fetchQuery(mac)]);
    expect(cache.getQueryData(mac.queryKey)?.list.accounts.map((a) => a.label)).toEqual(["Mac"]);
    expect(cache.getQueryData(win.queryKey)?.list.accounts.map((a) => a.label)).toEqual([
      "Windows",
    ]);
    expect(mockClient.config.get).toHaveBeenCalledTimes(2);
    expect(settings.listLocal).not.toHaveBeenCalled();
    cache.clear();
  });

  test("a failed model check does not suppress new account settings", async () => {
    const cache = new QueryClient();
    const settings = { pluginHostId: "home", serverId: "mac", listLocal: vi.fn() };
    mockClient.config.get.mockResolvedValue({ config: { providers: { codex: { label: "Mac" } } } });
    await cache.fetchQuery(accountListOptions(settings));
    mockClient.providers.refresh.mockRejectedValueOnce(new Error("failed to refresh models"));
    mockClient.config.get.mockResolvedValue({
      config: { providers: { codex: { label: "Updated" } } },
    });
    const result = await cache.fetchQuery(accountListOptions(settings, "manual"));
    expect(result.list.accounts.map((a) => a.label)).toEqual(["Updated"]);
    expect(result.modelsFailed).toBe(true);
    cache.clear();
  });

  test("ends a stalled read, recognizes permission failures, and never renders raw RPC payloads", async () => {
    vi.useFakeTimers();
    const cache = new QueryClient();
    try {
      const options = accountListOptions({
        pluginHostId: "home",
        serverId: "mac",
        listLocal: vi.fn(),
      });
      mockClient.config.get.mockImplementationOnce(() => new Promise(() => {}));
      const result = cache.fetchQuery(options).catch(accountLoadErrorKey);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(await result).toBe("manager.configTimedOut");
      expect(accountLoadErrorKey(new Error("Permission denied: daemon.manage"))).toBe(
        "manager.configDenied",
      );
      expect(accountLoadErrorKey(new Error("Paseo host is disconnected: mac"))).toBe(
        "manager.configDisconnected",
      );
      expect(accountLoadErrorKey(new Error("invalid token: secret"))).toBe(
        "manager.configUnavailable",
      );
    } finally {
      cache.clear();
      vi.useRealTimers();
    }
  });

  test("late preview responses cannot overwrite an account change", async () => {
    const cache = new QueryClient();
    const preview = {
      accounts: [makeAccount({})],
      hostHome: "/Users/local",
      platform: "darwin",
      detectedProxy: null,
      suggestedNextCodexId: "codex-2",
      suggestedNextClaudeId: "claude-2",
    };
    let finishPreview!: (value: typeof preview) => void;
    const listLocal = vi
      .fn()
      .mockReturnValueOnce(
        new Promise<typeof preview>((resolve) => {
          finishPreview = resolve;
        }),
      )
      .mockResolvedValue({ ...preview, accounts: [] });
    const source = { pluginHostId: "home", serverId: "home", listLocal };
    const options = accountListOptions(source);
    const pending = cache.fetchQuery(options).catch(() => undefined);
    await cache.cancelQueries({ queryKey: options.queryKey });
    await cache.fetchQuery(accountListOptions(source, "changed"));
    finishPreview(preview);
    await pending;
    expect(cache.getQueryData(options.queryKey)?.list.accounts).toEqual([]);
    expect(listLocal).toHaveBeenCalledTimes(3);
    cache.clear();
  });

  test("manual repair failure keeps a readable host and never exposes the tool error", async () => {
    const cache = new QueryClient();
    const source = {
      pluginHostId: "home",
      serverId: "mac",
      listLocal: vi.fn(),
      ensureRuntime: vi.fn().mockRejectedValue(new Error("private path")),
    };
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: { antigravity: { env: { PASEO_ANTIGRAVITY_PROVIDER_ID: "antigravity" } } },
      },
    });
    const options = accountListOptions(source);
    await cache.fetchQuery(options);
    const failure = await cache
      .fetchQuery(accountListOptions(source, "manual"))
      .catch(accountLoadErrorKey);
    expect(failure).toBe("diagnostics.remoteRepairFailed");
    expect(cache.getQueryData(options.queryKey)?.list.accounts[0]?.id).toBe("antigravity");
    cache.clear();
  });

  test("temporary sync helpers are never listed or refreshed as accounts", async () => {
    const cache = new QueryClient();
    const source = { pluginHostId: "home", serverId: "mac", listLocal: vi.fn() };
    const label = "Temporary Provider Accounts sync";
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          "sync-job": {
            extends: "acp",
            label,
            command: ["node", "--input-type=module", "-e", "script"],
          },
          codex: {},
        },
      },
    });
    mockClient.providers.snapshot.mockResolvedValue({
      entries: [
        { provider: "sync-job", label },
        { provider: "cleanup-pending", label },
        { provider: "codex" },
      ],
    });
    const page = await cache.fetchQuery(accountListOptions(source));
    expect(page.list.accounts.map((a) => a.id)).toEqual(["codex"]);
    await cache.fetchQuery(accountListOptions(source, "manual"));
    expect(mockClient.providers.refresh).toHaveBeenCalledExactlyOnceWith({ providers: ["codex"] });
    cache.clear();
  });

  test("runRemoteHostCheckinViaPaseoClient executes via terminal runner when a workspace exists", async () => {
    mockClient.workspaces.list.mockResolvedValue({
      entries: [{ id: "wks_idc", workspaceDirectory: "/root/workspace" }],
    });

    const remoteOutput: FleetAccountCheckinEntry[] = [
      {
        providerId: "workbuddy",
        label: "WorkBuddy",
        providerKind: "codebuddy",
        status: "claimed",
        checkedAt: "2026-12-06T03:00:00.000Z",
        dayKey: "2026-12-06",
        rewardAmount: 100,
        rewardUnit: "credits",
        balanceBefore: 500,
        balanceAfter: 600,
        balanceUnit: "credits",
        dedupKey: "codebuddy:uid-idc",
      },
    ];

    let nonce = "";
    const term = {
      write: vi.fn((chunk: string) => {
        const m = chunk.match(/const n='([a-z0-9]+)'/i);
        if (m?.[1]) nonce = m[1];
      }),
      capture: vi.fn(async () => ({
        lines: [
          `RN_R_${nonce}`,
          `RN_O_${nonce}`,
          utf8ToBase64(JSON.stringify(remoteOutput)),
          `RN_OE_${nonce}`,
        ],
      })),
      kill: vi.fn(async () => undefined),
    };
    mockClient.terminals.create.mockResolvedValue(term);

    const ensureRuntime = vi.fn(async () => undefined);
    const results = await runRemoteHostCheckinViaPaseoClient({
      serverId: "srv_idc",
      hostLabel: "IDC美国服务器",
      accounts: [makeAccount({ id: "workbuddy", label: "WorkBuddy" })],
      mode: "claim",
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      ensureRuntime,
    });

    expect(ensureRuntime).toHaveBeenCalledTimes(1);
    expect(mockClient.terminals.create).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "wks_idc", name: "provider-accounts-checkin" }),
    );
    expect(term.kill).toHaveBeenCalledTimes(1);
    expect(results).toEqual(remoteOutput);
  });

  test("the one-shot runner uses the installed plugin during runtime updates and only reads peer receipts", async () => {
    const home = await makeTempDir("checkin-staging-");
    const dir = path.join(home, "plugin-data", "provider-accounts");
    const runtime = path.join(dir, "runtime");
    await mkdir(runtime, { recursive: true });
    await writeFile(
      path.join(runtime, "remote-checkin.mjs"),
      "export function runRemoteCheckin() {}",
    );
    await writeFile(
      path.join(home, "config.json"),
      JSON.stringify({
        plugins: {
          "provider-accounts": {
            path: process.cwd(),
            enabled: true,
            distribution: { kind: "replica", sourceServerId: "owner" },
          },
        },
      }),
    );
    // The real child process rejects a probe for a different calendar day.
    const now = new Date();
    const rec = {
      providerId: "trae-cn",
      providerKind: "trae-cn",
      status: "already_checked_in",
      dayKey: formatLocalDayKey(now, "Asia/Shanghai"),
      checkedAt: now.toISOString(),
      rewardAmount: 50,
    };
    await writeFile(path.join(dir, "checkin-remote.json"), JSON.stringify({ "trae-cn": rec }));
    let entry: { provider: string; error: string } | null = null;
    mockClient.config.patch.mockImplementation(
      async (patch: {
        providers?: Record<string, { command: string[]; env: Record<string, string> }>;
      }) => {
        for (const [id, provider] of Object.entries(patch.providers ?? {})) {
          const result = spawnSync(process.execPath, provider.command.slice(1), {
            env: { ...provider.env, HOME: home, USERPROFILE: home, PASEO_HOME: home },
            encoding: "utf8",
            timeout: 5000,
          });
          entry = { provider: id, error: result.stderr };
        }
        return { config: {} };
      },
    );
    mockClient.providers.snapshot.mockImplementation(async () => ({
      entries: entry ? [entry] : [],
    }));
    const opts = {
      serverId: "win",
      hostLabel: "Windows",
      dayKey: rec.dayKey,
      timezone: "Asia/Shanghai",
      accounts: [makeAccount({ id: "trae-cn", domesticPreset: "trae" })],
      mode: "inspect" as const,
    };
    const fresh = await runRemoteHostCheckinViaPaseoClient(opts);
    expect(fresh[0]?.status).toBe("auth_expired");
    const peer = { ...opts, replicaOf: "owner", scheduledBy: "mac" };
    expect(await runRemoteHostCheckinViaPaseoClient(peer)).toEqual([rec]);
    const other = { ...peer, replicaOf: "unrelated" };
    expect(await runRemoteHostCheckinViaPaseoClient(other)).toEqual([]);
    if (process.platform === "win32") {
      // A cached 1.4.13 runner has probes but rejects Windows session 0. The
      // installed plugin must win, even without a terminal on this host.
      await writeFile(
        path.join(runtime, "remote-checkin.mjs"),
        "export const supportsTraeColdStart = true; export function prepareTraeProbe() { return {}; } export function runRemoteCheckinOnHost() { return []; }",
      );
      // No provider accounts, no workspace and a stale staged runner. Use
      // the installed plugin and a same-day receipt without sending a token.
      const profile = path.join(home, ".workbuddy", "auth");
      await mkdir(profile, { recursive: true });
      await writeFile(
        path.join(profile, "workbuddy-desktop.info"),
        JSON.stringify({
          auth: { domain: "www.workbuddy.cn", accessToken: { $wbEncrypted: true } },
          account: { uid: "signed-in" },
        }),
      );
      mockClient.config.get.mockResolvedValue({
        config: {
          providers: {},
          plugins: { "provider-accounts": { path: process.cwd() } },
        },
      });
      const accounts = await readRemoteCheckinAccounts("win");
      const native = () =>
        runRemoteHostCheckinViaPaseoClient({
          ...opts,
          mode: "claim",
          accounts,
          completedByDedupKey: {
            "codebuddy:signed-in": { dayKey: rec.dayKey, status: "claimed", rewardAmount: 70 },
          },
        });
      const expected = [
        { providerId: "desktop-workbuddy", status: "already_checked_in", rewardAmount: 70 },
      ];
      expect(await native()).toMatchObject(expected);
      // Simulate a 1.4.16 runner that recognizes native logins but has no recovery logic.
      await writeFile(
        path.join(runtime, "remote-checkin.mjs"),
        "export function hasNativeCheckinLogin() { return true; } export function runRemoteCheckinOnHost() { return []; }",
      );
      expect(await native()).toMatchObject(expected);
      // 1.4.17 exposes the original retry window but stops forever after it.
      const old = [
        "export function hasNativeCheckinLogin() { return true; }",
        "export function miniMaxClaimWindow() {}",
        "export function runRemoteCheckinOnHost() { return []; }",
      ].join("\n");
      await writeFile(path.join(runtime, "remote-checkin.mjs"), old);
      expect(await native()).toMatchObject(expected);
      const installed = path.join(home, "current");
      await mkdir(path.join(installed, "server"), { recursive: true });
      await writeFile(path.join(home, "config.json"), JSON.stringify({
        plugins: { "provider-accounts": { enabled: true, path: installed } },
      }));
      await writeFile(path.join(installed, "server", "remote-checkin.mjs"), [
        "export const supportsTraeColdStart = true;",
        "export const supportsTraeDesktopSession = true;",
        "export const prepareTraeProbe = (_, phase) => ({ waitingForTrae: phase === 'start' });",
        "export function runRemoteCheckinOnHost(home, payload) {",
        " if (payload.desktopPhase !== 'wait') throw new Error('premature claim');",
        " return [" + JSON.stringify({ ...rec, providerId: "desktop-trae-cn" }) + "];",
        "}",
      ].join("\n"));
      const result = await runRemoteHostCheckinViaPaseoClient({
        ...opts, mode: "claim", manualFleet: true,
        accounts: [makeAccount({ id: "desktop-trae-cn", domesticPreset: "custom-acp" })],
      });
      expect(result[0]?.providerId).toBe("desktop-trae-cn");
      expect(result[0]?.rewardAmount).toBe(50);
    }
  });

  test("runRemoteHostCheckinViaPaseoClient falls back to one-shot provider when target host has no workspace", async () => {
    mockClient.workspaces.list.mockResolvedValue({ entries: [] });
    let tempId = "";
    let beginMarker = "";
    let endMarker = "";
    mockClient.config.patch.mockImplementation(async (patch: Record<string, unknown>) => {
      const providers = patch.providers as Record<string, { env?: Record<string, string> }> | undefined;
      if (providers) {
        tempId = Object.keys(providers)[0] ?? "";
        beginMarker = providers[tempId]?.env?.PASEO_CK_B ?? "";
        endMarker = providers[tempId]?.env?.PASEO_CK_E ?? "";
      }
      return { config: {} };
    });

    const remoteOutput: FleetAccountCheckinEntry[] = [
      {
        providerId: "qoder-cn",
        label: "Qoder CN",
        providerKind: "qoder-cn",
        status: "pending",
        checkedAt: "2026-12-06T03:00:00.000Z",
        dayKey: "2026-12-06",
        rewardAmount: 50,
        rewardUnit: "credits",
        balanceBefore: 200,
        balanceAfter: 200,
        balanceUnit: "credits",
      },
    ];
    mockClient.providers.snapshot.mockImplementation(async () => ({
      entries: [
        {
          provider: tempId,
          status: "error",
          error: `${beginMarker}${utf8ToBase64(JSON.stringify(remoteOutput))}${endMarker}`,
        },
      ],
    }));

    const ensureRuntime = vi.fn(async () => undefined);
    const results = await runRemoteHostCheckinViaPaseoClient({
      serverId: "srv_win",
      hostLabel: "Windows",
      accounts: [makeAccount({ id: "qoder-cn", label: "Qoder CN", domesticPreset: "qoder-cn", codebuddyRegion: null })],
      mode: "inspect",
      dayKey: "2026-12-06",
      timezone: "Asia/Shanghai",
      ensureRuntime,
    });

    expect(ensureRuntime).toHaveBeenCalledTimes(1);
    expect(results).toEqual(remoteOutput);
    expect(mockClient.config.patch).toHaveBeenCalledWith({ removeProviders: [tempId] });
  });

  test("mergeHostCheckinRecords and buildDedupSeedFromState preserve claimed deltas and filter excluded host", () => {
    const existing: FleetAccountCheckinEntry[] = [
      {
        providerId: "workbuddy",
        providerKind: "codebuddy",
        status: "claimed",
        checkedAt: "2026-12-06T02:00:00.000Z",
        dayKey: "2026-12-06",
        rewardAmount: 100,
        rewardUnit: "credits",
        balanceBefore: 500,
        balanceAfter: 600,
        balanceUnit: "credits",
        dedupKey: "codebuddy:uid-1",
      },
    ];
    const incoming: FleetAccountCheckinEntry[] = [
      {
        providerId: "workbuddy",
        providerKind: "codebuddy",
        status: "already_checked_in",
        checkedAt: "2026-12-06T04:00:00.000Z",
        dayKey: "2026-12-06",
        balanceBefore: 650,
        balanceAfter: 650,
        balanceUnit: "credits",
        dedupKey: "codebuddy:uid-1",
      },
    ];

    const merged = mergeHostCheckinRecords(existing, incoming, "2026-12-06", "inspect");
    expect(merged[0]).toMatchObject({
      status: "claimed",
      rewardAmount: 100,
      balanceBefore: 500,
      balanceAfter: 650,
      balanceUnit: "credits",
    });

    const state: CheckinStateOutput = {
      enabled: true,
      scheduleTime: "10:05",
      timezone: "Asia/Shanghai",
      todayKey: "2026-12-06",
      lastSweepAt: "2026-12-06T02:00:00.000Z",
      nextRunAt: "2026-12-07T02:05:00.000Z",
      disabledAccountIds: [],
      records: { workbuddy: existing[0]! },
      fleetLastRunAt: "2026-12-06T02:05:00.000Z",
      fleetHosts: {
        srv_mac: {
          serverId: "srv_mac",
          hostLabel: "Mac",
          status: "ok",
          checkedAt: "2026-12-06T02:05:00.000Z",
          dayKey: "2026-12-06",
          records: [
            {
              providerId: "minimax-code",
              providerKind: "minimax",
              status: "claimed",
              checkedAt: "2026-12-06T02:05:00.000Z",
              dayKey: "2026-12-06",
              rewardAmount: 400,
              rewardUnit: "credits",
              dedupKey: "minimax:cn:abc",
            },
          ],
        },
      },
    };

    const seedForRemote = buildDedupSeedFromState(state, "srv_idc", "IDC美国服务器", "srv_mac");
    expect(seedForRemote["codebuddy:uid-1"]?.hostLabel).toBe("IDC美国服务器");
    expect(seedForRemote["minimax:cn:abc"]).toBeUndefined();
  });

  test("sharing a Qoder no-campaign check does not delay the next check or report a claim", async () => {
    const { runRemoteCheckin } = await import("../server/remote-checkin.mjs");
    const checkedAt = "2026-12-06T02:05:00.000Z";
    const dayKey = "2026-12-06";
    const now = new Date("2026-12-06T02:50:00.000Z");
    const state: CheckinStateOutput = {
      enabled: true,
      scheduleTime: "10:05",
      timezone: "Asia/Shanghai",
      todayKey: dayKey,
      lastSweepAt: checkedAt,
      nextRunAt: null,
      disabledAccountIds: [],
      records: {
        qoder: {
          providerId: "qoder",
          providerKind: "qoder",
          status: "no_campaign",
          checkedAt,
          dayKey,
          dedupKey: "qoder:alice",
        },
      },
    };
    const seed = buildDedupSeedFromState(state, "source", "Source", undefined, now.getTime());
    const httpRequest = vi.fn(async () => ({
      status: 200,
      body: { user_id: "alice" },
      rawText: "",
      isChallenge: false,
    }));
    const [copy] = await runRemoteCheckin(
      {
        accounts: [{ id: "qoder", kind: "domestic-acp", domesticPreset: "qoder" }],
        providers: { qoder: { env: { QODER_PERSONAL_ACCESS_TOKEN: "fixture" } } },
        completedByDedupKey: { "qoder:alice": { ...seed["qoder:alice"] } },
        dayKey,
      },
      { now: () => now, httpRequest, homedir: () => "/fixture" },
    );
    expect(httpRequest).toHaveBeenCalledTimes(1);
    expect(copy).toMatchObject({ status: "no_campaign", checkedAt });
    expect(copy?.message ?? "").not.toContain("Already checked in");
  });

  test.each(["terminal", "provider", "outdated", "previous", "stage-failed", "terminal-unavailable"])("%s verifies installation without claiming and starts the desktop only on a fleet claim", async (transport) => {
    const home = await makeTempDir("checkin-desktop-transport-");
    const installed = path.join(home, "current");
    const events = path.join(home, "events");
    const providers = {
      "desktop-trae-cn": { extends: "acp", command: ["node.exe"], enabled: true, env: { PASEO_ACP_PRESET: "custom-acp" } },
    };
    const config = { providers, plugins: { "provider-accounts": { enabled: true, path: installed } } };
    await mkdir(path.join(installed, "server"), { recursive: true });
    await writeFile(path.join(home, "config.json"), JSON.stringify({ ...config, agents: { providers } }));
    const runner = path.join(installed, "server", "remote-checkin.mjs");
    const current = [
      "import {appendFileSync} from 'node:fs';",
      "const log = (event) => appendFileSync(" + JSON.stringify(events) + ", event + '\\n');",
      "export const supportsTraeColdStart = true;",
      "export const supportsTraeDesktopSession = true;",
      "export const supportsTraeDesktopWait = true;",
      "export const supportsDesktopCheckinRecovery = true;",
      "export function installTraeDesktop(_, activate) {",
      " if (activate !== false) throw Error('install-only must not open a window');",
      " log('install'); return {ok: true, version: '1.2.1'};",
      "}",
      "export function prepareTraeProbe(_, phase) { log(phase); return { waitingForTrae: phase === 'start' }; }",
      "export function runRemoteCheckinOnHost(_, payload) {",
      " if (payload.prepareOnly || !payload.manualFleet || payload.desktopProbe?.waitingForTrae !== false) throw Error('premature claim');",
      " if (!payload.desktopRequestId?.startsWith('claim-')) throw Error('no click id');",
      " log('claim');",
      " return [{ providerId: 'desktop-trae-cn', providerKind: 'trae-cn', status: 'claimed',",
      "   dayKey: payload.dayKey, checkedAt: new Date().toISOString(), rewardAmount: 50 }];",
      "}",
    ].join("\n");
    const outdated = [
      "export const supportsTraeColdStart = true;",
      "export const withDesktopSetup = (_, id, run) => run();",
      "export function installTraeDesktop() { return {ok:false, message:'session zero'}; }",
      "export function runRemoteCheckinOnHost() { throw Error('old runner'); }",
      "export function prepareTraeProbe() { throw Error('old probe'); }",
    ].join("\n");
    const compatible = transport === "previous" || transport === "stage-failed";
    const previous = current.replace("export const supportsTraeDesktopWait = true;", "")
      .replace("log(phase)", "log('previous-' + phase)").replace("log('claim')", "log('previous-claim')");
    const installedVersion = compatible ? previous : current;
    await writeFile(runner, transport === "outdated" ? outdated : installedVersion);
    const ensureRuntime = vi.fn(async () => {
      if (transport === "stage-failed") throw new Error("Staging unavailable");
      const runtime = path.join(home, "plugin-data", "provider-accounts", "runtime");
      await mkdir(runtime, { recursive: true });
      await writeFile(path.join(runtime, "remote-checkin.mjs"), current);
    });
    mockClient.config.get.mockResolvedValue({ config });
    const platform = "Object.defineProperty(process,'platform',{value:'win32'});";
    const env = { PASEO_HOME: home, HOME: home, USERPROFILE: home };
    if (transport === "terminal") {
      mockClient.workspaces.list.mockResolvedValue({ entries: [{ id: "w", workspaceDirectory: "C:\\work" }] });
      mockClient.terminals.create.mockImplementation(async () => {
        let nonce = "";
        let input = "";
        return {
          write(chunk: string) {
            nonce ||= chunk.match(/const n='([a-z0-9]+)'/i)?.[1] ?? "";
            input += chunk;
          },
          async capture() {
            const start = "ST_" + nonce;
            const end = "END_" + nonce;
            if (!input.includes(end)) return { lines: ["RN_R_" + nonce] };
            const packet = JSON.parse(Buffer.from(input.split(start)[1]!.split(end)[0]!, "base64").toString());
            const code = platform + "const payload=" + JSON.stringify(packet.payload) + ";(async()=>{" +
              packet.script + "})().then(x=>console.log(JSON.stringify(x)))";
            const result = spawnSync(process.execPath, ["-e", code], { env, encoding: "utf8", timeout: 5000 });
            expect(result.status, result.stderr).toBe(0);
            return { lines: ["RN_O_" + nonce, utf8ToBase64(result.stdout), "RN_OE_" + nonce] };
          },
          kill: async () => undefined,
        };
      });
      mockClient.config.patch.mockRejectedValue(new Error("unexpected transport fallback"));
    } else {
      if (transport === "terminal-unavailable") {
        mockClient.workspaces.list.mockResolvedValue({ entries: [{ id: "stale", workspaceDirectory: "C:\\work" }] });
        mockClient.terminals.create.mockRejectedValue(new Error("The workspace is unavailable"));
      }
      let entry: { provider: string; error: string } | null = null;
      mockClient.config.patch.mockImplementation(async (patch: {
        providers?: Record<string, { env: Record<string, string>; command: string[] }>;
      }) => {
        for (const [provider, item] of Object.entries(patch.providers ?? {})) {
          const result = spawnSync(process.execPath, ["--input-type=module", "-e", platform + item.command.at(-1)], {
            env: { ...env, ...item.env }, encoding: "utf8", timeout: 5000,
          });
          entry = { provider, error: result.stderr };
        }
      });
      mockClient.providers.snapshot.mockImplementation(async () => ({ entries: entry ? [entry] : [] }));
    }
    const { installDesktopCheckin } = await import("./trae-checkin-install");
    const host = {
      serverId: "low", hostLabel: "Low", hostStatus: "online", relayUnconfiguredCount: 0,
      agents: [{ providerId: "desktop-trae-cn", label: "TRAE", providerKind: "trae-cn" as const }],
    };
    const setup = await installDesktopCheckin(host, ensureRuntime);
    expect(setup).toEqual({ ok: true, version: "1.2.1" });
    expect(await readFile(events, "utf8")).toBe("install\n");
    if (transport !== "terminal") {
      expect(mockClient.config.patch).toHaveBeenLastCalledWith({ removeProviders: [expect.stringMatching(/^paseo-checkin-/)] });
    }
    const progress = vi.fn();
    const fleet = await runFleetCheckin({
      hosts: [{ serverId: "low", label: "Low", status: "online" }],
      onDesktopProgress: progress,
      pluginHostId: "high", pluginHostLabel: "High", activeHostId: "high", activeHostAccounts: [],
      currentState: null, mode: "claim", listLocalAccounts: vi.fn(), runLocalCheckin: vi.fn(),
      ensureRuntime,
      onHostComplete: async () => { throw new Error("UI disconnected"); },
    });
    expect(fleet.hosts[0]?.status, fleet.hosts[0]?.error).toBe("ok");
    expect(fleet.allResults[0]?.rewardAmount).toBe(50);
    expect(ensureRuntime).toHaveBeenCalledTimes(transport === "outdated" || compatible ? 1 : 0);
    const expected = transport === "stage-failed"
      ? "install\nprevious-start\nprevious-wait\nprevious-claim\n"
      : "install\nstart\nwait\nclaim\n";
    expect(await readFile(events, "utf8")).toBe(expected);
    expect(progress.mock.calls).toEqual([
      ["low", "sending"], ["low", "waiting"], ["low", { record: expect.objectContaining({ status: "claimed" }) }],
    ]);
  });

  test("install-only checks the actual host, selects a current installer and preserves safe errors", async () => {
    const { installDesktopCheckin } = await import("./trae-checkin-install");
    const host = {
      serverId: "win", hostLabel: "PC", hostStatus: "online", relayUnconfiguredCount: 0,
      agents: [{ providerId: "desktop-trae-cn", label: "TRAE", providerKind: "trae-cn" as const }],
    };
    const home = await makeTempDir("install-checkin-");
    const installed = path.join(home, "plugin");
    const staged = path.join(home, "plugin-data", "provider-accounts", "runtime");
    const config = (enabled: boolean) => writeFile(path.join(home, "config.json"), JSON.stringify({
      agents: { providers: { "desktop-trae-cn": { enabled } } },
      plugins: { "provider-accounts": { enabled: true, path: installed } },
    }));
    await mkdir(path.join(installed, "server"), { recursive: true });
    await mkdir(staged, { recursive: true });
    const old = path.join(installed, "server", "remote-checkin.mjs");
    const current = path.join(staged, "remote-checkin.mjs");
    await writeFile(old, [
      "export const supportsTraeColdStart = true;",
      "export function installTraeDesktop() { return { ok: true, version: '1.2.1' }; }",
    ].join("\n"));
    await writeFile(current, [
      "export const supportsTraeColdStart = true;",
      "export const supportsTraeDesktopSession = true;",
      "export const withDesktopSetup = (_, id, run) => id.startsWith('install-') && run();",
      "export const installTraeDesktop = () => ({ ok: false, message: 'TRAE CN install denied' });",
    ].join("\n"));
    let platform = "win32";
    let entry: { provider: string; error: string } | null = null;
    mockClient.config.patch.mockImplementation(async (patch: {
      providers?: Record<string, { env: Record<string, string>; command: string[] }>;
    }) => {
      for (const [provider, item] of Object.entries(patch.providers ?? {})) {
        const script = "Object.defineProperty(process, 'platform', {value:" + JSON.stringify(platform) + "});" + item.command.at(-1);
        const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
          env: { ...item.env, PASEO_HOME: home }, encoding: "utf8", timeout: 5000,
        });
        entry = { provider, error: result.stderr };
      }
    });
    mockClient.providers.snapshot.mockImplementation(async () => ({ entries: entry ? [entry] : [] }));
    const stage = vi.fn(async () => undefined);
    await config(false);
    expect(await installDesktopCheckin(host, stage)).toMatchObject({ ok: false, code: "account" });
    await config(true);
    platform = "linux";
    expect(await installDesktopCheckin(host, stage)).toMatchObject({ ok: false, code: "platform" });
    platform = "win32";
    expect(await installDesktopCheckin(host, stage)).toEqual({
      ok: false, code: "desktop", message: "TRAE CN install denied",
    });
    await writeFile(current, "throw new Error('invalid staged module')");
    expect(stage).not.toHaveBeenCalled();
    // A legacy installer cannot verify the requested desktop. Upgrade first.
    const update = vi.fn(async () => {
      await writeFile(current, [
        "export const supportsTraeColdStart = true;",
        "export const supportsTraeDesktopSession = true;",
        "export function installTraeDesktop() { return {ok:true, version:'1.2.2'}; }",
      ].join("\n"));
    });
    expect(await installDesktopCheckin(host, update)).toEqual({ ok: true, version: "1.2.2" });
    expect(update).toHaveBeenCalledOnce();
    await rm(current);
    await rm(old);
    expect(await installDesktopCheckin(host, stage)).toEqual({ ok: false, code: "runtime" });
    expect(stage).toHaveBeenCalledOnce();
  });

  test("failed desktop transports report the cause without displaying raw commands", async () => {
    const { installDesktopCheckin } = await import("./trae-checkin-install");
    const host = { serverId: "pc", hostLabel: "PC", hostStatus: "online", relayUnconfiguredCount: 0, agents: [] };
    for (const [error, code] of [
      ["Paseo host is disconnected", "offline"],
      ["spawn node.exe ENOENT", "node"],
      ["Permission denied", "permission"],
      ["Timed out waiting for provider", "timeout"],
      ["Unknown problem", "transport"],
    ]) {
      mockClient.config.patch.mockRejectedValue(new Error(error + " token=do-not-display"));
      expect(await installDesktopCheckin(host, vi.fn())).toEqual({ ok: false, code });
    }
  });

  test("a remote desktop finishes before the local sweep returns, without running twice", async () => {
    const actions: string[] = [];
    const desktop = {
      serverId: "low", label: "Low", status: "online",
    };
    const dayKey = "2026-12-27";
    const rec: FleetAccountCheckinEntry = {
      providerId: "desktop-trae-cn", providerKind: "trae-cn", dayKey,
      status: "claimed", checkedAt: dayKey + "T02:06:00.000Z", rewardAmount: 50,
    };
    const state: CheckinStateOutput = {
      enabled: true, scheduleTime: "10:05", timezone: "Asia/Shanghai", todayKey: dayKey,
      lastSweepAt: null, nextRunAt: null, disabledAccountIds: [], records: {},
      fleetLastRunAt: null, fleetHosts: {},
    };
    const config = {
      providers: {
        "desktop-trae-cn": { enabled: true, extends: "acp", command: ["node.exe"],
          env: { PASEO_ACP_PRESET: "custom-acp" } },
      },
      plugins: { "provider-accounts": { enabled: true, path: "D:\\Paseo\\plugin" } },
    };
    let response: { provider: string; error: string } | null = null;
    const patch = vi.fn(
      async (input: { providers?: Record<string, { env: Record<string, string> }> }) => {
        for (const [provider, value] of Object.entries(input.providers ?? {})) {
          const env = value.env;
          const payload = JSON.parse(Buffer.from(env.PASEO_CK_DATA!, "base64").toString("utf8"));
          actions.push(payload.prepareOnly ? "start" : (payload.desktopPhase ?? "sweep"));
          let result: unknown = [rec];
          if (payload.prepareOnly) result = { prepared: true, waitingForTrae: true };
          else if (onlyWindowsLogins(payload.accounts)) result = [];
          response = {
            provider,
            error: env.PASEO_CK_B + utf8ToBase64(JSON.stringify(result)) + env.PASEO_CK_E,
          };
        }
        return { config: {} };
      },
    );
    const target = {
      ...mockClient,
      config: { get: vi.fn(async () => ({ config })), patch },
      providers: { refresh: vi.fn(), snapshot: vi.fn(async () => ({ entries: response ? [response] : [] })) },
      projects: { list: vi.fn(async () => ({ entries: [] })) },
      workspaces: { list: vi.fn(async () => ({ entries: [] })) },
    };
    const slow = {
      ...mockClient,
      config: { ...mockClient.config, get: vi.fn(async () => ({ config: { providers: {} } })) },
      providers: { ...mockClient.providers, snapshot: vi.fn(async () => ({ entries: [] })) },
    };
    getPaseoClientMock.mockImplementation((id) => (id === "low" ? target : slow) as typeof mockClient);
    let allowLocal!: () => void;
    const local = new Promise<void>((resolve) => { allowLocal = resolve; });
    const ensureRuntime = vi.fn(async () => undefined);
    const pending = runFleetCheckin({
      hosts: [
        { serverId: "high", label: "High", status: "online" },
        { serverId: "slow", label: "Slow", status: "online" },
        desktop, desktop,
        { serverId: "offline", label: "Off", status: "offline" },
      ],
      pluginHostId: "high", pluginHostLabel: "High", activeHostId: "high",
      activeHostAccounts: [], currentState: state, mode: "claim",
      listLocalAccounts: async () => ({ accounts: [] }),
      runLocalCheckin: async () => {
        await local;
        actions.push("local");
        return { results: [], state };
      },
      ensureRuntime,
      onDesktopComplete: async (host) => {
        if (host.desktopAttempt === host.records[0]) actions.push("receipt-" + host.serverId);
      },
      onHostComplete: async (host) => { actions.push("saved-" + host.serverId); },
    });
    try {
      await vi.waitFor(() => expect(actions).toEqual(["start", "wait", "receipt-low"]), { timeout: 1500 });
      expect(ensureRuntime).not.toHaveBeenCalled();
    } finally {
      allowLocal();
    }
    const fleet = await pending;
    expect(actions).toEqual([
      "start",
      "wait",
      "receipt-low",
      "local",
      "saved-high",
      "sweep",
      "sweep",
      "saved-low",
      "saved-slow",
      "saved-offline",
    ]);
    expect(ensureRuntime).not.toHaveBeenCalledWith("low");
    expect(fleet.allResults).toEqual([rec]);
    expect(fleet.hosts.find((h) => h.serverId === "low")).toMatchObject({ records: [rec], desktopAttempt: rec });
  });

  test.each([false, true])("the local and remote desktop run independently unless they share a login (%s)", async (shared) => {
    const dayKey = "2026-12-27";
    const state: CheckinStateOutput = {
      enabled: true, scheduleTime: "10:05", timezone: "Asia/Shanghai", todayKey: dayKey,
      lastSweepAt: null, nextRunAt: null, disabledAccountIds: [], records: {},
      fleetLastRunAt: null, fleetHosts: {},
    };
    const hosts = ["high", "low"].map(serverId => ({ serverId, label: serverId, status: "online" }));
    const events: string[] = [];
    let releaseHigh!: () => void;
    let highStarted!: () => void;
    const pendingHigh = new Promise<void>(resolve => { releaseHigh = resolve; });
    const entered = new Promise<void>(resolve => { highStarted = resolve; });
    const clients = new Map<string, typeof mockClient>();
    for (const { serverId } of hosts) {
      const config = {
        providers: { "desktop-trae-cn": { enabled: true, extends: "acp", command: ["node.exe"],
          env: { PASEO_ACP_PRESET: "custom-acp" } } },
        plugins: { "provider-accounts": { enabled: true, path: "C:\\plugins" } },
      };
      let entry = { provider: "", error: "" };
      const patch = vi.fn(async (input: {
        providers?: Record<string, { env: Record<string, string> }>;
      }) => {
        for (const [provider, item] of Object.entries(input.providers ?? {})) {
          const env = item.env;
          const payload = JSON.parse(Buffer.from(env.PASEO_CK_DATA!, "base64").toString("utf8"));
          let result;
          const group = shared ? "same" : serverId;
          if (payload.prepareOnly) {
            if (serverId === "low") await entered;
            events.push(serverId + "-prepared");
            result = { prepared: true, waitingForTrae: true, loginGroup: group };
          } else if (onlyWindowsLogins(payload.accounts)) {
            result = [];
          } else {
            const key = "trae-cn:" + group;
            const seen = !!payload.completedByDedupKey?.[key];
            events.push(serverId + (seen ? "-inspect" : "-claim"));
            if (serverId === "high") {
              highStarted();
              await pendingHigh;
            }
            result = [{ providerId: "desktop-trae-cn", providerKind: "trae-cn", dayKey,
              checkedAt: dayKey + "T11:08:04.000Z", dedupKey: key, status: seen ? "already_checked_in" : "claimed" }];
          }
          entry = { provider, error: env.PASEO_CK_B + utf8ToBase64(JSON.stringify(result)) + env.PASEO_CK_E };
        }
      });
      clients.set(serverId, {
        ...mockClient,
        config: { get: vi.fn(async () => ({ config })), patch },
        providers: { refresh: vi.fn(), snapshot: vi.fn(async () => ({ entries: [entry] })) },
        workspaces: { list: vi.fn(async () => ({ entries: [] })) },
      });
    }
    getPaseoClientMock.mockImplementation(id => clients.get(id!)!);
    const local = vi.fn(async () => ({ results: [], state }));
    const pending = runFleetCheckin({
      hosts, pluginHostId: "high", pluginHostLabel: "high", activeHostId: "high",
      activeHostAccounts: [], currentState: state, mode: "claim", listLocalAccounts: async () => ({ accounts: [] }),
      runLocalCheckin: local, ensureRuntime: vi.fn(),
      onDesktopComplete: async (snapshot) => { events.push(snapshot.serverId + "-saved"); },
    });
    try {
      await vi.waitFor(() => expect(events).toContain(shared ? "low-prepared" : "low-saved"));
      expect(local).not.toHaveBeenCalled();
      if (shared) expect(events).not.toContain("low-claim");
    } finally {
      releaseHigh();
    }
    const result = await pending;
    expect(local).toHaveBeenCalledWith({ mode: "claim", force: true, skipDesktop: true });
    expect(events.filter(item => item.endsWith("-claim"))).toHaveLength(shared ? 1 : 2);
    if (shared) expect(events).toContain("low-inspect");
    expect(result.allResults).toHaveLength(2);
    expect(result.hosts.map(host => host.records.length)).toEqual([1, 1]);
  });

  test.each([
    ["cli-minimax-code", "1.9.18"],
    ["desktop-workbuddy", "1.9.18"],
    ["cli-minimax-code", "1.9.16"],
    ["cli-minimax-code", "1.4.23"],
    ["cli-minimax-code", "1.4.22"],
    ["desktop-workbuddy", "1.4.22"],
    ["desktop-workbuddy", "1.9.10"],
    ["cli-minimax-code", "1.4.15"],
    ["desktop-workbuddy", "1.4.15"],
  ])(
    "a desktop-ready Windows host upgrades before a %s fleet claim with runner %s",
    async (id, version) => {
      const home = await makeTempDir("checkin-upgrade-");
      await mkdir(path.join(home, id === "desktop-workbuddy" ? ".workbuddy" : ".minimax"));
      const runtime = path.join(home, "plugin-data", "provider-accounts", "runtime");
      await mkdir(runtime, { recursive: true });
      const runner = path.join(runtime, "remote-checkin.mjs");
      const providers = {
        ...(id === "desktop-workbuddy"
          ? { "minimax-code": { enabled: false } }
          : { workbuddy: { enabled: false } }),
        "desktop-trae-cn": {
          enabled: true,
          extends: "acp",
          command: ["node.exe"],
          env: { PASEO_ACP_PRESET: "custom-acp" },
        },
      };
      const config = {
        providers,
        plugins: { "provider-accounts": { enabled: true, path: "C:\\plugin" } },
      };
      await writeFile(
        path.join(home, "config.json"),
        JSON.stringify({ ...config, agents: { providers } }),
      );
      await writeFile(
        runner,
        [
          "export const supportsTraeDesktopWait = true, supportsTraeDesktopSession = true;",
          version === "1.9.16" ? "" : "export const supportsDesktopCheckinRecovery = true;",
          "export function prepareTraeProbe() { return { waitingForTrae: false }; }",
          version !== "1.4.15" ? "export function hasNativeCheckinLogin() {}" : "",
          version !== "1.4.15" ? "export const supportsMiniMaxManualRetry = true;" : "",
          version === "1.9.18" ? "export const supportsWorkBuddySessionRecovery = true;" : "",
          ["1.9.16", "1.9.18"].includes(version)
            ? "export const supportsMiniMaxStatusCheck = true;"
            : "",
          ["1.4.23", "1.9.10", "1.9.16", "1.9.18"].includes(version)
            ? "export const supportsWindowsCheckinReceipts = true;"
            : "",
          "export function runRemoteCheckinOnHost(_, payload) {",
          " if (payload.accounts.some(a => a.nativeLogin)) throw Error('legacy runner');",
          " return [{ providerId: 'desktop-trae-cn', status: 'claimed', dayKey: payload.dayKey,",
          "   checkedAt: new Date().toISOString(), rewardAmount: 50 }];",
          "}",
        ].join("\n"),
      );
      mockClient.config.get.mockResolvedValue({ config });
      mockClient.workspaces.list.mockResolvedValue({ entries: [] });
      let entry: { provider: string; error: string } | null = null;
      mockClient.config.patch.mockImplementation(
        async (change: {
          providers?: Record<string, { command: string[]; env: Record<string, string> }>;
        }) => {
          for (const [provider, item] of Object.entries(change.providers ?? {})) {
            const args = item.command.slice(1);
            args[args.length - 1] =
              "Object.defineProperty(process,'platform',{value:'win32'});" + args.at(-1);
            const result = spawnSync(process.execPath, args, {
              env: { ...item.env, HOME: home, USERPROFILE: home, PASEO_HOME: home },
              encoding: "utf8",
              timeout: 5000,
            });
            entry = { provider, error: result.stderr };
          }
        },
      );
      mockClient.providers.snapshot.mockImplementation(async () => ({
        entries: entry ? [entry] : [],
      }));
      const stage = vi.fn(async () => {
        await writeFile(
          runner,
          [
            "export const supportsWindowsCheckinReceipts = true, supportsMiniMaxStatusCheck = true;",
            "export const supportsWorkBuddySessionRecovery = true;",
            "export const supportsDesktopCheckinRecovery = true, supportsDailyRewardCards = true;",
            "export const supportsTraeDesktopWait = true, supportsTraeDesktopSession = true;",
            "export function prepareTraeProbe() { return { waitingForTrae: false }; }",
            "export function hasNativeCheckinLogin() {}",
            "export function runRemoteCheckinOnHost(_, payload) {",
            " if (payload.manualFleet && payload.desktopProbe?.prepared) return [{ providerId: 'desktop-trae-cn',",
            "   status: 'claimed', dayKey: payload.dayKey, checkedAt: new Date().toISOString() }];",
            " if (payload.manualFleet || payload.scheduledBy || payload.mode !== 'claim') throw Error('wrong mode');",
            " return [{ providerId: payload.accounts.find(a => a.nativeLogin).id, status: 'claimed', dayKey: payload.dayKey,",
            "   checkedAt: new Date().toISOString(), rewardAmount: 400 }];",
            "}",
          ].join("\n"),
        );
      });
      const result = await runFleetCheckin({
        hosts: [{ serverId: "low", label: "Low", status: "online" }],
        pluginHostId: "source",
        pluginHostLabel: "Source",
        activeHostId: "source",
        activeHostAccounts: [],
        currentState: null,
        mode: "claim",
        listLocalAccounts: vi.fn(),
        runLocalCheckin: vi.fn(),
        ensureRuntime: stage,
      });
      expect(result.hosts[0]?.status, result.hosts[0]?.error).toBe("ok");
      expect(stage).toHaveBeenCalledExactlyOnceWith("low");
      expect(result.allResults.map((r) => r.providerId)).toEqual(["desktop-trae-cn", id]);
    },
  );

  test("manual startup ignores offline and disabled desktop hosts", async () => {
    const provider = { enabled: false, extends: "acp", command: ["node.exe"] };
    mockClient.config.get.mockResolvedValue({ config: { providers: { "desktop-trae-cn": provider } } });
    const progress = vi.fn();
    const ensureRuntime = vi.fn();
    await runFleetCheckin({
      hosts: [
        { serverId: "off", label: "Off", status: "offline" },
        { serverId: "disabled", label: "Disabled", status: "online" },
      ],
      pluginHostId: "other", pluginHostLabel: "Other", activeHostId: "other", activeHostAccounts: [],
      currentState: null, mode: "claim", listLocalAccounts: vi.fn(), runLocalCheckin: vi.fn(),
      ensureRuntime, onDesktopProgress: progress,
    });
    expect(getPaseoClientMock).not.toHaveBeenCalledWith("off");
    expect(progress).not.toHaveBeenCalled();
    expect(ensureRuntime).not.toHaveBeenCalled();
    expect(mockClient.config.patch).not.toHaveBeenCalled();
    expect(mockClient.terminals.create).not.toHaveBeenCalled();
  });

  test("runFleetCheckin runs plugin host first, seeds cross-host dedup, and isolates offline/error hosts", async () => {
    // Configure remote terminal runner for srv_mac
    mockClient.workspaces.list.mockResolvedValue({
      entries: [{ id: "wks_mac", workspaceDirectory: "/Users/test/repo" }],
    });
    const captured: { payload?: Record<string, unknown> } = {};
    let nonce = "";
    const macOutput: FleetAccountCheckinEntry[] = [
      {
        providerId: "workbuddy",
        label: "WorkBuddy",
        providerKind: "codebuddy",
        status: "already_checked_in",
        checkedAt: new Date().toISOString(),
        dayKey: "2026-12-06",
        rewardAmount: 100,
        rewardUnit: "credits",
        balanceBefore: 500,
        balanceAfter: 600,
        balanceUnit: "credits",
        dedupKey: "codebuddy:uid-shared",
        sharedWithHostLabel: "IDC美国服务器",
      },
      {
        providerId: "desktop-trae-cn",
        providerKind: "trae-cn",
        status: "already_checked_in",
        dayKey: "2026-12-06",
        checkedAt: new Date().toISOString(),
        dedupKey: "trae-cn:42",
      },
    ];
    let stdinBuf = "";
    const term = {
      write: vi.fn((chunk: string) => {
        const m = chunk.match(/const n='([a-z0-9]+)'/i);
        if (m?.[1]) nonce = m[1];
        stdinBuf += chunk;
        if (nonce && stdinBuf.includes(`END_${nonce}`)) {
          const start = stdinBuf.indexOf(`ST_${nonce}`);
          const end = stdinBuf.indexOf(`END_${nonce}`);
          const b64 = stdinBuf.slice(start + `ST_${nonce}`.length, end).replace(/[^A-Za-z0-9+/=]/g, "");
          const decoded = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as {
            payload?: Record<string, unknown>;
          };
          captured.payload = decoded.payload;
        }
      }),
      capture: vi.fn(async () => ({
        lines: [
          `RN_R_${nonce}`,
          `RN_O_${nonce}`,
          utf8ToBase64(JSON.stringify(macOutput)),
          `RN_OE_${nonce}`,
        ],
      })),
      kill: vi.fn(async () => undefined),
    };
    mockClient.terminals.create.mockResolvedValue(term);

    const brokenClient = {
      ...mockClient,
      config: {
        ...mockClient.config,
        get: vi.fn(async () => {
          throw new Error("SSH connection reset");
        }),
      },
    };
    getPaseoClientMock.mockImplementation((serverId?: string) =>
      serverId === "srv_broken" ? brokenClient : mockClient,
    );
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          "desktop-trae-cn": {
            extends: "acp", enabled: true, label: "TRAE CN",
            env: { PASEO_ACP_PRESET: "custom-acp" },
          },
          workbuddy: {
            extends: "acp",
            label: "WorkBuddy",
            enabled: true,
            env: { PASEO_ACP_PRESET: "workbuddy" },
          },
        },
      },
    });

    const localState: CheckinStateOutput = {
      enabled: true,
      scheduleTime: "10:05",
      timezone: "Asia/Shanghai",
      todayKey: "2026-12-06",
      lastSweepAt: "2026-12-06T02:00:00.000Z",
      nextRunAt: "2026-12-07T02:05:00.000Z",
      disabledAccountIds: [],
      records: {
        workbuddy: {
          providerId: "workbuddy",
          providerKind: "codebuddy",
          status: "claimed",
          checkedAt: "2026-12-06T02:00:00.000Z",
          dayKey: "2026-12-06",
          rewardAmount: 100,
          rewardUnit: "credits",
          balanceBefore: 500,
          balanceAfter: 600,
          balanceUnit: "credits",
          dedupKey: "codebuddy:uid-shared",
        },
      },
      fleetLastRunAt: null,
      fleetHosts: {},
    };

    const fleet = await runFleetCheckin({
      hosts: [
        { serverId: "srv_mac", label: "Mac", status: "online" },
        { serverId: "srv_idc", label: "IDC美国服务器", status: "online" },
        { serverId: "srv_win", label: "Windows", status: "offline" },
        { serverId: "srv_broken", label: "Broken Node", status: "online" },
      ],
      pluginHostId: "srv_idc",
      pluginHostLabel: "IDC美国服务器",
      // The selected remote is still loading. Its live config must be queried.
      activeHostId: "srv_mac",
      activeHostAccounts: [],
      currentState: localState,
      mode: "claim",
      // Simulate local workbuddy already claimed earlier today -> empty results, state still has today's record.
      runLocalCheckin: async () => ({ results: [], state: localState }),
      listLocalAccounts: async () => ({ accounts: [makeAccount({ id: "workbuddy", label: "WorkBuddy" })] }),
      ensureRuntime: async () => undefined,
    });

    // Plugin host ran first (first in snapshots) and seeded dedup for srv_mac.
    expect(fleet.hosts.map((h) => `${h.serverId}:${h.status}`)).toEqual([
      "srv_idc:ok",
      "srv_mac:ok",
      "srv_win:offline",
      "srv_broken:error",
    ]);
    expect(captured.payload?.manualFleet).toBe(true);
    const seededDedup = (captured.payload?.completedByDedupKey ?? {}) as Record<
      string,
      { hostLabel?: string }
    >;
    expect(seededDedup["codebuddy:uid-shared"]?.hostLabel).toBe("IDC美国服务器");
    expect(fleet.hosts[1]?.records[0]?.sharedWithHostLabel).toBe("IDC美国服务器");
    expect(fleet.hosts[3]?.error).toContain("SSH connection reset");
    const remote = { serverId: "srv_mac", label: "Mac", status: "online" };
    const origin = { id: "srv_idc", label: "IDC美国服务器" };
    const stage = vi.fn(async () => undefined);
    const scheduled = await runScheduledRemoteCheckin(remote, origin, localState, stage);
    expect(scheduled?.records[0]?.status).toBe("already_checked_in");
    expect(captured.payload?.manualFleet).toBeUndefined();
    expect(stage).toHaveBeenCalledOnce();
    expect(
      await runScheduledRemoteCheckin(
        remote,
        origin,
        {
          ...localState,
          fleetHosts: { srv_mac: scheduled! },
        },
        stage,
      ),
    ).toBeNull();
    mockClient.config.get.mockResolvedValueOnce({
      config: {
        providers: { workbuddy: { enabled: true } },
        plugins: { "provider-accounts": { enabled: false } },
      },
    });
    expect(await runScheduledRemoteCheckin(remote, origin, localState, stage)).toBeNull();
    expect(
      await runScheduledRemoteCheckin(remote, origin, { ...localState, enabled: false }, stage),
    ).toBeNull();
    expect(stage).toHaveBeenCalledOnce();
    // Retain both WorkBuddy copies plus the independent desktop receipt.
    expect(fleet.allResults.filter((r) => r.status === "already_checked_in").map(r => r.providerId).sort())
      .toEqual(["desktop-trae-cn", "workbuddy", "workbuddy"]);
  });

  test("remote-checkin.mjs runs all 5 provider kinds with inspect/claim/balance/cross-host dedup without leaking secrets", async () => {
    const mod = await import("../server/remote-checkin.mjs");
    const home = await makeTempDir("paseo-remote-ck-");

    // 1) CodeBuddy / WorkBuddy
    const wbDir = path.join(home, ".workbuddy");
    await mkdir(wbDir, { recursive: true });
    await writeFile(
      path.join(wbDir, "paseo-auth-snapshot.json"),
      JSON.stringify({
        session: {
          auth: { domain: "www.codebuddy.cn", accessToken: "secret-cb-token" },
          account: { type: "personal", uid: "uid-remote-1" },
        },
      }),
    );

    // 2) MiniMax (global "en" region)
    await mkdir(path.join(home, ".minimax", "preferences"), { recursive: true });
    await writeFile(
      path.join(home, ".minimax", "preferences", "mcode-region.json"),
      JSON.stringify({ regions: { prod: "en" } }),
    );
    await mkdir(path.join(home, ".minimax", "auth", "prod", "en", "mcode-public"), {
      recursive: true,
    });
    await writeFile(
      path.join(home, ".minimax", "auth", "prod", "en", "mcode-public", "auth.json"),
      JSON.stringify({ accessToken: "secret-mm-token", refreshToken: "secret-mm-refresh" }),
    );

    // 3) Qoder CN (AES-128-CBC)
    const qoderAuth = path.join(home, ".qoder-cn", ".auth");
    await mkdir(qoderAuth, { recursive: true });
    const machineId = "abcdef1234567890-idc-host";
    const key = Buffer.from(machineId.slice(0, 16), "utf8");
    const cipher = createCipheriv("aes-128-cbc", key, key);
    const encQoder = Buffer.concat([
      cipher.update(JSON.stringify({ accessToken: "secret-qoder-tok", userId: "q-idc-1" }), "utf8"),
      cipher.final(),
    ]).toString("base64");
    await writeFile(path.join(qoderAuth, "machine_id"), machineId);
    await writeFile(path.join(qoderAuth, "user"), encQoder);

    // 4) TRAE CN
    const traeStorage = path.join(home, "trae-storage.json");
    await writeFile(
      traeStorage,
      JSON.stringify({
        "iCubeAuthInfo://icube.cloudide": JSON.stringify({
          token: "secret-trae-jwt",
          userId: "t-idc-1",
          deviceId: "dev-idc-1",
        }),
      }),
    );

    const state = {
      cbClaimed: false,
      mmClaimed: false,
      qoderClaimed: false,
      traeClaimed: false,
      relayClaimed: false,
    };

    const ok = (body: unknown, status = 200) => ({
      status,
      body,
      rawText: JSON.stringify(body),
      isChallenge: false,
    });
    const httpRequest = vi.fn(async (req: { url: string; method: string }) => {
      // CodeBuddy
      if (req.url.includes("get-user-resource-summary")) {
        return ok({ code: 0, data: { Packages: [{ CycleRemainCapacity: state.cbClaimed ? 600 : 500 }] } });
      }
      if (req.url.includes("checkin-activity-status")) {
        return ok({ code: 0, data: { active: true, today_checked_in: state.cbClaimed, daily_credit: 100 } });
      }
      if (req.url.includes("daily-checkin")) {
        state.cbClaimed = true;
        return ok({ code: 0, data: { streak_days: 5 } });
      }
      // MiniMax
      if (req.url.includes("/v1/api/user/info")) {
        return ok({ data: { userInfo: { realUserID: "mm-idc" } } });
      }
      if (req.url.includes("/get_user_extra_info")) {
        return ok({
          workspaces: [{ workspace_type: 0, op_credit_summary: { total_remaining_amount: state.mmClaimed ? 1400 : 1000 } }],
        });
      }
      if (req.url.includes("/signin/status")) {
        return ok({
          base_resp: { status_code: 0 },
          data: { days: [{ day_no: 2, is_today: true, status: state.mmClaimed ? 3 : 2, points: 400 }] },
        });
      }
      if (req.url.includes("/signin/claim")) {
        state.mmClaimed = true;
        return ok({ base_resp: { status_code: 0 }, data: { claim_result: 1, points: 400, day_no: 2 } });
      }
      // Qoder CN
      if (req.url.endsWith("/api/v1/me/usage")) {
        return ok({ data: { user_quota: { remaining: state.qoderClaimed ? 250 : 200 } } });
      }
      if (req.url.endsWith("/sash/api/v1/me/campaigns")) {
        return ok({ data: [{ id: "daily-1", canClaim: !state.qoderClaimed, claimed: state.qoderClaimed, credits: 50 }] });
      }
      if (req.url.endsWith("/campaigns/daily-1/claim")) {
        state.qoderClaimed = true;
        return ok({ success: true, data: { credits: 50 } });
      }
      // TRAE CN
      if (req.url.endsWith("/ide_user_ent_usage")) {
        return ok({ data: { total_balance: state.traeClaimed ? 330 : 300 } });
      }
      if (req.url.endsWith("/checkin_credits/status")) {
        return ok({ code: 0, enable: true, checked_in: state.traeClaimed, credits: 30 });
      }
      if (req.url.endsWith("/checkin_credits/claim")) {
        state.traeClaimed = true;
        return ok({ code: 0, credits: 30 });
      }
      // Relay
      if (req.url.endsWith("/api/user/self")) {
        return ok({ success: true, data: { quota: state.relayClaimed ? 1_500_000 : 1_000_000, checked_in: state.relayClaimed } });
      }
      if (req.url.endsWith("/api/user/checkin")) return ok({}, 404);
      if (req.url.endsWith("/api/user/sign_in")) {
        state.relayClaimed = true;
        return ok({ success: true, data: { streak_days: 3 } });
      }
      return ok({}, 404);
    });

    const accounts = [
      { id: "workbuddy", label: "WorkBuddy", kind: "domestic-acp", domesticPreset: "workbuddy", codebuddyRegion: "internal" },
      { id: "minimax-code", label: "MiniMax", kind: "domestic-acp", domesticPreset: "minimax-code" },
      { id: "qoder-cn", label: "Qoder CN", kind: "domestic-acp", domesticPreset: "qoder-cn" },
      { id: "traecli", label: "TRAE CN", kind: "other-custom" },
      { id: "relay-1", label: "My Relay", kind: "claude-relay", baseUrl: "https://relay.example.com/v1", hasRelayCheckinConfig: true },
    ];
    const providers = {
      workbuddy: { env: { CODEBUDDY_CONFIG_DIR: wbDir } },
      "minimax-code": { env: {} },
      "qoder-cn": { env: {} },
      traecli: { env: { TRAE_CN_STORAGE_PATH: traeStorage } },
      "relay-1": {
        env: {
          [RELAY_CHECKIN_TOKEN_ENV]: "session=secret-relay-cookie",
          [RELAY_CHECKIN_USER_ENV]: "77",
        },
      },
    };
    const deps = {
      httpRequest,
      homedir: () => home,
      platform: "linux" as const,
      now: () => new Date("2026-12-06T03:00:00.000Z"),
    };

    // 1) Inspect mode: all 5 return pending with balances and no claims are executed.
    const inspectResults = await mod.runRemoteCheckin(
      { mode: "inspect", dayKey: "2026-12-06", timezone: "Asia/Shanghai", hostLabel: "IDC美国服务器", accounts, providers },
      deps,
    );
    expect(inspectResults.map((r) => `${r.providerId}:${r.status}`)).toEqual([
      "workbuddy:pending",
      "minimax-code:pending",
      "qoder-cn:pending",
      "traecli:pending",
      "relay-1:pending",
    ]);
    expect(state).toEqual({
      cbClaimed: false,
      mmClaimed: false,
      qoderClaimed: false,
      traeClaimed: false,
      relayClaimed: false,
    });

    // 2) Claim mode: all 5 claim and capture before -> after balances.
    const claimResults = await mod.runRemoteCheckin(
      { mode: "claim", dayKey: "2026-12-06", timezone: "Asia/Shanghai", hostLabel: "IDC美国服务器", accounts, providers },
      deps,
    );
    expect(claimResults.map((r) => `${r.providerId}:${r.status}`)).toEqual([
      "workbuddy:claimed",
      "minimax-code:claimed",
      "qoder-cn:claimed",
      "traecli:claimed",
      "relay-1:claimed",
    ]);
    expect(claimResults[0]).toMatchObject({ balanceBefore: 500, balanceAfter: 600, rewardAmount: 100 });
    expect(claimResults[1]).toMatchObject({ balanceBefore: 1000, balanceAfter: 1400, rewardAmount: 400 });
    expect(claimResults[2]).toMatchObject({ balanceBefore: 200, balanceAfter: 250, rewardAmount: 50 });
    expect(claimResults[3]).toMatchObject({ balanceBefore: 300, balanceAfter: 330, rewardAmount: 30 });
    expect(claimResults[4]).toMatchObject({
      balanceBefore: 2,
      balanceAfter: 3,
      balanceUnit: "USD",
      rewardAmount: 1,
      rewardUnit: "USD",
    });

    const previousCalls = httpRequest.mock.calls.length;
    const [relay] = await mod.runRemoteCheckin(
      { accounts, providers, providerId: "relay-1", mode: "claim" },
      deps,
    );
    expect(relay).toMatchObject({ status: "already_checked_in", balanceAfter: 3 });
    expect(httpRequest.mock.calls.slice(previousCalls).map(([req]) => req.method)).toEqual(["GET"]);

    for (const claim of [{}, { code: 9074, message: "当前参与用户太多，请稍后再试" }]) {
      let claims = 0;
      const [unverified] = await mod.runRemoteCheckin(
        { accounts, providers, providerId: "traecli", mode: "claim" },
        {
          ...deps,
          httpRequest: async (req) => {
            if (req.url.endsWith("/status")) return ok({ code: 0, checked_in: false });
            if (req.url.endsWith("/claim")) claims++;
            return ok(claim);
          },
        },
      );
      expect(claims).toBe(1);
      expect(unverified?.status).toBe("error");
    }

    // 3) Cross-host dedup skips HTTP and tags sharedWithHostLabel.
    const callsBeforeCrossDedup = httpRequest.mock.calls.length;
    const deduped = await mod.runRemoteCheckin(
      {
        mode: "claim",
        dayKey: "2026-12-06",
        timezone: "Asia/Shanghai",
        hostLabel: "Mac",
        accounts: [accounts[0]],
        providers,
        completedByDedupKey: {
          "codebuddy:uid-remote-1": {
            status: "claimed",
            dayKey: "2026-12-06",
            rewardAmount: 100,
            rewardUnit: "credits",
            balanceBefore: 500,
            balanceAfter: 600,
            balanceUnit: "credits",
            hostLabel: "IDC美国服务器",
          },
        },
      },
      deps,
    );
    expect(deduped[0]).toMatchObject({
      status: "already_checked_in",
      sharedWithHostLabel: "IDC美国服务器",
      rewardAmount: 100,
      balanceBefore: 500,
      balanceAfter: 600,
    });
    expect(httpRequest).toHaveBeenCalledTimes(callsBeforeCrossDedup);

    // 4) Zero secret leakage in serialized outputs.
    const serialized = JSON.stringify({ inspectResults, claimResults, deduped });
    expect(serialized).not.toMatch(/secret-(cb|mm|qoder|trae|relay)/);
  });

  test("discoverFleetCheckinCatalog discovers capable agents across active, remote online, and offline hosts read-only", async () => {
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          "minimax-code": {
            extends: "acp",
            label: "MiniMax Code",
            enabled: true,
            env: { PASEO_ACP_PRESET: "minimax-code" },
          },
          "claude-relay-1": {
            extends: "claude",
            label: "Relay One",
            enabled: true,
            env: {
              ANTHROPIC_BASE_URL: "https://relay.example.com",
              [RELAY_CHECKIN_TOKEN_ENV]: "tok-1",
            },
          },
          "claude-relay-no-token": {
            extends: "claude",
            label: "Relay Unconfigured",
            enabled: true,
            env: {
              ANTHROPIC_BASE_URL: "https://relay2.example.com",
            },
          },
          "disabled-qoder": {
            extends: "acp",
            label: "Disabled Qoder",
            enabled: false,
            env: { PASEO_ACP_PRESET: "qoder-cn" },
          },
        },
      },
    });
    mockClient.providers.snapshot.mockResolvedValue({
      entries: [{ provider: "traecli", label: "TRAE CN", enabled: true }],
    });

    const currentState: CheckinStateOutput = {
      enabled: true,
      scheduleTime: "10:05",
      timezone: "Asia/Shanghai",
      todayKey: "2026-12-06",
      lastSweepAt: null,
      nextRunAt: null,
      disabledAccountIds: [],
      records: {},
      fleetLastRunAt: "2026-12-06T02:00:00.000Z",
      fleetHosts: {
        srv_win: {
          serverId: "srv_win",
          hostLabel: "Windows",
          status: "offline",
          checkedAt: "2026-12-06T02:00:00.000Z",
          dayKey: "2026-12-06",
          records: [
            {
              providerId: "qoder-cn",
              label: "Qoder CN",
              providerKind: "qoder-cn",
              status: "pending",
              checkedAt: "2026-12-06T02:00:00.000Z",
              dayKey: "2026-12-06",
              rewardAmount: 50,
              rewardUnit: "credits",
            },
          ],
        },
      },
    };

    const catalog = await discoverFleetCheckinCatalog({
      hosts: [
        { serverId: "srv_idc", label: "IDC美国服务器", status: "online" },
        { serverId: "srv_mac", label: "Mac", status: "online" },
        { serverId: "srv_win", label: "Windows", status: "offline" },
      ],
      activeHostId: "srv_idc",
      activeHostAccounts: [makeAccount({ id: "workbuddy", label: "WorkBuddy" })],
      currentState,
    });

    // Never mutates remote config.
    expect(mockClient.config.patch).not.toHaveBeenCalled();

    // Active host uses loaded accounts synchronously.
    expect(catalog[0]?.agents).toEqual([
      { providerId: "workbuddy", label: "WorkBuddy", providerKind: "codebuddy" },
    ]);

    // Remote online host discovers config + snapshot built-in providers and counts unconfigured relays.
    expect(catalog[1]?.agents).toEqual([
      { providerId: "minimax-code", label: "MiniMax Code", providerKind: "minimax" },
      { providerId: "claude-relay-1", label: "Relay One", providerKind: "relay" },
      { providerId: "traecli", label: "TRAE CN", providerKind: "trae-cn" },
    ]);
    expect(catalog[1]?.relayUnconfiguredCount).toBe(1);

    // Offline host falls back to saved snapshot.
    expect(catalog[2]?.agents).toEqual([
      { providerId: "qoder-cn", label: "Qoder CN", providerKind: "qoder-cn" },
    ]);
  });

  test("runFleetCheckin in inspect mode queries all online hosts without claiming or seeding dedup", async () => {
    mockClient.workspaces.list.mockResolvedValue({
      entries: [{ id: "wks_mac", workspaceDirectory: "/Users/test/repo" }],
    });
    let nonce = "";
    const macInspectOutput: FleetAccountCheckinEntry[] = [
      {
        providerId: "minimax-code",
        label: "MiniMax Code",
        providerKind: "minimax",
        status: "pending",
        checkedAt: "2026-12-06T03:00:00.000Z",
        dayKey: "2026-12-06",
        rewardAmount: 400,
        rewardUnit: "credits",
        balanceBefore: 1000,
        balanceAfter: 1000,
        balanceUnit: "credits",
      },
    ];
    const term = {
      write: vi.fn((chunk: string) => {
        const m = chunk.match(/const n='([a-z0-9]+)'/i);
        if (m?.[1]) nonce = m[1];
      }),
      capture: vi.fn(async () => ({
        lines: [
          `RN_R_${nonce}`,
          `RN_O_${nonce}`,
          utf8ToBase64(JSON.stringify(macInspectOutput)),
          `RN_OE_${nonce}`,
        ],
      })),
      kill: vi.fn(async () => undefined),
    };
    mockClient.terminals.create.mockResolvedValue(term);
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          "minimax-code": {
            extends: "acp",
            label: "MiniMax Code",
            enabled: true,
            env: { PASEO_ACP_PRESET: "minimax-code" },
          },
        },
      },
    });

    const localInspectRec = {
      providerId: "workbuddy",
      providerKind: "codebuddy" as const,
      status: "pending" as const,
      checkedAt: "2026-12-06T03:00:00.000Z",
      dayKey: "2026-12-06",
      rewardAmount: 100,
      rewardUnit: "credits",
      balanceBefore: 500,
      balanceAfter: 500,
      balanceUnit: "credits",
    };
    const localState: CheckinStateOutput = {
      enabled: true,
      scheduleTime: "10:05",
      timezone: "Asia/Shanghai",
      todayKey: "2026-12-06",
      lastSweepAt: null,
      nextRunAt: null,
      disabledAccountIds: [],
      records: { workbuddy: localInspectRec },
      fleetLastRunAt: null,
      fleetHosts: {},
    };
    const runLocalCheckin = vi.fn(async () => ({
      results: [localInspectRec],
      state: localState,
    }));

    const fleet = await runFleetCheckin({
      hosts: [
        { serverId: "srv_idc", label: "IDC美国服务器", status: "online" },
        { serverId: "srv_mac", label: "Mac", status: "online" },
      ],
      pluginHostId: "srv_idc",
      pluginHostLabel: "IDC美国服务器",
      activeHostId: "srv_idc",
      activeHostAccounts: [makeAccount({ id: "workbuddy", label: "WorkBuddy" })],
      currentState: localState,
      mode: "inspect",
      runLocalCheckin,
      listLocalAccounts: async () => ({ accounts: [makeAccount({ id: "workbuddy", label: "WorkBuddy" })] }),
      ensureRuntime: async () => undefined,
    });

    expect(runLocalCheckin).toHaveBeenCalledWith({ force: true, mode: "inspect" });
    expect(fleet.allResults.map((r) => `${r.providerId}:${r.status}`)).toEqual([
      "workbuddy:pending",
      "minimax-code:pending",
    ]);
  });

  test("runRemoteHostCheckinViaPaseoClient falls back to one-shot when terminal execution fails and tolerates non-fatal ensureRuntime error", async () => {
    mockClient.workspaces.list.mockResolvedValue({
      entries: [{ id: "wks_ctrl", workspaceDirectory: "/Users/dong/repo" }],
    });
    mockClient.terminals.create.mockRejectedValue(new Error("PTY unavailable"));

    let tempId = "";
    let beginMarker = "";
    let endMarker = "";
    mockClient.config.patch.mockImplementation(async (patch: Record<string, unknown>) => {
      const providers = patch.providers as Record<string, { env?: Record<string, string> }> | undefined;
      if (providers) {
        tempId = Object.keys(providers)[0] ?? "";
        beginMarker = providers[tempId]?.env?.PASEO_CK_B ?? "";
        endMarker = providers[tempId]?.env?.PASEO_CK_E ?? "";
      }
      return { config: {} };
    });
    const fallbackOutput: FleetAccountCheckinEntry[] = [
      {
        providerId: "codebuddy-code",
        label: "Codebuddy Code",
        providerKind: "codebuddy",
        status: "already_checked_in",
        checkedAt: "2026-12-13T15:00:00.000Z",
        dayKey: "2026-12-13",
        rewardAmount: 100,
        rewardUnit: "credits",
        balanceBefore: 132.43,
        balanceAfter: 132.43,
        balanceUnit: "credits",
      },
    ];
    mockClient.providers.snapshot.mockImplementation(async () => ({
      entries: [
        {
          provider: tempId,
          status: "error",
          error: `${beginMarker}${utf8ToBase64(JSON.stringify(fallbackOutput))}${endMarker}`,
        },
      ],
    }));

    const results = await runRemoteHostCheckinViaPaseoClient({
      serverId: "srv_ctrl",
      hostLabel: "总控电脑",
      accounts: [makeAccount({ id: "codebuddy-code", label: "Codebuddy Code", domesticPreset: "codebuddy" })],
      mode: "inspect",
      dayKey: "2026-12-13",
      timezone: "Asia/Shanghai",
      // Simulate ensureRuntime failing even though remote host already has remote-checkin.mjs.
      ensureRuntime: async () => {
        throw new Error("transient stage error");
      },
    });

    expect(results).toEqual(fallbackOutput);
    expect(mockClient.config.patch).toHaveBeenCalledWith({ removeProviders: [tempId] });
  });

  test("an automatic second probe of the final runtime chunk recognizes a completed upgrade", async () => {
    const home = await makeTempDir("trae-duplicate-stage-");
    const runtime = path.join(home, "plugin-data", "provider-accounts", "runtime");
    const bundle = await buildRuntimeBundle({
      config: { get: async () => ({ config: {} }) },
    } as Parameters<typeof buildRuntimeBundle>[0]);
    expect(bundle.gzipBase64.length).toBeGreaterThan(20_000);
    mockClient.config.get.mockResolvedValue({ config: { providers: {} } });
    mockClient.workspaces.list.mockResolvedValue({ entries: [] });
    let entry = { provider: "", error: "" };
    let repeatFinal: (() => string) | undefined;
    mockClient.config.patch.mockImplementation(async (patch: {
      providers?: Record<string, { env: Record<string, string>; command: string[] }>;
    }) => {
      for (const [provider, item] of Object.entries(patch.providers ?? {})) {
        const probe = () => spawnSync(process.execPath, item.command.slice(1), {
          env: { ...item.env, PASEO_HOME: home }, encoding: "utf8", timeout: 5000,
        }).stderr;
        entry = { provider, error: probe() };
        if (item.env.PASEO_RT_FINAL === "1") {
          expect(entry.error).toContain("PASEO_RT_OK:");
          repeatFinal = probe;
          entry.error = probe();
        }
      }
    });
    mockClient.providers.snapshot.mockImplementation(async () => ({ entries: [entry] }));
    await stageRuntimeBundleViaPaseoClient("win-repeated-probe", bundle, { forceWhenPluginEnabled: true });
    expect(entry.error).toContain("PASEO_RT_OK:");
    expect((await readFile(path.join(runtime, ".version"), "utf8")).trim()).toBe(bundle.version);
    const runner = path.join(runtime, "remote-checkin.mjs");
    expect(await readFile(runner, "utf8")).toContain("supportsTraeDesktopSession");
    expect((await readdir(runtime)).some((file) => file.endsWith(".part"))).toBe(false);
    await rm(runner);
    expect(repeatFinal).toBeDefined();
    expect(repeatFinal!()).not.toContain("PASEO_RT_OK:");
    expect((await readdir(runtime)).some((file) => file.endsWith(".part"))).toBe(false);
  }, 30000);

  test("stageRuntimeBundleViaPaseoClient uses check-first and <=14KB idempotent chunks on macOS/Linux and Windows", async () => {
    mockClient.config.get.mockResolvedValue({
      config: { providers: {} },
    });
    mockClient.workspaces.list.mockResolvedValue({
      entries: [{ id: "wks_mac", workspaceDirectory: "/Users/dong/repo" }],
    });

    const patchEnvSizes: number[] = [];
    let currentTempId = "";
    let currentEnv: Record<string, string> = {};
    mockClient.config.patch.mockImplementation(async (patch: Record<string, unknown>) => {
      const providers = patch.providers as Record<string, { env?: Record<string, string> }> | undefined;
      if (providers) {
        currentTempId = Object.keys(providers)[0] ?? "";
        currentEnv = providers[currentTempId]?.env ?? {};
        const totalSize = Object.entries(currentEnv).reduce(
          (sum, [k, v]) => sum + k.length + v.length + 2,
          0,
        );
        patchEnvSizes.push(totalSize);
      }
      return { config: {} };
    });

    mockClient.providers.snapshot.mockImplementation(async () => {
      if (currentTempId.startsWith("paseo-rt-check-")) {
        return {
          entries: [{ provider: currentTempId, status: "error", error: `PASEO_RT_MISS:${currentEnv.PASEO_RT_NONCE}` }],
        };
      }
      const marker =
        currentEnv.PASEO_RT_FINAL === "1"
          ? `PASEO_RT_OK:${currentEnv.PASEO_RT_NONCE}`
          : `PASEO_RT_PART_OK:${currentEnv.PASEO_RT_NONCE}:${currentEnv.PASEO_RT_IDX}`;
      return {
        entries: [{ provider: currentTempId, status: "error", error: marker }],
      };
    });

    const bigGzipB64 = "A".repeat(45_000);
    await stageRuntimeBundleViaPaseoClient(
      "srv_macbook",
      { version: "1234567890abcdef12345678", gzipBase64: bigGzipB64 },
      { forceWhenPluginEnabled: true },
    );

    // 1 check (PASEO_RT_MISS settled without extra refresh) + 4 chunks (45000 / 14000 = 4)
    expect(patchEnvSizes).toHaveLength(5);
    expect(Math.max(...patchEnvSizes)).toBeLessThan(16_000);
    expect(mockClient.providers.refresh).not.toHaveBeenCalled();
  });

  test("runFleetCheckin retries transient code 1006 once and marks persistently disconnected hosts offline", async () => {
    let macbookAttempts = 0;
    const macbookClient = {
      ...mockClient,
      config: {
        ...mockClient.config,
        get: vi.fn(async () => {
          macbookAttempts += 1;
          if (macbookAttempts === 1) {
            throw new Error("Transport closed (code 1006)");
          }
          return { config: { providers: {} } };
        }),
      },
      providers: {
        ...mockClient.providers,
        snapshot: vi.fn(async () => ({ entries: [] })),
      },
    };
    const disconnectedClient = {
      ...mockClient,
      config: {
        ...mockClient.config,
        get: vi.fn(async () => {
          throw new Error("Paseo host is disconnected: srv_Vb1Oqk12DGss");
        }),
      },
    };
    getPaseoClientMock.mockImplementation((serverId?: string) => {
      if (serverId === "srv_macbook") return macbookClient;
      if (serverId === "srv_Vb1Oqk12DGss") return disconnectedClient;
      return mockClient;
    });

    const localState: CheckinStateOutput = {
      enabled: true,
      scheduleTime: "10:05",
      timezone: "Asia/Shanghai",
      todayKey: "2026-12-13",
      lastSweepAt: null,
      nextRunAt: null,
      disabledAccountIds: [],
      records: {},
      fleetLastRunAt: null,
      fleetHosts: {},
    };

    const fleet = await runFleetCheckin({
      hosts: [
        { serverId: "srv_idc", label: "IDC美国服务器", status: "online" },
        { serverId: "srv_macbook", label: "macbook", status: "online" },
        { serverId: "srv_Vb1Oqk12DGss", label: "总控电脑", status: "online" },
      ],
      pluginHostId: "srv_idc",
      pluginHostLabel: "IDC美国服务器",
      activeHostId: "srv_idc",
      activeHostAccounts: [],
      currentState: localState,
      mode: "inspect",
      runLocalCheckin: async () => ({ results: [], state: localState }),
      listLocalAccounts: async () => ({ accounts: [] }),
      ensureRuntime: async () => undefined,
      retryDelayMs: 0,
    });

    expect(fleet.hosts.map((h) => `${h.serverId}:${h.status}`)).toEqual([
      "srv_idc:ok",
      "srv_macbook:ok",
      "srv_Vb1Oqk12DGss:offline",
    ]);
    expect(macbookAttempts).toBe(2);
    expect(disconnectedClient.config.get).toHaveBeenCalledTimes(2);
  });

  test("remote-checkin.mjs treats Qoder VIEW_DETAILS banners as no_campaign and uses MiniMax realUserId for dedupKey", async () => {
    const mod = await import("../server/remote-checkin.mjs");
    const home = await makeTempDir("paseo-remote-qoder-mm-");

    await mkdir(path.join(home, ".minimax", "auth", "prod", "cn", "mcode-public"), { recursive: true });
    await writeFile(
      path.join(home, ".minimax", "auth", "prod", "cn", "mcode-public", "auth.json"),
      JSON.stringify({ accessToken: "mm-token-host-b", refreshToken: "mm-refresh-host-b" }),
    );

    const calls: Array<{ url: string; method: string }> = [];
    const httpRequest = vi.fn(async (req: { url: string; method: string }) => {
      calls.push({ url: req.url, method: req.method });
      const ok = (body: unknown, status = 200) => ({
        status,
        body,
        rawText: JSON.stringify(body),
        isChallenge: false,
      });
      if (req.url.endsWith("/api/v1/me/usage")) {
        return ok({ user_id: "uid-qoder-cn-free", add_on_quota: { remaining: 300 } });
      }
      if (req.url.endsWith("/sash/api/v1/me/campaigns")) {
        return ok({
          showCampaign: true,
          claimable: false,
          uid: "uid-qoder-cn-free",
          campaigns: [
            {
              campaignId: "banner-1",
              actionType: "VIEW_DETAILS",
              claimStatus: "CLAIMED",
            },
          ],
        });
      }
      if (req.url.includes("/v1/api/user/info")) {
        return ok({ data: { userInfo: { realUserID: "123456789012345678" } } });
      }
      if (req.url.includes("/get_user_extra_info")) {
        return ok({ workspaces: [{ workspace_type: 0, opcredit_balance: 0 }] });
      }
      if (req.url.includes("/signin/status")) {
        return ok({
          base_resp: { status_code: 0 },
          data: { days: [{ day_no: 1, is_today: true, status: 2, points: 400 }] },
        });
      }
      return ok({}, 404);
    });

    const results = await mod.runRemoteCheckin(
      {
        mode: "claim",
        dayKey: "2026-12-14",
        timezone: "Asia/Shanghai",
        hostLabel: "IDC",
        accounts: [
          { id: "qoder-cn", label: "Qoder CLI CN", kind: "domestic-acp", domesticPreset: "qoder-cn" },
          { id: "minimax-code", label: "MiniMax Code", kind: "domestic-acp", domesticPreset: "minimax-code" },
        ],
        providers: {
          "qoder-cn": { env: { QODERCN_PERSONAL_ACCESS_TOKEN: "pat-cn" } },
          "minimax-code": { env: {} },
        },
        // Cross-host dedup seeded with canonical realUserID from Mac (different OAuth token!)
        completedByDedupKey: {
          "minimax:cn:123456789012345678": {
            status: "claimed",
            miniMaxStatusConfirmed: true,
            dayKey: "2026-12-14",
            rewardAmount: 400,
            rewardUnit: "credits",
            hostLabel: "Mac",
          },
        },
      },
      {
        httpRequest,
        homedir: () => home,
        platform: "linux",
        now: () => new Date("2026-12-14T00:30:00+08:00"),
      },
    );

    expect(results[0]).toMatchObject({
      providerId: "qoder-cn",
      status: "no_campaign",
      balanceBefore: 300,
      balanceAfter: 300,
      dedupKey: "qoder-cn:uid-qoder-cn-free",
    });
    expect(calls.some((c) => c.url.endsWith("/claim"))).toBe(false);

    // MiniMax resolved realUserID and reused Mac's claim without calling /signin/claim!
    expect(results[1]).toMatchObject({
      providerId: "minimax-code",
      status: "already_checked_in",
      dedupKey: "minimax:cn:123456789012345678",
      sharedWithHostLabel: "Mac",
      rewardAmount: 400,
    });
    expect(calls.some((c) => c.url.includes("/signin/claim"))).toBe(false);
  });
});

test("one-shot Node stays alive while the provider settles an unchanged balance", async () => {
  const home = await makeTempDir("checkin-node-");
  const file = path.join(home, "storage.json");
  await writeFile(file, JSON.stringify({ token: "fixture", userId: "user" }));
  const script = `
    import { runRemoteCheckin } from "./server/remote-checkin.mjs";
    let claimed = false;
    globalThis.fetch = async url => {
      if (url.endsWith("/claim")) {
        claimed = true;
        return Response.json({ code: 0, credits: 10 });
      }
      return Response.json(url.endsWith("/status") ? { code: 0, checked_in: claimed } : { total_balance: 20 });
    };
    const [record] = await runRemoteCheckin({
      accounts: [{ id: "trae-cn", kind: "other-custom" }],
      providers: { "trae-cn": { env: { TRAE_CN_STORAGE_PATH: ${JSON.stringify(file)} } } }
    });
    console.log(record.status);
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 5000,
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("claimed");
});

test("a shared replica respects its schedule and records a claim once across concurrent Node jobs", async () => {
  const { runRemoteCheckinOnHost } = await import("../server/remote-checkin.mjs");
  const home = await makeTempDir("checkin-replica-");
  const dir = path.join(home, "plugin-data", "provider-accounts");
  await mkdir(dir, { recursive: true });
  const storage = path.join(home, "storage.json");
  await writeFile(storage, JSON.stringify({ token: "fixture", userId: "42" }));
  const config = {
    plugins: {
      "provider-accounts": {
        enabled: true,
        distribution: { kind: "replica", sourceServerId: "owner" },
      },
    },
    agents: { providers: { "trae-cn": { env: { TRAE_CN_STORAGE_PATH: storage } } } },
  };
  await writeFile(path.join(home, "config.json"), JSON.stringify(config));
  const payload = {
    accounts: [{ id: "trae-cn", kind: "other-custom" }],
    dayKey: "2026-12-19",
    scheduledBy: "owner",
  };
  let claims = 0;
  let reads = 0;
  const deps = {
    now: () => new Date("2026-12-19T04:30:00Z"),
    httpRequest: async ({ url }: { url: string }) => {
      if (url.endsWith("/claim")) claims++;
      if (url.endsWith("/status")) reads++;
      const body = url.endsWith("/status")
        ? { checked_in: false }
        : { code: 0, checked_in: true, credits: 50 };
      return { status: 200, rawText: "", body, isChallenge: false };
    },
  };
  const settings = (patch: Record<string, unknown>) =>
    writeFile(
      path.join(dir, "checkin-state.json"),
      JSON.stringify({ enabled: true, scheduleTime: "10:05", timezone: "Asia/Shanghai", ...patch }),
    );
  for (const patch of [
    { enabled: false },
    { disabledAccountIds: ["trae-cn"] },
    { scheduleTime: "14:00" },
  ]) {
    await settings(patch);
    expect(await runRemoteCheckinOnHost(home, payload, deps)).toEqual([]);
  }
  await settings({});
  expect(await runRemoteCheckinOnHost(home, { ...payload, scheduledBy: "other" }, deps)).toEqual(
    [],
  );
  const run = () => runRemoteCheckinOnHost(home, payload, deps);
  const results = await Promise.all([run(), run()]);
  expect(
    results
      .flat()
      .map((r) => r.status)
      .sort(),
  ).toEqual(["already_checked_in", "claimed"]);
  expect(reads).toBe(1);
  expect(claims).toBe(1);
});

test("TRAE inspection reuses a single status for aliases, then claims once per user and day", async () => {
  const { runRemoteCheckinOnHost } = await import("../server/remote-checkin.mjs");
  const home = await makeTempDir("checkin-alias-");
  const file = path.join(home, "trae.json");
  const login = (userId: string) =>
    writeFile(file, JSON.stringify({ token: "fixture-" + userId, userId }));
  const accounts = [
    { id: "desktop-trae-cn", kind: "domestic-acp", domesticPreset: "custom-acp" },
    { id: "trae-cn", kind: "other-custom" },
    { id: "traecli", kind: "other-custom" },
  ];
  const providers = Object.fromEntries(
    accounts.map(({ id }) => [id, { env: { TRAE_CN_STORAGE_PATH: file } }]),
  );
  await writeFile(path.join(home, "config.json"), JSON.stringify({ providers }));
  let reads = 0;
  let claims = 0;
  const run = (mode: "claim" | "inspect", dayKey = "2026-12-19") =>
    runRemoteCheckinOnHost(
      home,
      { accounts, mode, dayKey },
      {
        httpRequest: async ({ url }) => {
          if (url.endsWith("/status")) reads++;
          if (url.endsWith("/claim")) claims++;
          const body = url.endsWith("/status")
            ? { checked_in: false }
            : { code: 0, checked_in: true, credits: 50 };
          return { status: 200, body, rawText: "", isChallenge: false };
        },
      },
    );
  await login("alice");
  expect((await run("inspect")).map((r) => r.status)).toEqual(["pending", "pending", "pending"]);
  expect([reads, claims]).toEqual([1, 0]);
  await run("claim");
  await run("claim");
  expect([reads, claims]).toEqual([2, 1]);
  await login("bob");
  await run("claim");
  expect([reads, claims]).toEqual([3, 2]);
  await run("claim", "2026-12-20");
  expect([reads, claims]).toEqual([4, 3]);
});

test("MiniMax preserves the latest manual cooldown and diagnostic across stale hosts", () => {
  const dayKey = "2026-12-29";
  const dedupKey = "minimax:cn:42";
  const submitted: FleetAccountCheckinEntry = {
    providerId: "cli-minimax-code",
    providerKind: "minimax",
    status: "error",
    dayKey,
    dedupKey,
    checkedAt: dayKey + "T06:10:00.000Z",
    awaitingConfirmation: true,
    miniMaxRetryAt: null,
    miniMaxManualRetryAt: dayKey + "T06:15:00.000Z",
    message: "MiniMax claim HTTP 503 · temporarily unavailable",
  };
  const stale = {
    ...submitted,
    checkedAt: dayKey + "T06:11:00.000Z",
    miniMaxManualRetryAt: undefined,
    message: "MiniMax has not confirmed today's reward. Check the status again later.",
  };
  const merged = mergeHostCheckinRecords([submitted], [stale], dayKey, "inspect");
  expect(merged[0]?.miniMaxManualRetryAt).toBe(submitted.miniMaxManualRetryAt);
  expect(merged[0]?.message).toBe(submitted.message);
  const oldClaim = {
    ...stale,
    status: "claimed" as const,
    balanceBefore: 0,
    balanceAfter: 0,
    awaitingConfirmation: undefined,
    miniMaxRetryAt: undefined,
    checkedAt: dayKey + "T06:00:00.000Z",
  };
  const recovered = mergeHostCheckinRecords([oldClaim], [submitted], dayKey, "claim");
  expect(recovered[0]?.miniMaxRetryAt).toBeNull();
  expect(recovered[0]?.miniMaxManualRetryAt).toBe(submitted.miniMaxManualRetryAt);
  const state: CheckinStateOutput = {
    enabled: true,
    scheduleTime: "10:05",
    timezone: "Asia/Shanghai",
    todayKey: dayKey,
    lastSweepAt: null,
    nextRunAt: null,
    disabledAccountIds: [],
    records: { mm: stale },
    fleetHosts: {
      low: {
        serverId: "low",
        hostLabel: "Low",
        status: "ok",
        checkedAt: submitted.checkedAt,
        dayKey,
        records: [submitted],
      },
    },
  };
  const seed = buildDedupSeedFromState(state, "source", "Source");
  expect(seed[dedupKey]).toMatchObject({
    miniMaxManualRetryAt: submitted.miniMaxManualRetryAt,
    message: submitted.message,
  });
});

test("a stale MiniMax panel after submission is rechecked without another claim", async () => {
  const { runRemoteCheckinOnHost } = await import("../server/remote-checkin.mjs");
  const home = await makeTempDir("checkin-confirm-");
  await writeFile(path.join(home, "config.json"), "{}");
  await mkdir(path.join(home, ".minimax"));
  await writeFile(
    path.join(home, ".minimax", "auth.json"),
    JSON.stringify({ accessToken: "fixture" }),
  );
  let claims = 0;
  let updated = false;
  const run = () =>
    runRemoteCheckinOnHost(
      home,
      {
        dayKey: "2026-12-19",
        accounts: [{ id: "minimax-code", kind: "other-custom" }],
      },
      {
        homedir: () => home,
        platform: "linux",
        httpRequest: async ({ url }) => {
          let body: object = {};
          if (url.includes("/user/info")) body = { data: { userInfo: { realUserID: "42" } } };
          if (url.includes("/signin/status"))
            body = { data: { days: [{ is_today: true, status: updated ? 3 : 2, points: 400 }] } };
          if (url.includes("/signin/claim")) {
            claims++;
            body = { data: { points: 400, claim_result: 1 } };
          }
          return { status: 200, rawText: "", body, isChallenge: false };
        },
      },
    );
  expect((await run())[0]?.awaitingConfirmation).toBe(true);
  expect((await run())[0]?.awaitingConfirmation).toBe(true);
  updated = true;
  expect((await run())[0]).toMatchObject({ status: "already_checked_in", rewardAmount: 400 });
  expect(claims).toBe(1);
});

test.each(["lost", "rejected"])(
  "a legacy MiniMax receipt allows one automatic retry and a manual recovery on Windows (%s)",
  async (outcome) => {
    const { runRemoteCheckinOnHost } = await import("../server/remote-checkin.mjs");
    const home = await makeTempDir("minimax-retry-");
    const dir = path.join(home, "plugin-data", "provider-accounts");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(home, "config.json"), "{}");
    await mkdir(path.join(home, ".minimax"));
    await writeFile(
      path.join(home, ".minimax", "auth.json"),
      JSON.stringify({ accessToken: "fixture" }),
    );
    const dayKey = "2026-12-29";
    const id = "cli-minimax-code";
    const legacy = {
      providerId: id,
      dayKey,
      providerKind: "minimax",
      dedupKey: "minimax:cn:42",
      checkedAt: "2026-12-29T03:00:00.000Z",
      status: "error",
      awaitingConfirmation: true,
    } as const;
    await writeFile(
      path.join(dir, "checkin-state.json"),
      JSON.stringify({ records: { [id]: legacy } }),
    );
    const seed = buildDedupSeedFromState(
      {
        todayKey: dayKey,
        enabled: true,
        scheduleTime: "10:05",
        timezone: "Asia/Shanghai",
        lastSweepAt: null,
        nextRunAt: null,
        disabledAccountIds: [],
        records: { [id]: legacy },
      },
      "source",
      "Source",
    );
    const payload = {
      dayKey,
      accounts: [{ id, domesticPreset: "minimax-code", kind: "domestic-acp", nativeLogin: true }],
      completedByDedupKey: { [legacy.dedupKey]: { ...seed[legacy.dedupKey] } },
    };
    let time = Date.parse(legacy.checkedAt);
    let claims = 0;
    let status = 2;
    const deps = {
      platform: "win32" as const,
      homedir: () => home,
      now: () => new Date(time),
      httpRequest: async ({ url }: { url: string }) => {
        let body: unknown = {};
        if (url.includes("/user/info")) body = { data: { userInfo: { realUserID: "42" } } };
        if (url.includes("/signin/status")) {
          if (status === 0) throw Error("cannot refresh status");
          body = { data: { days: [{ is_today: true, status, points: 400 }] } };
        }
        if (url.includes("/signin/claim")) {
          claims++;
          if (outcome === "lost") throw new Error("connection lost");
          body = { base_resp: { status_code: 1, status_msg: "try later" } };
        }
        return { status: 200, body, rawText: "", isChallenge: false };
      },
    };
    const run = () => runRemoteCheckinOnHost(home, payload, deps);
    time += 4 * 60_000;
    await run();
    time += 60_000;
    await runRemoteCheckinOnHost(home, { ...payload, mode: "inspect" }, deps);
    expect(claims).toBe(0);
    const retry = await runRemoteCheckinOnHost(home, { ...payload, scheduledBy: "source" }, deps);
    const reason = outcome === "lost" ? "connection lost" : "try later";
    expect(retry).toMatchObject([
      {
        status: "error",
        awaitingConfirmation: true,
        miniMaxRetryAt: null,
        miniMaxManualRetryAt: "2026-12-29T03:10:00.000Z",
        message: expect.stringContaining(reason),
      },
    ]);
    expect(claims).toBe(1);
    time += 60 * 60_000;
    status = 0;
    expect(await run()).toMatchObject([{ awaitingConfirmation: true, miniMaxRetryAt: null }]);
    status = 2;
    await runRemoteCheckinOnHost(home, { ...payload, scheduledBy: "source" }, deps);
    const [inspection] = await runRemoteCheckinOnHost(home, { ...payload, mode: "inspect" }, deps);
    expect(inspection?.message).toContain(reason);
    expect(claims).toBe(1);
    const click = () =>
      runRemoteCheckinOnHost(home, { ...payload, mode: "claim", manualFleet: true }, deps);
    const [[attempt]] = await Promise.all([click(), click()]);
    expect(attempt?.miniMaxManualRetryAt).toBe("2026-12-29T04:10:00.000Z");
    expect(claims).toBe(2);
    time += 4 * 60_000;
    expect((await click())[0]?.miniMaxManualRetryAt).toBe(attempt?.miniMaxManualRetryAt);
    expect(claims).toBe(2);
    status = 3;
    expect(await run()).toMatchObject([{ status: "already_checked_in", rewardAmount: 400 }]);
    expect(claims).toBe(2);
  },
);

test("a delayed scheduler respects TRAE congestion observed by the local daemon", async () => {
  const { runRemoteCheckinOnHost } = await import("../server/remote-checkin.mjs");
  const home = await makeTempDir("checkin-trae-busy-");
  const dir = path.join(home, "plugin-data", "provider-accounts");
  await mkdir(dir, { recursive: true });
  const storage = path.join(home, "storage.json");
  await writeFile(storage, JSON.stringify({ token: "fixture", userId: "42" }));
  await writeFile(
    path.join(home, "config.json"),
    JSON.stringify({
      plugins: {
        "provider-accounts": {
          enabled: true,
          distribution: { kind: "replica", sourceServerId: "owner" },
        },
      },
      providers: { "trae-cn": { env: { TRAE_CN_STORAGE_PATH: storage } } },
    }),
  );
  const dayKey = "2026-12-19";
  await writeFile(
    path.join(dir, "checkin-state.json"),
    JSON.stringify({
      records: {
        "trae-cn": {
          providerId: "trae-cn",
          providerKind: "trae-cn",
          dedupKey: "trae-cn:42",
          dayKey,
          status: "error",
          message: "当前参与用户太多，请稍后再试",
          checkedAt: "2026-12-19T03:00:00.000Z",
        },
      },
    }),
  );
  let claims = 0;
  const run = (minute: number) =>
    runRemoteCheckinOnHost(
      home,
      {
        dayKey,
        scheduledBy: "owner",
        mode: "claim",
        accounts: [{ id: "trae-cn", kind: "other-custom" }],
      },
      {
        now: () => new Date(Date.UTC(2026, 11, 19, 3, minute)),
        httpRequest: async ({ url }) => {
          if (url.endsWith("/claim")) claims++;
          const body = url.endsWith("/status")
            ? { checked_in: false }
            : { code: 0, checked_in: true, credits: 50 };
          return { status: 200, body, rawText: "", isChallenge: false };
        },
      },
    );
  expect((await run(10))[0]).toMatchObject({
    status: "error",
    checkedAt: "2026-12-19T03:00:00.000Z",
  });
  expect(claims).toBe(0);
  expect((await run(16))[0]?.status).toBe("claimed");
  expect(claims).toBe(1);
  await writeFile(storage, JSON.stringify({
    "iCubeAuthInfo://icube.cloudide": { token: "expired", userId: "43", expiresAt: 1600000000 },
    "iCubeAuthInfo://other": { token: "wrong", userId: "44" },
    "iCubeAuthInfo://icube-dc": { token: "renewed", userId: "43", expiresAt: 2000000000 },
  }));
  expect((await run(17))[0]).toMatchObject({ status: "claimed", dedupKey: "trae-cn:43" });
  expect((await run(18))[0]?.status).toBe("already_checked_in");
  expect(claims).toBe(2);
});

test("desktop extension setup only targets online hosts with the desktop provider", async () => {
  const { desktopTargets } = await import("./trae-checkin-install");
  const host = {
    serverId: "pc", hostLabel: "PC", hostStatus: "online", relayUnconfiguredCount: 0,
    agents: [{ providerId: "desktop-trae-cn", label: "TRAE", providerKind: "trae-cn" as const }],
  };
  expect(desktopTargets([host, { ...host, hostStatus: "offline" }, {
    ...host, agents: [{ ...host.agents[0]!, providerId: "trae-cli" }],
  }])).toEqual([host]);
  expect(desktopTargets([host, host])).toEqual([host]);
});

test.each(["claimed", "already_checked_in"] as const)(
  "a 1.4.23 MiniMax %s is rechecked before the next manual host claim",
  async (status) => {
    const { runRemoteCheckinOnHost } = await import("../server/remote-checkin.mjs");
    const home = await makeTempDir("minimax-old-panel-");
    const dir = path.join(home, "plugin-data", "provider-accounts");
    await mkdir(dir, { recursive: true });
    await mkdir(path.join(home, ".minimax"));
    await writeFile(path.join(home, "config.json"), "{}");
    await writeFile(
      path.join(home, ".minimax", "auth.json"),
      JSON.stringify({ accessToken: "test" }),
    );
    const id = "cli-minimax-code";
    const dayKey = "2026-12-30";
    const key = "minimax:cn:42";
    const old = {
      providerId: id,
      providerKind: "minimax" as const,
      dedupKey: key,
      dayKey,
      status,
      checkedAt: dayKey + "T01:00:00.000Z",
      rewardAmount: 1000,
      balanceBefore: 0,
      balanceAfter: 0,
      verified: status === "claimed",
    };
    const records = { [id]: old };
    const state = {
      todayKey: dayKey,
      records,
      enabled: true,
      scheduleTime: "10:05",
      timezone: "Asia/Shanghai",
      lastSweepAt: null,
      nextRunAt: null,
      disabledAccountIds: [],
    };
    const file = path.join(dir, "checkin-remote.json");
    await writeFile(file, JSON.stringify(records));
    await writeFile(path.join(dir, "checkin-state.json"), JSON.stringify(state));
    expect(buildDedupSeedFromState(state, "source", "Source")[key]).toBeUndefined();
    let signed = false;
    const events: string[] = [];
    const run = (mode: "claim" | "inspect") =>
      runRemoteCheckinOnHost(
        home,
        {
          mode,
          dayKey,
          accounts: [{ id, domesticPreset: "minimax-code", kind: "domestic-acp" }],
          completedByDedupKey: { [key]: old },
        },
        {
          platform: "win32",
          env: { SystemRoot: "C:\\Windows" },
          homedir: () => home,
          now: () => new Date(dayKey + "T01:00:10.000Z"),
          desktopExec: async () => {
            events.push("desktop");
            signed = true;
            return { stdout: "9" };
          },
          httpRequest: async ({ url }) => {
            const ok = (data: object) => ({
              status: 200,
              body: { data },
              rawText: "",
              isChallenge: false,
            });
            if (url.includes("/user/info")) return ok({ userInfo: { realUserID: "42" } });
            if (url.includes("/signin/status")) {
              events.push("status");
              return ok({
                days: [{ is_today: true, status: signed ? 3 : 2, day_no: 4, points: 1000 }],
              });
            }
            if (url.includes("/signin/claim")) events.push("post");
            return ok({});
          },
        },
      );
    const pending = await run("inspect");
    expect(mergeHostCheckinRecords([old], pending, dayKey, "inspect")[0]?.status).toBe("pending");
    const [result] = await run("claim");
    expect(result).toMatchObject({
      status: "claimed",
      miniMaxStatusConfirmed: true,
      rewardAmount: 1000,
    });
    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved[id].miniMaxStatusConfirmed).toBe(true);
    const seed = buildDedupSeedFromState({ ...state, records: saved }, "source", "Source");
    expect(seed[key]?.miniMaxStatusConfirmed).toBe(true);
    const [alias] = await run("claim");
    expect(alias).toMatchObject({ status: "already_checked_in", miniMaxStatusConfirmed: true });
    expect(events).toEqual(["status", "status", "desktop", "status"]);
  },
);

test("Windows keeps same-day MiniMax and WorkBuddy receipts through refresh and restart", async () => {
  const { runRemoteCheckinOnHost } = await import("../server/remote-checkin.mjs");
  const home = await makeTempDir("windows-receipts-");
  const profile = path.join(home, ".workbuddy", "auth");
  await mkdir(profile, { recursive: true });
  await mkdir(path.join(home, ".minimax"));
  await writeFile(path.join(home, "config.json"), "{}");
  await writeFile(
    path.join(home, ".minimax", "auth.json"),
    JSON.stringify({ accessToken: "test" }),
  );
  const desktop = path.join(profile, "workbuddy-desktop.info");
  const login = (uid: string, accessToken: unknown) =>
    writeFile(
      desktop,
      JSON.stringify({
        account: { uid, type: "" },
        auth: { domain: "www.workbuddy.cn", accessToken },
      }),
    );
  await login("same", "test");
  let user = "same";
  const submitted: string[] = [];
  const run = (mode: "inspect" | "claim", dayKey = "2026-12-30") =>
    runRemoteCheckinOnHost(
      home,
      {
        mode,
        dayKey,
        accounts: [
          {
            id: "cli-minimax-code",
            kind: "domestic-acp",
            domesticPreset: "minimax-code",
            nativeLogin: true,
          },
          {
            id: "desktop-workbuddy",
            kind: "domestic-acp",
            domesticPreset: "workbuddy",
            nativeLogin: true,
          },
        ],
      },
      {
        platform: "win32",
        env: {},
        homedir: () => home,
        httpRequest: async ({ url }) => {
          const ok = (data: object) => ({
            status: 200,
            body: { code: 0, data },
            rawText: "",
            isChallenge: false,
          });
          const today = { day_no: 1, is_today: true, status: 3, points: 400 };
          if (url.includes("/user/info")) return ok({ userInfo: { realUserID: user } });
          if (url.includes("/signin/status")) {
            const signed = submitted.includes("mm") && user === "same" && dayKey === "2026-12-30";
            return ok({ days: [{ ...today, status: signed ? 3 : 2 }] });
          }
          if (url.includes("/signin/claim")) {
            submitted.push("mm");
            return ok({
              claim_result: 1,
              claim_id: "receipt",
              day_no: 1,
              points: 400,
              expire_at_ms: 1801155435113,
              panel: { scene: 2, days: [today] },
            });
          }
          if (url.includes("daily-checkin")) {
            submitted.push("wb");
            return ok({ credit: 100 });
          }
          return ok({ active: true, today_checked_in: false });
        },
      },
    );
  expect(await run("claim")).toMatchObject([
    { status: "claimed", verified: true, miniMaxStatusConfirmed: true, rewardAmount: 400 },
    { status: "claimed", rewardAmount: 100 },
  ]);
  await login("same", { $wbEncrypted: true });
  for (const mode of ["inspect", "claim"] as const) {
    expect(await run(mode)).toMatchObject([
      { status: "already_checked_in", rewardAmount: 400 },
      { status: "already_checked_in", rewardAmount: 100 },
    ]);
  }
  expect((await run("inspect", "2026-12-31")).map((r) => r.status)).toEqual([
    "pending",
    "auth_expired",
  ]);
  user = "other";
  await login("other", { $wbEncrypted: true });
  expect((await run("inspect")).map((r) => r.status)).toEqual(["pending", "auth_expired"]);
  expect(submitted).toEqual(["mm", "wb"]);
});
