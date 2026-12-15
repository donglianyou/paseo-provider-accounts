import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RuntimeBundleOutput } from "../shared/contracts";

type PaseoApi = PluginHandlerContext["paseo"];

export const RUNTIME_LAUNCHER_FILES = [
  "codex-source.mjs",
  "codex-source-input.mjs",
  "codex-paseo-target.mjs",
  "codex-source-bridge.cjs",
  "antigravity-storage.mjs",
  "ssh-proxy-launcher.mjs",
  "domestic-launcher.mjs",
  "remote-quota-probe.mjs",
  "remote-checkin.mjs",
  "reset-cards.mjs",
] as const;

export interface BuildRuntimeBundleOptions {
  bypassCache?: boolean;
  serverDirOverride?: string;
}

const bundleCache = new Map<string, RuntimeBundleOutput>();

function hasAllLauncherFiles(dir: string): boolean {
  return RUNTIME_LAUNCHER_FILES.every((file) => existsSync(path.join(dir, file)));
}

async function resolvePluginServerDir(
  paseo: PaseoApi,
  override?: string,
): Promise<string> {
  if (override) {
    const resolved = path.resolve(override);
    if (hasAllLauncherFiles(resolved)) return resolved;
    throw new Error(`Runtime bundle serverDirOverride is missing required files: ${resolved}`);
  }

  const candidates: string[] = [];
  try {
    const { config } = await paseo.config.get();
    const plugins = (config.plugins ?? {}) as Record<string, { path?: unknown } | undefined>;
    const directPath = plugins["provider-accounts"]?.path;
    if (typeof directPath === "string" && directPath.trim()) {
      candidates.push(path.join(directPath.trim(), "server"));
    }
    for (const entry of Object.values(plugins)) {
      if (typeof entry?.path === "string" && entry.path.trim()) {
        candidates.push(path.join(entry.path.trim(), "server"));
      }
    }
  } catch {
    // Fall back to import.meta.url when running outside a live daemon (e.g. unit tests).
  }

  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(here, path.join(here, "server"));
  } catch {
    // Ignore when evaluated in-memory without a file:// URL.
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (hasAllLauncherFiles(resolved)) {
      return resolved;
    }
  }

  throw new Error(
    "Unable to locate the Provider Accounts runtime files on this host. Reload the plugin and try again.",
  );
}

export async function buildRuntimeBundle(
  paseo: PaseoApi,
  options?: BuildRuntimeBundleOptions,
): Promise<RuntimeBundleOutput> {
  const serverDir = await resolvePluginServerDir(paseo, options?.serverDirOverride);
  if (!options?.bypassCache) {
    const cached = bundleCache.get(serverDir);
    if (cached) return cached;
  }

  const files: Record<string, string> = {};
  const hash = createHash("sha256");

  for (const name of [...RUNTIME_LAUNCHER_FILES].sort()) {
    const content = await readFile(path.join(serverDir, name), "utf8");
    files[name] = content;
    hash.update(name, "utf8");
    hash.update("\0", "utf8");
    hash.update(content, "utf8");
    hash.update("\0", "utf8");
  }

  const version = hash.digest("hex").slice(0, 24);
  const payload = JSON.stringify({ version, files });
  const result: RuntimeBundleOutput = {
    version,
    gzipBase64: gzipSync(Buffer.from(payload, "utf8")).toString("base64"),
  };

  if (!options?.bypassCache) {
    bundleCache.set(serverDir, result);
  }
  return result;
}

export async function ensureLocalStandaloneRuntime(
  paseo: PaseoApi,
  options?: BuildRuntimeBundleOptions & { paseoHome?: string },
): Promise<{ staged: boolean; version: string; dir: string }> {
  const bundle = await buildRuntimeBundle(paseo, options);
  const paseoHome =
    options?.paseoHome?.trim() ||
    process.env.PASEO_HOME?.trim() ||
    path.join(os.homedir(), ".paseo");
  const dir = path.join(paseoHome, "plugin-data", "provider-accounts", "runtime");
  const versionFile = path.join(dir, ".version");

  try {
    const currentVersion = (await readFile(versionFile, "utf8")).trim();
    if (currentVersion === bundle.version && hasAllLauncherFiles(dir)) {
      return { staged: false, version: bundle.version, dir };
    }
  } catch {
    // Missing or unreadable version marker; rewrite runtime files below.
  }

  const decoded = JSON.parse(
    gunzipSync(Buffer.from(bundle.gzipBase64, "base64")).toString("utf8"),
  ) as { version?: string; files?: Record<string, string> };

  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const name of RUNTIME_LAUNCHER_FILES) {
    const content = decoded.files?.[name];
    if (typeof content !== "string") continue;
    const dest = path.join(dir, name);
    const tmp = `${dest}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await rename(tmp, dest);
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  const verTmp = `${versionFile}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(verTmp, `${bundle.version}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(verTmp, versionFile);
  } finally {
    await rm(verTmp, { force: true }).catch(() => undefined);
  }

  return { staged: true, version: bundle.version, dir };
}

export function clearRuntimeBundleCache(): void {
  bundleCache.clear();
}
