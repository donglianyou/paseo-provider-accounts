import vendorEndpoints from "../shared/vendor-endpoints.json";
import { ensureSyncedAntigravityAuth } from "./antigravity-storage.mjs";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { devNull, homedir, tmpdir, userInfo } from "node:os";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { AccountQuotaResult, ManagedAccount } from "../shared/contracts";
import {
  asStringRecord,
  expandUserPath,
  resolveExecutableForProvider,
  type RawProviderConfig,
} from "./accounts";
import { getQuotaJson } from "./quota-http";

const claudePage = vendorEndpoints.anthropic.usage;
const consolePage = vendorEndpoints.anthropic.console;
const googlePage = vendorEndpoints.google.usage;
const studioPage = vendorEndpoints.google.studio;
const claudeEndpoint = vendorEndpoints.anthropic.api + "/api/oauth/usage";
interface Window {
  label: string;
  remainingPct: number;
  resetsAt?: string;
}

function empty(status: AccountQuotaResult["status"], usageUrl?: string): AccountQuotaResult {
  return { status, remainingPct: null, resetsAt: null, ...(usageUrl ? { usageUrl } : {}) };
}

function reset(value: unknown): { resetsAt?: string } {
  if (typeof value !== "string") return {};
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms <= 0) return {};
  return { resetsAt: new Date(ms).toISOString() };
}

function limitingWindow(windows: Window[]): Window {
  const lowest = Math.min(...windows.map((w) => w.remainingPct));
  const limiting = windows.filter((w) => w.remainingPct === lowest);
  const allReset = limiting.every((w) => w.resetsAt);
  return {
    label: limiting[0]!.label,
    remainingPct: lowest,
    ...(allReset
      ? {
          resetsAt: limiting
            .map((w) => w.resetsAt!)
            .sort()
            .at(-1),
        }
      : {}),
  };
}

const agyGroup = z.object({
  name: z.string(),
  buckets: z.array(
    z.object({
      window: z.string().optional(),
      name: z.string(),
      disabled: z.boolean().optional(),
      remaining_fraction: z.number().min(0).max(1).nullish(),
      reset_time: z.string().nullish(),
    }),
  ),
});
const agyResponse = z.object({
  status: z.string(),
  error: z.string().optional(),
  response: z.string().optional(),
  command: z
    .object({ name: z.literal("usage"), data: z.object({ groups: z.array(agyGroup) }) })
    .optional(),
});

function parseAntigravity(raw: unknown): AccountQuotaResult {
  const parsed = agyResponse.safeParse(raw);
  if (!parsed.success) return empty("unknown", googlePage);
  if (parsed.data.status !== "SUCCESS") {
    const msg = parsed.data.error || parsed.data.response || "";
    if (/GEMINI_API_KEY|api[ _-]?key/i.test(msg)) return empty("unsupported", studioPage);
    if (/not (?:logged|signed) in|unauthenticated|authentication required|sign in|login required|401|403/i.test(msg))
      return empty("unavailable", googlePage);
    return empty("unknown", googlePage);
  }
  if (!parsed.data.command) return empty("unknown", googlePage);
  const groups = parsed.data.command.data.groups
    .map((g) =>
      g.buckets.flatMap((b) => {
        if (b.disabled || b.remaining_fraction == null) return [];
        return [
          {
            label: [g.name, b.window || b.name].filter(Boolean).join(" · "),
            remainingPct: Math.round(b.remaining_fraction * 10000) / 100,
            ...reset(b.reset_time),
          },
        ];
      }),
    )
    .filter((g) => g.length);
  if (!groups.length) return empty("unknown", googlePage);
  const limits = groups.map(limitingWindow);
  const exhausted = limits.every((w) => w.remainingPct === 0);
  // Model families draw from independent pools. One exhausted family cannot exhaust the account.
  const total = limits.length === 1 ? limits[0] : undefined;
  let resetsAt = total?.resetsAt ?? null;
  if (exhausted && limits.every((w) => w.resetsAt))
    resetsAt = limits.map((w) => w.resetsAt!).sort()[0]!;
  return {
    status: exhausted ? "exhausted" : "available",
    windows: groups.flat(),
    remainingPct: total?.remainingPct ?? (exhausted ? 0 : null),
    resetsAt,
  };
}

const percent = z.number().finite().min(0).max(100);
const claudeWindow = z.object({ utilization: percent, resets_at: z.string().nullish() });
const scopedWindow = z.object({
  kind: z.literal("weekly_scoped"),
  percent,
  resets_at: z.string().nullish(),
  scope: z.object({
    model: z.object({ display_name: z.string().nullish(), id: z.string().nullish() }).nullish(),
    surface: z.object({ display_name: z.string().nullish(), id: z.string().nullish() }).nullish(),
  }),
});

function scopedClaudeLimits(limits: unknown, scoped: Map<string, Window>): void {
  if (!Array.isArray(limits)) return;
  for (const value of limits) {
    const entry = scopedWindow.safeParse(value);
    if (!entry.success) continue;
    const scope = entry.data.scope.model ?? entry.data.scope.surface;
    const name = scope?.display_name || scope?.id;
    if (!name) continue;
    scoped.set((scope?.id || name).replaceAll("_", " ").toLowerCase(), {
      label: "7d · " + name,
      remainingPct: 100 - entry.data.percent,
      ...reset(entry.data.resets_at),
    });
  }
}
const extraUsageSchema = z.object({
  is_enabled: z.boolean().optional(),
  monthly_limit: z.coerce.number().finite().nullish(),
  used_credits: z.coerce.number().finite().nullish(),
  currency: z.string().nullish(),
});

function parseClaude(raw: unknown): AccountQuotaResult {
  const record = z.record(z.string(), z.unknown()).safeParse(raw);
  if (!record.success) return empty("unknown", claudePage);
  const common: Window[] = [];
  const scoped = new Map<string, Window>();
  const globalLabels: Record<string, string> = { five_hour: "5h", seven_day: "7d" };
  for (const [key, value] of Object.entries(record.data)) {
    const globalLabel = Object.hasOwn(globalLabels, key) ? globalLabels[key] : null;
    if (!globalLabel && !key.startsWith("seven_day_")) continue;
    const entry = claudeWindow.safeParse(value);
    if (!entry.success) continue;
    const name = key.slice("seven_day_".length).replaceAll("_", " ");
    const w = {
      label: globalLabel || "7d · " + name,
      remainingPct: 100 - entry.data.utilization,
      ...reset(entry.data.resets_at),
    };
    if (globalLabel) common.push(w);
    else scoped.set(name.toLowerCase(), w);
  }
  scopedClaudeLimits(record.data.limits, scoped);
  const windows = [...common, ...scoped.values()];
  const extraParsed = extraUsageSchema.safeParse(record.data.extra_usage);
  const extra = extraParsed.success ? extraParsed.data : null;
  let balances: AccountQuotaResult["balances"];
  if (
    extra &&
    extra.is_enabled !== false &&
    extra.monthly_limit != null &&
    extra.monthly_limit > 0 &&
    extra.used_credits != null &&
    extra.used_credits >= 0
  ) {
    const remainingPct = Math.max(
      0,
      Math.min(100, Number((((extra.monthly_limit - extra.used_credits) * 100) / extra.monthly_limit).toFixed(2))),
    );
    if (!windows.length) {
      windows.push({ label: "Monthly spend", remainingPct });
    }
    if (extra.currency?.toUpperCase() === "USD") {
      balances = [
        {
          currency: "USD",
          amount: Number(Math.max(0, (extra.monthly_limit - extra.used_credits) / 100).toFixed(2)),
        },
      ];
    }
  }
  if (!windows.length) return empty("unknown", claudePage);
  // Model-specific limits are displayed separately from subscription-wide limits.
  const total = common.length ? limitingWindow(common) : null;
  let status: AccountQuotaResult["status"] = "available";
  if (total?.remainingPct === 0) status = "exhausted";
  else if (!total && windows.every((w) => w.remainingPct === 0)) status = "unknown";
  return {
    status,
    remainingPct: total?.remainingPct ?? null,
    resetsAt: total?.resetsAt ?? null,
    windows,
    ...(balances ? { balances } : {}),
    usageUrl: claudePage,
  };
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}
const credentials = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string().min(1),
    expiresAt: z.number().finite().optional(),
  }),
});

async function claudeToken(
  dir: string,
  explicitDir: boolean,
  secureStorageDir?: string,
): Promise<{ token: string; expired: boolean } | undefined> {
  const normalizedDir = path.resolve(dir);
  if (process.platform === "darwin") {
    // Claude Code keys an explicit CLAUDE_CONFIG_DIR by the first eight hex digits of its digest.
    // CLAUDE_SECURESTORAGE_CONFIG_DIR overrides the key directory (empty string forces the plain name).
    const keychainDir =
      secureStorageDir !== undefined
        ? secureStorageDir.trim()
          ? path.resolve(expandUserPath(secureStorageDir))
          : null
        : explicitDir
          ? normalizedDir
          : null;
    const suffix = keychainDir
      ? "-" + createHash("sha256").update(keychainDir.normalize("NFC")).digest("hex").slice(0, 8)
      : "";
    const service = "Claude Code-credentials" + suffix;
    const lookups = [
      ["find-generic-password", "-s", service, "-a", userInfo().username, "-w"],
      ["find-generic-password", "-s", service, "-w"],
    ];
    for (const args of lookups) {
      try {
        const { stdout } = await execCommand("/usr/bin/security", args, {
          timeout: 2500,
          maxBuffer: 64 * 1024,
        });
        const parsed = credentials.safeParse(JSON.parse(stdout));
        if (parsed.success) {
          const { accessToken, expiresAt } = parsed.data.claudeAiOauth;
          return {
            token: accessToken,
            expired: typeof expiresAt === "number" && expiresAt > 0 && expiresAt <= Date.now(),
          };
        }
      } catch {
        /* Some CLI installations store the login on disk or under another account label. */
      }
    }
  }
  const parsed = credentials.safeParse(await readJson(path.join(normalizedDir, ".credentials.json")));
  if (!parsed.success) return undefined;
  const { accessToken, expiresAt } = parsed.data.claudeAiOauth;
  return {
    token: accessToken,
    expired: typeof expiresAt === "number" && expiresAt > 0 && expiresAt <= Date.now(),
  };
}

function parseJsonFromStdout(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Tolerate leading/trailing non-JSON banner lines emitted by wrappers or CLI warnings.
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error("No JSON payload found in stdout");
  }
}

async function readAntigravity(
  account: ManagedAccount,
  config: RawProviderConfig,
): Promise<AccountQuotaResult> {
  const env = asStringRecord(config.env);
  if (account.antigravityMode === "api-key") return empty("unsupported", studioPage);
  if (account.antigravityMode === "relay" || account.baseUrl) return empty("unsupported");
  if (!account.isBuiltin && !env.ANTIGRAVITY_HOME && !account.isolatedDir)
    return empty("unsupported", googlePage);
  const launch = config.command?.length
    ? config.command
    : [resolveExecutableForProvider(account.id, config)];
  const acp = launch.indexOf("acp");
  const usesLauncher = launch.some((part) => part.includes("ssh-proxy-launcher"));
  const isDirectAgy = /(?:^|[/\\])agy(?:\.exe|\.cmd)?$/i.test(launch[0] ?? "");
  if (launch.length > 1 && acp < 0 && !usesLauncher && !isDirectAgy)
    return empty("unsupported", googlePage);
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  delete childEnv.GEMINI_API_KEY;
  delete childEnv.GOOGLE_API_KEY;
  const isolatedHomeRaw = env.ANTIGRAVITY_HOME?.trim() || (!account.isBuiltin ? account.isolatedDir?.trim() : "");
  if (isolatedHomeRaw || env.PASEO_ANTIGRAVITY_USE_TOKEN_FILE === "1") {
    childEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true";
  }
  if (!usesLauncher && isolatedHomeRaw) {
    const isolatedHome = expandUserPath(isolatedHomeRaw);
    childEnv.HOME = isolatedHome;
    if (process.platform === "win32") {
      childEnv.USERPROFILE = isolatedHome;
      delete childEnv.HOMEDRIVE;
      delete childEnv.HOMEPATH;
    }
    if (!childEnv.SSH_CONNECTION && !childEnv.SSH_CLIENT && !childEnv.SSH_TTY) {
      childEnv.SSH_CONNECTION = "127.0.0.1 1 127.0.0.1 22";
    }
  }
  try {
    await ensureSyncedAntigravityAuth(env);
    const args = [
      ...launch.slice(1, acp < 0 ? undefined : acp),
      "-p",
      "/usage",
      "--output-format",
      "json",
      "--settings",
      '{"disableSlashCommands":false}',
      "--log-file",
      devNull,
    ];
    const { stdout } = await execCommand(launch[0]!, args, {
      cwd: tmpdir(),
      env: childEnv,
      timeout: 24000,
      maxBuffer: 256 * 1024,
    });
    return parseAntigravity(parseJsonFromStdout(stdout));
  } catch {
    return empty("unknown", googlePage);
  }
}

async function resolveSubscriptionToken(
  account: ManagedAccount,
  env: Record<string, string>,
): Promise<string | AccountQuotaResult> {
  const explicitDir = env.CLAUDE_CONFIG_DIR?.trim();
  if (!explicitDir && !account.isBuiltin && !env.CLAUDE_CODE_OAUTH_TOKEN)
    return empty("unsupported", claudePage);
  const dir = explicitDir ? expandUserPath(explicitDir) : path.join(homedir(), ".claude");
  const settingsFile =
    explicitDir || account.isBuiltin ? await readJson(path.join(dir, "settings.json")) : null;
  const parsedSettings = z.object({ env: z.unknown().optional() }).safeParse(settingsFile);
  const settings = asStringRecord(parsedSettings.success ? parsedSettings.data.env : undefined);
  if (settings.ANTHROPIC_BASE_URL) return empty("unsupported");
  const explicitToken = env.CLAUDE_CODE_OAUTH_TOKEN || settings.CLAUDE_CODE_OAUTH_TOKEN;
  if (
    !explicitToken &&
    (env.ANTHROPIC_API_KEY ||
      env.ANTHROPIC_AUTH_TOKEN ||
      settings.ANTHROPIC_API_KEY ||
      settings.ANTHROPIC_AUTH_TOKEN)
  )
    return empty("unsupported", consolePage);

  if (explicitToken) return explicitToken;
  const resolved = await claudeToken(dir, Boolean(explicitDir), env.CLAUDE_SECURESTORAGE_CONFIG_DIR);
  if (!resolved || resolved.expired) return empty("unavailable", claudePage);
  return resolved.token;
}

async function readClaude(
  account: ManagedAccount,
  config: RawProviderConfig,
): Promise<AccountQuotaResult> {
  const env = asStringRecord(config.env);
  if (account.baseUrl || env.ANTHROPIC_BASE_URL) return empty("unsupported");
  if (account.authState === "api_key") return empty("unsupported", consolePage);
  try {
    const token = await resolveSubscriptionToken(account, env);
    if (typeof token !== "string") return token;
    const { status, body } = await getQuotaJson(claudeEndpoint, token, account, {
      "anthropic-beta": "oauth-2025-04-20",
    });
    if (status === 401 || status === 403) return empty("unavailable", claudePage);
    return status === 200 ? parseClaude(body) : empty("unknown", claudePage);
  } catch {
    return empty("unknown", claudePage);
  }
}

export async function readVendorQuota(
  account: ManagedAccount,
  config: RawProviderConfig,
): Promise<AccountQuotaResult> {
  if (account.kind === "antigravity") return readAntigravity(account, config);
  if (account.kind === "claude-official") return readClaude(account, config);
  return empty("unsupported");
}
