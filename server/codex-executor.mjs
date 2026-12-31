import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import metadata from "./codex-executor-lock.generated.mjs";
import { launcherConfig } from "./runtime-config.generated.mjs";

const run = promisify(execFile);

function npmCommand() {
  if (process.platform !== "win32") return ["npm"];
  // Use Node directly on Windows, without invoking cmd.exe or a shell profile.
  const bins = [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)];
  for (const dir of bins) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, "node_modules", "npm", "bin", "npm-cli.js");
    if (existsSync(file)) return [process.execPath, file];
  }
  return [];
}

// A removed replica may have provided the only copy of the local executor.
// Only an actual app launch can reach this fallback. Never fetch packages or
// run install hooks, and never write into a workspace or the global CLI tree.
export async function restoreCachedExecutor(home, signal) {
  signal?.throwIfAborted();
  const policy =
    process.env.PASEO_CODEX_EXECUTOR_CACHE?.trim() || launcherConfig.codexBridge.executorCache;
  if (policy !== "offline" || !isAbsolute(home)) return null;
  const parent = join(home, "plugin-data", "provider-accounts", "executors");
  const destination = join(
    parent,
    [metadata.manifest.version, process.platform, process.arch].join("-"),
  );
  const entry = (dir) => join(dir, "node_modules", metadata.entry);
  if (existsSync(entry(destination))) return entry(destination);
  const [npm, ...prefix] = npmCommand();
  if (!npm) return null;
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(parent, ".preparing-"));
  const options = {
    cwd: temp,
    timeout: launcherConfig.codexBridge.executorPrepareMs,
    signal,
    windowsHide: true,
    env: Object.fromEntries(
      Object.entries(process.env).filter(([name]) =>
        /^(path|pathext|systemroot|windir|home|userprofile|appdata|localappdata|temp|tmp|tmpdir|npm_config_cache)$/i.test(
          name,
        ),
      ),
    ),
  };
  try {
    for (const [file, contents] of [
      ["package.json", metadata.manifest],
      ["package-lock.json", metadata.lock],
    ]) {
      await writeFile(join(temp, file), JSON.stringify(contents), { mode: 0o600, flag: "wx" });
    }
    await run(
      npm,
      [
        ...prefix,
        "ci",
        "--offline",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--no-update-notifier",
        "--include=optional",
      ],
      options,
    );
    await run(process.execPath, [entry(temp), "exec-server", "--help"], options);
    signal?.throwIfAborted();
    await rename(temp, destination);
    return entry(destination);
  } catch {
    signal?.throwIfAborted();
    // Concurrent launches publish by rename. Never replace a working installation.
    return existsSync(entry(destination)) ? entry(destination) : null;
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}
