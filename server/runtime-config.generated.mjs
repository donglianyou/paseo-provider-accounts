// Generated from shared configuration by npm run config:sync.
export const launcherConfig = {
  "packages": {
    "workbuddy": {
      "name": "@tencent-ai/codebuddy-code",
      "version": "2.185.0",
      "portable": {
        "entry": "bin/codebuddy",
        "argument": "--acp"
      }
    },
    "minimax-code": {
      "name": "@minimax-ai/code",
      "version": "0.8.4",
      "portable": {
        "version": "0.7.7",
        "entry": "cli.js",
        "argument": "acp"
      },
      "minimumCachedMinor": 8
    },
    "zcode": {
      "name": "zcode-acp-server",
      "version": "0.88.1",
      "portable": {
        "version": "0.98.0",
        "entry": "dist/cli.js",
        "argument": "server"
      }
    },
    "qoder": {
      "name": "@qoder-ai/qodercli",
      "version": "latest"
    },
    "qoder-cn": {
      "name": "@qodercn-ai/qoderclicn",
      "version": "latest"
    },
    "qwen-code": {
      "name": "@qwen-code/qwen-code",
      "version": "0.26.0"
    }
  },
  "install": {
    "timeoutMs": 300000,
    "staleLockMs": 360000,
    "lockRetryMs": 250,
    "configureMs": 30000
  },
  "codexBridge": {
    "connectTimeoutMs": 5500,
    "startupTimeoutMs": 15000,
    "quotaTimeoutMs": 22000,
    "maxPendingBytes": 50331648,
    "maxExecutors": 64,
    "executorCache": "offline",
    "executorPrepareMs": 20000
  },
  "managedPresets": [
    "trae",
    "workbuddy",
    "minimax-code",
    "zcode",
    "qoder",
    "qoder-cn"
  ]
};
export const checkinSchedule = {
  "schedule": "10:05",
  "timezone": "Asia/Shanghai",
  "retryMinutes": 60,
  "confirmationMinutes": 5,
  "manualMinutes": 15
};
const vendorEndpoints = {
  "openai": {
    "api": "https://api.openai.com",
    "billing": "https://platform.openai.com/settings/organization/billing/overview",
    "subscriptions": "https://chatgpt.com/backend-api/subscriptions",
    "accountCheck": "https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27",
    "wham": "https://chatgpt.com/backend-api/wham/"
  },
  "anthropic": {
    "api": "https://api.anthropic.com",
    "usage": "https://claude.ai/settings/usage",
    "console": "https://platform.claude.com/usage"
  },
  "google": {
    "connectivity": "https://accounts.google.com/generate_204",
    "studio": "https://aistudio.google.com/rate-limit",
    "usage": "https://antigravity.google/docs/cli/commands/usage"
  },
  "qoder": {
    "api": "https://openapi.qoder.sh",
    "apiCn": "https://openapi.qoder.com.cn",
    "docs": "https://docs.qoder.com/cli/usage",
    "docsCn": "https://docs.qoder.cn/cli/usage",
    "integrations": "https://qoder.com/account/integrations",
    "integrationsCn": "https://qoder.cn/account/integrations",
    "legacyInstall": "https://qoder.com"
  },
  "minimax": {
    "cn": {
      "api": "https://api.minimaxi.com",
      "agentApi": "https://agent.minimaxi.com",
      "oauthQuota": "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode",
      "usage": "https://platform.minimaxi.com/user-center/payment/token-plan"
    },
    "global": {
      "api": "https://api.minimax.io",
      "agentApi": "https://agent.minimax.io",
      "oauthQuota": "https://platform.minimax.io/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode",
      "usage": "https://platform.minimax.io/user-center/payment/token-plan"
    },
    "chinaAgent": "https://agent.minimax.cn",
    "web": "https://www.minimaxi.com",
    "platform": "https://platform.minimax.io",
    "platformCn": "https://platform.minimaxi.com"
  },
  "codebuddy": {
    "origin": "https://www.codebuddy.cn",
    "workbuddy": "https://www.workbuddy.cn",
    "usage": "https://www.codebuddy.cn/profile/plan",
    "usageGlobal": "https://www.codebuddy.ai/profile/plan",
    "workbuddyUsage": "https://www.workbuddy.cn/docs/workbuddy/Usage",
    "enterprise": "https://www.codebuddy.cn/billing/meter/get-enterprise-user-usage",
    "personal": "https://www.codebuddy.cn/billing/meter/get-user-resource-summary"
  },
  "kimi": {
    "auth": "https://auth.kimi.ai",
    "coding": "https://api.kimi.com/coding",
    "codingAi": "https://api.kimi.ai/coding",
    "api": "https://api.kimi.com/coding/v1",
    "apiAi": "https://api.kimi.ai/coding/v1",
    "account": "https://platform.kimi.com/console/account",
    "accountAi": "https://platform.kimi.ai/console/account",
    "usage": "https://www.kimi.com/code/console"
  },
  "zhipu": {
    "api": "https://api.z.ai",
    "apiCn": "https://open.bigmodel.cn",
    "usage": "https://z.ai/manage-apikey/subscription",
    "usageCn": "https://bigmodel.cn/usercenter/glm-coding/usage",
    "subscriptions": "https://api.z.ai/api/biz/subscription/list"
  },
  "trae": {
    "api": "https://api.trae.cn",
    "web": "https://www.trae.cn"
  },
  "deepseek": {
    "api": "https://api.deepseek.com",
    "usage": "https://platform.deepseek.com/usage"
  },
  "openrouter": {
    "api": "https://openrouter.ai",
    "usage": "https://openrouter.ai/settings/credits"
  },
  "moonshot": {
    "api": "https://api.moonshot.cn",
    "apiGlobal": "https://api.moonshot.ai"
  },
  "siliconflow": {
    "api": "https://api.siliconflow.cn",
    "cloud": "https://cloud.siliconflow.com/account/ak",
    "cloudCn": "https://cloud.siliconflow.cn/account/ak",
    "apiGlobal": "https://api.siliconflow.com"
  },
  "qwen": {
    "usage": "https://bailian.console.aliyun.com/cn-beijing/subscription/coding-plan"
  }
};
export default vendorEndpoints;
export const quotaUnitsPerUsd = 500000;
// Pure lookup shared with remote hosts. Never use a caller-supplied URL as
// the destination for an account balance check.
export function createBillingResolver(endpoints, profiles) {
  const byOrigin = new Map();
  const get = (name) => name.split(".").reduce((target, key) => target[key], endpoints);
  for (const profile of profiles) {
    const { kind, region, currency, path } = profile;
    if (
      !["zhipu", "minimax", "kimi", "deepseek", "moonshot", "openrouter", "siliconflow"].includes(
        kind,
      )
    )
      throw Error("Unknown balance parser");
    if (kind === "zhipu" ? !["cn", "intl"].includes(region) : !path?.startsWith("/"))
      throw Error("Invalid billing destination");
    if (
      ["openrouter", "moonshot", "siliconflow"].includes(kind) &&
      !["CNY", "USD"].includes(currency)
    )
      throw Error("Missing balance currency");
    const api = new URL(get(profile.api));
    const page = new URL(get(profile.usage));
    const endpoint = new URL(profile.path ?? "/", api);
    if (
      api.protocol !== "https:" ||
      page.protocol !== "https:" ||
      api.origin !== endpoint.origin ||
      api.username ||
      api.password ||
      endpoint.username ||
      endpoint.password ||
      byOrigin.has(api.origin)
    )
      throw Error("Invalid billing profile for " + profile.kind);
    byOrigin.set(api.origin, { ...profile, endpoint: endpoint.href, usageUrl: page.href });
  }
  return (baseUrl, key) => {
    if (!baseUrl || !key) return null;
    let url;
    try {
      url = new URL(baseUrl);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    const profile = byOrigin.get(url.origin);
    if (!profile) return null;
    if (profile.keyPrefix && !key.startsWith(profile.keyPrefix)) return null;
    const path = profile.basePath;
    if (path && url.pathname !== path && !url.pathname.startsWith(path + "/")) return null;
    return profile;
  };
}
export const billingTarget = createBillingResolver(vendorEndpoints, [
  {
    "kind": "zhipu",
    "api": "zhipu.apiCn",
    "usage": "zhipu.usageCn",
    "region": "cn"
  },
  {
    "kind": "zhipu",
    "api": "zhipu.api",
    "usage": "zhipu.usage",
    "region": "intl"
  },
  {
    "kind": "minimax",
    "api": "minimax.cn.api",
    "usage": "minimax.cn.usage",
    "path": "/v1/token_plan/remains",
    "keyPrefix": "sk-cp-"
  },
  {
    "kind": "minimax",
    "api": "minimax.global.api",
    "usage": "minimax.global.usage",
    "path": "/v1/token_plan/remains",
    "keyPrefix": "sk-cp-"
  },
  {
    "kind": "kimi",
    "api": "kimi.api",
    "usage": "kimi.usage",
    "path": "/coding/v1/usages",
    "basePath": "/coding"
  },
  {
    "kind": "kimi",
    "api": "kimi.apiAi",
    "usage": "kimi.usage",
    "path": "/coding/v1/usages",
    "basePath": "/coding"
  },
  {
    "kind": "deepseek",
    "api": "deepseek.api",
    "usage": "deepseek.usage",
    "path": "/user/balance"
  },
  {
    "kind": "moonshot",
    "api": "moonshot.api",
    "usage": "kimi.account",
    "path": "/v1/users/me/balance",
    "currency": "CNY"
  },
  {
    "kind": "moonshot",
    "api": "moonshot.apiGlobal",
    "usage": "kimi.accountAi",
    "path": "/v1/users/me/balance",
    "currency": "USD"
  },
  {
    "kind": "openrouter",
    "api": "openrouter.api",
    "usage": "openrouter.usage",
    "path": "/api/v1/credits",
    "currency": "USD"
  },
  {
    "kind": "siliconflow",
    "api": "siliconflow.api",
    "usage": "siliconflow.cloudCn",
    "path": "/v1/user/info",
    "currency": "CNY"
  },
  {
    "kind": "siliconflow",
    "api": "siliconflow.apiGlobal",
    "usage": "siliconflow.cloud",
    "path": "/v1/user/info",
    "currency": "USD"
  }
]);
