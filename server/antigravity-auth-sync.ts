import { asStringRecord } from "./accounts";
import { readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AntigravityExportedAuth, SshSourceRoute } from "../shared/contracts";
import { listSshRoutes } from "./ssh-routes";

type PaseoApi = PluginHandlerContext["paseo"];

import {
  antigravitySnapshotPath,
  antigravitySshArgs,
  clearAntigravityKeyring,
  ensureSyncedAntigravityAuth,
  withAntigravityWriter,
  writeAntigravityJson,
} from "./antigravity-storage.mjs";
import {
  ANTIGRAVITY_AUTH_SOURCE_HOME_ENV,
  ANTIGRAVITY_AUTH_SOURCE_SERVER_ENV,
  ANTIGRAVITY_PROVIDER_ID_ENV,
  ACCOUNT_EMAIL_ENV,
  ACCOUNT_PLAN_ENV,
} from "../shared/contracts";

const MAX_TOKEN_JSON_BYTES = 32_768;

export interface AntigravityAuthSyncDeps {
  exec?: typeof execCommand;
  homedir?: () => string;
  paseoHome?: () => string;
  antigravityHome?: () => string | undefined;
  listRoutes?: typeof listSshRoutes;
  platform?: NodeJS.Platform;
}

function getPaseoHome(deps?: AntigravityAuthSyncDeps): string {
  if (deps?.paseoHome) return deps.paseoHome();
  return process.env.PASEO_HOME?.trim() || path.join(deps?.homedir?.() ?? os.homedir(), ".paseo");
}

export function getAntigravityTokenPath(homedir?: string): string {
  return path.join(homedir ?? os.homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

export function validateAntigravityTokenJson(rawJson: string): {
  tokenJson: string;
  email: string | null;
  authMethod: string | null;
} {
  const trimmed = rawJson.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Antigravity OAuth token payload is empty or malformed.");
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_TOKEN_JSON_BYTES) {
    throw new Error("Antigravity OAuth token payload exceeds the maximum size limit.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("Antigravity OAuth token payload contains invalid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Antigravity OAuth token payload must be a JSON object.");
  }
  const rec = parsed as Record<string, unknown>;
  const tokenObj =
    rec.token && typeof rec.token === "object" && !Array.isArray(rec.token)
      ? (rec.token as Record<string, unknown>)
      : null;
  const refreshToken = typeof tokenObj?.refresh_token === "string" ? tokenObj.refresh_token.trim() : "";
  const accessToken = typeof tokenObj?.access_token === "string" ? tokenObj.access_token.trim() : "";
  if (
    (!refreshToken && !accessToken) ||
    refreshToken.includes("\0") ||
    accessToken.includes("\0")
  ) {
    throw new Error("Antigravity OAuth token payload is missing a valid access_token or refresh_token.");
  }
  const email =
    typeof rec.id_token_email === "string" && rec.id_token_email.trim()
      ? rec.id_token_email.trim()
      : null;
  const authMethod =
    typeof rec.auth_method === "string" && rec.auth_method.trim()
      ? rec.auth_method.trim()
      : null;
  return {
    tokenJson: JSON.stringify(parsed),
    email,
    authMethod,
  };
}

async function readLocalServerId(deps?: AntigravityAuthSyncDeps): Promise<string | null> {
  try {
    const raw = await readFile(path.join(getPaseoHome(deps), "server-id"), "utf8");
    const trimmed = raw.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

function expandUserHomePath(rawPath: string, home: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(home, trimmed.slice(2));
  }
  return trimmed;
}

async function resolveLocalIsolatedAntigravityHome(
  paseo: PaseoApi | undefined,
  input: { id?: string; antigravityHome?: string },
  deps?: AntigravityAuthSyncDeps,
): Promise<string | undefined> {
  const home = deps?.homedir?.() ?? os.homedir();
  const explicit = input.antigravityHome?.trim();
  if (explicit) {
    return expandUserHomePath(explicit, home);
  }
  const providerId = input.id?.trim().toLowerCase();
  if (!providerId || providerId === "antigravity") {
    return undefined;
  }
  try {
    const configResult = await paseo?.config?.get?.();
    const providers = (configResult?.config?.providers ?? {}) as Record<
      string,
      { env?: Record<string, unknown> }
    >;
    const configuredHome = providers[providerId]?.env?.ANTIGRAVITY_HOME;
    if (typeof configuredHome === "string" && configuredHome.trim()) {
      return expandUserHomePath(configuredHome, home);
    }
  } catch {
    // Fall back to default isolated directory convention below.
  }
  return path.join(home, `.${providerId}`);
}

export async function readLocalAntigravityAuth(
  deps?: AntigravityAuthSyncDeps,
  isolatedHome?: string,
): Promise<AntigravityExportedAuth> {
  const home = deps?.homedir?.() ?? os.homedir();
  const resolvedIsolated = isolatedHome?.trim()
    ? expandUserHomePath(isolatedHome, home)
    : undefined;
  const candidates: string[] = resolvedIsolated
    ? [
        getAntigravityTokenPath(resolvedIsolated),
        path.join(resolvedIsolated, "antigravity-oauth-token"),
      ]
    : [getAntigravityTokenPath(home)];
  if (!resolvedIsolated) {
    const customHome = (
      deps?.antigravityHome ? deps.antigravityHome() : process.env.ANTIGRAVITY_HOME
    )?.trim();
    if (customHome) {
      const customToken = path.join(customHome, "antigravity-oauth-token");
      if (!candidates.includes(customToken)) candidates.push(customToken);
    }
  }

  for (const candidate of candidates) {
    try {
      const raw = await readFile(candidate, "utf8");
      const validated = validateAntigravityTokenJson(raw);
      return {
        tokenJson: validated.tokenJson,
        email: validated.email,
        authMethod: validated.authMethod,
      };
    } catch {
      // Try next candidate.
    }
  }

  if (!resolvedIsolated && (deps?.platform ?? process.platform) === "darwin") {
    try {
      const { stdout } = await (deps?.exec ?? execCommand)("/usr/bin/security", [
        "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w",
      ], { timeout: 2000, maxBuffer: 65_536 });
      const raw = stdout.trim();
      const prefix = "go-keyring-base64:";
      return validateAntigravityTokenJson(raw.startsWith(prefix)
        ? Buffer.from(raw.slice(prefix.length), "base64").toString("utf8")
        : raw);
    } catch {
      // No readable macOS Keychain login.
    }
  }
  throw new Error("No portable Antigravity OAuth sign-in was found on the source host.");
}

export async function writeLocalAntigravityAuth(
  rawTokenJson: string,
  deps?: AntigravityAuthSyncDeps,
  isolatedHome?: string,
  providerId?: string,
): Promise<{ ok: true; email: string | null }> {
  const validated = validateAntigravityTokenJson(rawTokenJson);
  const home = deps?.homedir?.() ?? os.homedir();
  const targetHome = isolatedHome?.trim() ? expandUserHomePath(isolatedHome, home) : home;
  const token = withAntigravityWriter(JSON.parse(validated.tokenJson));
  const snapshot = providerId ? antigravitySnapshotPath(providerId, getPaseoHome(deps)) : undefined;
  if (snapshot && !validated.email) throw new Error("Antigravity OAuth token has no account email.");
  if ((providerId === "antigravity" || !isolatedHome) && (deps?.platform || !deps?.homedir)) clearAntigravityKeyring(deps?.platform);
  writeAntigravityJson(getAntigravityTokenPath(targetHome), token);
  if (snapshot) writeAntigravityJson(snapshot, token);
  return { ok: true, email: validated.email };
}

export const ANTIGRAVITY_SYNC_ENV_KEYS = [
  ANTIGRAVITY_PROVIDER_ID_ENV, ANTIGRAVITY_AUTH_SOURCE_SERVER_ENV, ANTIGRAVITY_AUTH_SOURCE_HOME_ENV,
] as const;

export async function clearAntigravitySnapshot(id: string): Promise<void> {
  await rm(antigravitySnapshotPath(id), { force: true });
}

export async function detachSyncedAntigravity(paseo: PaseoApi, id: string): Promise<void> {
  await clearAntigravitySnapshot(id);
  const { config } = await paseo.config.get();
  const provider = config.providers?.[id];
  if (!provider?.env) return;
  const env = asStringRecord(provider.env);
  const keys = [...ANTIGRAVITY_SYNC_ENV_KEYS, ACCOUNT_EMAIL_ENV, ACCOUNT_PLAN_ENV];
  if (!keys.some((key) => key in env)) return;
  for (const key of keys) delete env[key];
  await paseo.config.patch({ removeProviders: [id] });
  await paseo.config.patch({ providers: { [id]: { ...provider, env } } });
}

export async function readRemoteAntigravityAuthViaSsh(
  route: SshSourceRoute,
  deps?: AntigravityAuthSyncDeps,
  isolatedHome?: string,
): Promise<AntigravityExportedAuth> {
  const exec = deps?.exec ?? execCommand;
  const platform = deps?.platform ?? process.platform;
  const sshBin = platform === "win32" ? "ssh" : "/usr/bin/ssh";
  const sshArgs = antigravitySshArgs(route, isolatedHome);
  const { stdout } = await exec(sshBin, sshArgs, { timeout: 15_000, maxBuffer: 65_536 });
  const validated = validateAntigravityTokenJson(stdout);
  return {
    tokenJson: validated.tokenJson,
    email: validated.email,
    authMethod: validated.authMethod,
    sourceHome: isolatedHome,
  };
}

export async function exportAntigravityAuth(
  paseo: PaseoApi,
  input: { id?: string; sourceServerId?: string; antigravityHome?: string } = {},
  deps?: AntigravityAuthSyncDeps,
): Promise<AntigravityExportedAuth> {
  const localServerId = await readLocalServerId(deps);
  const requestedSource = input.sourceServerId?.trim();
  if (!requestedSource || (localServerId && requestedSource === localServerId)) {
    const isolatedHome = await resolveLocalIsolatedAntigravityHome(paseo, input, deps);
    const id = input.id ?? "antigravity";
    const config = await paseo.config?.get?.();
    await ensureSyncedAntigravityAuth(asStringRecord(config?.config.providers?.[id]?.env), {
      home: deps?.homedir?.(),
      paseoHome: getPaseoHome(deps),
    });
    return { ...await readLocalAntigravityAuth(deps, isolatedHome), sourceHome: isolatedHome };
  }
  const listRoutesFn = deps?.listRoutes ?? listSshRoutes;
  const { routes } = await listRoutesFn();
  const route = routes.find((r) => r.serverId === requestedSource);
  if (!route) {
    throw new Error(
      `No SSH route configured for source host "${requestedSource}" to export Antigravity sign-in.`,
    );
  }
  const remoteIsolatedHome =
    input.antigravityHome?.trim() ||
    (input.id?.trim() && input.id.trim().toLowerCase() !== "antigravity"
      ? `~/.${input.id.trim().toLowerCase()}`
      : undefined);
  return readRemoteAntigravityAuthViaSsh(route, deps, remoteIsolatedHome);
}

export async function importAntigravityAuth(
  paseo: PaseoApi,
  input: { id?: string; antigravityHome?: string; tokenJson: string; sourceServerId?: string; sourceHome?: string },
  deps?: AntigravityAuthSyncDeps,
): Promise<{ ok: true; email: string | null }> {
  const isolatedHome = await resolveLocalIsolatedAntigravityHome(paseo, input, deps);
  return writeLocalAntigravityAuth(input.tokenJson, deps, isolatedHome, input.id ?? "antigravity");
}
