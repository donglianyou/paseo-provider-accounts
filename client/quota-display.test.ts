import { afterEach, expect, it, vi } from "vitest";
import {
  classifyPlanExpiration,
  formatPlanExpiresAt,
  normalizePlanExpiresAt,
  resolveAccountPlanExpiration,
  resolveDisplayPlanExpiration,
} from "../shared/contracts";
import { isEmptyQoderCatalog, quotaRows, safeUsageUrl } from "./quota-display";
import { managementHosts, managementTarget, detectRemoteBrowserAccess } from "./web";
import en from "./locales/en.json";

const t = (key: string, args?: Record<string, unknown>) => {
  const text = en.account[key.slice("account.".length) as keyof typeof en.account];
  return text.replace(/{{(\w+)}}/g, (_, name: string) => String(args?.[name]));
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("explains a failed quota query without showing an invented balance", () => {
  for (const failure of [
    "connection",
    "config",
    "runtime",
    "execution",
    "response",
    "codexMissing",
    "rateLimited",
  ] as const) {
    const rows = quotaRows(
      { status: "unknown", remainingPct: null, resetsAt: null, failure },
      "en",
      t,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).not.toBe(en.account.quotaUnknown);
    expect(rows[0]?.percent).toBeUndefined();
  }
});

it("preserves currency, zero and fractions below a cent, and keeps credits distinct", () => {
  expect(
    quotaRows(
      {
        status: "available",
        remainingPct: null,
        resetsAt: null,
        balances: [
          { currency: "CNY", amount: 0 },
          { currency: "USD", amount: 0.000005 },
        ],
        windows: [{ label: "Monthly", remaining: 1, limit: 20, unit: "credits" }],
      },
      "en",
      t,
    ).map((row) => row.text),
  ).toEqual([
    "Remaining balance: 0 CNY",
    "Remaining balance: 0.000005 USD",
    "Monthly · 1 / 20 credits remaining",
  ]);
  expect(
    quotaRows({ status: "available", remainingPct: 0, resetsAt: null }, "en", t).map(
      (row) => row.text,
    ),
  ).toEqual(["0% quota remaining"]);
  expect(
    quotaRows({ status: "available", remainingPct: 98.76543, resetsAt: null }, "en", t).map(
      (row) => row.text,
    ),
  ).toEqual(["98.77% quota remaining"]);
});

it("shows zero credits alongside the plan without a currency", () => {
  expect(
    quotaRows(
      {
        status: "available",
        remainingPct: 80,
        resetsAt: null,
        creditBalance: 0,
        windows: [{ label: "M3 · 5h", remainingPct: 80 }],
      },
      "en",
      t,
    ).map((row) => row.text),
  ).toEqual(["Credit balance: 0", "M3 · 5h · 80% quota remaining"]);
});

it("allows HTTPS usage pages without embedded login information", () => {
  expect(safeUsageUrl("https://claude.ai/settings/usage")).toBe("https://claude.ai/settings/usage");
  for (const url of [
    "https://user:pass@site.example/",
    "javascript:alert(1)",
    "file:///tmp/account",
    "http://site.example/",
    undefined,
  ]) {
    expect(safeUsageUrl(url)).toBeNull();
  }
});

it("selects every linked host by id while the entry stays on the installation", () => {
  const center = { id: "center", label: "Workbench" };
  const remote = { serverId: "work", label: "Notebook", status: "online" } as const;
  const targets = managementHosts(center, [
    remote,
    remote,
    { ...remote, serverId: "spare", status: "offline" },
  ]);
  expect(targets.map((host) => host.serverId)).toEqual(["center", "work", "spare"]);
  expect(managementTarget(targets, "work")).toEqual(remote);
  expect(managementTarget(targets, "spare").status).toBe("offline");
  expect(managementTarget(managementHosts(center, []), "work")).toMatchObject({
    serverId: "work",
    status: "offline",
  });
  expect(
    managementHosts(center, [{ ...remote, serverId: center.id, status: "connecting" }])[0]?.status,
  ).toBe("connecting");
});

it("detects remote browsers without probing a daemon or redirecting the page", () => {
  const fetch = vi.fn();
  const assign = vi.fn();
  vi.stubGlobal("fetch", fetch);
  for (const hostname of ["localhost", "::1", "[::1]", "127.0.0.1", ""]) {
    vi.stubGlobal("location", { hostname, assign });
    expect(detectRemoteBrowserAccess()).toBe(false);
  }
  vi.stubGlobal("location", { hostname: "workbench.example", assign });
  expect(detectRemoteBrowserAccess()).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
  expect(assign).not.toHaveBeenCalled();
});

it("parses, formats (with hours and minutes), classifies, and displays paid plan expiration", () => {
  const iso = normalizePlanExpiresAt("2027-01-04 11:30");
  expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/);
  expect(formatPlanExpiresAt(iso)).toBe("2027-01-04 11:30");
  expect(formatPlanExpiresAt("2027-01-04T03:30:42+00:00")).toMatch(
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/,
  );
  expect(() => normalizePlanExpiresAt("2027-01-04")).toThrow();
  expect(() => normalizePlanExpiresAt("2026-02-30 12:00")).toThrow();

  const baseNow = Date.parse("2027-01-01T00:00:00.000Z");
  expect(classifyPlanExpiration("2026-12-31T23:59:00.000Z", baseNow)).toBe("expired");
  expect(classifyPlanExpiration("2027-01-05T12:00:00.000Z", baseNow)).toBe("soon");
  expect(classifyPlanExpiration("2027-02-01T12:00:00.000Z", baseNow)).toBe("active");

  expect(
    quotaRows(
      {
        status: "available",
        remainingPct: 80,
        resetsAt: null,
        planExpiresAt: iso!,
      },
      "en",
      t,
    ),
  ).toEqual([{ text: "80% quota remaining", percent: 80 }]);
});

it("prefers live renewed expiration over stale auto or expired manual/synced expiration", () => {
  const now = Date.parse("2026-12-15T07:00:00.000Z");

  // Stale auto JWT expiry is superseded by live active expiry.
  expect(
    resolveDisplayPlanExpiration(
      { planExpiresAt: "2026-12-10T07:00:25.000Z", planExpiresAtSource: "auto" },
      "2027-01-15T06:28:14.000Z",
      now,
    ),
  ).toEqual({
    planExpiresAt: "2027-01-15T06:28:14.000Z",
    planExpiresAtSource: "auto",
  });

  // Expired manual/deployed expiry is superseded when live quota confirms an active future expiry.
  expect(
    resolveDisplayPlanExpiration(
      { planExpiresAt: "2026-12-10T07:00:25.000Z", planExpiresAtSource: "manual" },
      "2027-01-15T06:28:14.000Z",
      now,
    ),
  ).toEqual({
    planExpiresAt: "2027-01-15T06:28:14.000Z",
    planExpiresAtSource: "auto",
  });

  // Active manual override is preserved even if live quota reports another future date.
  expect(
    resolveDisplayPlanExpiration(
      { planExpiresAt: "2027-02-01T00:00:00.000Z", planExpiresAtSource: "manual" },
      "2027-01-15T06:28:14.000Z",
      now,
    ),
  ).toEqual({
    planExpiresAt: "2027-02-01T00:00:00.000Z",
    planExpiresAtSource: "manual",
  });

  // Server-side merge also lets an active auto-detected expiry supersede an expired manual date.
  expect(
    resolveAccountPlanExpiration("2026-12-10T07:00:25.000Z", "2027-01-15T06:28:14.000Z", now),
  ).toEqual({
    planExpiresAt: "2027-01-15T06:28:14.000Z",
    planExpiresAtSource: "auto",
  });
});

it("shows the 7d quota and reset once even when the timestamp precision differs", () => {
  const resetsAt = "2026-12-23T02:04:00Z";
  const window = { label: "7d", remainingPct: 88, resetsAt: "2026-12-23T02:04:00.000Z" };
  const rows = quotaRows(
    {
      status: "available",
      remainingPct: 88,
      resetsAt,
      windows: [window, window],
    },
    "en",
    t,
  );
  expect(rows).toEqual([
    {
      text: "7d · 88% quota remaining",
      percent: 88,
      reset: "Resets " + formatPlanExpiresAt(resetsAt),
    },
  ]);
});

it("keeps separate limits and distinct summary values, including zero", () => {
  const rows = quotaRows(
    {
      status: "available",
      remainingPct: 0,
      resetsAt: "2026-12-25T02:04:00Z",
      windows: ["5h", "7d"].map((label) => ({ label, remainingPct: 88 })),
    },
    "en",
    t,
  );
  expect(rows.map((row) => row.text)).toEqual([
    "0% quota remaining",
    "5h · 88% quota remaining",
    "7d · 88% quota remaining",
  ]);
  expect(rows[0].reset).toContain("Resets");
});

it("lets the card own the expiry and keeps an independent reset visible", () => {
  const planExpiresAt = "2027-01-04T11:30:00Z";
  expect(
    quotaRows(
      {
        status: "available",
        remainingPct: 88,
        resetsAt: "2026-12-23T02:04:00Z",
        planExpiresAt,
        windows: [{ label: "7d", remainingPct: 88 }],
      },
      "en",
      t,
    ),
  ).toEqual([
    {
      text: "7d · 88% quota remaining",
      percent: 88,
      reset: "Resets " + formatPlanExpiresAt("2026-12-23T02:04:00Z"),
    },
  ]);
});

it("recognizes Qoder catalog failures without classifying login or network errors as quota failures", () => {
  const account = {
    kind: "domestic-acp",
    domesticPreset: "qoder-cn",
    models: [],
    hasConfiguredModels: false,
  } as const;
  for (const providerError of [
    "model_catalog_unavailable: no models available for this ACP session",
    "The Qoder account returned 0 available models.",
    "当前账号返回 0 个可用模型",
  ]) {
    expect(isEmptyQoderCatalog({ ...account, models: [], providerError })).toBe(true);
  }
  for (const providerError of ["Authentication required", "timeout", null]) {
    expect(isEmptyQoderCatalog({ ...account, models: [], providerError })).toBe(false);
  }
});

it("shows exhaustion in one place and keeps reset information when the badge owns the status", () => {
  const quota = { status: "exhausted", remainingPct: 0, resetsAt: null } as const;
  expect(quotaRows(quota, "en", t, true)).toEqual([]);
  expect(quotaRows(quota, "en", t)).toEqual([{ text: "Quota exhausted", danger: true }]);
  const resetsAt = "2026-12-23T02:04:00Z";
  expect(quotaRows({ ...quota, resetsAt }, "en", t, true)).toEqual([
    { text: "Resets " + formatPlanExpiresAt(resetsAt) },
  ]);
});

it("keeps an independent reset when plan and window expiration have equivalent offsets", () => {
  const resetsAt = "2026-12-23T02:04:00Z";
  const rows = quotaRows(
    {
      status: "available",
      remainingPct: 88,
      resetsAt,
      planExpiresAt: "2027-01-04T11:30:00.000Z",
      windows: [{ label: "7d", remainingPct: 88, resetsAt: "2027-01-04T11:30:00Z" }],
    },
    "en",
    t,
  );
  expect(rows).toEqual([
    {
      text: "7d · 88% quota remaining",
      percent: 88,
      reset: "Resets " + formatPlanExpiresAt(resetsAt),
    },
  ]);
});

it("deduplicates a calculated summary at display precision", () => {
  const rows = quotaRows(
    {
      status: "available",
      remainingPct: 100 - 91.2,
      resetsAt: null,
      windows: [{ label: "7d", remainingPct: 8.8 }],
    },
    "en",
    t,
  );
  expect(rows.map((row) => row.text)).toEqual(["7d · 8.8% quota remaining"]);
});
