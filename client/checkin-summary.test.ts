import { describe, expect, test, vi } from "vitest";
import type { Translate } from "./messages";
import type { CheckinStateOutput, FleetAccountCheckinEntry } from "../shared/contracts";
import {
  buildFleetCheckinOverview,
  checkinNotice,
  deduplicateCheckinResults,
  desktopAttempt,
  withBuddyReceipts,
} from "./checkin-summary";
import type { FleetCheckinHostCatalog, FleetHostEntryLike } from "./remote-checkin";

function makeState(overrides: Partial<CheckinStateOutput> = {}): CheckinStateOutput {
  return {
    enabled: true,
    scheduleTime: "10:05",
    timezone: "Asia/Shanghai",
    todayKey: "2026-12-14",
    lastSweepAt: "2026-12-14T02:05:00.000Z",
    nextRunAt: "2026-12-15T02:05:00.000Z",
    disabledAccountIds: [],
    records: {},
    fleetLastRunAt: "2026-12-14T02:05:00.000Z",
    fleetHosts: {},
    ...overrides,
  };
}

test("an expired CodeBuddy copy shows the same-account sign-in steps", () => {
  const t = vi.fn<Translate>().mockReturnValue("reconnect");
  const notice = checkinNotice(
    {
      providerId: "workbuddy2",
      providerKind: "codebuddy",
      status: "auth_expired",
      checkedAt: "2027-01-01T06:00:00Z",
      dayKey: "2027-01-01",
      message: "CodeBuddy session expired. Please sign in again.",
    },
    t,
  );
  expect(notice?.detail).toBe("reconnect");
  expect(t).toHaveBeenCalledWith("checkin.renewCodeBuddy");
});

test("the WorkBuddy card sees a later same-UID receipt without changing login diagnostics", () => {
  const dayKey = "2027-01-01";
  const checkedAt = dayKey + "T03:10:00Z";
  const copied: FleetAccountCheckinEntry = {
    providerKind: "codebuddy",
    providerId: "workbuddy2",
    label: "WorkBuddy 2",
    status: "auth_expired",
    dedupKey: "codebuddy:second",
    dayKey,
    checkedAt,
  };
  const desktop = {
    ...copied,
    providerId: "desktop-workbuddy",
    status: "claimed" as const,
    rewardAmount: 100,
  };
  const state = makeState({
    todayKey: dayKey,
    fleetHosts: {
      low: {
        serverId: "low",
        hostLabel: "Notebook",
        dayKey,
        checkedAt,
        status: "ok",
        records: [desktop],
      },
    },
  });
  const entries = {
    workbuddy2: copied,
    desktop: { ...copied, status: "error" as const, message: "WorkBuddy" },
    workbuddy: { ...copied, providerId: "workbuddy", dedupKey: "codebuddy:main" },
    previous: { ...copied, providerId: "previous", dayKey: "2026-12-31" },
  };
  const cards = withBuddyReceipts(entries, state, "high");
  expect(cards.workbuddy2).toMatchObject({
    providerId: "workbuddy2",
    label: "WorkBuddy 2",
    status: "already_checked_in",
    rewardAmount: 100,
    sharedWithHostLabel: "Notebook",
  });
  expect(cards.desktop?.status).toBe("already_checked_in");
  expect(cards.workbuddy).toBe(entries.workbuddy);
  expect(cards.previous).toBe(entries.previous);
  expect(copied.status).toBe("auth_expired");
  expect(withBuddyReceipts(entries, state, "low").workbuddy2?.sharedWithHostLabel).toBeUndefined();
});

test("an uncredited MiniMax reply is shown as pending, with the actual desktop diagnostic", () => {
  const record = {
    providerKind: "minimax" as const,
    providerId: "minimax-code",
    dayKey: "2027-01-02",
    checkedAt: "2027-01-02T03:20:00Z",
    awaitingConfirmation: true as const,
    miniMaxDesktopPending: true as const,
    status: "error" as const,
    message: "请展开侧边栏。",
  };
  const t = vi.fn<Translate>().mockImplementation((key) => key);
  const notice = checkinNotice(record, t);
  expect(notice?.label).toBe("checkin.statusPending");
  expect(notice?.detail).toContain(record.message);
  const buddy = checkinNotice(
    { ...record, providerKind: "codebuddy", miniMaxDesktopPending: undefined },
    t,
  );
  expect(buddy?.label).toBe("checkin.awaitingConfirmation");
  expect(buddy?.detail).toBe(record.message);
});

describe("buildFleetCheckinOverview", () => {
  test("an unconfirmed Windows MiniMax login shows the reason and can retry on its online host", () => {
    const dayKey = "2026-12-14";
    const record: FleetAccountCheckinEntry = {
      providerId: "cli-minimax-code",
      providerKind: "minimax",
      dedupKey: "minimax:cn:42",
      status: "error",
      dayKey,
      checkedAt: dayKey + "T09:23:31Z",
      awaitingConfirmation: true,
      miniMaxRetryAt: null,
      message: "MiniMax claim HTTP 503 · try later",
    };
    const overview = (status: string) =>
      buildFleetCheckinOverview({
        todayKey: dayKey,
        pluginHostId: "source",
        hosts: [{ serverId: "low", label: "Low", status }],
        fleetCatalog: [],
        state: makeState({
          fleetHosts: {
            low: {
              serverId: "low",
              hostLabel: "Low",
              dayKey,
              checkedAt: record.checkedAt,
              status: "ok",
              records: [record],
            },
          },
        }),
      });
    const online = overview("online");
    expect(online.doneAgents).toBe(0);
    expect(online.accounts[0]?.claimTarget).toEqual({
      serverId: "low",
      providerId: "cli-minimax-code",
    });
    expect(overview("offline").accounts[0]?.claimTarget).toBeUndefined();
    const t = vi.fn<Translate>().mockReturnValue("retry");
    expect(checkinNotice(record, t)?.detail).toContain("HTTP 503");
    expect(t).toHaveBeenCalledWith("checkin.miniMaxRetry");
    record.miniMaxManualRetryAt = "2099-12-14T09:28:31Z";
    expect(checkinNotice(record, t)?.detail).toContain("try later");
    expect(t).toHaveBeenCalledWith("checkin.miniMaxRetryAfter", { time: expect.any(String) });
    record.providerKind = "trae-cn";
    expect(checkinNotice(record, t)?.detail).toBeNull();
  });

  test.each(["claimed", "already_checked_in"] as const)(
    "a v1.4.23 MiniMax %s cannot credit the total or hide a current pending day",
    (status) => {
      const todayKey = "2026-12-14";
      const old = {
        providerId: "cli-minimax-code",
        providerKind: "minimax" as const,
        dayKey: todayKey,
        dedupKey: "minimax:cn:42",
        checkedAt: todayKey + "T01:00:00Z",
        status,
        verified: status === "claimed",
        rewardAmount: 1000,
      };
      const result = buildFleetCheckinOverview({
        todayKey,
        pluginHostId: "pc",
        hosts: [{ serverId: "pc", label: "PC", status: "online" }],
        fleetCatalog: [],
        state: makeState({ records: { [old.providerId]: old } }),
      });
      expect(result.doneAgents).toBe(0);
      expect(result.claimedTotals.size).toBe(0);
      expect(deduplicateCheckinResults([old])).toMatchObject([
        { status: "error", awaitingConfirmation: true, rewardAmount: undefined },
      ]);
      expect(result.accounts[0]?.claimTarget?.providerId).toBe(old.providerId);
      const pending = { ...old, status: "pending" as const, checkedAt: todayKey + "T01:02:00Z" };
      expect(deduplicateCheckinResults([old, pending])).toEqual([pending]);
    },
  );

  test("standalone Windows receipts remain actionable alongside an unrelated catalog entry", () => {
    const todayKey = "2026-12-14";
    const base = {
      dayKey: todayKey,
      checkedAt: "2026-12-14T03:00:00Z",
      status: "pending" as const,
    };
    const overview = buildFleetCheckinOverview({
      todayKey,
      pluginHostId: "low",
      hosts: [{ serverId: "low", label: "Low", status: "online" }],
      fleetCatalog: [
        {
          serverId: "low",
          hostLabel: "Low",
          hostStatus: "online",
          relayUnconfiguredCount: 0,
          agents: [
            { providerId: "qoder", providerKind: "qoder", label: "Qoder" },
            { providerId: "codebuddy-code", providerKind: "codebuddy", label: "Codebuddy Code" },
          ],
        },
      ],
      state: makeState({
        records: {
          "codebuddy-code": {
            ...base,
            providerKind: "codebuddy",
            providerId: "codebuddy-code",
            status: "unsupported",
            message: "No CodeBuddy / WorkBuddy OAuth session found.",
          },
          "desktop-workbuddy": {
            ...base,
            providerKind: "codebuddy",
            providerId: "desktop-workbuddy",
          },
          "cli-minimax-code": { ...base, providerKind: "minimax", providerId: "cli-minimax-code" },
          removed: { ...base, providerKind: "qoder", providerId: "removed" },
        },
      }),
    });
    expect(overview.accounts).toHaveLength(3);
    expect(overview.accounts.find((a) => a.label === "MiniMax Code")?.claimTarget).toEqual({
      serverId: "low",
      providerId: "cli-minimax-code",
    });
    expect(overview.accounts.find((a) => a.label === "WorkBuddy")?.claimTarget).toEqual({
      serverId: "low",
      providerId: "desktop-workbuddy",
    });
  });
  test("deduplicates same agent and same account across multiple hosts and keeps real claimed status", () => {
    const hosts: FleetHostEntryLike[] = [
      { serverId: "srv_mac", label: "Mac", status: "online" },
      { serverId: "srv_idc", label: "IDC服务器", status: "online" },
      { serverId: "srv_win", label: "Windows", status: "online" },
    ];
    const fleetCatalog: FleetCheckinHostCatalog[] = [
      {
        serverId: "srv_mac",
        hostLabel: "Mac",
        hostStatus: "online",
        relayUnconfiguredCount: 0,
        agents: [
          { providerId: "minimax-code", label: "MiniMax Code", providerKind: "minimax" },
          { providerId: "qoder", label: "Qoder CLI", providerKind: "qoder" },
          { providerId: "qoder-cn", label: "Qoder CLI CN", providerKind: "qoder-cn" },
        ],
      },
      {
        serverId: "srv_idc",
        hostLabel: "IDC服务器",
        hostStatus: "online",
        relayUnconfiguredCount: 0,
        agents: [
          { providerId: "minimax-code", label: "MiniMax Code", providerKind: "minimax" },
          { providerId: "qoder", label: "Qoder CLI", providerKind: "qoder" },
          { providerId: "qoder-cn", label: "Qoder CLI CN", providerKind: "qoder-cn" },
        ],
      },
      {
        serverId: "srv_win",
        hostLabel: "Windows",
        hostStatus: "online",
        relayUnconfiguredCount: 0,
        agents: [
          { providerId: "minimax-code", label: "MiniMax Code", providerKind: "minimax" },
          { providerId: "qoder", label: "Qoder CLI", providerKind: "qoder" },
        ],
      },
    ];

    const state = makeState({
      records: {
        "minimax-code": {
          providerId: "minimax-code",
          providerKind: "minimax",
          miniMaxStatusConfirmed: true,
          status: "claimed",
          checkedAt: "2026-12-14T02:05:00.000Z",
          dayKey: "2026-12-14",
          rewardAmount: 400,
          rewardUnit: "credits",
          balanceBefore: 1000,
          balanceAfter: 1400,
          balanceUnit: "credits",
          streakDays: 3,
          dedupKey: "minimax:cn:123456789012345678",
        },
        qoder: {
          providerId: "qoder",
          providerKind: "qoder",
          status: "no_campaign",
          checkedAt: "2026-12-14T02:05:01.000Z",
          dayKey: "2026-12-14",
          balanceBefore: 500,
          balanceAfter: 500,
          balanceUnit: "credits",
          dedupKey: "qoder:uid-intl",
        },
        "qoder-cn": {
          providerId: "qoder-cn",
          providerKind: "qoder-cn",
          status: "no_campaign",
          checkedAt: "2026-12-14T02:05:02.000Z",
          dayKey: "2026-12-14",
          balanceBefore: 300,
          balanceAfter: 300,
          balanceUnit: "credits",
          dedupKey: "qoder-cn:uid-cn",
        },
      },
      fleetHosts: {
        srv_idc: {
          serverId: "srv_idc",
          hostLabel: "IDC服务器",
          status: "ok",
          checkedAt: "2026-12-14T02:06:00.000Z",
          dayKey: "2026-12-14",
          records: [
            {
              providerId: "minimax-code",
              label: "MiniMax Code",
              providerKind: "minimax",
              miniMaxStatusConfirmed: true,
              status: "already_checked_in",
              checkedAt: "2026-12-14T02:06:00.000Z",
              dayKey: "2026-12-14",
              rewardAmount: 400,
              rewardUnit: "credits",
              balanceBefore: 1000,
              balanceAfter: 1400,
              balanceUnit: "credits",
              dedupKey: "minimax:cn:123456789012345678",
              sharedWithHostLabel: "Mac",
            },
            {
              providerId: "qoder",
              label: "Qoder CLI",
              providerKind: "qoder",
              status: "no_campaign",
              checkedAt: "2026-12-14T02:06:01.000Z",
              dayKey: "2026-12-14",
              balanceBefore: 500,
              balanceAfter: 500,
              balanceUnit: "credits",
              dedupKey: "qoder:uid-intl",
            },
            {
              providerId: "qoder-cn",
              label: "Qoder CLI CN",
              providerKind: "qoder-cn",
              status: "no_campaign",
              checkedAt: "2026-12-14T02:06:02.000Z",
              dayKey: "2026-12-14",
              balanceBefore: 300,
              balanceAfter: 300,
              balanceUnit: "credits",
              dedupKey: "qoder-cn:uid-cn",
            },
          ],
        },
        srv_win: {
          serverId: "srv_win",
          hostLabel: "Windows",
          status: "ok",
          checkedAt: "2026-12-14T02:07:00.000Z",
          dayKey: "2026-12-14",
          records: [
            {
              providerId: "minimax-code",
              label: "MiniMax Code",
              providerKind: "minimax",
              miniMaxStatusConfirmed: true,
              status: "already_checked_in",
              checkedAt: "2026-12-14T02:07:00.000Z",
              dayKey: "2026-12-14",
              rewardAmount: 400,
              rewardUnit: "credits",
              balanceBefore: 1000,
              balanceAfter: 1450,
              balanceUnit: "credits",
              dedupKey: "minimax:cn:123456789012345678",
              sharedWithHostLabel: "Mac",
            },
            {
              providerId: "qoder",
              label: "Qoder CLI",
              providerKind: "qoder",
              status: "no_campaign",
              checkedAt: "2026-12-14T02:07:01.000Z",
              dayKey: "2026-12-14",
              balanceBefore: 500,
              balanceAfter: 500,
              balanceUnit: "credits",
              dedupKey: "qoder:uid-intl",
            },
          ],
        },
      },
    });

    const overview = buildFleetCheckinOverview({
      hosts,
      fleetCatalog,
      state,
      pluginHostId: "srv_mac",
      todayKey: "2026-12-14",
    });

    // 8 per-host entries collapse to exactly 3 unique (agent + account) rows.
    expect(overview.accounts).toHaveLength(3);
    expect(overview.totalAgents).toBe(3);
    // Only MiniMax actually checked in; Qoder CLI & Qoder CLI CN are no_campaign so NOT counted as done.
    expect(overview.doneAgents).toBe(1);
    expect(overview.pendingAgents).toBe(0);
    expect(overview.claimedTotals.get("credits")).toBe(400);
    // 1450 (freshest MiniMax balance) + 500 (Qoder) + 300 (Qoder CN) = 2250, counted once each.
    expect(overview.balanceTotals.get("credits")).toBe(2250);

    const mm = overview.accounts[0]!;
    expect(mm.label).toBe("MiniMax Code");
    expect(mm.record?.status).toBe("claimed");
    expect(mm.record?.sharedWithHostLabel).toBeUndefined();
    expect(mm.record?.balanceBefore).toBe(1000);
    expect(mm.record?.balanceAfter).toBe(1450);
    expect(mm.record?.rewardAmount).toBe(400);
    expect(mm.hostLabels).toEqual(["Mac", "IDC服务器", "Windows"]);

    expect(overview.accounts[1]?.record?.status).toBe("no_campaign");
    expect(overview.accounts[1]?.hostLabels).toEqual(["Mac", "IDC服务器", "Windows"]);
    expect(overview.accounts[2]?.record?.status).toBe("no_campaign");
    expect(overview.accounts[2]?.hostLabels).toEqual(["Mac", "IDC服务器"]);
  });

  test("keeps different accounts of the same agent separate and merges shared Tencent UID aliases", () => {
    const hosts: FleetHostEntryLike[] = [
      { serverId: "srv_mac", label: "Mac", status: "online" },
      { serverId: "srv_idc", label: "IDC", status: "online" },
    ];
    const fleetCatalog: FleetCheckinHostCatalog[] = [
      {
        serverId: "srv_mac",
        hostLabel: "Mac",
        hostStatus: "online",
        relayUnconfiguredCount: 0,
        agents: [
          { providerId: "workbuddy", label: "WorkBuddy", providerKind: "codebuddy" },
          { providerId: "codebuddy-code", label: "Codebuddy Code", providerKind: "codebuddy" },
          {
            providerId: "qoder",
            label: "Qoder CLI",
            providerKind: "qoder",
            accountHint: "user1@example.com",
          },
          {
            providerId: "qoder-cn",
            label: "Qoder CLI CN",
            providerKind: "qoder-cn",
            accountHint: "user1@example.com",
          },
        ],
      },
      {
        serverId: "srv_idc",
        hostLabel: "IDC",
        hostStatus: "online",
        relayUnconfiguredCount: 0,
        agents: [
          {
            providerId: "qoder",
            label: "Qoder CLI",
            providerKind: "qoder",
            accountHint: "user2@example.com",
          },
        ],
      },
    ];

    const state = makeState({
      records: {
        workbuddy: {
          providerId: "workbuddy",
          providerKind: "codebuddy",
          status: "claimed",
          checkedAt: "2026-12-14T02:05:00.000Z",
          dayKey: "2026-12-14",
          rewardAmount: 100,
          rewardUnit: "credits",
          balanceBefore: 200,
          balanceAfter: 300,
          balanceUnit: "credits",
          dedupKey: "codebuddy:same-uid",
        },
        "codebuddy-code": {
          providerId: "codebuddy-code",
          providerKind: "codebuddy",
          status: "already_checked_in",
          checkedAt: "2026-12-14T02:05:01.000Z",
          dayKey: "2026-12-14",
          rewardAmount: 100,
          rewardUnit: "credits",
          balanceBefore: 200,
          balanceAfter: 300,
          balanceUnit: "credits",
          dedupKey: "codebuddy:same-uid",
        },
        qoder: {
          providerId: "qoder",
          providerKind: "qoder",
          status: "claimed",
          checkedAt: "2026-12-14T02:05:02.000Z",
          dayKey: "2026-12-14",
          rewardAmount: 100,
          rewardUnit: "credits",
          balanceBefore: 500,
          balanceAfter: 600,
          balanceUnit: "credits",
          dedupKey: "qoder:uid-account-1",
        },
        "qoder-cn": {
          providerId: "qoder-cn",
          providerKind: "qoder-cn",
          status: "no_campaign",
          checkedAt: "2026-12-14T02:05:03.000Z",
          dayKey: "2026-12-14",
          balanceBefore: 300,
          balanceAfter: 300,
          balanceUnit: "credits",
          dedupKey: "qoder-cn:uid-cn-1",
        },
      },
      fleetHosts: {
        srv_idc: {
          serverId: "srv_idc",
          hostLabel: "IDC",
          status: "ok",
          checkedAt: "2026-12-14T02:06:00.000Z",
          dayKey: "2026-12-14",
          records: [
            {
              providerId: "qoder",
              label: "Qoder CLI",
              providerKind: "qoder",
              status: "pending",
              checkedAt: "2026-12-14T02:06:00.000Z",
              dayKey: "2026-12-14",
              rewardAmount: 100,
              rewardUnit: "credits",
              balanceBefore: 400,
              balanceAfter: 400,
              balanceUnit: "credits",
              dedupKey: "qoder:uid-account-2",
            },
          ],
        },
      },
    });

    const overview = buildFleetCheckinOverview({
      hosts,
      fleetCatalog,
      state,
      pluginHostId: "srv_mac",
      todayKey: "2026-12-14",
    });

    // WorkBuddy + Codebuddy Code merged into 1; Qoder account 1, Qoder CN, and Qoder account 2 stay distinct => 4 rows.
    expect(overview.accounts).toHaveLength(4);
    expect(overview.accounts[0]?.label).toBe("WorkBuddy");
    expect(overview.accounts[0]?.aliasLabels).toEqual(["Codebuddy Code"]);
    expect(overview.accounts[0]?.record?.status).toBe("claimed");

    const qoderRows = overview.accounts.filter((a) => a.providerKind === "qoder");
    expect(qoderRows).toHaveLength(2);
    expect(qoderRows.map((a) => a.accountHint)).toEqual(["user1@example.com", "user2@example.com"]);
    expect(overview.accounts.filter((a) => a.providerKind === "qoder-cn")).toHaveLength(1);
    expect(overview.doneAgents).toBe(2);
    expect(overview.pendingAgents).toBe(1);
    expect(overview.balanceTotals.get("credits")).toBe(300 + 600 + 300 + 400);
  });

  test("deduplicates offline host using historical dedupKey or synced accountHint regardless of host order", () => {
    const hosts: FleetHostEntryLike[] = [
      { serverId: "srv_win", label: "Windows", status: "offline" },
      { serverId: "srv_mac", label: "Mac", status: "online" },
    ];
    const fleetCatalog: FleetCheckinHostCatalog[] = [
      {
        serverId: "srv_win",
        hostLabel: "Windows",
        hostStatus: "offline",
        relayUnconfiguredCount: 0,
        agents: [
          { providerId: "codebuddy-code", label: "Codebuddy Code", providerKind: "codebuddy" },
          {
            providerId: "minimax-code",
            label: "MiniMax Code",
            providerKind: "minimax",
            accountHint: "mm@example.com",
          },
        ],
      },
      {
        serverId: "srv_mac",
        hostLabel: "Mac",
        hostStatus: "online",
        relayUnconfiguredCount: 0,
        agents: [
          { providerId: "codebuddy-code", label: "Codebuddy Code", providerKind: "codebuddy" },
          {
            providerId: "minimax-code",
            label: "MiniMax Code",
            providerKind: "minimax",
            accountHint: "mm@example.com",
          },
        ],
      },
    ];

    const state = makeState({
      records: {
        "codebuddy-code": {
          providerId: "codebuddy-code",
          providerKind: "codebuddy",
          status: "already_checked_in",
          checkedAt: "2026-12-14T02:05:00.000Z",
          dayKey: "2026-12-14",
          rewardAmount: 100,
          rewardUnit: "credits",
          balanceBefore: 231.53,
          balanceAfter: 231.53,
          balanceUnit: "credits",
          dedupKey: "codebuddy:uid-566",
        },
        "minimax-code": {
          providerId: "minimax-code",
          providerKind: "minimax",
          miniMaxStatusConfirmed: true,
          status: "claimed",
          checkedAt: "2026-12-14T02:05:01.000Z",
          dayKey: "2026-12-14",
          rewardAmount: 400,
          rewardUnit: "credits",
          dedupKey: "minimax:cn:123456789012345678",
        },
      },
      fleetHosts: {
        // Yesterday's snapshot on offline Windows host carries historical dedupKey
        srv_win: {
          serverId: "srv_win",
          hostLabel: "Windows",
          status: "offline",
          checkedAt: "2026-12-13T02:05:00.000Z",
          dayKey: "2026-12-13",
          records: [
            {
              providerId: "codebuddy-code",
              label: "Codebuddy Code",
              providerKind: "codebuddy",
              status: "already_checked_in",
              checkedAt: "2026-12-13T02:05:00.000Z",
              dayKey: "2026-12-13",
              dedupKey: "codebuddy:uid-566",
            },
            {
              providerId: "minimax-code",
              label: "MiniMax Code",
              providerKind: "minimax",
              status: "claimed",
              checkedAt: "2026-12-13T02:05:00.000Z",
              dayKey: "2026-12-13",
              // Old token-hash dedupKey from previous version, bridged by accountHint!
              dedupKey: "minimax:cn:oldhash1234",
            },
          ],
        },
      },
    });

    const overview = buildFleetCheckinOverview({
      hosts,
      fleetCatalog,
      state,
      pluginHostId: "srv_mac",
      todayKey: "2026-12-14",
    });

    expect(overview.accounts).toHaveLength(2);
    expect(overview.doneAgents).toBe(2);
    expect(overview.accounts[0]?.hostLabels).toEqual(["Windows", "Mac"]);
    expect(overview.accounts[0]?.primaryHostLabel).toBe("Mac");
    expect(overview.accounts[1]?.hostLabels).toEqual(["Windows", "Mac"]);
    expect(overview.accounts[1]?.primaryHostLabel).toBe("Mac");
    expect(overview.accounts[1]?.record?.status).toBe("claimed");
  });

  test("deduplicateCheckinResults keeps real claimed status over cross-host already_checked_in for toast summaries", () => {
    const raw: FleetAccountCheckinEntry[] = [
      {
        providerId: "minimax-code",
        providerKind: "minimax",
        miniMaxStatusConfirmed: true,
        status: "claimed",
        checkedAt: "2026-12-14T02:05:00.000Z",
        dayKey: "2026-12-14",
        rewardAmount: 400,
        dedupKey: "minimax:cn:34608",
      },
      {
        providerId: "minimax-code",
        providerKind: "minimax",
        miniMaxStatusConfirmed: true,
        status: "already_checked_in",
        checkedAt: "2026-12-14T02:05:02.000Z",
        dayKey: "2026-12-14",
        rewardAmount: 400,
        dedupKey: "minimax:cn:34608",
        sharedWithHostLabel: "Mac",
      },
      {
        providerId: "qoder",
        providerKind: "qoder",
        status: "no_campaign",
        checkedAt: "2026-12-14T02:05:03.000Z",
        dayKey: "2026-12-14",
        dedupKey: "qoder:uid-1",
      },
      {
        providerId: "qoder",
        providerKind: "qoder",
        status: "no_campaign",
        checkedAt: "2026-12-14T02:05:04.000Z",
        dayKey: "2026-12-14",
        dedupKey: "qoder:uid-1",
      },
    ];

    const deduped = deduplicateCheckinResults(raw);
    const unknown = { ...raw[0]!, dedupKey: undefined, status: "auth_expired" as const };
    expect(deduplicateCheckinResults([unknown, { ...unknown }])).toHaveLength(2);
    expect(deduped).toHaveLength(2);
    expect(deduped[0]?.status).toBe("claimed");
    expect(deduped[1]?.status).toBe("no_campaign");
  });

  test("verified Qoder no_campaign supersedes stale legacy already_checked_in without rewardAmount", () => {
    const hosts: FleetHostEntryLike[] = [
      { serverId: "srv_mac", label: "Mac", status: "online" },
      { serverId: "srv_idc", label: "IDC", status: "online" },
    ];
    const fleetCatalog: FleetCheckinHostCatalog[] = [
      {
        serverId: "srv_mac",
        hostLabel: "Mac",
        hostStatus: "online",
        relayUnconfiguredCount: 0,
        agents: [
          { providerId: "qoder", label: "Qoder CLI", providerKind: "qoder" },
          { providerId: "qoder-cn", label: "Qoder CLI CN", providerKind: "qoder-cn" },
        ],
      },
      {
        serverId: "srv_idc",
        hostLabel: "IDC",
        hostStatus: "online",
        relayUnconfiguredCount: 0,
        agents: [
          { providerId: "qoder", label: "Qoder CLI", providerKind: "qoder" },
          { providerId: "qoder-cn", label: "Qoder CLI CN", providerKind: "qoder-cn" },
        ],
      },
    ];

    const state = makeState({
      records: {
        qoder: {
          providerId: "qoder",
          providerKind: "qoder",
          status: "no_campaign",
          checkedAt: "2026-12-14T03:00:00.000Z",
          dayKey: "2026-12-14",
          balanceBefore: 500,
          balanceAfter: 500,
          balanceUnit: "credits",
          dedupKey: "qoder:uid-intl",
        },
        "qoder-cn": {
          providerId: "qoder-cn",
          providerKind: "qoder-cn",
          status: "no_campaign",
          checkedAt: "2026-12-14T03:00:00.000Z",
          dayKey: "2026-12-14",
          balanceBefore: 300,
          balanceAfter: 300,
          balanceUnit: "credits",
          dedupKey: "qoder-cn:uid-cn",
        },
      },
      fleetHosts: {
        srv_idc: {
          serverId: "srv_idc",
          hostLabel: "IDC",
          status: "ok",
          checkedAt: "2026-12-14T02:00:00.000Z",
          dayKey: "2026-12-14",
          records: [
            {
              // Stale v1.3.4 promo-banner false positive (no rewardAmount)
              providerId: "qoder",
              label: "Qoder CLI",
              providerKind: "qoder",
              status: "already_checked_in",
              checkedAt: "2026-12-14T02:00:00.000Z",
              dayKey: "2026-12-14",
              balanceBefore: 500,
              balanceAfter: 500,
              balanceUnit: "credits",
              dedupKey: "qoder:uid-intl",
            },
            {
              // Genuine CLAIM_BENEFIT already_checked_in WITH rewardAmount
              providerId: "qoder-cn",
              label: "Qoder CLI CN",
              providerKind: "qoder-cn",
              status: "already_checked_in",
              checkedAt: "2026-12-14T02:00:00.000Z",
              dayKey: "2026-12-14",
              rewardAmount: 100,
              rewardUnit: "credits",
              balanceBefore: 300,
              balanceAfter: 300,
              balanceUnit: "credits",
              dedupKey: "qoder-cn:uid-cn",
            },
          ],
        },
      },
    });

    const overview = buildFleetCheckinOverview({
      hosts,
      fleetCatalog,
      state,
      pluginHostId: "srv_mac",
      todayKey: "2026-12-14",
    });

    expect(overview.accounts).toHaveLength(2);
    expect(overview.accounts[0]?.record?.status).toBe("no_campaign");
    expect(overview.accounts[1]?.record?.status).toBe("already_checked_in");
    expect(overview.accounts[1]?.record?.rewardAmount).toBe(100);
    expect(overview.doneAgents).toBe(1);
  });
});

test("a shared TRAE account with only busy and expired logins stays out of the rewards list", () => {
  const record = {
    providerKind: "trae-cn" as const,
    status: "error" as const,
    providerId: "trae-cn",
    dayKey: "2026-12-14",
    dedupKey: "trae-cn:42",
    checkedAt: "2026-12-14T02:05:00Z",
    message: "当前参与用户太多，请稍后再试",
  };
  const overview = buildFleetCheckinOverview({
    pluginHostId: "local",
    todayKey: record.dayKey,
    fleetCatalog: [],
    hosts: [
      { serverId: "local", label: "Local", status: "online" },
      { serverId: "win", label: "Windows", status: "online" },
    ],
    state: makeState({
      records: { "trae-cn": { ...record, status: "auth_expired" } },
      fleetHosts: {
        win: {
          serverId: "win",
          hostLabel: "Windows",
          checkedAt: record.checkedAt,
          status: "ok",
          dayKey: record.dayKey,
          records: [{ ...record, providerId: "traecli" }],
        },
      },
    }),
  });
  expect(overview.accounts).toEqual([]);
  expect(overview.totalAgents).toBe(0);
  expect(overview.onlineHostCount).toBe(2);
});

test("an offline pending copy does not hide the online TRAE retry or select an expired login", () => {
  const record = {
    providerKind: "trae-cn" as const,
    status: "pending" as const,
    providerId: "trae-cn",
    dayKey: "2026-12-14",
    dedupKey: "trae-cn:42",
    checkedAt: "2026-12-14T02:05:00Z",
  };
  const snapshot = { checkedAt: record.checkedAt, dayKey: record.dayKey, status: "ok" as const };
  const view = buildFleetCheckinOverview({
    pluginHostId: "mac",
    todayKey: record.dayKey,
    fleetCatalog: [],
    hosts: [
      { serverId: "mac", label: "Mac", status: "online" },
      { serverId: "old", label: "Old", status: "offline" },
      { serverId: "win", label: "Windows", status: "online" },
    ],
    state: makeState({
      records: { "trae-cn": { ...record, status: "auth_expired" } },
      fleetHosts: {
        old: { ...snapshot, serverId: "old", hostLabel: "Old", records: [record] },
        win: {
          ...snapshot,
          serverId: "win",
          hostLabel: "Windows",
          records: [
            {
              ...record,
              status: "error",
              message: "当前参与用户太多，请稍后再试",
              providerId: "traecli",
            },
          ],
        },
      },
    }),
  });
  expect(view.accounts).toHaveLength(1);
  expect(view.accounts[0]?.claimTarget).toEqual({ serverId: "win", providerId: "traecli" });
});

test("an account with a single online target can be claimed before the first scheduled check", () => {
  const overview = buildFleetCheckinOverview({
    pluginHostId: "mac",
    todayKey: "2026-12-14",
    state: makeState(),
    hosts: [{ serverId: "mac", label: "Mac", status: "online" }],
    fleetCatalog: [
      {
        serverId: "mac",
        hostLabel: "Mac",
        hostStatus: "online",
        relayUnconfiguredCount: 0,
        agents: [{ providerId: "trae-cn", label: "TRAE", providerKind: "trae-cn" }],
      },
    ],
  });
  expect(overview.accounts[0]?.claimTarget).toEqual({ serverId: "mac", providerId: "trae-cn" });
});

test("an expired desktop is hidden without suppressing a new uninspected desktop", () => {
  const hosts = ["mac", "win"].map((serverId) => ({ serverId, label: serverId, status: "online" as const }));
  const overview = buildFleetCheckinOverview({
    pluginHostId: "mac",
    todayKey: "2026-12-14",
    state: makeState({
      records: {
        "desktop-trae-cn": {
          providerId: "desktop-trae-cn",
          providerKind: "trae-cn",
          status: "auth_expired",
          checkedAt: "2026-12-14T02:05:00Z",
          dayKey: "2026-12-14",
        },
      },
    }),
    hosts,
    fleetCatalog: hosts.map(({ serverId, label, status }) => ({
      serverId,
      hostLabel: label,
      hostStatus: status,
      relayUnconfiguredCount: 0,
      agents: [{ providerId: "desktop-trae-cn", label: "TRAE", providerKind: "trae-cn" as const }],
    })),
  });
  expect(overview.accounts.map((row) => row.claimTarget?.serverId)).toEqual(["win"]);
});

test("TRAE rows and totals exclude failed logins but reflect a second desktop once it succeeds", () => {
  const dayKey = "2026-12-27";
  const checkedAt = dayKey + "T07:30:00Z";
  const hosts = ["high", "mac", "idc", "low"].map(serverId => ({ serverId, label: serverId, status: "online" }));
  const overview = (fixed: boolean) => buildFleetCheckinOverview({
    hosts, pluginHostId: "high", fleetCatalog: [], todayKey: dayKey,
    state: makeState({
      todayKey: dayKey,
      fleetHosts: Object.fromEntries(hosts.map(({serverId}) => {
        let status: FleetAccountCheckinEntry["status"] = "auth_expired";
        if (serverId === "high") status = "already_checked_in";
        if (serverId === "low") status = fixed ? "claimed" : "error";
        const record: FleetAccountCheckinEntry = {
          dayKey, checkedAt, label: "TRAE 国内版", providerId: "desktop-trae-cn", providerKind: "trae-cn",
          dedupKey: { low: "trae-cn:2", high: "trae-cn:1", mac: "trae-cn:1" }[serverId],
          status,
          rewardAmount: 50,
          ...(serverId === "low" && !fixed ? { message: "当前参与用户太多，请稍后再试", balanceAfter: 123 } : {}),
        };
        return [serverId, { serverId, hostLabel: serverId, status: "ok", dayKey, checkedAt, records: [record] }];
      })),
    }),
  });
  const before = overview(false);
  expect(before.accounts).toHaveLength(1);
  expect(before.accounts[0]?.hostLabels).toEqual(["high", "mac"]);
  expect(before.totalAgents).toBe(1);
  expect(before.claimedTotals.get("credits")).toBe(50);
  expect(before.balanceTotals.size).toBe(0);
  const after = overview(true);
  expect(after.doneAgents).toBe(2);
  expect(after.claimedTotals.get("credits")).toBe(100);
});

test("desktop progress never treats a verified install or an earlier claim as this run's receipt", () => {
  const checkedAt = "2026-12-27T11:08:03.000Z";
  const dayKey = "2026-12-27";
  const record = {
    providerId: "desktop-trae-cn", providerKind: "trae-cn" as const, dayKey,
    status: "error" as const, checkedAt: "2026-12-27T11:08:41.000Z", message: "Window closed",
  };
  const host = { serverId: "low", hostLabel: "Low", status: "ok" as const, checkedAt, dayKey, records: [record] };
  const state = makeState({
    todayKey: dayKey, fleetLastRunAt: checkedAt,
    fleetHosts: { low: { ...host, desktopAttempt: record }, mac: { ...host, serverId: "mac" } },
  });
  expect(desktopAttempt(state, "mac", undefined, false)).toBeUndefined();
  expect(desktopAttempt(state, "low", "waiting", true)).toBe("waiting");
  expect(desktopAttempt(state, "low", "waiting", false)).toBe("unconfirmed");
  expect(desktopAttempt(state, "low", undefined, false)).toEqual({ record });
  const current = { record: { ...record, status: "claimed" as const, checkedAt: "2026-12-27T11:09:01.000Z" } };
  expect(desktopAttempt(state, "low", current, false)).toEqual(current);
  // A different target clock must not hide a real receipt from the current run.
  record.checkedAt = "2026-12-27T11:08:00.000Z";
  expect(desktopAttempt(state, "low", undefined, false)).toEqual({ record });
  state.fleetLastRunAt = "2026-12-27T12:00:00.000Z";
  expect(desktopAttempt(state, "low", undefined, false)).toBeUndefined();
});

test("a shared Windows WorkBuddy receipt stays visible and counts once per Tencent account", () => {
  const dayKey = "2026-12-30";
  const checkedAt = dayKey + "T00:45:58Z";
  const hosts = ["high", "low"].map((serverId) => ({
    serverId,
    label: serverId,
    status: "online",
  }));
  const fleetHosts: NonNullable<CheckinStateOutput["fleetHosts"]> = {};
  for (const { serverId } of hosts) {
    const shared = {
      checkedAt,
      dayKey,
      providerKind: "codebuddy" as const,
      dedupKey: "codebuddy:" + serverId,
      rewardAmount: 100,
      balanceBefore: serverId === "low" ? 3400 : 1310.81,
      balanceAfter: serverId === "low" ? 3500 : 1410.81,
    };
    fleetHosts[serverId] = {
      serverId,
      hostLabel: serverId,
      dayKey,
      checkedAt,
      status: "ok",
      records: [
        { ...shared, providerId: "codebuddy-code", label: "Codebuddy Code", status: "claimed" },
        {
          ...shared,
          providerId: "desktop-workbuddy",
          label: "WorkBuddy",
          status: "already_checked_in",
        },
      ],
    };
  }
  const overview = buildFleetCheckinOverview({
    hosts,
    todayKey: dayKey,
    pluginHostId: "source",
    state: makeState({ todayKey: dayKey, fleetHosts }),
    fleetCatalog: [],
  });
  expect(overview.doneAgents).toBe(2);
  expect(overview.claimedTotals.get("credits")).toBe(200);
  expect(overview.accounts.find((row) => row.primaryHostServerId === "low")).toMatchObject({
    label: "WorkBuddy",
    aliasLabels: ["Codebuddy Code"],
    hostLabels: ["low"],
    record: { status: "claimed", rewardAmount: 100, balanceBefore: 3400, balanceAfter: 3500 },
  });
});
