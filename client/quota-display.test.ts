import { afterEach, expect, it, vi } from "vitest";
import {
  classifyPlanExpiration,
  formatPlanExpiresAt,
  normalizePlanExpiresAt,
  resolveAccountPlanExpiration,
  resolveDisplayPlanExpiration,
} from "../shared/contracts";
import { quotaLines, safeUsageUrl } from "./quota-display";
import { openBrowserHostAccounts } from "./web";
import en from "./locales/en.json";

const { config, openURL } = vi.hoisted(() => ({ config: vi.fn(), openURL: vi.fn() }));
vi.mock("@getpaseo/plugin/client", () => ({ getPaseoClient: () => ({ config: { get: config } }) }));
vi.mock("react-native", () => ({ Linking: { openURL } }));
const t = (key: string, args?: Record<string, unknown>) => {
  const text = en.account[key.slice("account.".length) as keyof typeof en.account];
  return text.replace(/{{(\w+)}}/g, (_, name: string) => String(args?.[name]));
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("preserves currency, zero and fractions below a cent, and keeps credits distinct", () => {
  expect(quotaLines({
    status: "available", remainingPct: null, resetsAt: null,
    balances: [{ currency: "CNY", amount: 0 }, { currency: "USD", amount: 0.000005 }],
    windows: [{ label: "Monthly", remaining: 1, limit: 20, unit: "credits" }],
  }, "en", t)).toEqual([
    "Remaining balance: 0 CNY", "Remaining balance: 0.000005 USD", "Monthly · 1 / 20 credits remaining",
  ]);
  expect(quotaLines({ status: "available", remainingPct: 0, resetsAt: null }, "en", t)).toEqual(["0% quota remaining"]);
  expect(quotaLines({ status: "available", remainingPct: 98.76543, resetsAt: null }, "en", t)).toEqual(["98.77% quota remaining"]);
});

it("allows HTTPS usage pages without embedded login information", () => {
  expect(safeUsageUrl("https://claude.ai/settings/usage")).toBe("https://claude.ai/settings/usage");
  for (const url of ["https://user:pass@site.example/", "javascript:alert(1)", "file:///tmp/account", "http://site.example/", undefined]) {
    expect(safeUsageUrl(url)).toBeNull();
  }
});

it("routes the requested account to the selected installation and does not route to a missing installation", async () => {
  const assign = vi.fn();
  vi.stubGlobal("location", { assign });
  config.mockResolvedValue({ config: { pluginsEnabled: true, plugins: { "provider-accounts": { enabled: true } } } });
  expect(await openBrowserHostAccounts("host B", "relay/A")).toBe(true);
  expect(assign).toHaveBeenCalledWith("/h/host%20B/plugin/provider-accounts/surface/accounts?param.quotaProvider=relay%2FA");
  expect(openURL).not.toHaveBeenCalled();
  vi.stubGlobal("location", undefined);
  expect(await openBrowserHostAccounts("target", "qoder")).toBe(true);
  expect(openURL).toHaveBeenCalledWith("paseo:///h/target/plugin/provider-accounts/surface/accounts?param.quotaProvider=qoder");
  config.mockResolvedValue({ config: { pluginsEnabled: true, plugins: {} } });
  expect(await openBrowserHostAccounts("target", "qoder")).toBe(false);
  expect(openURL).toHaveBeenCalledTimes(1);
});

it("parses, formats (with hours and minutes), classifies, and displays paid plan expiration", () => {
  const iso = normalizePlanExpiresAt("2027-01-04 11:30");
  expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/);
  expect(formatPlanExpiresAt(iso)).toBe("2027-01-04 11:30");
  expect(formatPlanExpiresAt("2027-01-04T03:30:42+00:00")).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  expect(() => normalizePlanExpiresAt("2027-01-04")).toThrow();
  expect(() => normalizePlanExpiresAt("2026-02-30 12:00")).toThrow();

  const baseNow = Date.parse("2027-01-01T00:00:00.000Z");
  expect(classifyPlanExpiration("2026-12-31T23:59:00.000Z", baseNow)).toBe("expired");
  expect(classifyPlanExpiration("2027-01-05T12:00:00.000Z", baseNow)).toBe("soon");
  expect(classifyPlanExpiration("2027-02-01T12:00:00.000Z", baseNow)).toBe("active");

  expect(
    quotaLines(
      {
        status: "available",
        remainingPct: 80,
        resetsAt: null,
        planExpiresAt: iso!,
      },
      "en",
      t,
    ),
  ).toEqual(["80% quota remaining", "Plan expires 2027-01-04 11:30"]);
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
    resolveAccountPlanExpiration(
      "2026-12-10T07:00:25.000Z",
      "2027-01-15T06:28:14.000Z",
      now,
    ),
  ).toEqual({
    planExpiresAt: "2027-01-15T06:28:14.000Z",
    planExpiresAtSource: "auto",
  });
});
