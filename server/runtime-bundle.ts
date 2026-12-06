import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RuntimeBundleOutput } from "../shared/contracts";

type PaseoApi = PluginHandlerContext["paseo"];

export const RUNTIME_LAUNCHER_FILES = [
  "codex-source.mjs",
  "codex-source-input.mjs",
  "codex-source-bridge.cjs",
  "ssh-proxy-launcher.mjs",
] as const;

export const RUNTIME_ALL_FILES = ["remote-agent.mjs", ...RUNTIME_LAUNCHER_FILES] as const;

export interface BuildRuntimeBundleOptions {
  bypassCache?: boolean;
  serverDirOverride?: string;
}

const bundleCache = new Map<string, RuntimeBundleOutput>();

function hasAllRuntimeFiles(dir: string): boolean {
  return RUNTIME_ALL_FILES.every((file) => existsSync(path.join(dir, file)));
}

async function resolvePluginServerDir(
  paseo: PaseoApi,
  override?: string,
): Promise<string> {
  if (override) {
    const resolved = path.resolve(override);
    if (hasAllRuntimeFiles(resolved)) return resolved;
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
    if (hasAllRuntimeFiles(resolved)) {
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

  const allFiles: Record<string, string> = {};
  const hash = createHash("sha256");

  for (const name of [...RUNTIME_ALL_FILES].sort()) {
    const content = await readFile(path.join(serverDir, name), "utf8");
    allFiles[name] = content;
    hash.update(name, "utf8");
    hash.update("\0", "utf8");
    hash.update(content, "utf8");
    hash.update("\0", "utf8");
  }

  const version = hash.digest("hex").slice(0, 24);
  const launcherFiles: Record<string, string> = {};
  for (const name of RUNTIME_LAUNCHER_FILES) {
    launcherFiles[name] = allFiles[name]!;
  }

  const fullPayload = JSON.stringify({ version, files: allFiles });
  const launcherPayload = JSON.stringify({ version, files: launcherFiles });

  const result: RuntimeBundleOutput = {
    version,
    gzipBase64: gzipSync(Buffer.from(fullPayload, "utf8")).toString("base64"),
    launcherGzipBase64: gzipSync(Buffer.from(launcherPayload, "utf8")).toString("base64"),
  };

  if (!options?.bypassCache) {
    bundleCache.set(serverDir, result);
  }
  return result;
}

export function clearRuntimeBundleCache(): void {
  bundleCache.clear();
}
