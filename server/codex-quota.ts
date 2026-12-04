import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { z } from "zod";
import { PROVIDER_ID_REGEX, readCodexSourceBinding, type CodexQuota } from "../shared/contracts";
import {
  asStringRecord,
  expandUserPath,
  inspectCodexAuth,
  resolveCodexExecutable,
  type RawProviderConfig,
} from "./accounts";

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
  if (!resets.length || !resets.every((reset) => reset != null)) return null;
  return new Date(Math.max(...resets) * 1000).toISOString();
}

export function summarizeCodexQuota(result: unknown): CodexQuota {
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
  const remainingPct = windows.length ? 100 - Math.max(...windows.map((w) => w.usedPercent)) : null;
  const resetsAt = windowReset(windows.filter((w) => 100 - w.usedPercent === remainingPct));
  if (rateLimitReachedType || (remainingPct === 0 && !credits?.hasCredits && !credits?.unlimited)) {
    return { status: "exhausted", remainingPct: 0, resetsAt: remainingPct === 0 ? resetsAt : null };
  }
  if (credits?.unlimited || credits?.hasCredits || remainingPct !== null) {
    return { status: "available", remainingPct, resetsAt };
  }
  return unknownQuota;
}

const inFlight = new Map<string, Promise<CodexQuota>>();

export async function readCodexQuota(provider: string, providers: Providers): Promise<CodexQuota> {
  const launch = await accountLaunch(provider, providers);
  if (!launch) return unavailable;
  // A configuration edit or account switch takes effect on the next request.
  const key = JSON.stringify([
    provider,
    launch.command,
    launch.env.CODEX_HOME,
    launch.env.PASEO_CODEX_SOURCE_SERVER,
    launch.env.PASEO_CODEX_SOURCE_PROVIDER,
  ]);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const task = queryAppServer(launch)
    .catch(() => unknownQuota)
    .finally(() => inFlight.delete(key));
  inFlight.set(key, task);
  return task;
}

const replySchema = z.object({
  id: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  error: z.object({ message: z.string() }).optional(),
  result: z.unknown().optional(),
});
const accountResultSchema = z.object({ account: z.object({ type: z.string() }).nullable() });

async function queryAppServer({ command, env }: Launch): Promise<CodexQuota> {
  const child = spawnProcess(command[0]!, [...command.slice(1), "app-server"], {
    env,
    stdio: "pipe",
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stderr.resume();
  const stop = () => lines.close();
  const timeout = setTimeout(stop, 9_000);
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
      if (reply.error) {
        return /(?:\b401\b|not authenticated|not logged in|authentication required)/i.test(
          reply.error.message,
        )
          ? unavailable
          : unknownQuota;
      }
      if (reply.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "account/read", params: { refreshToken: false } });
      } else if (reply.id === 2) {
        const auth = accountResultSchema.safeParse(reply.result);
        if (!auth.success) return unknownQuota;
        if (auth.data.account?.type !== "chatgpt") return unavailable;
        send({ id: 3, method: "account/rateLimits/read" });
      } else {
        return summarizeCodexQuota(reply.result);
      }
    }
    return unknownQuota;
  } finally {
    clearTimeout(timeout);
    lines.close();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      void terminateProcess(child, "SIGTERM").catch(() => {});
    }
  }
}
