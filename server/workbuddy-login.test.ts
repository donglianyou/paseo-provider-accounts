import { expect, test, vi } from "vitest";
import { inspectWorkBuddyLogin, copiedWorkBuddyLogin } from "./workbuddy-login";
import * as quota from "./quota-http";

const saved = (token: string, expiresAt = Date.now() + 30_000) => JSON.stringify({
  session: {
    auth: { accessToken: token, domain: "www.codebuddy.cn", expiresAt, refreshToken: "refresh" },
    account: { uid: "same", type: "personal" },
  },
});

test.each([200, 403, 429, 503, undefined])("does not log out on an inconclusive check (%s)", async (status) => {
  const check = vi.spyOn(quota, "getQuotaJson");
  if (status) check.mockResolvedValue({ status, body: null });
  else check.mockRejectedValue(new Error("network down"));
  try {
    const login = inspectWorkBuddyLogin("workbuddy2", saved("other"), {});
    expect(await login.checkFailure?.({})).toBe(false);
    expect(login.rejected?.()).toBe(false);
  } finally {
    check.mockRestore();
  }
});

test("coalesces failed login checks, limits the rejection to one login and allows a later retry", async () => {
  const check = vi.spyOn(quota, "getQuotaJson").mockResolvedValue({ status: 401, body: null });
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const raw = saved("bad", now + 600_000);
    const login = inspectWorkBuddyLogin("workbuddy2", raw, {});
    expect(await Promise.all([login.checkFailure?.({}), login.checkFailure?.({})])).toEqual([true, true]);
    expect(check).toHaveBeenCalledOnce();
    expect(login.rejected?.()).toBe(true);
    expect(inspectWorkBuddyLogin("workbuddy2", raw, {}).rejected?.()).toBe(true);
    expect(inspectWorkBuddyLogin("workbuddy", raw, {}).rejected?.()).toBe(false);
    expect(inspectWorkBuddyLogin("workbuddy2", saved("fresh"), {}).rejected?.()).toBe(false);
    clock.mockReturnValue(now + 120_001);
    expect(login.rejected?.()).toBe(false);
  } finally {
    clock.mockRestore();
    check.mockRestore();
  }
});

test("never checks other credentials, custom endpoints or a normally expired renewable access token", async () => {
  const check = vi.spyOn(quota, "getQuotaJson").mockResolvedValue({ status: 401, body: null });
  try {
    const environments: Record<string, string>[] = [
      { CODEBUDDY_AUTH_TOKEN: "custom" }, { CODEBUDDY_API_KEY: "key" },
      { CODEBUDDY_BASE_URL: "https://elsewhere.invalid" },
      { CODEBUDDY_INTERNET_ENVIRONMENT: "overseas" },
    ];
    for (const env of environments) {
      expect(inspectWorkBuddyLogin("workbuddy2", saved("token"), env).checkFailure).toBeUndefined();
    }
    const login = inspectWorkBuddyLogin("workbuddy2", saved("old", Date.now() - 1000), {});
    expect(await login.checkFailure?.({})).toBe(false);
    expect(check).not.toHaveBeenCalled();
  } finally {
    check.mockRestore();
  }
});

test("a copied login cannot fall through to the default CLI account", async () => {
  expect(await copiedWorkBuddyLogin({ CODEBUDDY_CONFIG_DIR: ".workbuddy" })).toBeUndefined();
  expect(await copiedWorkBuddyLogin({ PASEO_ACCOUNT_LOGIN: "", CODEBUDDY_CONFIG_DIR: ".workbuddy" })).toBe("");
});
