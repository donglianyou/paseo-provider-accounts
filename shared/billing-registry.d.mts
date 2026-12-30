type BalanceProfile = {
  endpoint: string;
  usageUrl: string;
} & (
  | { kind: "minimax" | "kimi" | "deepseek" }
  | { kind: "zhipu"; region: "cn" | "intl" }
  | { kind: "moonshot" | "openrouter" | "siliconflow"; currency: "CNY" | "USD" }
);
export function createBillingResolver(
  endpoints: object,
  profiles: ReadonlyArray<{ kind: string; api: string; usage: string }>,
): (baseUrl: string | null | undefined, key: string | null | undefined) => BalanceProfile | null;
