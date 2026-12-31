import vendorEndpoints from "../shared/vendor-endpoints.json";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { type AccountQuotaResult, type ManagedAccount } from "../shared/contracts";
import {
  asStringRecord,
  expandUserPath,
  resolveDomesticDefaultCommand,
  resolveExecutableForProvider,
  type RawProviderConfig,
} from "./accounts";
import { readGlmOrZaiQuota, readRelayAccountQuota } from "./api-balance";
import { decodePortableLoginPayload } from "./checkin-utils";
import { resolveQoderInvocation } from "./domestic-launcher.mjs";
import { readMiniMaxQuota } from "./minimax-quota";
import { accountProxy, getQuotaJson } from "./quota-http";

type Window = NonNullable<AccountQuotaResult["windows"]>[number];
type Row = Record<string, unknown>;
const row = (v: unknown): Row =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {};
const number = (v: unknown) =>
  (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) &&
  Number.isFinite(Number(v))
    ? Number(v)
    : undefined;
const pct = (v: unknown) => {
  const n = number(v);
  return n !== undefined && n >= 0 && n <= 100 ? n : undefined;
};
const empty = (status: AccountQuotaResult["status"], usageUrl?: string): AccountQuotaResult => ({
  status,
  remainingPct: null,
  resetsAt: null,
  ...(usageUrl && { usageUrl }),
});

function date(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const time = new Date(value);
  return Number.isFinite(time.valueOf()) ? time.toISOString() : undefined;
}

function summarize(windows: Window[], usageUrl: string): AccountQuotaResult {
  const percentages = windows.flatMap((w) =>
    w.remainingPct === undefined ? [] : [w.remainingPct],
  );
  if (!percentages.length) return empty("unknown", usageUrl);
  const remainingPct = Math.min(...percentages);
  const matching = windows.filter((w) => w.remainingPct === remainingPct);
  const reset = matching.every((w) => w.resetsAt)
    ? matching
        .map((w) => w.resetsAt!)
        .sort()
        .at(-1)
    : undefined;
  return {
    status: remainingPct === 0 ? "exhausted" : "available",
    remainingPct,
    resetsAt: reset ?? null,
    windows,
    usageUrl,
  };
}

async function fileJson(file: string): Promise<Row> {
  try {
    return row(JSON.parse(await readFile(file, "utf8")));
  } catch {
    return {};
  }
}

async function controlQuery(
  command: string[],
  env: NodeJS.ProcessEnv,
  first: Row,
  handle: (message: Row, send: (input: Row) => void) => AccountQuotaResult | undefined,
  usageUrl: string,
  cwd: string,
) {
  const child = spawnProcess(command[0]!, command.slice(1), { cwd, env, stdio: "pipe" });
  const lines = createInterface({ input: child.stdout });
  const close = () => lines.close();
  child.stderr.resume();
  child.once("error", close);
  child.stdin.on("error", close);
  const deadline = setTimeout(close, 25_000);
  const send = (message: Row) => {
    child.stdin.write(JSON.stringify(message) + "\n");
  };
  try {
    send(first);
    for await (const line of lines) {
      let message: Row;
      try {
        message = row(JSON.parse(line));
      } catch {
        continue;
      }
      const result = handle(message, send);
      if (result) return result;
    }
    return empty("unknown", usageUrl);
  } finally {
    clearTimeout(deadline);
    lines.close();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null)
      void terminateProcess(child, "SIGTERM").catch(() => {});
  }
}

export function parseQoderUsage(value: unknown, usageUrl: string): AccountQuotaResult {
  const usage = row(value);
  const windows: Window[] = [];
  for (const [name, label] of [
    ["userQuota", "Plan"],
    ["addOnQuota", "Add-on"],
    ["orgResourcePackage", "Organization"],
  ] as const) {
    const bucket = row(usage[name]);
    const remaining = number(bucket.remaining),
      limit = number(bucket.total ?? bucket.cap);
    if (remaining !== undefined && remaining >= 0 && limit !== undefined && limit > 0) {
      windows.push({
        label,
        remaining,
        limit,
        remainingPct: pct((remaining * 100) / limit),
        unit: "credits",
      });
    }
  }
  const usedPct = pct(usage.totalUsagePercentage);
  const remainingPct = usedPct === undefined ? null : 100 - usedPct;
  const available =
    usage.isQuotaExceeded === false ||
    (usedPct !== undefined && usedPct < 100) ||
    windows.some((w) => (w.remaining ?? 0) > 0);
  const exhausted =
    usage.isQuotaExceeded === true || (usage.isQuotaExceeded === undefined && usedPct === 100);
  if (!available && !exhausted) return empty("unknown", usageUrl);
  return {
    status: exhausted ? "exhausted" : "available",
    remainingPct: exhausted ? 0 : remainingPct,
    resetsAt: null,
    usageUrl,
    windows,
  };
}

export function parseZcodeUsage(value: unknown, usageUrl: string): AccountQuotaResult {
  const usage = row(value),
    plan = row(usage.zcode),
    glm = row(usage.glm);
  const windows: Window[] = [];
  if (plan.kind === "success" && Array.isArray(plan.windows)) {
    for (const entry of plan.windows) {
      const w = row(entry),
        remaining = number(w.remainingUnits),
        limit = number(w.totalUnits);
      if (remaining !== undefined && limit !== undefined && remaining >= 0 && limit > 0)
        windows.push({
          label: typeof w.label === "string" ? w.label : String(plan.planName || "ZCode"),
          remaining,
          limit,
          remainingPct: pct((remaining * 100) / limit),
          unit: "tokens",
        });
    }
  }
  if (glm.kind === "success" && Array.isArray(glm.items)) {
    for (const entry of glm.items) {
      const w = row(entry),
        remainingPct = pct(w.leftPercent);
      if (remainingPct !== undefined)
        windows.push({
          label: typeof w.label === "string" ? w.label : "GLM",
          remainingPct,
          resetsAt: date(w.nextResetTime),
        });
    }
  }
  if (!windows.length) return empty("unknown", usageUrl);
  // Model-specific grants and the GLM plan can be used independently.
  if (plan.kind === "success" && windows.length > 1)
    return {
      ...empty(
        windows.some((w) => (w.remainingPct ?? 0) > 0) ? "available" : "exhausted",
        usageUrl,
      ),
      windows,
    };
  return summarize(windows, usageUrl);
}

function cliEnvironment(config: RawProviderConfig, proxy: string | null): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/^(QODER(?:CN)?_|ZCODE_|TRAE(?:CLI)?_)/i.test(key)) delete env[key];
  const configured = asStringRecord(config.env);
  return {
    ...env,
    ...configured,
    ...(proxy && {
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      ALL_PROXY: proxy,
      https_proxy: proxy,
      http_proxy: proxy,
      all_proxy: proxy,
    }),
  };
}

async function cliQuota(
  account: ManagedAccount,
  config: RawProviderConfig,
  usageUrl: string,
): Promise<AccountQuotaResult> {
  const preset = account.domesticPreset!;
  const proxy = await accountProxy(account);
  const env = cliEnvironment(config, proxy);
  const cwd = await mkdtemp(path.join(tmpdir(), "paseo-quota-"));
  try {
    if (preset === "qoder" || preset === "qoder-cn") {
      const bin = resolveExecutableForProvider(account.id, config);
      const dir = preset === "qoder" ? "QODER_CONFIG_DIR" : "QODERCN_CONFIG_DIR";
      if (account.isolatedDir) env[dir] = expandUserPath(account.isolatedDir);
      const isCn = preset === "qoder-cn";
      const alias = isCn ? "qoderclicn" : "qodercli";
      const suffixes = process.platform === "win32" ? [".cmd", ".exe", ".bat"] : [""];
      const configuredBin = path.basename(bin, path.extname(bin)).toLowerCase();
      const aliasDirs = path.isAbsolute(bin)
        ? [path.dirname(bin)]
        : (env.PATH || "").split(path.delimiter);
      const sibling =
        configuredBin === (isCn ? "qodercn" : "qoder")
          ? aliasDirs
              .flatMap((dir) => suffixes.map((s) => path.join(dir, alias + s)))
              .find(existsSync)
          : undefined;
      let qoderCommand: string[] = [sibling || bin, "--sdk"];
      if (
        !sibling &&
        !path.isAbsolute(bin) &&
        ["qoder", "qodercn", "qodercli", "qoderclicn"].includes(configuredBin)
      ) {
        const resolved = resolveQoderInvocation(preset, { env });
        qoderCommand = [resolved.bin, ...resolved.prefix, "--sdk"];
      }
      env.QODER_AGENT_SDK_DAEMON = "1";
      const token = env[isCn ? "QODERCN_PERSONAL_ACCESS_TOKEN" : "QODER_PERSONAL_ACCESS_TOKEN"];
      const request = {
        type: "control_request",
        request_id: "init",
        request: {
          type: "daemon.initialize",
          ...(proxy && { proxy }),
          daemon_protocol_version: 2,
          sdk_version: "1.0.61",
          capabilities: ["multi_session_v2", "daemon_queries_v1"],
          auth: token ? { type: "accessToken", accessToken: token } : { type: "qodercli" },
        },
      };
      // Daemon-level account requests do not create a conversation or load project hooks.
      return await controlQuery(
        qoderCommand,
        env,
        request,
        (msg, send) => {
          const reply = row(msg.response);
          if (msg.type !== "control_response") return;
          if (reply.subtype !== "success") {
            const err = row(reply.error);
            const reason = [
              reply.code,
              err.code,
              err.message,
              typeof reply.error === "string" ? reply.error : "",
            ].join(" ");
            return empty(
              /auth_required|unauthenticated|not (?:logged|signed) in|no credentials|invalid (?:access )?token/i.test(
                reason,
              )
                ? "unavailable"
                : "unknown",
              usageUrl,
            );
          }
          if (reply.request_id === "init") {
            send({
              type: "control_request",
              request_id: "quota",
              request: { type: "daemon.get_usage_info" },
            });
          } else if (reply.request_id === "quota")
            return parseQoderUsage(row(reply.response).usage, usageUrl);
        },
        usageUrl,
        cwd,
      );
    }
    if (preset === "zcode") {
      if (account.isolatedDir) env.ZCODE_HOME = expandUserPath(account.isolatedDir);
      // Disable cross-account hub discovery. Keep the agent's selected ZCODE_HOME.
      env.XDG_CONFIG_HOME = cwd;
      env.ZCODE_ACP_REMOTE = "0";
      env.npm_config_offline = "true";
      const command = config.command?.length
        ? config.command
        : resolveDomesticDefaultCommand(preset);
      const rpcResult = await controlQuery(
        command,
        env,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: 1, clientCapabilities: {} },
        },
        (msg, send) => {
          if (msg.error) return empty("unknown", usageUrl);
          if (msg.id === 1)
            send({ jsonrpc: "2.0", id: 2, method: "account/usage_stats", params: {} });
          if (msg.id === 2) return parseZcodeUsage(msg.result, usageUrl);
        },
        usageUrl,
        cwd,
      ).catch(() => empty("unknown", usageUrl));
      if (rpcResult.status !== "unknown") return rpcResult;
      const directFallback = await readZcodeDirectHttpQuota(account, config);
      return directFallback ?? rpcResult;
    }
    if (account.isolatedDir) env.TRAE_HOME = expandUserPath(account.isolatedDir);
    return await controlQuery(
      [resolveExecutableForProvider(account.id, config), "app-server"],
      env,
      {
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "paseo_quota", version: "1" } },
      },
      (msg, send) => {
        if (msg.error)
          return empty(
            /authentication required|not logged in/i.test(String(row(msg.error).message))
              ? "unavailable"
              : "unknown",
            usageUrl,
          );
        if (msg.id === 1) {
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read", params: {} });
        }
        if (msg.id !== 2) return;
        const resultObj = row(msg.result);
        const byId = row(resultObj.rateLimitsByLimitId);
        const rawLimits = row(resultObj.rateLimits);
        const limits =
          Object.keys(rawLimits).length > 0
            ? rawLimits
            : row(byId.trae ?? byId.codex ?? Object.values(byId)[0]);
        const formatWindowLabel = (mins: number | undefined, fallback: string) => {
          if (!mins || mins <= 0) return fallback;
          if (mins === 300) return "5h";
          if (mins === 10080) return "7d";
          if (mins % 1440 === 0) return `${mins / 1440}d`;
          if (mins % 60 === 0) return `${mins / 60}h`;
          return `${mins} min`;
        };
        const windows = ["primary", "secondary"].flatMap((label) => {
          const w = row(limits[label]),
            used = pct(w.usedPercent),
            end = number(w.resetsAt);
          return used === undefined
            ? []
            : [
                {
                  label: formatWindowLabel(number(w.windowDurationMins), label),
                  remainingPct: 100 - used,
                  resetsAt: end === undefined ? undefined : date(end * 1000),
                },
              ];
        });
        return summarize(windows, usageUrl);
      },
      usageUrl,
      cwd,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

export function parseBuddyUsage(
  value: unknown,
  enterprise: boolean,
  usageUrl: string,
): AccountQuotaResult {
  const body = row(value),
    data = row(body.data);
  if (body.code !== 0) return empty("unknown", usageUrl);
  let remaining = 0,
    limit = 0;
  if (enterprise) {
    const total = number(data.limit_num),
      used = number(data.used_num);
    if (total === -1) return empty("available", usageUrl);
    if (total === undefined || used === undefined || total < 0 || used < 0)
      return empty("unknown", usageUrl);
    limit = total;
    remaining = Math.max(0, total - used);
  } else {
    if (!Array.isArray(data.Packages)) return empty("unknown", usageUrl);
    for (const entry of data.Packages) {
      const pack = row(entry),
        total = number(pack.CycleTotalCapacity),
        left = number(pack.CycleRemainCapacity);
      if (total === undefined || left === undefined || total < 0 || left < 0)
        return empty("unknown", usageUrl);
      remaining += left;
      limit += total;
    }
  }
  const remainingPct = limit ? (pct((remaining * 100) / limit) ?? null) : null;
  return {
    status: remaining > 0 ? "available" : "exhausted",
    remainingPct,
    resetsAt: null,
    usageUrl,
    windows: [
      {
        label: "Credits",
        remaining,
        limit,
        unit: "credits",
        ...(remainingPct !== null && { remainingPct }),
      },
    ],
  };
}

async function readZcodeDirectHttpQuota(
  account: ManagedAccount,
  config: RawProviderConfig,
): Promise<AccountQuotaResult | null> {
  const env = asStringRecord(config.env);
  let apiKey =
    env.ZCODE_CODING_PLAN_API_KEY?.trim() ||
    env.BIGMODEL_API_KEY?.trim() ||
    env.GLM_API_KEY?.trim() ||
    env.Z_AI_API_KEY?.trim() ||
    env.ZAI_API_KEY?.trim() ||
    "";
  let baseUrl = env.ZCODE_BASE_URL?.trim() || "";
  if (!apiKey) {
    const zcodeHome = expandUserPath(
      env.ZCODE_HOME || account.isolatedDir || path.join(homedir(), ".zcode"),
    );
    const v2 = await fileJson(path.join(zcodeHome, "v2", "config.json"));
    const providers = row(v2.providers);
    const activeId = typeof v2.activeProvider === "string" ? v2.activeProvider : "";
    const candidates = [
      ...(activeId ? [row(providers[activeId])] : []),
      ...Object.values(providers).map(row),
    ];
    for (const entry of candidates) {
      const key =
        (typeof entry.apiKey === "string" && entry.apiKey.trim()) ||
        (typeof entry.api_key === "string" && entry.api_key.trim()) ||
        "";
      if (key) {
        apiKey = key;
        if (!baseUrl && typeof entry.baseURL === "string") baseUrl = entry.baseURL.trim();
        if (!baseUrl && typeof entry.baseUrl === "string") baseUrl = entry.baseUrl.trim();
        break;
      }
    }
  }
  if (!apiKey) return null;
  const region = baseUrl.includes(new URL(vendorEndpoints.zhipu.api).hostname) || Boolean(env.Z_AI_API_KEY || env.ZAI_API_KEY)
    ? "intl"
    : "cn";
  return readGlmOrZaiQuota(account, apiKey, region);
}

async function buddyQuota(account: ManagedAccount, config: RawProviderConfig, usageUrl: string) {
  const env = asStringRecord(config.env),
    home = homedir();
  const explicitInternetEnv = (env.CODEBUDDY_INTERNET_ENVIRONMENT ?? "").trim().toLowerCase();
  if (
    env.CODEBUDDY_BASE_URL ||
    env.CODEBUDDY_API_KEY ||
    env.CODEBUDDY_AUTH_TOKEN ||
    account.codebuddyRegion === "ioa" ||
    account.codebuddyRegion === "self_hosted" ||
    explicitInternetEnv === "overseas" ||
    explicitInternetEnv === "ioa"
  )
    return empty("unsupported", usageUrl);
  const defaultDir = path.resolve(
    home,
    account.domesticPreset === "workbuddy" ? ".workbuddy" : ".codebuddy",
  );
  const dir = path.resolve(
    expandUserPath(env.CODEBUDDY_CONFIG_DIR || account.isolatedDir || defaultDir),
  );
  let session: Row = {};
  // A copied WorkBuddy launcher uses its own login, never a different desktop user.
  const copied = env.PASEO_ACP_PRESET === "workbuddy" && Object.hasOwn(env, "PASEO_ACCOUNT_LOGIN");
  const snapshot = copied ? {} : await fileJson(
    expandUserPath(env.CODEBUDDY_AUTH_SNAPSHOT_PATH || path.join(dir, "paseo-auth-snapshot.json")),
  );
  if (snapshot.session) session = row(snapshot.session);
  else if (row(snapshot.auth).accessToken) session = snapshot;
  else {
    const portable = decodePortableLoginPayload(env.PASEO_ACCOUNT_LOGIN);
    if (portable?.session) session = row(portable.session);
    else if (portable && row(portable.auth).accessToken) session = portable;
    else if (!copied && !env.CODEBUDDY_AUTH_SNAPSHOT_PATH && !snapshot.authToken && dir === defaultDir) {
      const publicDir =
        process.platform === "darwin"
          ? path.join(home, "Library", "Application Support")
          : process.platform === "win32"
            ? process.env.LOCALAPPDATA || path.join(home, "AppData", "Local")
            : path.join(home, ".local", "share");
      const fileOrder =
        account.domesticPreset === "workbuddy"
          ? ["workbuddy-desktop.info", "Tencent-Cloud.coding-copilot.info"]
          : ["Tencent-Cloud.coding-copilot.info", "workbuddy-desktop.info"];
      for (const name of fileOrder) {
        session = await fileJson(
          path.join(publicDir, "CodeBuddyExtension", "Data", "Public", "auth", name),
        );
        if (session.auth) break;
      }
    }
  }
  const auth = row(session.auth),
    selected = row(session.account);
  const rawDomain = typeof auth.domain === "string" ? auth.domain.trim() : "";
  const token = typeof auth.accessToken === "string" ? auth.accessToken.trim() : "";
  if (!rawDomain && !token) return empty("unavailable", usageUrl);
  const acceptedDomain = [
    new URL(vendorEndpoints.codebuddy.origin).hostname,
    vendorEndpoints.codebuddy.origin,
    vendorEndpoints.codebuddy.origin + "/",
    new URL(vendorEndpoints.codebuddy.workbuddy).hostname,
    vendorEndpoints.codebuddy.workbuddy,
    vendorEndpoints.codebuddy.workbuddy + "/",
  ].includes(rawDomain);
  if (!acceptedDomain) return empty("unsupported", usageUrl);
  if (!token) return empty("unavailable", usageUrl);
  const resolvedUsageUrl =
    account.domesticPreset === "workbuddy"
      ? vendorEndpoints.codebuddy.workbuddyUsage
      : vendorEndpoints.codebuddy.usage;
  const enterpriseId = selected.enterpriseId ?? selected.enterprise_id;
  const hasExplicitType = typeof selected.type === "string" && selected.type.trim().length > 0;
  if (hasExplicitType && selected.type !== "personal" && typeof enterpriseId !== "string")
    return empty("unsupported", resolvedUsageUrl);
  const enterprise = typeof enterpriseId === "string" && enterpriseId !== "";
  const result = await getQuotaJson(
    enterprise ? vendorEndpoints.codebuddy.enterprise : vendorEndpoints.codebuddy.personal,
    token,
    account,
    enterprise ? { "X-Enterprise-Id": enterpriseId } : {},
    "POST",
  );
  if (result.status === 401 || result.status === 403) return empty("unavailable", resolvedUsageUrl);
  return parseBuddyUsage(result.body, enterprise, resolvedUsageUrl);
}

const KIMI_AI_SLOT = `kimi-code-env-${createHash("sha256")
  .update(JSON.stringify({ oauthHost: vendorEndpoints.kimi.auth, baseUrl: vendorEndpoints.kimi.apiAi }))
  .digest("hex")
  .slice(0, 16)}`;

async function kimiQuota(account: ManagedAccount, config: RawProviderConfig, usageUrl: string) {
  const env = asStringRecord(config.env);
  const explicitBaseRaw = (env.KIMI_BASE_URL || account.baseUrl || "").trim().replace(/\/+$/, "");
  const normalizedExplicit =
    explicitBaseRaw === vendorEndpoints.kimi.coding || explicitBaseRaw === vendorEndpoints.kimi.codingAi
      ? `${explicitBaseRaw}/v1`
      : explicitBaseRaw;
  if (
    normalizedExplicit &&
    ![vendorEndpoints.kimi.api, vendorEndpoints.kimi.apiAi].includes(normalizedExplicit)
  )
    return empty("unsupported");
  const candidates =
    env.KIMI_CODE_HOME || env.KIMI_SHARE_DIR || account.isolatedDir
      ? [expandUserPath(env.KIMI_CODE_HOME || env.KIMI_SHARE_DIR || account.isolatedDir!)]
      : [path.join(homedir(), ".kimi-code"), path.join(homedir(), ".kimi")];
  let base = normalizedExplicit || vendorEndpoints.kimi.api;
  let token: unknown = env.KIMI_API_KEY || env.KIMI_TOKEN;
  if (!token) {
    const portable = decodePortableLoginPayload(env.PASEO_ACCOUNT_LOGIN);
    if (portable) {
      token = portable.access_token || portable.accessToken || portable.token;
    }
  }
  const slots: Array<{ file: string; baseUrl: string }> =
    normalizedExplicit === vendorEndpoints.kimi.apiAi
      ? [
          { file: `${KIMI_AI_SLOT}.json`, baseUrl: vendorEndpoints.kimi.apiAi },
          { file: "kimi-code.json", baseUrl: vendorEndpoints.kimi.apiAi },
        ]
      : normalizedExplicit === vendorEndpoints.kimi.api
        ? [{ file: "kimi-code.json", baseUrl: vendorEndpoints.kimi.api }]
        : [
            { file: "kimi-code.json", baseUrl: vendorEndpoints.kimi.api },
            { file: `${KIMI_AI_SLOT}.json`, baseUrl: vendorEndpoints.kimi.apiAi },
          ];
  for (const dir of candidates) {
    if (token) break;
    for (const slot of slots) {
      const cred = await fileJson(path.join(dir, "credentials", slot.file));
      const found = cred.access_token || cred.accessToken;
      if (typeof found === "string" && found.trim()) {
        token = found.trim();
        base = slot.baseUrl;
        break;
      }
    }
  }
  if (typeof token !== "string" || !token) return empty("unavailable", usageUrl);
  const resp = await getQuotaJson(base + "/usages", token, account);
  if ([401, 403].includes(resp.status)) return empty("unavailable", usageUrl);
  const data = row(resp.body),
    limits = Array.isArray(data.limits) ? data.limits : [];
  const windows = [{ detail: data.usage }, ...limits].flatMap((v, i) => {
    const entry = row(v);
    const detail = row(entry.detail);
    const w = number(detail.limit) !== undefined ? detail : entry;
    const limit = number(w.limit),
      used = number(w.used);
    const remaining =
      number(w.remaining) ?? (limit !== undefined && used !== undefined ? limit - used : undefined);
    if (
      limit === undefined ||
      limit <= 0 ||
      remaining === undefined ||
      remaining < 0 ||
      remaining > limit
    )
      return [];
    const window = row(entry.window);
    const duration = number(window.duration ?? entry.duration ?? w.duration);
    const timeUnit =
      typeof window.timeUnit === "string"
        ? window.timeUnit
        : typeof entry.timeUnit === "string"
          ? entry.timeUnit
          : undefined;
    const label =
      timeUnit && duration
        ? String(duration) + " " + timeUnit.replace(/^TIME_UNIT_/i, "").toLowerCase()
        : i === 0
          ? "Kimi Code"
          : "Limit " + i;
    return [
      {
        label,
        remainingPct: (remaining * 100) / limit,
        remaining,
        limit,
        resetsAt: date(w.resetTime || w.reset_time || w.resetAt || w.reset_at),
      },
    ];
  });
  return summarize(windows, usageUrl);
}

const pendingQoder = new Map<string, Promise<AccountQuotaResult>>();

function queryQoderOnce(account: ManagedAccount, config: RawProviderConfig, usageUrl: string) {
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        account.id,
        account.isolatedDir,
        account.proxyUrl,
        account.proxySource,
        config.command,
        config.env,
      ]),
    )
    .digest("hex");
  const pending = pendingQoder.get(key);
  if (pending) return pending;
  const query = cliQuota(account, config, usageUrl).finally(() => pendingQoder.delete(key));
  pendingQoder.set(key, query);
  return query;
}

export async function readDomesticQuota(
  account: ManagedAccount,
  config: RawProviderConfig,
): Promise<AccountQuotaResult> {
  const preset = account.domesticPreset;
  if (
    String(preset) === "minimax-code" ||
    (preset === "custom-acp" && account.id === "minimax-code")
  )
    return readMiniMaxQuota(account, config);
  if (!preset || preset === "custom-acp") return empty("unsupported");
  const portals: Partial<Record<string, string>> = {
    qoder: vendorEndpoints.qoder.docs,
    "qoder-cn": vendorEndpoints.qoder.docsCn,
    trae: vendorEndpoints.trae.web,
    zcode: vendorEndpoints.zhipu.usageCn,
    workbuddy: vendorEndpoints.codebuddy.workbuddyUsage,
    codebuddy:
      account.codebuddyRegion === "overseas"
        ? vendorEndpoints.codebuddy.usageGlobal
        : vendorEndpoints.codebuddy.usage,
    kimi: vendorEndpoints.kimi.usage,
    "qwen-code": vendorEndpoints.qwen.usage,
  };
  const url = portals[preset];
  if (!url) return empty("unsupported");
  try {
    if (preset === "qwen-code") {
      const env = asStringRecord(config.env);
      const qwenBase = (account.baseUrl || env.OPENAI_BASE_URL || "").trim();
      const qwenKey = env.OPENAI_API_KEY?.trim() || env.DASHSCOPE_API_KEY?.trim();
      if (qwenBase && qwenKey && !/^https:\/\/[^/]*\.aliyuncs\.com(?:\/|$)/i.test(qwenBase)) {
        return await readRelayAccountQuota({ ...account, baseUrl: qwenBase }, qwenKey, env);
      }
      return empty(
        "unsupported",
        qwenBase && !/^https:\/\/coding\.dashscope\.aliyuncs\.com(?:\/|$)/.test(qwenBase)
          ? undefined
          : url,
      );
    }
    if (preset === "kimi") return await kimiQuota(account, config, url);
    if (preset === "qoder" || preset === "qoder-cn")
      return await queryQoderOnce(account, config, url);
    if (preset === "workbuddy" || preset === "codebuddy")
      return await buddyQuota(account, config, url);
    return await cliQuota(account, config, url);
  } catch {
    return empty("unknown", url);
  }
}
