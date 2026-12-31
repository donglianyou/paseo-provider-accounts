import { createRequire } from "node:module";
import { beforeEach, expect, test, vi } from "vitest";
import { prepareWorkBuddyDeploy } from "./workbuddy-deploy";
import { renewedWorkBuddyLogin, workBuddyPersonalLogin } from "../shared/workbuddy-session";
import type { HostPaseoClient } from "./remote-exec";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("./remote-exec", () => ({ runRemoteNodeJson: invoke }));

const source = { terminals: { create: vi.fn() } } as unknown as HostPaseoClient;
const now = Date.now();
const session = (accessToken: string, lastRefreshTime: number) => ({
  account: { type: "personal", uid: "same-user", nickname: "一月" },
  auth: {
    accessToken, lastRefreshTime, expiresAt: now + 60_000,
    refreshExpiresAt: now + 180_000, refreshToken: "refresh-" + accessToken, domain: "www.codebuddy.cn",
  },
});
const old = session("old-access", now - 5000);
const fresh = session("new-access", now);
const wrap = (value: unknown) => JSON.stringify({ provider: "workbuddy", version: 1, session: value });
const saved = wrap(old);
const deploy = () => prepareWorkBuddyDeploy(source, "workbuddy2", saved);
const unchanged = { state: "ready", login: saved };
const lookup = vi.fn();
const request = vi.fn();
const requireModule = createRequire(import.meta.url);
const load = (name: string) => name === "node:fs" ? { readFileSync: lookup } : requireModule(name);
let reply: unknown;
let profile: unknown;
let configured: string;

beforeEach(() => {
  vi.resetAllMocks();
  profile = fresh;
  configured = saved;
  reply = null;
  lookup.mockImplementation((file: string) => {
    if (file.endsWith("config.json")) return JSON.stringify({ agents: { providers: {
      workbuddy: { env: { PASEO_ACCOUNT_LOGIN: wrap(session("other-access", now)) } },
      workbuddy2: { env: { PASEO_ACCOUNT_LOGIN: configured } },
    } } });
    if (file.endsWith("Tencent-Cloud.coding-copilot.info")) return JSON.stringify(profile);
    throw Error("unexpected file");
  });
  request.mockImplementation(async (_url, options) =>
    options.headers.Authorization === "Bearer new-access"
      ? Response.json({ code: 0 })
      : new Response(null, { status: 401 }));
  invoke.mockImplementation(async (_client, { script, payload }) => {
    // Exercise the actual source-host program, including the protected response.
    const run = new Function("require", "process", "fetch", "payload",
      "return (async () => {" + script + "})()");
    reply = await run(load, { platform: "win32", env: { PASEO_HOME: "/test" } }, request, payload);
    return reply;
  });
});

test("redeploying a denied workbuddy2 session selects the verified fresh login for the same account", async () => {
  expect(await deploy()).toEqual({ state: "ready", login: wrap(fresh) });
  expect(request).toHaveBeenCalledTimes(2);
  for (const [i, token] of ["old-access", "new-access"].entries()) {
    expect(request).toHaveBeenNthCalledWith(i + 1,
      "https://www.codebuddy.cn/billing/meter/get-user-resource-summary",
      expect.objectContaining({
        method: "POST", redirect: "error", body: "{}",
        headers: expect.objectContaining({ Authorization: "Bearer " + token }),
      }));
  }
  const terminal = JSON.stringify([invoke.mock.calls, reply]);
  for (const value of ["old-access", "new-access", "other-access", "same-user", "一月"])
    expect(terminal).not.toContain(value);
});

test.each([
  { ...fresh, account: { ...fresh.account, uid: "another-user" } },
  { ...fresh, account: { ...fresh.account, enterpriseId: "enterprise" } },
  { ...fresh, auth: { ...fresh.auth, domain: "www.codebuddy.ai" } },
  { ...fresh, auth: { ...fresh.auth, accessToken: { $wbEncrypted: true } } },
  { ...fresh, auth: { ...fresh.auth, expiresAt: now - 1000 } },
  session("new-access", now - 6000),
  old,
  null,
])("does not overwrite the target with an unrelated or unusable CLI login %#", async (candidate) => {
  profile = candidate;
  expect(renewedWorkBuddyLogin(saved, JSON.stringify(candidate))).toBeUndefined();
  expect(await deploy()).toEqual({ state: "rejected" });
  expect(request).toHaveBeenCalledOnce();
  expect(reply).toEqual({ state: "rejected" });
});

test.each([200, 403, 429, 503])("never replaces the selected login on status %s", async (status) => {
  request.mockResolvedValue(Response.json({ code: 0 }, { status }));
  expect(await deploy()).toEqual(unchanged);
  expect(lookup).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
});

test("a mismatched source aborts before any probe and a denied replacement is never deployed", async () => {
  configured = wrap(fresh);
  expect(await deploy()).toEqual({ state: "changed" });
  expect(request).not.toHaveBeenCalled();
  configured = saved;
  request.mockResolvedValue(new Response(null, { status: 401 }));
  expect(await deploy()).toEqual({ state: "rejected" });
  expect(request).toHaveBeenCalledTimes(2);
});

test("an expired access token with a refresh grant can still be deployed if the CLI login is unchanged", async () => {
  configured = wrap({ ...old, auth: { ...old.auth, expiresAt: now - 1000 } });
  profile = old;
  expect(await prepareWorkBuddyDeploy(source, "workbuddy2", configured))
    .toEqual({ state: "ready", login: configured });
  expect(request).not.toHaveBeenCalled();
});

test("missing metadata, unrelated providers and unsupported hosts preserve the existing path", async () => {
  for (const value of [
    "not JSON", JSON.stringify({ provider: "other", session: old }),
    wrap({ ...old, auth: { ...old.auth, domain: "www.codebuddy.cn.evil.invalid" } }),
    wrap({ ...old, account: { uid: "", type: "personal" } }),
  ]) {
    expect(workBuddyPersonalLogin(value)).toBeUndefined();
    expect(await prepareWorkBuddyDeploy(source, "workbuddy2", value))
      .toEqual({ state: "ready", login: value });
  }
  expect(await prepareWorkBuddyDeploy({} as HostPaseoClient, "workbuddy2", saved)).toEqual(unchanged);
  expect(invoke).not.toHaveBeenCalled();
});

test("only the selected personal identity travels with a renewed login", async () => {
  profile = { ...fresh, accounts: [fresh.account, { uid: "other" }], extra: "private" };
  expect(await deploy()).toEqual({
    state: "ready", login: wrap({ ...fresh, accounts: [fresh.account] }),
  });
});

test("unreadable renewal data cannot fall back to a denied session", async () => {
  invoke.mockResolvedValue({ state: "renewed", body: "", wrapped: "", iv: "" });
  expect(await deploy()).toEqual({ state: "rejected" });
});
