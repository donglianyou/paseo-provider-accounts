import { probeAccountQuota } from "./remote-quota-probe.mjs";
import { resolveCodeBuddySession } from "./remote-checkin.mjs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import * as pluginServer from "@getpaseo/plugin/server";
import { readAccountQuota } from "./account-quota";
import type { ManagedAccount } from "../shared/contracts";
import {
  parseBuddyUsage,
  parseQoderUsage,
  parseZcodeUsage,
  readDomesticQuota,
} from "./domestic-quota";

vi.mock("@getpaseo/plugin/server", async (importOriginal) => {
  const actual = await importOriginal<typeof pluginServer>();
  return {
    ...actual,
    spawnProcess: vi.fn(actual.spawnProcess),
    execCommand: vi.fn(actual.execCommand),
  };
});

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
  expect(parseQoderUsage({ totalUsagePercentage: 0, isQuotaExceeded: true }, portal)).toMatchObject({
    status: "exhausted",
    remainingPct: 0,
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

it("routes CLI probes through the selected SSH proxy and never falls back to direct", async () => {
  const cli = vi.mocked(pluginServer.spawnProcess).mockImplementation(() => {
    throw new Error("fixture");
  });
  const account = card("trae");
  const proxy = "socks5://127.0.0.1:18321";
  try {
    await readDomesticQuota(
      { ...account, proxySource: { serverId: "test", hostLabel: "fixture", fixedProxyUrl: proxy } },
      {},
    );
    expect(cli).toHaveBeenCalledTimes(1);
    expect(cli.mock.calls[0]?.[2]?.env).toMatchObject({
      HTTP_PROXY: proxy,
      https_proxy: proxy,
      ALL_PROXY: proxy,
    });
    cli.mockClear();
    const unavailable = await readDomesticQuota(
      {
        ...account,
        proxyUrl: proxy,
        proxySource: { serverId: "invalid/id", hostLabel: "fixture" },
      },
      {},
    );
    expect(unavailable.status).toBe("unknown");
    expect(cli).not.toHaveBeenCalled();
  } finally {
    cli.mockRestore();
  }
});

it("authenticates concurrent Qoder quota clicks once and skips the separate CLI status even for stale discovery", async () => {
  const actual = await vi.importActual<typeof pluginServer>("@getpaseo/plugin/server");
  const script = [
    'const reader = require("node:readline").createInterface({input:process.stdin});',
    'reader.on("line", raw => {',
    ' const msg=JSON.parse(raw), isInit=msg.request.type==="daemon.initialize";',
    ' const subtype=isInit && msg.request.auth.type!=="qodercli" ? "error" : "success";',
    " const result=isInit?{}:{usage:{totalUsagePercentage:31}};",
    ' if (isInit || msg.request.type==="daemon.get_usage_info") console.log(JSON.stringify({type:"control_response",response:{request_id:msg.request_id,subtype,response:result}}));',
    "});",
  ].join("\n");
  const cli = vi
    .mocked(pluginServer.spawnProcess)
    .mockImplementation((_bin, _args, options) =>
      actual.spawnProcess(process.execPath, ["-e", script], { ...options, stdio: "pipe" }),
    );
  const status = vi.mocked(pluginServer.execCommand);
  status.mockClear();
  const cfg = {
    extends: "acp",
    command: ["qoder-test-only"],
    env: { PASEO_ACP_PRESET: "qoder" },
    enabled: true,
  };
  const paseo = {
    config: { get: async () => ({ config: { providers: { fixture: cfg } } }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "fixture", status: "error" }] }) },
  } as unknown as Parameters<typeof readAccountQuota>[0];
  vi.stubEnv("VITEST", undefined);
  try {
    const results = await Promise.all([
      readAccountQuota(paseo, "fixture"),
      readAccountQuota(paseo, "fixture"),
    ]);
    expect(results.map((r) => r.remainingPct)).toEqual([69, 69]);
    expect(cli).toHaveBeenCalledTimes(1);
    expect(status).not.toHaveBeenCalled();
    await readAccountQuota(paseo, "fixture");
    expect(cli).toHaveBeenCalledTimes(2);
  } finally {
    cli.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("reads CodeBuddy CN quota even when CODEBUDDY_INTERNET_ENVIRONMENT is unset and codebuddyRegion defaults to overseas", async () => {
  const dir = await mkdtemp(path.join(folder, "codebuddy-default-region-"));
  await writeFile(
    path.join(dir, "paseo-auth-snapshot.json"),
    JSON.stringify({
      session: {
        account: { type: "personal" },
        auth: { domain: "www.codebuddy.cn", accessToken: "cn-token" },
      },
    }),
  );
  const fetchMock = vi.fn(async () =>
    Response.json({
      code: 0,
      data: { Packages: [{ CycleTotalCapacity: 500, CycleRemainCapacity: 125 }] },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const res = await readDomesticQuota(
    { ...card("codebuddy", dir), codebuddyRegion: "overseas" },
    {},
  );
  expect(res).toMatchObject({
    status: "available",
    remainingPct: 25,
    usageUrl: "https://www.codebuddy.cn/profile/plan",
    windows: [{ label: "Credits", remaining: 125, limit: 500, unit: "credits" }],
  });
  // Explicit CODEBUDDY_INTERNET_ENVIRONMENT=overseas still stays unsupported without hitting network.
  fetchMock.mockClear();
  const explicitOverseas = await readDomesticQuota(
    { ...card("codebuddy", dir), codebuddyRegion: "overseas" },
    { env: { CODEBUDDY_INTERNET_ENVIRONMENT: "overseas" } },
  );
  expect(explicitOverseas.status).toBe("unsupported");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("reads Kimi .ai global credential slot and ZCode direct BigModel HTTP fallback", async () => {
  const { createHash } = await import("node:crypto");
  const aiSlot = `kimi-code-env-${createHash("sha256")
    .update(JSON.stringify({ oauthHost: "https://auth.kimi.ai", baseUrl: "https://api.kimi.ai/coding/v1" }))
    .digest("hex")
    .slice(0, 16)}.json`;
  const kimiDir = await mkdtemp(path.join(folder, "kimi-ai-"));
  await mkdir(path.join(kimiDir, "credentials"), { recursive: true });
  await writeFile(
    path.join(kimiDir, "credentials", aiSlot),
    JSON.stringify({ access_token: "global-ai-token" }),
  );
  const fetchMock = vi.fn(async (url: string) => {
    if (url === "https://api.kimi.ai/coding/v1/usages") {
      return Response.json({ usage: { limit: "200", remaining: "150" } });
    }
    if (url === "https://open.bigmodel.cn/api/monitor/usage/quota/limit") {
      return Response.json({
        success: true,
        data: { limits: [{ type: "TOKENS_LIMIT", number: 5, percentage: 40 }] },
      });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);

  const kimiRes = await readDomesticQuota(card("kimi", kimiDir), {});
  expect(kimiRes).toMatchObject({ status: "available", remainingPct: 75 });

  // ZCode HTTP fallback when zcode-acp-server binary fails
  const spawnMock = vi.mocked(pluginServer.spawnProcess).mockImplementation(() => {
    throw new Error("missing binary");
  });
  try {
    const zcodeRes = await readDomesticQuota(card("zcode"), {
      env: { ZCODE_CODING_PLAN_API_KEY: "bigmodel-plan-key" },
    });
    expect(zcodeRes).toMatchObject({
      status: "available",
      remainingPct: 60,
      windows: [{ label: "5h", remainingPct: 60 }],
    });
  } finally {
    spawnMock.mockRestore();
  }
});

it.each(["json", "base64", "invalid", "empty"])("isolates a second WorkBuddy login from the default snapshot (%s)", async (format) => {
  const dir = await mkdtemp(path.join(folder, "buddy-second-"));
  const session = (token: string) => ({
    auth: { accessToken: token, domain: "www.codebuddy.cn" },
    account: { type: "personal", uid: token },
  });
  await writeFile(path.join(dir, "paseo-auth-snapshot.json"), JSON.stringify({ session: session("first") }));
  const account = { ...card("workbuddy", dir), id: "workbuddy2" };
  const login = JSON.stringify({ provider: "workbuddy", version: 1, session: session("second") });
  const env = {
    PASEO_ACP_PRESET: "workbuddy",
    PASEO_ACCOUNT_LOGIN: {
      json: login,
      base64: Buffer.from(login).toString("base64"),
      invalid: "invalid",
      empty: "",
    }[format]!,
  };
  const fetch = vi.fn(async () => Response.json({
    code: 0, data: { Packages: [{ CycleTotalCapacity: 20, CycleRemainCapacity: 12 }] },
  }));
  vi.stubGlobal("fetch", fetch);
  const local = await readDomesticQuota(account, { env });
  const remote = await probeAccountQuota({ account, config: { env } });
  const checkin = await resolveCodeBuddySession({
    account, config: { env }, dayKey: "2026-12-31", timezone: "UTC",
  }, env);
  if (format === "invalid" || format === "empty") {
    expect(fetch).not.toHaveBeenCalled();
    expect(checkin).toBeNull();
    return;
  }
  expect(local.remainingPct).toBe(60);
  expect(remote.remainingPct).toBe(60);
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const n of [1, 2]) {
    expect(fetch).toHaveBeenNthCalledWith(n, expect.any(String), expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "Bearer second" }),
    }));
  }
  expect(checkin).toEqual(session("second"));
});
