import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import type { AccountQuotaResult, ManagedAccount } from "../shared/contracts";
import { asStringRecord, expandUserPath, type RawProviderConfig } from "./accounts";
import { getQuotaJson } from "./quota-http";

type Region = "cn" | "global";
const regions = {
  cn: {
    api: "https://api.minimaxi.com",
    usage: "https://platform.minimaxi.com/user-center/payment/token-plan",
  },
  global: {
    api: "https://api.minimax.io",
    usage: "https://platform.minimax.io/user-center/payment/token-plan",
  },
};
const officialOrigins = new Map<string, Region>([
  [regions.cn.api, "cn"],
  [regions.global.api, "global"],
  ["https://agent.minimax.cn", "cn"],
  ["https://agent.minimax.io", "global"],
]);
const configSchema = z.object({
  defaultModel: z.string().optional(),
  provider: z.object({
    minimax: z.object({
      options: z.object({ baseURL: z.string().optional(), apiKey: z.string().optional() }),
    }),
  }),
});
const empty = (status: AccountQuotaResult["status"], usageUrl?: string): AccountQuotaResult => ({
  status,
  remainingPct: null,
  resetsAt: null,
  ...(usageUrl ? { usageUrl } : {}),
});

async function profile(dir: string | null) {
  if (!dir) return;
  try {
    const file = path.join(expandUserPath(dir), "config.yaml");
    if ((await stat(file)).size > 1024 * 1024) return;
    const config = configSchema.safeParse(
      parse(await readFile(file, "utf8"), { maxAliasCount: 0, logLevel: "silent" }),
    );
    if (
      !config.success ||
      (config.data.defaultModel && !config.data.defaultModel.startsWith("minimax/"))
    )
      return;
    return config.data.provider.minimax.options;
  } catch {
    return;
  }
}

function originOf(raw: string) {
  try {
    const url = new URL(raw);
    if (!url.username && !url.password && officialOrigins.has(url.origin)) return url.origin;
  } catch {
    /* A regionless or third-party profile cannot identify a MiniMax billing account. */
  }
  return null;
}
const numeric = z.union([
  z.number().finite(),
  z
    .string()
    .regex(/^\d+(?:\.\d+)?$/)
    .transform(Number)
    .pipe(z.number().finite()),
]);
const model = z.object({
  model_name: z.string().optional(),
  current_interval_remaining_percent: numeric.nullish(),
  current_weekly_remaining_percent: numeric.nullish(),
  current_interval_status: numeric.nullish(),
  current_weekly_status: numeric.nullish(),
  end_time: numeric.nullish(),
  weekly_end_time: numeric.nullish(),
});
const responseSchema = z.object({
  base_resp: z.object({ status_code: numeric.optional() }).nullish(),
  model_remains: z.array(z.unknown()).nullish(),
});
function window(
  label: string,
  pct: number | null | undefined,
  timestamp: number | null | undefined,
) {
  if (pct == null || pct < 0 || pct > 100) return null;
  const date =
    timestamp && timestamp > 0 && timestamp <= 8.64e15 ? new Date(timestamp).toISOString() : null;
  return { label, remainingPct: pct, ...(date ? { resetsAt: date } : {}) };
}
function summarize(body: unknown, usageUrl: string): AccountQuotaResult {
  const response = responseSchema.safeParse(body);
  if (!response.success) return empty("unknown", usageUrl);
  const code = response.data.base_resp?.status_code;
  if (code === 2062) return empty("unsupported", usageUrl);
  if (code) return empty("unknown", usageUrl);
  const groups = (response.data.model_remains ?? []).flatMap((row) => {
    const data = model.safeParse(row);
    if (!data.success) return [];
    const r = data.data;
    const name = r.model_name || "MiniMax";
    // Different MiniMax endpoints have used usage_count for opposite directions. Prefer the explicit remaining percentage.
    const windows = [
      r.current_interval_status === 3
        ? null
        : window(name + " · 5h", r.current_interval_remaining_percent, r.end_time),
      r.current_weekly_status === 3
        ? null
        : window(name + " · 7d", r.current_weekly_remaining_percent, r.weekly_end_time),
    ].filter((w) => w != null);
    const unlimited = r.current_interval_status === 3 && r.current_weekly_status === 3;
    return [{ windows, unlimited }];
  });
  const windows = groups.flatMap((g) => g.windows);
  if (!windows.length && !groups.some((g) => g.unlimited)) return empty("unknown", usageUrl);
  const exhausted =
    groups.length > 0 && groups.every((g) => g.windows.some((w) => w.remainingPct === 0));
  const knownAvailable = groups.some(
    (g) => g.unlimited || (g.windows.length > 0 && g.windows.every((w) => w.remainingPct > 0)),
  );
  const total =
    groups.length === 1 && windows.length ? Math.min(...windows.map((w) => w.remainingPct)) : null;
  const limiting = windows.filter((w) => w.remainingPct === total);
  const resetsAt =
    limiting.length > 0 && limiting.every((w) => w.resetsAt)
      ? (limiting
          .map((w) => w.resetsAt!)
          .sort()
          .at(-1) ?? null)
      : null;
  const status = exhausted ? "exhausted" : "available";
  return {
    status: !exhausted && !knownAvailable ? "unknown" : status,
    remainingPct: exhausted ? 0 : total,
    resetsAt,
    windows,
    usageUrl,
  };
}

export async function readMiniMaxQuota(
  account: ManagedAccount,
  config: RawProviderConfig,
): Promise<AccountQuotaResult> {
  const env = asStringRecord(config.env);
  const stored = await profile(env.MINIMAX_DATA_DIR || account.isolatedDir);
  const rawUrl = env.MINIMAX_BASE_URL || account.baseUrl || stored?.baseURL;
  const origin = rawUrl ? originOf(rawUrl) : null;
  const region = origin ? officialOrigins.get(origin) : undefined;
  if (!region) return empty("unsupported");
  const { api, usage } = regions[region];
  // MCode OAuth uses a distinct audience and billing service. Only subscription keys go to the public quota API.
  const storedOrigin = stored?.baseURL ? originOf(stored.baseURL) : null;
  const storedKey =
    storedOrigin && officialOrigins.get(storedOrigin) === region ? stored?.apiKey : undefined;
  const key = env.MINIMAX_API_KEY || storedKey;
  if (!key || !key.startsWith("sk-cp-")) return empty("unsupported", usage);
  try {
    const res = await getQuotaJson(api + "/v1/token_plan/remains", key, account);
    if (res.status === 401 || res.status === 403) return empty("unavailable", usage);
    return res.status === 200 ? summarize(res.body, usage) : empty("unknown", usage);
  } catch {
    return empty("unknown", usage);
  }
}
