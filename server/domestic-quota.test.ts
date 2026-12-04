import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import type { ManagedAccount } from "../shared/contracts";
import {
  parseBuddyUsage,
  parseQoderUsage,
  parseZcodeUsage,
  readDomesticQuota,
} from "./domestic-quota";

const portal = "https://www.workbuddy.cn/docs/workbuddy/Usage";
const folder = await mkdtemp(path.join(tmpdir(), "paseo-test-quota-"));
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});
const card = (preset: ManagedAccount["domesticPreset"], dir?: string) =>
  ({
    id: preset,
    domesticPreset: preset,
    isolatedDir: dir || null,
    authState: "logged_in",
    kind: "domestic-acp",
  }) as ManagedAccount;

it("keeps Qoder session usage separate from the account's multiple credit buckets", () => {
  expect(parseQoderUsage({ session: { total_credits: 10 } }, portal).status).toBe("unknown");
  const answer = parseQoderUsage(
    {
      totalUsagePercentage: 65,
      isQuotaExceeded: false,
      userQuota: { remaining: 0, total: 100 },
      addOnQuota: { remaining: 35, total: 50 },
    },
    portal,
  );
  expect(answer).toMatchObject({
    remainingPct: 35,
    status: "available",
    windows: [{ remaining: 0 }, { remaining: 35 }],
  });
  expect(parseQoderUsage({ totalUsagePercentage: 38, isQuotaExceeded: true }, portal).status).toBe(
    "exhausted",
  );
});

it("summarizes verified CodeBuddy personal and enterprise credit reports", () => {
  expect(
    parseBuddyUsage(
      {
        code: 0,
        data: {
          Packages: [
            { CycleTotalCapacity: "15", CycleRemainCapacity: "0" },
            { CycleTotalCapacity: "5", CycleRemainCapacity: 3 },
          ],
        },
      },
      false,
      portal,
    ),
  ).toMatchObject({ remainingPct: 15, windows: [{ unit: "credits", remaining: 3, limit: 20 }] });
  expect(parseBuddyUsage({ code: 0, data: { limit_num: -1 } }, true, portal)).toMatchObject({
    status: "available",
    remainingPct: null,
  });
  expect(parseBuddyUsage({ code: 0, data: {} }, false, portal).status).toBe("unknown");
  expect(
    parseBuddyUsage({ code: 0, data: { Packages: [{ CycleTotalCapacity: 1 }] } }, false, portal)
      .status,
  ).toBe("unknown");
});

it("queries only the selected WorkBuddy session and fixes the credential destination", async () => {
  const dir = await mkdtemp(path.join(folder, "buddy-"));
  const file = path.join(dir, "paseo-auth-snapshot.json");
  const save = (domain: string) =>
    writeFile(
      file,
      JSON.stringify({
        session: {
          account: { type: "personal" },
          auth: { domain, accessToken: "test-credential" },
        },
      }),
    );
  const fetch = vi.fn(async () =>
    Response.json({
      code: 0,
      data: { Packages: [{ CycleTotalCapacity: 20, CycleRemainCapacity: 12 }] },
    }),
  );
  vi.stubGlobal("fetch", fetch);
  await save("https://foreign.invalid");
  expect((await readDomesticQuota(card("workbuddy", dir), {})).status).toBe("unsupported");
  expect(fetch).not.toHaveBeenCalled();
  await save("https://www.codebuddy.cn");
  expect((await readDomesticQuota(card("workbuddy", dir), {})).remainingPct).toBe(60);
  expect(fetch).toHaveBeenCalledWith(
    "https://www.codebuddy.cn/billing/meter/get-user-resource-summary",
    expect.objectContaining({
      method: "POST",
      body: "{}",
      headers: expect.objectContaining({ Authorization: "Bearer test-credential" }),
    }),
  );
});

it("keeps Kimi isolation and distinguishes quota windows from session tokens", async () => {
  const dir = await mkdtemp(path.join(folder, "kimi-"));
  await mkdir(path.join(dir, "credentials"));
  await writeFile(
    path.join(dir, "credentials", "kimi-code.json"),
    JSON.stringify({ access_token: "fixture-kimi-token" }),
  );
  const fetch = vi.fn(async () =>
    Response.json({
      usage: { limit: "100", used: "83" },
      limits: [
        {
          window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
          detail: { limit: "100", remaining: "6", resetTime: "2026-12-12T00:00:00Z" },
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetch);
  expect(
    (
      await readDomesticQuota(card("kimi", dir), {
        env: { KIMI_BASE_URL: "https://custom.invalid" },
      })
    ).status,
  ).toBe("unsupported");
  expect(fetch).not.toHaveBeenCalled();
  expect(await readDomesticQuota(card("kimi", dir), {})).toMatchObject({
    remainingPct: 6,
    resetsAt: "2026-12-12T00:00:00.000Z",
  });
});

it("never exposes unrelated ACP account sections or treats a one-time grant expiry as a reset", () => {
  expect(
    parseZcodeUsage(
      {
        glm: { kind: "unavailable" },
        opencode: { kind: "success", windows: [{ remaining: 100 }] },
      },
      portal,
    ).status,
  ).toBe("unknown");
  expect(
    parseZcodeUsage(
      {
        zcode: {
          kind: "success",
          windows: [
            {
              label: "Grant",
              totalUnits: 100,
              remainingUnits: 75,
              resetsAt: 1900000000000,
              oneTime: true,
            },
          ],
        },
      },
      portal,
    ),
  ).toMatchObject({ status: "available", remainingPct: 75, resetsAt: null });
});
