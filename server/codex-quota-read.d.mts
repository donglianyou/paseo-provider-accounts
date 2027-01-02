import type { AccountQuotaResult } from "../shared/contracts";
import type { CodexAuthTokensInfo } from "./codex-subscription";

export function readCodexLoginQuota(options: {
  readTokens(): Promise<CodexAuthTokensInfo | null>;
  queryCli(refreshToken: boolean, signal: AbortSignal): Promise<AccountQuotaResult>;
  readPlanExpiry(): Promise<string | null | undefined>;
  getJson(
    url: string,
    token: string,
    headers: Record<string, string>,
  ): Promise<{ status: number; body: unknown }>;
  summarize(result: unknown): AccountQuotaResult;
}): Promise<AccountQuotaResult>;
