import { afterEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AccountQuotaResultSchema, type ManagedAccount } from "../shared/contracts";
import { probeAccountQuota } from "./remote-quota-probe.mjs";
import { readMiniMaxQuota } from "./minimax-quota";

afterEach(() => vi.unstubAllGlobals());
const card = (baseUrl: string | null, isolatedDir?: string) =>
  ({ baseUrl, isolatedDir }) as ManagedAccount;
it.each([
  ["https://api.minimaxi.com", "https://api.minimaxi.com"],
  ["https://api.minimax.io/anthropic", "https://api.minimax.io"],
])("routes only to the selected MiniMax region (%s)", async (base, origin) => {
  const send = vi.fn(async () =>
    Response.json({
      base_resp: { status_code: 0 },
      model_remains: [
        {
          model_name: "M3",
          current_interval_remaining_percent: 0,
          end_time: 1900000000000,
          current_weekly_remaining_percent: "88",
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", send);
  const result = await readMiniMaxQuota(card(base), { env: { MINIMAX_API_KEY: "sk-cp-test" } });
  expect(send).toHaveBeenCalledWith(
    origin + "/v1/token_plan/remains",
    expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "Bearer sk-cp-test" }),
      redirect: "error",
    }),
  );
  expect(result).toMatchObject({
    status: "exhausted",
    remainingPct: 0,
    windows: [{ label: "M3 · 5h", remainingPct: 0 }, { remainingPct: 88 }],
  });
});
it("does not send a foreign or regionless key, and cannot confuse a web login with a subscription key", async () => {
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  for (const base of [
    "https://api.minimax.io.evil.invalid",
    "https://user@api.minimaxi.com",
    null,
  ]) {
    expect(
      (await readMiniMaxQuota(card(base), { env: { MINIMAX_API_KEY: "sk-cp-test" } })).status,
    ).toBe("unsupported");
  }
  const directory = await mkdtemp(path.join(tmpdir(), "mcode-usage-profile-"));
  try {
    await writeFile(
      path.join(directory, "config.yaml"),
      "defaultModel: minimax/M3\nprovider:\n  minimax:\n    options:\n      baseURL: https://agent.minimax.cn/mavis/api/v1/llm/v1\n      apiKey: personal-agent-credential\n",
    );
    expect(await readMiniMaxQuota(card(null, directory), {})).toMatchObject({
      status: "unsupported",
      usageUrl: "https://platform.minimaxi.com/user-center/payment/token-plan",
    });
    for (const baseURL of ["https://api.minimaxi.com", "https://relay.invalid"]) {
      await writeFile(
        path.join(directory, "config.yaml"),
        "provider:\n  minimax:\n    options:\n      baseURL: " +
          baseURL +
          "\n      apiKey: sk-cp-stored\n",
      );
      expect(
        (
          await readMiniMaxQuota(card(null, directory), {
            env: { MINIMAX_BASE_URL: "https://api.minimax.io" },
          })
        ).status,
      ).toBe("unsupported");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  expect(send).not.toHaveBeenCalled();
});
it("keeps remaining counts ambiguous unless the upstream supplies the direction explicitly", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        model_remains: [{ current_interval_total_count: 100, current_interval_usage_count: 99 }],
      }),
    ),
  );
  expect(
    await readMiniMaxQuota(card("https://api.minimax.io"), {
      env: { MINIMAX_API_KEY: "sk-cp-key" },
    }),
  ).toMatchObject({ status: "unknown", remainingPct: null });
});

it.each(["local", "remote"])(
  "%s MiniMax OAuth keeps personal credits separate from plan quota",
  async (host) => {
    const dir = await mkdtemp(path.join(tmpdir(), "mcode-credits-"));
    try {
      const ns = path.join(dir, "auth", "prod", "cn", "mcode-public");
      await mkdir(ns, { recursive: true });
      await writeFile(
        path.join(ns, "auth.json"),
        JSON.stringify({
          records: {
            "com.minimax.mcode.oauth.prod.cn\0acct": { accessToken: "test", region: "cn" },
          },
        }),
      );
      const account = {
        isolatedDir: dir,
        id: "minimax-code",
        kind: "domestic-acp",
        domesticPreset: "minimax-code",
      };
      const query = async () =>
        AccountQuotaResultSchema.parse(
          host === "local"
            ? await readMiniMaxQuota(card(null, dir), {})
            : await probeAccountQuota({ providerId: account.id, account, config: {} }),
        );
      let fields: Record<string, unknown> = {
        op_credit_summary: { total_remaining_amount: "125.5" },
        opcredit_balance: 1,
      };
      let plan = () =>
        Response.json({
          model_remains: [
            {
              model_name: "M3",
              current_interval_remaining_percent: 0,
              current_weekly_remaining_percent: 70,
            },
          ],
        });
      vi.stubGlobal("fetch", async (url: string) => {
        if (url.includes("/user/info"))
          return Response.json({ data: { userInfo: { realUserID: "u" } } });
        if (url.includes("/get_user_extra_info"))
          return Response.json({
            data: {
              workspaces: [
                { workspace_type: 1, opcredit_balance: 999 },
                { workspace_type: 0, ...fields },
              ],
            },
          });
        return plan();
      });
      expect(await query()).toMatchObject({
        status: "exhausted",
        remainingPct: 0,
        creditBalance: 125.5,
        windows: [{ remainingPct: 0 }, { remainingPct: 70 }],
      });
      fields = { total_remains_credit: "0" };
      plan = () => Response.json({ model_remains: [{ current_interval_remaining_percent: 80 }] });
      expect(await query()).toMatchObject({
        status: "available",
        creditBalance: 0,
        remainingPct: 80,
      });
      for (const value of ["invalid", -1, null]) {
        fields = { opcredit_balance: value };
        const planOnly = await query();
        expect(planOnly.remainingPct).toBe(80);
        expect(planOnly).not.toHaveProperty("creditBalance");
      }
      fields = { opcredit_balance: 12 };
      plan = () => Response.json({ base_resp: { status_code: 2062 } });
      const creditsOnly = await query();
      expect(creditsOnly).toMatchObject({
        status: "available",
        creditBalance: 12,
        remainingPct: null,
      });
      expect(creditsOnly.balances).toBeUndefined();
      plan = () => {
        throw new Error("plan offline");
      };
      expect(await query()).toMatchObject({ creditBalance: 12 });
      plan = () => new Response(null, { status: 401 });
      expect(await query()).not.toHaveProperty("creditBalance");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it("resolves X-Group-Id for MiniMax OAuth logins and reports anonymous OAuth accounts as unavailable", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mcode-oauth-quota-"));
  try {
    const nsDir = path.join(dir, "auth", "prod", "cn", "mcode-public");
    await mkdir(nsDir, { recursive: true });
    await writeFile(
      path.join(nsDir, "auth.json"),
      JSON.stringify({
        schemaVersion: 1,
        records: {
          "com.minimax.mcode.oauth.prod.cn\0acct": {
            accessToken: "oauth-tok-123",
            region: "cn",
            expiresAtMs: Date.now() + 3_600_000,
          },
        },
      }),
    );
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://agent.minimaxi.com/v1/api/user/info")) {
        return Response.json({ statusInfo: { code: 0 }, data: { userInfo: { realUserID: "u-99" } } });
      }
      if (url.startsWith("https://agent.minimaxi.com/matrix/api/v1/user/get_user_extra_info")) {
        return Response.json({
          statusInfo: { code: 0 },
          data: { workspaces: [{ workspace_type: 0, workspace_id: 1, op_group_id: "grp-77", has_token_plan: true }] },
        });
      }
      if (url.startsWith("https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains")) {
        const headers = init?.headers as Record<string, string>;
        expect(headers["X-Group-Id"]).toBe("grp-77");
        return Response.json({
          base_resp: { status_code: 0 },
          model_remains: [
            {
              model_name: "MiniMax-M3.1",
              current_interval_total_count: 100,
              current_interval_usage_count: 82,
              current_weekly_remaining_percent: 64,
            },
          ],
        });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const res = await readMiniMaxQuota(card(null, dir), {});
    expect(res).toMatchObject({
      status: "available",
      remainingPct: 64,
      windows: [
        { label: "MiniMax-M3.1 · 5h", remainingPct: 82 },
        { label: "MiniMax-M3.1 · 7d", remainingPct: 64 },
      ],
    });

    // Signed-out anonymous state reports unavailable rather than unsupported even with mcode's placeholder sk-xxx
    await writeFile(
      path.join(dir, "config.yaml"),
      "defaultModel: minimax/MiniMax-M3.1-Flash\nprovider:\n  minimax:\n    options:\n      baseURL: https://agent.minimaxi.com/mavis/api/v1/llm/v1\n      apiKey: sk-xxx\n",
    );
    await writeFile(path.join(nsDir, "auth.json"), JSON.stringify({ schemaVersion: 1, records: {} }));
    await writeFile(
      path.join(nsDir, "auth-state.json"),
      JSON.stringify({ schemaVersion: 2, status: "anonymous", region: "cn" }),
    );
    expect(await readMiniMaxQuota(card(null, dir), {})).toMatchObject({
      status: "unavailable",
      usageUrl: "https://platform.minimaxi.com/user-center/payment/token-plan",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
