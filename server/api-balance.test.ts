import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import os from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AccountQuotaResultSchema, isAccountQuotaEligible } from "../shared/contracts";
import { readAccountQuota } from "./account-quota";
import { readApiBalance, readRelayAccountQuota } from "./api-balance";
import { billingTarget } from "../shared/billing";
import { getQuotaJson } from "./quota-http";
import { inspectDeepSeekHarness } from "./deepseek-account";

afterEach(() => vi.unstubAllGlobals());
const relay = (baseUrl: string) => ({ baseUrl, kind: "codex-relay" as const });
const reply = (body: unknown, code = 200) =>
  vi.fn().mockResolvedValue({ ok: code === 200, status: code, json: async () => body });

describe("account balances", () => {
  test("trusted billing profiles match only the configured origin, path and credential type", () => {
    expect(billingTarget("https://api.kimi.ai/coding/v1", "fixture")).toMatchObject({
      kind: "kimi",
      endpoint: "https://api.kimi.ai/coding/v1/usages",
    });
    expect(billingTarget("https://api.kimi.ai/coding-extra", "fixture")).toBeNull();
    expect(billingTarget("https://api.kimi.ai.example.org/coding", "fixture")).toBeNull();
    expect(billingTarget("https://api.moonshot.cn:8443", "fixture")).toBeNull();
    expect(billingTarget("https://api.minimax.io", "fixture")).toBeNull();
    expect(billingTarget("https://api.minimax.io", "sk-cp-test")?.kind).toBe("minimax");
    expect(billingTarget("https://api.siliconflow.com/v1", "fixture")).toMatchObject({
      currency: "USD",
    });
  });

  test("looks up the selected card inside the daemon and only returns its balance", async () => {
    const get = reply({
      is_available: false,
      balance_infos: [{ currency: "CNY", total_balance: "0" }],
    });
    vi.stubGlobal("fetch", get);
    const provider = (key?: string) => ({
      extends: "codex",
      env: { OPENAI_BASE_URL: "https://api.deepseek.com/v1", OPENAI_API_KEY: key },
    });
    const providers = {
      first: provider("first-test-key"),
      second: provider("second-test-key"),
      signedout: provider(),
    };
    const paseo = {
      config: { get: async () => ({ config: { providers } }) },
      providers: { snapshot: async () => ({ entries: [] }) },
    } as unknown as Parameters<typeof readAccountQuota>[0];
    expect(await readAccountQuota(paseo, "second")).toEqual({
      status: "exhausted",
      balances: [{ currency: "CNY", amount: 0 }],
      remainingPct: null,
      resetsAt: null,
    });
    expect(get.mock.calls[0]?.[1].headers.Authorization).toBe("Bearer second-test-key");
    expect((await readAccountQuota(paseo, "signedout")).status).toBe("unavailable");
    expect((await readAccountQuota(paseo, "constructor")).status).toBe("unavailable");
    expect(get).toHaveBeenCalledTimes(1);
  });
  test("keeps each currency, zero and small balances, and sends only to the configured provider", async () => {
    const get = reply({
      is_available: true,
      balance_infos: [
        { currency: "CNY", total_balance: "0.000008" },
        { currency: "USD", total_balance: "0" },
      ],
    });
    vi.stubGlobal("fetch", get);
    const result = await readApiBalance(relay("https://api.deepseek.com/v1"), "selected-key");
    expect(get).toHaveBeenCalledWith(
      "https://api.deepseek.com/user/balance",
      expect.objectContaining({
        redirect: "error",
        headers: expect.objectContaining({ Authorization: "Bearer selected-key" }),
      }),
    );
    expect(AccountQuotaResultSchema.parse(result).balances).toEqual([
      { currency: "CNY", amount: 0.000008 },
      { currency: "USD", amount: 0 },
    ]);
  });
  test("uses the selected proxy and sends the API credential only inside the HTTPS tunnel", async () => {
    const direct = vi.fn();
    vi.stubGlobal("fetch", direct);
    const server = createServer();
    const connect = vi.fn();
    server.on("connect", (request, socket) => {
      connect(request.url, request.headers.authorization);
      socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const proxyUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      const account = {
        ...relay("https://api.deepseek.com"),
        proxySource: { serverId: "source", hostLabel: "source", fixedProxyUrl: proxyUrl },
      };
      expect(await readApiBalance(account, "isolated-key")).toMatchObject({ status: "unknown" });
      expect(connect).toHaveBeenCalledWith("api.deepseek.com:443", undefined);
      expect(direct).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  test("never falls back to a direct request when the selected SSH proxy is missing", async () => {
    const direct = vi.fn();
    vi.stubGlobal("fetch", direct);
    const account = {
      ...relay("https://api.deepseek.com"),
      proxySource: { serverId: "quota-test-missing-tunnel", hostLabel: "source" },
    };
    expect(await readApiBalance(account, "selected-key")).toMatchObject({ status: "unknown" });
    expect(direct).not.toHaveBeenCalled();
  });
  test("POST quota reads use an empty JSON body without following redirects", async () => {
    const send = reply({ used: 2 });
    vi.stubGlobal("fetch", send);
    expect(
      await getQuotaJson("https://example.test/usage", "selected-key", {}, {}, "POST"),
    ).toEqual({ status: 200, body: { used: 2 } });
    expect(send).toHaveBeenCalledWith(
      "https://example.test/usage",
      expect.objectContaining({
        method: "POST",
        body: "{}",
        redirect: "error",
        headers: expect.objectContaining({ "Content-Type": "application/json" }),
      }),
    );
  });
  test.skipIf(process.platform === "win32")(
    "passes only an empty JSON object on the curl command line for a proxied POST",
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "quota-curl-test-"));
      try {
        await writeFile(
          path.join(dir, "curl"),
          [
            "#!/usr/bin/env node",
            'const args=process.argv.slice(2),headers=require("node:fs").readFileSync(0,"utf8");',
            'const valid=args[args.indexOf("--data-binary")+1]==="{}" && !args.join(" ").includes("selected-key") && headers.includes("Authorization: Bearer selected-key") && headers.includes("Content-Type: application/json") && !args.includes("--location");',
            'process.stdout.write(JSON.stringify({valid})+"\\n200");',
          ].join("\n"),
          { mode: 0o700 },
        );
        vi.stubEnv("PATH", dir + path.delimiter + process.env.PATH);
        const result = await getQuotaJson(
          "https://example.test/usage",
          "selected-key",
          { proxyUrl: "http://127.0.0.1:1080" },
          {},
          "POST",
        );
        expect(result).toEqual({ status: 200, body: { valid: true } });
      } finally {
        vi.unstubAllEnvs();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
  test.each([
    ["cn", "CNY"],
    ["ai", "USD"],
  ])("uses Moonshot's account and currency for %s", async (domain, currency) => {
    vi.stubGlobal("fetch", reply({ code: 0, data: { available_balance: 0, cash_balance: 33 } }));
    expect(await readApiBalance(relay(`https://api.moonshot.${domain}/v1`), "key")).toMatchObject({
      status: "exhausted",
      balances: [{ currency, amount: 0 }],
    });
  });
  test("deducts OpenRouter usage and distinguishes missing billing permission from zero", async () => {
    vi.stubGlobal("fetch", reply({ data: { total_credits: 0.3, total_usage: 0.1 } }));
    expect((await readApiBalance(relay("https://openrouter.ai/api/v1"), "key"))?.balances).toEqual([
      { currency: "USD", amount: 0.2 },
    ]);
    vi.stubGlobal("fetch", reply({}, 403));
    expect(await readApiBalance(relay("https://openrouter.ai/api/v1"), "key")).toMatchObject({
      status: "unsupported",
      usageUrl: "https://openrouter.ai/settings/credits",
    });
  });
  test("rejects malformed amounts, credential-bearing URLs and unfamiliar origins", async () => {
    const get = reply({
      is_available: false,
      balance_infos: [{ currency: "USD", total_balance: "" }],
    });
    vi.stubGlobal("fetch", get);
    for (const uri of [
      "http://api.deepseek.com",
      "https://api.deepseek.com.example",
      "https://api.deepseek.com:8899",
      "https://user@api.deepseek.com",
      "invalid",
    ]) {
      expect(await readApiBalance(relay(uri), "key")).toBeNull();
    }
    expect(get).not.toHaveBeenCalled();
    expect(await readApiBalance(relay("https://api.deepseek.com"), "key")).toMatchObject({
      status: "unknown",
    });
  });
  test("only reads the selected harness home and honors a credential-store override", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-balance-"));
    try {
      await writeFile(path.join(root, ".env"), "DEEPSEEK_API_KEY=selected\n");
      expect(await inspectDeepSeekHarness(["dsh"], {}, root)).toEqual({
        apiKey: "selected",
        baseUrl: "https://api.deepseek.com",
      });
      expect(await inspectDeepSeekHarness(["other"], {}, root)).toBeNull();
      await mkdir(path.join(root, "isolated"));
      expect(await inspectDeepSeekHarness(["dsh"], {}, path.join(root, "isolated"))).toBeNull();
      await writeFile(path.join(root, ".credentials.yaml"), "{}");
      expect(await inspectDeepSeekHarness(["dsh"], {}, root)).toBeNull();
      await writeFile(
        path.join(root, ".credentials.yaml"),
        "version: 1\nrefs:\n  DEEPSEEK_API_KEY: saved\n",
        { mode: 0o600 },
      );
      const { chmod } = await import("node:fs/promises");
      await chmod(path.join(root, ".credentials.yaml"), 0o600);
      expect(
        (await inspectDeepSeekHarness(["dsh"], { DEEPSEEK_API_KEY: "env" }, root))?.apiKey,
      ).toBe("saved");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test("ignores a ready provider with a known signed-out login", () => {
    expect(isAccountQuotaEligible({ authState: "logged_out", providerStatus: "ready" })).toBe(
      false,
    );
    expect(isAccountQuotaEligible({ authState: "api_key", providerStatus: "disabled" })).toBe(true);
  });

  test("queries Sub2API /v1/usage windows + balance and /backend-api/wham/usage fallback", async () => {
    const sub2Fetch = vi.fn(async (url: string) => {
      if (url === "https://sub2.example.com/v1/usage") {
        return Response.json({
          object: "sub2api.usage",
          remaining: 42.5,
          subscription: {
            daily_usage_usd: 2.5,
            daily_limit_usd: 10,
            daily_window_resets_at: "2026-12-09T00:00:00Z",
            weekly_usage_usd: 15,
            weekly_limit_usd: 50,
            weekly_window_resets_at: "2026-12-14T00:00:00Z",
          },
        });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", sub2Fetch);
    const res = await readRelayAccountQuota(relay("https://sub2.example.com/v1"), "sk-sub2");
    expect(res).toMatchObject({
      status: "available",
      remainingPct: 70,
      resetsAt: "2026-12-14T00:00:00.000Z",
      balances: [{ currency: "USD", amount: 42.5 }],
      windows: [
        { label: "Daily", remaining: 7.5, limit: 10, unit: "USD", remainingPct: 75 },
        { label: "Weekly", remaining: 35, limit: 50, unit: "USD", remainingPct: 70 },
      ],
    });

    const whamFetch = vi.fn(async (url: string) => {
      if (url === "https://wham-relay.example.com/backend-api/wham/usage") {
        return Response.json({
          rate_limit: {
            primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: 1893456000 },
            secondary_window: { used_percent: 60, limit_window_seconds: 604800, reset_at: 1894060800 },
          },
        });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", whamFetch);
    const whamRes = await readRelayAccountQuota(relay("https://wham-relay.example.com/v1"), "sk-sub2");
    expect(whamRes).toMatchObject({
      status: "available",
      remainingPct: 40,
      windows: [
        { label: "5h", remainingPct: 75 },
        { label: "7d", remainingPct: 40 },
      ],
    });
  });

  test("queries New-API /api/usage/token and /api/user/self check-in session quota", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "https://newapi.example.com/api/usage/token") {
          return Response.json({
            code: true,
            data: { total_granted: 5_000_000, total_used: 1_000_000, total_available: 4_000_000 },
          });
        }
        return new Response(null, { status: 404 });
      }),
    );
    const tokRes = await readRelayAccountQuota(relay("https://newapi.example.com/v1"), "sk-new");
    expect(tokRes).toMatchObject({
      status: "available",
      remainingPct: 80,
      balances: [{ currency: "USD", amount: 8 }],
    });

    const selfFetch = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === "https://oneapi.example.com/api/user/self") {
        return Response.json({ success: true, data: { quota: 2_500_000, used_quota: 2_500_000 } });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", selfFetch);
    const selfRes = await readRelayAccountQuota(relay("https://oneapi.example.com/v1"), undefined, {
      PASEO_RELAY_CHECKIN_TOKEN: "user-tok",
      PASEO_RELAY_CHECKIN_USER: "42",
    });
    expect(selfRes).toMatchObject({
      status: "available",
      remainingPct: 50,
      balances: [{ currency: "USD", amount: 5 }],
    });
    expect(selfFetch.mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: "Bearer user-tok",
      "New-Api-User": "42",
      "Rix-Api-User": "42",
      "Veloera-User": "42",
    });
  });

  test("queries BigModel/Z.AI, MiniMax sk-cp-, Kimi Coding, and GLM Agent credentials.json", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "https://open.bigmodel.cn/api/monitor/usage/quota/limit") {
        return Response.json({
          success: true,
          data: {
            limits: [
              { type: "TOKENS_LIMIT", number: 5, percentage: 20, nextResetTime: 1900000000000 },
              { type: "MCP_LIMIT", usage: 1000, currentValue: 250 },
            ],
          },
        });
      }
      if (url === "https://api.z.ai/api/monitor/usage/quota/limit") {
        return Response.json({
          success: true,
          data: { limits: [{ type: "TOKENS_LIMIT", number: 5, percentage: 10 }] },
        });
      }
      if (url === "https://api.kimi.com/coding/v1/usages") {
        return Response.json({ usage: { limit: "100", used: "30" } });
      }
      if (url === "https://api.minimaxi.com/v1/token_plan/remains") {
        return Response.json({
          base_resp: { status_code: 0 },
          model_remains: [{ model_name: "M3", current_interval_remaining_percent: 75 }],
        });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(await readApiBalance(relay("https://open.bigmodel.cn/api/anthropic"), "glm-key")).toMatchObject({
      status: "available",
      remainingPct: 75,
      windows: [
        { label: "5h", remainingPct: 80 },
        { label: "MCP", remainingPct: 75, remaining: 750, limit: 1000 },
      ],
    });
    expect(await readApiBalance(relay("https://api.kimi.com/coding"), "kimi-key")).toMatchObject({
      status: "available",
      remainingPct: 70,
    });
    expect(await readApiBalance(relay("https://api.minimaxi.com/anthropic"), "sk-cp-123")).toMatchObject({
      status: "available",
      remainingPct: 75,
    });

    const xdgDir = await mkdtemp(path.join(os.tmpdir(), "glm-xdg-"));
    try {
      await mkdir(path.join(xdgDir, "glm-acp-agent"), { recursive: true });
      await writeFile(
        path.join(xdgDir, "glm-acp-agent", "credentials.json"),
        JSON.stringify({ z_ai_api_key: "zai-from-file" }),
      );
      const paseo = {
        config: {
          get: async () => ({
            config: {
              providers: {
                "glm-acp-agent": {
                  extends: "acp",
                  command: ["npx", "-y", "glm-acp-agent@1.15.0"],
                  env: { XDG_CONFIG_HOME: xdgDir },
                },
                "glm-signed-out": {
                  extends: "acp",
                  command: ["npx", "-y", "glm-acp-agent@1.15.0"],
                  env: { XDG_CONFIG_HOME: path.join(xdgDir, "empty") },
                },
              },
            },
          }),
        },
        providers: {
          snapshot: async () => ({
            entries: [
              { provider: "glm-acp-agent", status: "ready" },
              { provider: "glm-signed-out", status: "ready" },
            ],
          }),
        },
      } as unknown as Parameters<typeof readAccountQuota>[0];
      expect(await readAccountQuota(paseo, "glm-acp-agent")).toMatchObject({
        status: "available",
        remainingPct: 90,
      });
      expect(await readAccountQuota(paseo, "glm-signed-out")).toMatchObject({
        status: "unavailable",
        usageUrl: "https://z.ai/manage-apikey/subscription",
      });
    } finally {
      await rm(xdgDir, { recursive: true, force: true });
    }
  });

  test("picks active Z.AI subscription over expired history and extracts relay renewal expirations", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "https://api.z.ai/api/monitor/usage/quota/limit") {
        return new Response(null, { status: 404 });
      }
      if (url === "https://api.z.ai/api/biz/subscription/list") {
        return Response.json({
          data: [
            { status: "EXPIRED", endTime: "2026-12-01T00:00:00Z" },
            { status: "ACTIVE", endTime: "2027-01-15T06:28:14Z" },
          ],
        });
      }
      if (url === "https://unlimited-relay.example.com/api/usage/token") {
        return Response.json({
          code: true,
          data: { unlimited_quota: true, expires_at: Math.floor(Date.parse("2027-02-01T00:00:00Z") / 1000) },
        });
      }
      if (url === "https://billing-relay.example.com/v1/dashboard/billing/subscription") {
        return Response.json({
          hard_limit_usd: 100,
          access_until: Math.floor(Date.parse("2027-03-01T12:00:00Z") / 1000),
        });
      }
      if (url.startsWith("https://billing-relay.example.com/v1/dashboard/billing/usage?")) {
        return Response.json({ total_usage: 2500 });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(await readApiBalance(relay("https://api.z.ai/api/anthropic"), "zai-key")).toMatchObject({
      status: "available",
      planExpiresAt: "2027-01-15T06:28:14.000Z",
    });

    expect(
      await readRelayAccountQuota(relay("https://unlimited-relay.example.com/v1"), "sk-unlim"),
    ).toMatchObject({
      status: "available",
      planExpiresAt: "2027-02-01T00:00:00.000Z",
    });

    expect(
      await readRelayAccountQuota(relay("https://billing-relay.example.com/v1"), "sk-bill"),
    ).toMatchObject({
      status: "available",
      remainingPct: 75,
      balances: [{ currency: "USD", amount: 75 }],
      planExpiresAt: "2027-03-01T12:00:00.000Z",
    });
  });
});
