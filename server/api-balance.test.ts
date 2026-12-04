import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import os from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AccountQuotaResultSchema, isAccountQuotaEligible } from "../shared/contracts";
import { readAccountQuota } from "./account-quota";
import { readApiBalance } from "./api-balance";
import { getQuotaJson } from "./quota-http";
import { inspectDeepSeekHarness } from "./deepseek-account";

afterEach(() => vi.unstubAllGlobals());
const relay = (baseUrl: string) => ({ baseUrl, kind: "codex-relay" as const });
const reply = (body: unknown, code = 200) =>
  vi.fn().mockResolvedValue({ ok: code === 200, status: code, json: async () => body });

describe("account balances", () => {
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
});
