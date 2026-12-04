import { z } from "zod";
import { getQuotaJson, type AccountQuotaRoute } from "./quota-http";
import type { AccountQuotaResult, ManagedAccount } from "../shared/contracts";

const amount = z.union([
  z.number().finite(),
  z
    .string()
    .trim()
    .regex(/^-?\d+(?:\.\d+)?$/)
    .transform(Number)
    .pipe(z.number().finite()),
]);
const deepSeekBalance = z.object({
  is_available: z.boolean(),
  balance_infos: z
    .array(z.object({ currency: z.enum(["CNY", "USD"]), total_balance: amount }))
    .min(1),
});
const moonshotBalance = z.object({
  code: z.literal(0),
  data: z.object({ available_balance: amount }),
});
const openRouterBalance = z.object({
  data: z.object({ total_credits: amount, total_usage: amount }),
});
const noValue = { remainingPct: null, resetsAt: null } as const;
type Balance = NonNullable<AccountQuotaResult["balances"]>[number];

function result(
  balances: Balance[],
  available = balances.some((b) => b.amount > 0),
): AccountQuotaResult {
  return { ...noValue, status: available ? "available" : "exhausted", balances };
}

function billingError(host: string, httpStatus: number): AccountQuotaResult["status"] {
  if (![401, 403].includes(httpStatus)) return "unknown";
  // OpenRouter reserves the account-level balance for management keys.
  return host === "openrouter.ai" ? "unsupported" : "unavailable";
}

// Only use the origin the account is configured for. Regional billing accounts are independent.
export async function readApiBalance(
  account: Pick<ManagedAccount, "baseUrl" | "kind"> & AccountQuotaRoute,
  apiKey: string,
): Promise<AccountQuotaResult | null> {
  if (!account.baseUrl) return null;
  let url: URL;
  try {
    url = new URL(account.baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  const host = url.hostname;
  let endpoint: string;
  let usageUrl: string;
  if (host === "api.deepseek.com") {
    endpoint = "/user/balance";
    usageUrl = "https://platform.deepseek.com/usage";
  } else if (host === "api.moonshot.cn" || host === "api.moonshot.ai") {
    endpoint = "/v1/users/me/balance";
    usageUrl = host.endsWith(".cn")
      ? "https://platform.kimi.com/console/account"
      : "https://platform.kimi.ai/console/account";
  } else if (host === "openrouter.ai") {
    endpoint = "/api/v1/credits";
    usageUrl = "https://openrouter.ai/settings/credits";
  } else {
    return null;
  }

  try {
    const response = await getQuotaJson(new URL(endpoint, url.origin).href, apiKey, account);
    if (response.status < 200 || response.status >= 300) {
      return { ...noValue, status: billingError(host, response.status), usageUrl };
    }
    const body = response.body;
    if (host === "api.deepseek.com") {
      const data = deepSeekBalance.parse(body);
      return result(
        data.balance_infos.map((b) => ({ currency: b.currency, amount: b.total_balance })),
        data.is_available,
      );
    }
    if (host === "openrouter.ai") {
      const { data } = openRouterBalance.parse(body);
      return result([
        {
          currency: "USD",
          amount: Number((data.total_credits - data.total_usage).toPrecision(15)),
        },
      ]);
    }
    const { data } = moonshotBalance.parse(body);
    return result([
      { currency: host.endsWith(".cn") ? "CNY" : "USD", amount: data.available_balance },
    ]);
  } catch {
    return { ...noValue, status: "unknown", usageUrl };
  }
}
