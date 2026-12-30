import vendorEndpoints from "../shared/vendor-endpoints.json";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  PROVIDER_ID_REGEX,
  readCodexSourceBinding,
  tryNormalizePlanExpiresAt,
  type AccountQuotaResult,
  type CodexQuota,
} from "../shared/contracts";
import {
  asStringRecord,
  expandUserPath,
  inspectCodexAuth,
  resolveCodexExecutable,
  type RawProviderConfig,
} from "./accounts";
import { fetchCodexLiveSubscription, readCodexAuthTokens } from "./codex-subscription";
import { getQuotaJson, type AccountQuotaRoute } from "./quota-http";

const unknownQuota: CodexQuota = { status: "unknown", remainingPct: null, resetsAt: null };
const unavailable: CodexQuota = { status: "unavailable", remainingPct: null, resetsAt: null };
type Providers = Record<string, RawProviderConfig | undefined>;
interface Launch {
  command: string[];
  env: NodeJS.ProcessEnv;
}

function launchEnv(env: Record<string, string>): NodeJS.ProcessEnv {
  // Source-host launchers can fall back to the local account when these variables leak in.
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (
      /^(?:PASEO_CODEX_SOURCE_.*|CODEX_HOME|OPENAI_BASE_URL|OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN)$/i.test(
        key,
      )
    ) {
      delete childEnv[key];
    }
  }
  return Object.assign(childEnv, env);
}

async function localAccountLaunch(
  provider: string,
  config: RawProviderConfig,
  builtin?: RawProviderConfig,
): Promise<Launch | null> {
  const env = asStringRecord(config.env);
  if (provider !== "codex" && !env.CODEX_HOME?.trim()) return null;
  const home = expandUserPath(
    env.CODEX_HOME || process.env.CODEX_HOME || path.join(homedir(), ".codex"),
  );
  const auth = await inspectCodexAuth(home);
  if (
    auth.configBaseUrl ||
    auth.authMode === "apikey" ||
    (auth.modelProvider && auth.modelProvider !== "openai")
  )
    return null;
  const childEnv = launchEnv(env);
  childEnv.CODEX_HOME = home;
  if (!config.command?.length && readCodexSourceBinding(asStringRecord(builtin?.env))) {
    childEnv.PASEO_CODEX_SOURCE_BYPASS = "1";
  }
  const command = config.command?.length ? config.command : builtin?.command;
  return { command: command?.length ? command : [resolveCodexExecutable()], env: childEnv };
}

async function accountLaunch(provider: string, providers: Providers): Promise<Launch | null> {
  if (!PROVIDER_ID_REGEX.test(provider)) return null;
  const config = (Object.hasOwn(providers, provider) && providers[provider]) || {};
  if (provider !== "codex" && config.extends !== "codex") return null;
  if (config.enabled === false) return null;
  const env = asStringRecord(config.env);
  if (
    ["OPENAI_BASE_URL", "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"].some(
      (key) => env[key],
    )
  )
    return null;
  if (env.PASEO_CODEX_SOURCE_SERVER) {
    if (
      !readCodexSourceBinding(env) ||
      env.PASEO_CODEX_SOURCE_BYPASS === "1" ||
      !config.command?.length
    )
      return null;
    return {
      command: config.command,
      env: { ...launchEnv(env), PASEO_CODEX_SOURCE_QUOTA_PROBE: "1" },
    };
  }
  return localAccountLaunch(provider, config, providers.codex);
}

export async function codexPoolMembers(providers: Providers): Promise<string[]> {
  const ids = [...new Set(["codex", ...Object.keys(providers)])];
  const launches = await Promise.all(ids.map((id) => accountLaunch(id, providers)));
  return ids.filter((_id, index) => launches[index] !== null);
}

const windowSchema = z.object({
  usedPercent: z.number().finite().min(0).max(100),
  resetsAt: z.number().int().min(0).max(8.64e12).nullish(),
  windowDurationMins: z.number().finite().positive().nullish(),
});
const bucketSchema = z.object({
  limitId: z.string().nullish(),
  primary: windowSchema.nullish(),
  secondary: windowSchema.nullish(),
  rateLimitReachedType: z.string().nullish(),
  credits: z.object({ hasCredits: z.boolean(), unlimited: z.boolean() }).nullish(),
});

function windowReset(windows: z.infer<typeof windowSchema>[]): string | null {
  const resets = windows.map((w) => w.resetsAt);
  if (!resets.length || !resets.every((reset): reset is number => reset != null && reset > 0))
    return null;
  return new Date(Math.max(...resets) * 1000).toISOString();
}

function codexWindowLabel(durationMins: number | null | undefined, fallback: string): string {
  if (!durationMins || !Number.isFinite(durationMins) || durationMins <= 0) return fallback;
  if (durationMins === 300) return "5h";
  if (durationMins === 10080) return "7d";
  if (durationMins % 1440 === 0) return `${durationMins / 1440}d`;
  if (durationMins % 60 === 0) return `${durationMins / 60}h`;
  return `${durationMins}m`;
}

function buildCodexWindows(
  primary: z.infer<typeof windowSchema> | null | undefined,
  secondary: z.infer<typeof windowSchema> | null | undefined,
): NonNullable<AccountQuotaResult["windows"]> {
  const result: NonNullable<AccountQuotaResult["windows"]> = [];
  for (const [entry, fallback] of [
    [primary, "5h"],
    [secondary, "7d"],
  ] as const) {
    if (!entry) continue;
    const remainingPct = Math.max(0, Math.min(100, Number((100 - entry.usedPercent).toFixed(2))));
    const resetsAt =
      entry.resetsAt != null && entry.resetsAt > 0
        ? new Date(entry.resetsAt * 1000).toISOString()
        : undefined;
    result.push({
      label: codexWindowLabel(entry.windowDurationMins, fallback),
      remainingPct,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return result;
}

export function summarizeCodexAccountQuota(result: unknown): AccountQuotaResult {
  const parsed = z
    .object({
      rateLimits: z.unknown().optional(),
      rateLimitsByLimitId: z.record(z.string(), z.unknown()).nullish(),
    })
    .safeParse(result);
  if (!parsed.success) return unknownQuota;
  const bucket = bucketSchema.safeParse(
    parsed.data.rateLimitsByLimitId?.codex ?? parsed.data.rateLimits,
  );
  if (!bucket.success || (bucket.data.limitId && bucket.data.limitId !== "codex"))
    return unknownQuota;
  const { primary, secondary, credits, rateLimitReachedType } = bucket.data;
  const windows = [primary, secondary].filter((w) => w != null);
  const displayWindows = buildCodexWindows(primary, secondary);
  const remainingPct = windows.length ? 100 - Math.max(...windows.map((w) => w.usedPercent)) : null;
  const resetsAt = windowReset(windows.filter((w) => 100 - w.usedPercent === remainingPct));
  const extra = displayWindows.length ? { windows: displayWindows } : {};
  if (rateLimitReachedType || (remainingPct === 0 && !credits?.hasCredits && !credits?.unlimited)) {
    return {
      status: "exhausted",
      remainingPct: 0,
      resetsAt: remainingPct === 0 ? resetsAt : null,
      ...extra,
    };
  }
  if (credits?.unlimited || credits?.hasCredits || remainingPct !== null) {
    return { status: "available", remainingPct, resetsAt, ...extra };
  }
  return unknownQuota;
}

export function summarizeCodexQuota(result: unknown): CodexQuota {
  const full = summarizeCodexAccountQuota(result);
  return {
    status: full.status === "unsupported" ? "unknown" : full.status,
    remainingPct: full.remainingPct,
    resetsAt: full.resetsAt,
  };
}

async function queryCodexWhamHttp(
  home: string,
  route: AccountQuotaRoute,
): Promise<AccountQuotaResult | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(home, "auth.json"), "utf8")) as {
      tokens?: { access_token?: unknown; account_id?: unknown };
    };
    const token = typeof raw.tokens?.access_token === "string" ? raw.tokens.access_token.trim() : "";
    if (!token) return null;
    const accountId =
      typeof raw.tokens?.account_id === "string" ? raw.tokens.account_id.trim() : "";
    const headers: Record<string, string> = {
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
    };
    const res = await getQuotaJson(
      vendorEndpoints.openai.wham + "usage",
      token,
      route,
      headers,
    );
    if (res.status === 401 || res.status === 403) return unavailable;
    if (res.status < 200 || res.status >= 300 || !res.body || typeof res.body !== "object") {
      return null;
    }
    const body = res.body as {
      rate_limit?: {
        primary_window?: { used_percent?: unknown; reset_at?: unknown; limit_window_seconds?: unknown };
        secondary_window?: { used_percent?: unknown; reset_at?: unknown; limit_window_seconds?: unknown };
      };
      credits?: { has_credits?: unknown; unlimited?: unknown };
    };
    const mapWin = (
      w: { used_percent?: unknown; reset_at?: unknown; limit_window_seconds?: unknown } | undefined,
    ) => {
      if (!w || typeof w.used_percent !== "number" || !Number.isFinite(w.used_percent)) return null;
      const secs =
        typeof w.limit_window_seconds === "number" && Number.isFinite(w.limit_window_seconds) && w.limit_window_seconds > 0
          ? w.limit_window_seconds
          : null;
      return {
        usedPercent: w.used_percent,
        resetsAt: typeof w.reset_at === "number" && Number.isFinite(w.reset_at) ? Math.trunc(w.reset_at) : null,
        windowDurationMins: secs ? Math.round(secs / 60) : null,
      };
    };
    const primary = mapWin(body.rate_limit?.primary_window);
    const secondary = mapWin(body.rate_limit?.secondary_window);
    return summarizeCodexAccountQuota({
      rateLimits: {
        limitId: "codex",
        primary,
        secondary,
        credits:
          body.credits && typeof body.credits === "object"
            ? {
                hasCredits: Boolean(body.credits.has_credits),
                unlimited: Boolean(body.credits.unlimited),
              }
            : null,
      },
    });
  } catch {
    return null;
  }
}

const inFlight = new Map<string, Promise<AccountQuotaResult>>();

export async function readCodexAccountQuota(
  provider: string,
  providers: Providers,
  route: AccountQuotaRoute = {},
): Promise<AccountQuotaResult> {
  const launch = await accountLaunch(provider, providers);
  if (!launch) return unavailable;
  // A configuration edit or account switch takes effect on the next request.
  const key = JSON.stringify([
    provider,
    launch.command,
    launch.env.CODEX_HOME,
    launch.env.PASEO_CODEX_SOURCE_SERVER,
    launch.env.PASEO_CODEX_SOURCE_PROVIDER,
    route.proxyUrl ?? null,
    route.proxySource?.serverId ?? null,
    route.proxySource?.fixedProxyUrl ?? null,
  ]);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const task = (async (): Promise<AccountQuotaResult> => {
    const isSourceBound = Boolean(launch.env.PASEO_CODEX_SOURCE_SERVER);
    const localCodexHome = !isSourceBound ? launch.env.CODEX_HOME : undefined;

    if (localCodexHome) {
      const tokens = await readCodexAuthTokens(localCodexHome);
      let appServerResult: AccountQuotaResult;
      let subResult: Awaited<ReturnType<typeof fetchCodexLiveSubscription>>;

      if (tokens?.accessTokenExpired) {
        // Refresh the expired OAuth token via codex app-server first so the live
        // subscription query uses the updated access token from auth.json.
        appServerResult = await queryAppServer(launch, { refreshToken: true }).catch(
          () => unknownQuota,
        );
        subResult = await fetchCodexLiveSubscription(localCodexHome, route).catch(() => ({
          subscription: null,
        }));
      } else {
        [appServerResult, subResult] = await Promise.all([
          queryAppServer(launch, { refreshToken: false }).catch(() => unknownQuota),
          fetchCodexLiveSubscription(localCodexHome, route).catch(() => ({
            subscription: null,
          })),
        ]);
        if (subResult.authExpired) {
          const refreshed = await queryAppServer(launch, { refreshToken: true }).catch(
            () => unknownQuota,
          );
          if (refreshed.status !== "unknown") appServerResult = refreshed;
          subResult = await fetchCodexLiveSubscription(localCodexHome, route).catch(() => ({
            subscription: null,
          }));
        }
      }

      if (appServerResult.status === "unknown") {
        const httpFallback = await queryCodexWhamHttp(localCodexHome, route);
        if (httpFallback && httpFallback.status !== "unknown") {
          appServerResult = httpFallback;
        }
      }

      const planExpiresAt = subResult.subscription?.planExpiresAt ?? undefined;
      return planExpiresAt ? { ...appServerResult, planExpiresAt } : appServerResult;
    }

    return queryAppServer(launch, {
      refreshToken: false,
      includeSourceSubscription: isSourceBound,
    }).catch(() => unknownQuota);
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, task);
  return task;
}

export async function readCodexQuota(provider: string, providers: Providers): Promise<CodexQuota> {
  const full = await readCodexAccountQuota(provider, providers);
  return {
    status: full.status === "unsupported" ? "unknown" : full.status,
    remainingPct: full.remainingPct,
    resetsAt: full.resetsAt,
  };
}

const replySchema = z.object({
  id: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  error: z.object({ message: z.string() }).optional(),
  result: z.unknown().optional(),
});
const accountResultSchema = z.object({ account: z.object({ type: z.string() }).nullable() });

async function queryAppServer(
  { command, env }: Launch,
  options: { refreshToken?: boolean; includeSourceSubscription?: boolean } = {},
): Promise<AccountQuotaResult> {
  const refreshToken = Boolean(options.refreshToken);
  const includeSourceSubscription = Boolean(options.includeSourceSubscription);
  const child = spawnProcess(command[0]!, [...command.slice(1), "app-server"], {
    env,
    stdio: "pipe",
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stderr.resume();
  const stop = () => lines.close();
  const timeout = setTimeout(stop, 18_000);
  let subGraceTimer: ReturnType<typeof setTimeout> | null = null;
  let rateLimitsResult: AccountQuotaResult | null = null;
  let sourcePlanExpiresAt: string | undefined;
  let sourceSubDone = !includeSourceSubscription;
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
  child.once("error", stop);
  child.stdin.on("error", stop);
  try {
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "paseo_quota", version: "1.0" } },
    });
    for await (const line of lines) {
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        continue;
      }
      const result = replySchema.safeParse(json);
      if (!result.success) continue;
      const reply = result.data;
      if (reply.id === 4) {
        sourceSubDone = true;
        if (!reply.error && reply.result && typeof reply.result === "object") {
          const rawExpiry = (reply.result as Record<string, unknown>).planExpiresAt;
          if (typeof rawExpiry === "string") {
            sourcePlanExpiresAt = tryNormalizePlanExpiresAt(rawExpiry) ?? undefined;
          }
        }
        if (rateLimitsResult) {
          return sourcePlanExpiresAt
            ? { ...rateLimitsResult, planExpiresAt: sourcePlanExpiresAt }
            : rateLimitsResult;
        }
        continue;
      }
      if (reply.error) {
        return /(?:\b401\b|not authenticated|not logged in|authentication required)/i.test(
          reply.error.message,
        )
          ? unavailable
          : unknownQuota;
      }
      if (reply.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "account/read", params: { refreshToken } });
      } else if (reply.id === 2) {
        const auth = accountResultSchema.safeParse(reply.result);
        if (!auth.success) return unknownQuota;
        if (auth.data.account?.type !== "chatgpt") return unavailable;
        send({ id: 3, method: "account/rateLimits/read" });
        if (includeSourceSubscription) {
          send({ id: 4, method: "paseo/subscription/read" });
        }
      } else {
        rateLimitsResult = summarizeCodexAccountQuota(reply.result);
        if (sourceSubDone) {
          return sourcePlanExpiresAt
            ? { ...rateLimitsResult, planExpiresAt: sourcePlanExpiresAt }
            : rateLimitsResult;
        }
        subGraceTimer = setTimeout(stop, 5_000);
      }
    }
    if (rateLimitsResult) {
      return sourcePlanExpiresAt
        ? { ...rateLimitsResult, planExpiresAt: sourcePlanExpiresAt }
        : rateLimitsResult;
    }
    return unknownQuota;
  } finally {
    clearTimeout(timeout);
    if (subGraceTimer) clearTimeout(subGraceTimer);
    lines.close();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      void terminateProcess(child, "SIGTERM").catch(() => {});
    }
  }
}
