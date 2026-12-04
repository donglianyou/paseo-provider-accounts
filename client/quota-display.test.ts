import { afterEach, expect, it, vi } from "vitest";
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
