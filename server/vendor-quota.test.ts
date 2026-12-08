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
