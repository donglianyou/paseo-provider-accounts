import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  isAccountQuotaEligible,
  isQoderPreset,
  type AccountQuotaResult,
} from "../shared/contracts";
import { inspectQuotaAccount } from "./accounts";
import { readApiBalance } from "./api-balance";
import { readCodexQuota } from "./codex-quota";
import { readDomesticQuota } from "./domestic-quota";
import { readVendorQuota } from "./vendor-quota";

export async function readAccountQuota(
  paseo: PluginHandlerContext["paseo"],
  id: string,
): Promise<AccountQuotaResult> {
  const selected = await inspectQuotaAccount(paseo, id);
  const empty = { remainingPct: null, resetsAt: null };
  const verifiesQoderLogin =
    selected?.account.kind === "domestic-acp" && isQoderPreset(selected.account.domesticPreset);
  if (!selected || (!verifiesQoderLogin && !isAccountQuotaEligible(selected.account)))
    return { ...empty, status: "unavailable" };
  const { account, providers, apiKey } = selected;
  const config = providers[id] ?? {};
  if (apiKey) {
    const balance = await readApiBalance(account, apiKey);
    if (balance) return balance;
  }
  if (account.kind === "codex-official") {
    if (account.authState === "api_key") {
      return {
        ...empty,
        status: "unsupported",
        usageUrl: "https://platform.openai.com/settings/organization/billing/overview",
      };
    }
    // The enable switch controls agent launch/pool selection. A manual read may inspect a saved login.
    return readCodexQuota(
      id,
      config.enabled === false ? { ...providers, [id]: { ...config, enabled: true } } : providers,
    );
  }
  if (account.kind === "claude-official" || account.kind === "antigravity")
    return readVendorQuota(account, config);
  if (account.kind === "domestic-acp") return readDomesticQuota(account, config);
  return { ...empty, status: "unsupported" };
}
