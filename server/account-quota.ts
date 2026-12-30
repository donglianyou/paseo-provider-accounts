import vendorEndpoints from "../shared/vendor-endpoints.json";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  isAccountQuotaEligible,
  isQoderPreset,
  isRelayAccountKind,
  type AccountQuotaResult,
  type ManagedAccount,
} from "../shared/contracts";
import { asStringRecord, expandUserPath, inspectQuotaAccount, type RawProviderConfig } from "./accounts";
import { readApiBalance, readGlmOrZaiQuota, readRelayAccountQuota } from "./api-balance";
import { readCodexAccountQuota } from "./codex-quota";
import { readDomesticQuota } from "./domestic-quota";
import { readMiniMaxQuota } from "./minimax-quota";
import { setCachedPlanExpiry } from "./plan-expiry-cache";
import { readVendorQuota } from "./vendor-quota";

function isGlmOrZaiProvider(id: string, config: RawProviderConfig): boolean {
  const joined = [id, ...(Array.isArray(config.command) ? config.command : [])]
    .join(" ")
    .toLowerCase();
  return /(?:^|[^a-z])(glm-acp-agent|glm-agent|zai|z\.ai|bigmodel|zhipu)(?:[^a-z]|$)/i.test(joined);
}

async function readGlmAgentCredentialsToken(
  env: Record<string, string>,
  isolatedDir: string | null,
): Promise<{ token: string; region: "cn" | "intl" } | null> {
  if (env.Z_AI_API_KEY?.trim()) return { token: env.Z_AI_API_KEY.trim(), region: "intl" };
  if (env.ZAI_API_KEY?.trim()) return { token: env.ZAI_API_KEY.trim(), region: "intl" };
  if (env.BIGMODEL_API_KEY?.trim()) return { token: env.BIGMODEL_API_KEY.trim(), region: "cn" };
  if (env.ZHIPU_API_KEY?.trim()) return { token: env.ZHIPU_API_KEY.trim(), region: "cn" };
  if (env.ZHIPUAI_API_KEY?.trim()) return { token: env.ZHIPUAI_API_KEY.trim(), region: "cn" };
  if (env.GLM_API_KEY?.trim()) {
    const base = (env.GLM_BASE_URL || env.OPENAI_BASE_URL || env.ANTHROPIC_BASE_URL || "").toLowerCase();
    return {
      token: env.GLM_API_KEY.trim(),
      region: base.includes("bigmodel.cn") ? "cn" : "intl",
    };
  }
  const home = os.homedir();
  const xdg = env.XDG_CONFIG_HOME?.trim()
    ? expandUserPath(env.XDG_CONFIG_HOME)
    : path.join(home, ".config");
  const candidates = [
    ...(isolatedDir ? [path.join(expandUserPath(isolatedDir), "credentials.json")] : []),
    path.join(xdg, "glm-acp-agent", "credentials.json"),
    path.join(home, ".config", "glm-acp-agent", "credentials.json"),
  ];
  for (const file of new Set(candidates)) {
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
      const zaiKey = typeof parsed.z_ai_api_key === "string" ? parsed.z_ai_api_key.trim() : "";
      if (zaiKey) return { token: zaiKey, region: "intl" };
      const generic =
        (typeof parsed.api_key === "string" && parsed.api_key.trim()) ||
        (typeof parsed.apiKey === "string" && parsed.apiKey.trim()) ||
        (typeof parsed.token === "string" && parsed.token.trim()) ||
        "";
      if (generic) {
        const base = typeof parsed.base_url === "string" ? parsed.base_url.toLowerCase() : "";
        return { token: generic, region: base.includes("bigmodel.cn") ? "cn" : "intl" };
      }
    } catch {
      // Ignore missing or malformed credentials file.
    }
  }
  return null;
}

async function readGenericCustomAccountQuota(
  account: ManagedAccount,
  config: RawProviderConfig,
  apiKey: string | undefined,
  env: Record<string, string>,
): Promise<AccountQuotaResult | null> {
  // 1) GLM / Z.AI / BigModel custom ACP agents
  const glmCreds = await readGlmAgentCredentialsToken(env, account.isolatedDir);
  if (glmCreds) {
    const primary = await readGlmOrZaiQuota(account, glmCreds.token, glmCreds.region);
    if (primary.status !== "unavailable" && primary.status !== "unknown") return primary;
    // Generic GLM_API_KEY can belong to either BigModel CN or Z.AI international.
    if (env.GLM_API_KEY?.trim() && !env.Z_AI_API_KEY?.trim() && !env.ZAI_API_KEY?.trim()) {
      const alt = await readGlmOrZaiQuota(
        account,
        glmCreds.token,
        glmCreds.region === "intl" ? "cn" : "intl",
      );
      if (alt.status !== "unavailable" && alt.status !== "unknown") return alt;
    }
    return primary;
  }
  if (isGlmOrZaiProvider(account.id, config)) {
    return {
      status: "unavailable",
      remainingPct: null,
      resetsAt: null,
      usageUrl: vendorEndpoints.zhipu.usage,
    };
  }

  // 2) Known vendor API keys inside custom ACP / other-custom providers
  if (env.MINIMAX_API_KEY?.trim()) {
    return readMiniMaxQuota(account, config);
  }
  const vendorFallbacks: Array<[string | undefined, string]> = [
    [env.DEEPSEEK_API_KEY?.trim(), vendorEndpoints.deepseek.api],
    [env.MOONSHOT_API_KEY?.trim(), vendorEndpoints.moonshot.api],
    [env.OPENROUTER_API_KEY?.trim(), vendorEndpoints.openrouter.api],
    [env.SILICONFLOW_API_KEY?.trim(), vendorEndpoints.siliconflow.api],
    [env.KIMI_API_KEY?.trim() || env.KIMI_TOKEN?.trim(), vendorEndpoints.kimi.api],
  ];
  for (const [key, defaultBase] of vendorFallbacks) {
    if (!key) continue;
    const balance = await readApiBalance({ ...account, baseUrl: account.baseUrl || defaultBase }, key);
    if (balance) return balance;
  }

  // 3) Generic HTTPS baseUrl + API key fallback
  const fallbackBase =
    account.baseUrl ||
    env.OPENAI_BASE_URL?.trim() ||
    env.ANTHROPIC_BASE_URL?.trim() ||
    env.BASE_URL?.trim() ||
    env.API_BASE_URL?.trim() ||
    null;
  const fallbackKey =
    apiKey ||
    env.OPENAI_API_KEY?.trim() ||
    env.ANTHROPIC_AUTH_TOKEN?.trim() ||
    env.ANTHROPIC_API_KEY?.trim() ||
    env.API_KEY?.trim() ||
    undefined;
  if (fallbackBase && fallbackKey) {
    const balance = await readApiBalance({ ...account, baseUrl: fallbackBase }, fallbackKey);
    if (balance) return balance;
    return readRelayAccountQuota({ ...account, baseUrl: fallbackBase }, fallbackKey, env);
  }
  return null;
}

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
  const { account, providers, apiKey, expiryFingerprint } = selected;
  const config = providers[id] ?? {};
  const env = asStringRecord(config.env);
  const recordExpiry = async (result: AccountQuotaResult): Promise<AccountQuotaResult> => {
    if (result.planExpiresAt && expiryFingerprint) {
      await setCachedPlanExpiry(id, {
        planExpiresAt: result.planExpiresAt,
        isActive: result.status === "available",
        fingerprint: expiryFingerprint,
        fetchedAt: Date.now(),
      }).catch(() => undefined);
    }
    return result;
  };
  if (apiKey) {
    const balance = await readApiBalance(account, apiKey);
    if (balance) return recordExpiry(balance);
  }
  if (isRelayAccountKind(account)) {
    return recordExpiry(await readRelayAccountQuota(account, apiKey, env));
  }
  if (account.kind === "codex-official") {
    if (account.authState === "api_key") {
      return {
        ...empty,
        status: "unsupported",
        usageUrl: vendorEndpoints.openai.billing,
      };
    }
    // The enable switch controls agent launch/pool selection. A manual read may inspect a saved login.
    return recordExpiry(
      await readCodexAccountQuota(
        id,
        config.enabled === false ? { ...providers, [id]: { ...config, enabled: true } } : providers,
        account,
      ),
    );
  }
  if (account.kind === "claude-official" || account.kind === "antigravity")
    return recordExpiry(await readVendorQuota(account, config));
  if (account.kind === "domestic-acp") {
    if (account.domesticPreset === "custom-acp") {
      const customResult = await readGenericCustomAccountQuota(account, config, apiKey, env);
      if (customResult) return recordExpiry(customResult);
    }
    return recordExpiry(await readDomesticQuota(account, config));
  }
  const otherResult = await readGenericCustomAccountQuota(account, config, apiKey, env);
  if (otherResult) return recordExpiry(otherResult);
  return { ...empty, status: "unsupported" };
}
