import type { AccountQuotaResult } from "../shared/contracts";

export function probeAccountQuota(input: {
  providerId?: string;
  account?: Record<string, unknown>;
  config?: Record<string, unknown>;
  providers?: Record<string, unknown>;
}): Promise<AccountQuotaResult>;
