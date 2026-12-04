import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ManagedAccount } from "../shared/contracts";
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
