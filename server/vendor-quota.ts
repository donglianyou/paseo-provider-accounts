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

const claudePage = "https://claude.ai/settings/usage";
const consolePage = "https://platform.claude.com/usage";
const googlePage = "https://antigravity.google/docs/cli/commands/usage";
const studioPage = "https://aistudio.google.com/rate-limit";
const claudeEndpoint = "https://api.anthropic.com/api/oauth/usage";
interface Window {
  label: string;
  remainingPct: number;
  resetsAt?: string;
}

function empty(status: AccountQuotaResult["status"], usageUrl?: string): AccountQuotaResult {
  return { status, remainingPct: null, resetsAt: null, ...(usageUrl ? { usageUrl } : {}) };
}

function reset(value: unknown): { resetsAt?: string } {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return {};
  return { resetsAt: new Date(value).toISOString() };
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
  status: z.literal("SUCCESS"),
  command: z.object({ name: z.literal("usage"), data: z.object({ groups: z.array(agyGroup) }) }),
});

function parseAntigravity(raw: unknown): AccountQuotaResult {
  const parsed = agyResponse.safeParse(raw);
  if (!parsed.success) return empty("unknown", googlePage);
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
const credentials = z.object({ claudeAiOauth: z.object({ accessToken: z.string().min(1) }) });

async function claudeToken(dir: string, explicitDir: boolean): Promise<string | undefined> {
  if (process.platform === "darwin") {
    // Claude Code keys an explicit CLAUDE_CONFIG_DIR by the first eight hex digits of its digest.
    const suffix = explicitDir
      ? "-" + createHash("sha256").update(dir.normalize("NFC")).digest("hex").slice(0, 8)
      : "";
    try {
      const { stdout } = await execCommand(
        "/usr/bin/security",
        [
          "find-generic-password",
          "-s",
          "Claude Code-credentials" + suffix,
          "-a",
          userInfo().username,
          "-w",
        ],
        { timeout: 2500, maxBuffer: 64 * 1024 },
      );
      const parsed = credentials.safeParse(JSON.parse(stdout));
      if (parsed.success) return parsed.data.claudeAiOauth.accessToken;
    } catch {
      /* Some CLI installations store the login on disk. */
    }
  }
  const parsed = credentials.safeParse(await readJson(path.join(dir, ".credentials.json")));
  return parsed.success ? parsed.data.claudeAiOauth.accessToken : undefined;
}

async function readAntigravity(
  account: ManagedAccount,
  config: RawProviderConfig,
): Promise<AccountQuotaResult> {
  const env = asStringRecord(config.env);
  if (account.antigravityMode === "api-key") return empty("unsupported", studioPage);
  if (account.antigravityMode === "relay" || account.baseUrl) return empty("unsupported");
  if (!account.isBuiltin && !env.ANTIGRAVITY_HOME) return empty("unsupported", googlePage);
  const launch = config.command?.length
    ? config.command
    : [resolveExecutableForProvider(account.id, config)];
  const acp = launch.indexOf("acp");
  if (launch.length > 1 && acp < 0) return empty("unsupported", googlePage);
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  delete childEnv.GEMINI_API_KEY;
  delete childEnv.GOOGLE_API_KEY;
  const usesLauncher = launch.some((part) => part.includes("ssh-proxy-launcher"));
  if (!usesLauncher && env.ANTIGRAVITY_HOME?.trim()) {
    const isolatedHome = expandUserPath(env.ANTIGRAVITY_HOME);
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
      timeout: 16000,
      maxBuffer: 256 * 1024,
    });
    return parseAntigravity(JSON.parse(stdout));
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

  const token = explicitToken || (await claudeToken(dir, Boolean(explicitDir)));
  return token || empty("unavailable", claudePage);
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
