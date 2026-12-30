import { runReset } from "./reset-cards.mjs";
import { ResetMonitor } from "./reset-monitor";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ManagedAccount } from "../shared/contracts";
import { readVendorQuota } from "./vendor-quota";
import { inspectQuotaAccount } from "./accounts";

const account = (fields: Partial<ManagedAccount>): ManagedAccount =>
  ({
    id: "claude-a",
    kind: "claude-official",
    authState: "logged_in",
    ...fields,
  }) as ManagedAccount;
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "provider-quota-test-"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it("reads an isolated Claude subscription and keeps model-specific exhaustion off the account total", async () => {
  await writeFile(
    path.join(dir, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "isolated" } }),
  );
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "ambient");
  const fetchUsage = vi.fn(async () =>
    Response.json({
      five_hour: { utilization: 10 },
      seven_day: { utilization: 35, resets_at: "2030-01-01T00:00:00Z" },
      limits: [
        {
          kind: "weekly_scoped",
          percent: 100,
          scope: { model: { id: "sonnet", display_name: "Sonnet" } },
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetchUsage);
  const result = await readVendorQuota(account({}), { env: { CLAUDE_CONFIG_DIR: dir } });
  expect(fetchUsage).toHaveBeenCalledWith(
    "https://api.anthropic.com/api/oauth/usage",
    expect.objectContaining({
      redirect: "error",
      headers: expect.objectContaining({ Authorization: "Bearer isolated" }),
    }),
  );
  expect(result).toMatchObject({
    status: "available",
    remainingPct: 65,
    resetsAt: "2030-01-01T00:00:00.000Z",
    windows: [
      { remainingPct: 90 },
      { remainingPct: 65 },
      { label: "7d · Sonnet", remainingPct: 0 },
    ],
  });
});

it("does not query subscription credentials for relays, API keys, or unscoped independent logins", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  await writeFile(
    path.join(dir, "settings.json"),
    JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://relay.invalid" } }),
  );
  expect(
    (
      await readVendorQuota(account({}), {
        env: { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: "isolated" },
      })
    ).status,
  ).toBe("unsupported");
  expect((await readVendorQuota(account({}), {})).status).toBe("unsupported");
  expect((await readVendorQuota(account({ authState: "api_key" }), {})).usageUrl).toBe(
    "https://platform.claude.com/usage",
  );
  expect(
    (await readVendorQuota(account({ kind: "antigravity", antigravityMode: "api-key" }), {}))
      .usageUrl,
  ).toBe("https://aistudio.google.com/rate-limit");
  expect(request).not.toHaveBeenCalled();
});

it.each([
  [429, "unknown"],
  [403, "unavailable"],
])("does not report quota exhaustion on HTTP %i", async (status, expected) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: Number(status) })),
  );
  expect(
    (await readVendorQuota(account({}), { env: { CLAUDE_CODE_OAUTH_TOKEN: "explicit" } })).status,
  ).toBe(expected);
});

it("calls the configured Antigravity launch and reports each independent model family's quota", async () => {
  vi.stubEnv("GOOGLE_API_KEY", "ambient key");
  const file = path.join(dir, "fake-agy.cjs");
  await writeFile(
    file,
    [
      "const args=process.argv.slice(2);",
      'if(args.includes("acp") || !args.includes("/usage") || process.env.GOOGLE_API_KEY || !args.includes(\'{"disableSlashCommands":false}\')) process.exit(2);',
      'console.log(JSON.stringify({status:"SUCCESS",command:{name:"usage",data:{groups:[',
      '{name:"Gemini",buckets:[{name:"5 hours",window:"5h",remaining_fraction:0},{name:"weekly",remaining_fraction:.8}]},',
      '{name:"Claude",buckets:[{name:"weekly",remaining_fraction:.3},{name:"N/A",disabled:true,remaining_fraction:0}]}',
      "]}}}));",
    ].join("\n"),
  );
  const result = await readVendorQuota(
    account({
      id: "antigravity",
      kind: "antigravity",
      isBuiltin: true,
      antigravityMode: "google-oauth",
    }),
    { command: [process.execPath, file, "acp", "--disable-telemetry"] },
  );
  expect(result).toMatchObject({
    status: "available",
    remainingPct: null,
    windows: [
      { label: "Gemini · 5h", remainingPct: 0 },
      { remainingPct: 80 },
      { remainingPct: 30 },
    ],
  });
});

it.skipIf(process.platform === "win32")(
  "uses the signed-out status JSON even when the Claude CLI exits with code 1",
  async () => {
    await writeFile(path.join(dir, "settings.json"), "{}");
    const cli = path.join(dir, "test-claude");
    await writeFile(
      cli,
      '#!/usr/bin/env node\nconsole.log(JSON.stringify({loggedIn:false,authMethod:"none"}));process.exitCode=1;\n',
      { mode: 0o700 },
    );
    const agent = { extends: "claude", command: [cli], env: { CLAUDE_CONFIG_DIR: dir } };
    const api = {
      config: { get: async () => ({ config: { providers: { "claude-a": agent } } }) },
      providers: {
        snapshot: async () => ({ entries: [{ provider: "claude-a", status: "ready" }] }),
      },
    };
    const selected = await inspectQuotaAccount(
      api as unknown as Parameters<typeof inspectQuotaAccount>[0],
      "claude-a",
    );
    expect(selected?.account.authState).toBe("logged_out");
  },
);

it("parses Claude extra_usage spend balance when standard windows are absent", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1250, currency: "USD" },
      }),
    ),
  );
  const res = await readVendorQuota(account({}), {
    env: { CLAUDE_CODE_OAUTH_TOKEN: "explicit-oauth" },
  });
  expect(res).toMatchObject({
    status: "available",
    balances: [{ currency: "USD", amount: 37.5 }],
    windows: [{ label: "Monthly spend", remainingPct: 75 }],
  });
});

it("reports Antigravity auth errors as unavailable rather than unknown", async () => {
  const file = path.join(dir, "fake-agy-unauth.cjs");
  await writeFile(
    file,
    'console.log(JSON.stringify({status:"ERROR",error:"Authentication required: not logged in"}));\n',
  );
  const res = await readVendorQuota(
    account({
      id: "antigravity",
      kind: "antigravity",
      isBuiltin: true,
      antigravityMode: "google-oauth",
    }),
    { command: [process.execPath, file, "acp"] },
  );
  expect(res).toMatchObject({
    status: "unavailable",
    usageUrl: "https://antigravity.google/docs/cli/commands/usage",
  });
});

async function configureResetAccount(provider: "codex" | "claude") {
  vi.stubEnv("PASEO_HOME", dir);
  const env = provider === "codex" ? { CODEX_HOME: dir } : { CLAUDE_CODE_OAUTH_TOKEN: "oauth", CLAUDE_CONFIG_DIR: dir };
  await writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ agents: { providers: { [provider]: { env } } } }),
  );
  await writeFile(
    path.join(dir, "auth.json"),
    JSON.stringify({ tokens: { access_token: "token", account_id: "account-a" } }),
  );
}

it("uses the soonest valid Codex card once per confirmed exhaustion, never on a rounded percentage", async () => {
  await configureResetAccount("codex");
  let allowed = true;
  const claims: unknown[] = [];
  const card = { status: "available", reset_type: "codex_rate_limits" };
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    if (url.endsWith("/consume")) {
      claims.push(JSON.parse(String(options.body)));
      return Response.json({ code: "reset" });
    }
    if (url.endsWith("/usage"))
      return Response.json({
        rate_limit: { allowed, limit_reached: !allowed, primary_window: { used_percent: 100 } },
      });
    return Response.json({
      credits: [
        { ...card, id: "later", expires_at: null },
        { ...card, id: "expired", expires_at: "2000-01-01T00:00:00Z" },
        { ...card, id: "first", expires_at: "2099-01-01T00:00:00Z" },
        { ...card, id: "used", status: "redeemed" },
      ],
    });
  });
  const state = await runReset({ provider: "codex", action: "read" });
  expect(state!.count).toBe(2);
  const auto = { provider: "codex", action: "auto" as const, identity: state!.identity };
  await runReset(auto);
  expect(claims).toEqual([]);
  allowed = false;
  await expect(runReset({ ...auto, identity: "changed" })).rejects.toThrow();
  await runReset(auto);
  await runReset(auto);
  expect(claims).toEqual([{ credit_id: "first", redeem_request_id: expect.any(String) }]);
});

it("binds a Claude confirmation to the displayed grant and identity", async () => {
  await configureResetAccount("claude");
  let remaining = 2;
  const claim = vi.fn();
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    if (url.endsWith("/profile"))
      return Response.json({ organization: { uuid: "org-123" }, account: { uuid: "user-123" } });
    if (url.endsWith("/reset_rate_limits")) {
      claim(url, JSON.parse(String(options.body)));
      return Response.json({ result: "reset" });
    }
    return Response.json({
      cedar_ember: {
        eligible: true,
        next_grant_id: "g",
        grants: [
          { id: "paused", resets_left: 5, paused: true },
          { id: "g", resets_left: remaining, usable_now: true },
        ],
      },
    });
  });
  const state = await runReset({ provider: "claude", action: "read" });
  expect(state!.count).toBe(2);
  const request = {
    provider: "claude",
    action: "use" as const,
    identity: state!.identity,
    card: state!.card!,
  };
  remaining = 1;
  await expect(runReset(request)).rejects.toThrow();
  expect(claim).not.toHaveBeenCalled();
  remaining = 2;
  expect((await runReset(request))?.used).toBe(true);
  expect(claim).toHaveBeenCalledWith(
    "https://api.anthropic.com/api/organizations/org-123/reset_rate_limits",
    { program: "cedar_ember", grant_id: "g", request_id: expect.any(String) },
  );
});

it("persists opt-in, checks on the daemon and stops after disabling the schedule", async () => {
  await configureResetAccount("codex");
  const post = vi.fn();
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    if (options.method === "POST") {
      post();
      return Response.json({ code: "reset" });
    }
    if (url.endsWith("/usage"))
      return Response.json({ rate_limit: { allowed: false, limit_reached: true } });
    return Response.json({
      credits: [{ id: "first", status: "available", reset_type: "codex_rate_limits" }],
    });
  });
  const target = { provider: "codex", serverId: null };
  const manager = new ResetMonitor();
  expect((await manager.settings(target)).identity).toBeNull();
  const state = await runReset({ provider: "codex", action: "read" });
  await manager.settings({ ...target, enabled: true, identity: state!.identity });
  expect(post).not.toHaveBeenCalled();
  const restarted = new ResetMonitor();
  restarted.start();
  try {
    await restarted.tick();
    expect(post).toHaveBeenCalledOnce();
    await restarted.settings({ ...target, enabled: false });
    expect((await manager.settings(target)).identity).toBeNull();
    await restarted.tick();
    expect(post).toHaveBeenCalledOnce();
  } finally {
    restarted.dispose();
  }
});

it("does not spend a second card after a lost response, or when the account becomes a relay", async () => {
  await configureResetAccount("codex");
  let attempts = 0;
  const fetcher = vi.fn(async (url: string, options: RequestInit) => {
    if (options.method === "POST") {
      attempts++;
      throw new Error("timeout");
    }
    if (url.endsWith("/usage"))
      return Response.json({ rate_limit: { allowed: false, limit_reached: true } });
    return Response.json({
      credits: [{ id: "card-" + attempts, status: "available", reset_type: "codex_rate_limits" }],
    });
  });
  vi.stubGlobal("fetch", fetcher);
  const info = await runReset({ provider: "codex", action: "read" });
  const auto = { provider: "codex", action: "auto" as const, identity: info!.identity };
  await expect(runReset(auto)).rejects.toThrow("timeout");
  await expect(runReset(auto)).rejects.toThrow("unconfirmed");
  expect(attempts).toBe(1);
  fetcher.mockClear();
  await writeFile(path.join(dir, "config.toml"), 'model_provider = "relay"');
  await expect(runReset(auto)).rejects.toThrow("official");
  expect(fetcher).not.toHaveBeenCalled();
});

it("hides reset controls for Claude accounts without the program and refuses opt-in", async () => {
  await configureResetAccount("claude");
  const fetcher = vi.fn(async () => Response.json({ cedar_ember: { eligible: false } }));
  vi.stubGlobal("fetch", fetcher);
  expect(await runReset({ provider: "claude", action: "read" })).toBeNull();
  const monitor = new ResetMonitor();
  const target = { provider: "claude", serverId: null };
  await expect(
    monitor.settings({ ...target, enabled: true, identity: "0".repeat(64) }),
  ).rejects.toThrow();
  expect((await monitor.settings(target)).identity).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(2);
});
