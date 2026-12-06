import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const home = homedir();
const win = process.platform === "win32";
const siblingNpx = path.join(path.dirname(process.execPath), win ? "npx.cmd" : "npx");
const npm = existsSync(siblingNpx) ? siblingNpx : win ? "npx.cmd" : "npx";
const siblingNpm = path.join(path.dirname(process.execPath), win ? "npm.cmd" : "npm");
const npmCli = existsSync(siblingNpm) ? siblingNpm : win ? "npm.cmd" : "npm";

export const MINIMAX_RUNTIME_VERSION = "0.8.4";
export const supportsActions = true;

function quoteWindowsBinary(bin) {
  return win && bin.includes(" ") ? `"${bin}"` : bin;
}

function expandHomeDir(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(home, trimmed.slice(2));
  }
  return trimmed;
}

function firstInstalled(candidates, fallback) {
  return candidates.find((candidate) => existsSync(candidate)) ?? fallback;
}

function needsWindowsShell(bin) {
  return win && /\.(?:cmd|bat)$/i.test(bin);
}

function configure(bin, args, label, useShell = win) {
  const result = spawnSync(useShell ? quoteWindowsBinary(bin) : bin, args, {
    windowsHide: true,
    stdio: "ignore",
    shell: useShell,
    timeout: 30000,
  });
  if (result.status !== 0) throw new Error(label);
}

function parseSemverTuple(raw) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemverDesc(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return b[i] - a[i];
  }
  return 0;
}

function findCachedMiniMaxCli({ minMajor = 0, minMinor = 8 } = {}) {
  const abi = String(process.versions.modules || "");
  const root = path.join(home, ".paseo-provider-accounts", "minimax-code");
  const exactCli = path.join(
    root,
    `runtime-${MINIMAX_RUNTIME_VERSION}${abi ? `-abi${abi}` : ""}`,
    "node_modules",
    "@minimax-ai",
    "code",
    "cli.js",
  );
  if (existsSync(exactCli)) return exactCli;

  const candidates = [];
  const collectDir = (baseDir, requireAbiMatch) => {
    try {
      for (const entry of readdirSync(baseDir)) {
        const abiMatch = /-abi(\d+)(?:$|-)/i.exec(entry);
        if (abiMatch && abi && abiMatch[1] !== abi) continue;
        if (requireAbiMatch && abi && !abiMatch) continue;
        const cliPath = path.join(baseDir, entry, "node_modules", "@minimax-ai", "code", "cli.js");
        if (!existsSync(cliPath)) continue;
        const ver = parseSemverTuple(entry) ?? [0, 0, 0];
        if (ver[0] > minMajor || (ver[0] === minMajor && ver[1] >= minMinor)) {
          candidates.push({ ver, cliPath });
        }
      }
    } catch {
      // Directory missing or unreadable.
    }
  };

  collectDir(path.join(home, ".minimax-code", "acp-releases"), false);
  collectDir(root, minMinor > 0);
  candidates.sort((a, b) => compareSemverDesc(a.ver, b.ver));
  return candidates[0]?.cliPath ?? null;
}

async function ensureManagedMiniMaxCli() {
  const existing = findCachedMiniMaxCli({ minMajor: 0, minMinor: 8 });
  if (existing) return existing;

  const abi = String(process.versions.modules || "");
  const runtimeTag = `runtime-${MINIMAX_RUNTIME_VERSION}${abi ? `-abi${abi}` : ""}`;
  const root = path.join(home, ".paseo-provider-accounts", "minimax-code");
  const targetDir = path.join(root, runtimeTag);
  const cliPath = path.join(targetDir, "node_modules", "@minimax-ai", "code", "cli.js");
  const lockPath = path.join(root, `${runtimeTag}.lock`);
  mkdirSync(root, { recursive: true, mode: 0o700 });

  const deadline = Date.now() + 300_000;
  let lastError = null;
  while (Date.now() < deadline) {
    if (existsSync(cliPath)) return cliPath;

    let lockFd = null;
    try {
      lockFd = openSync(lockPath, "wx", 0o600);
    } catch (err) {
      if (err && err.code === "EEXIST") {
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > 360_000) {
            rmSync(lockPath, { force: true });
            continue;
          }
        } catch {
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      lastError = err;
      break;
    }

    const stage = mkdtempSync(path.join(root, "install-"));
    try {
      if (existsSync(cliPath)) return cliPath;
      writeFileSync(path.join(stage, "package.json"), JSON.stringify({ private: true }), "utf8");
      const installArgs = [
        "install",
        "--no-save",
        "--no-audit",
        "--no-fund",
        `@minimax-ai/code@${MINIMAX_RUNTIME_VERSION}`,
      ];
      const useShell = win;
      const run = spawnSync(useShell ? quoteWindowsBinary(npmCli) : npmCli, installArgs, {
        cwd: stage,
        windowsHide: true,
        stdio: ["ignore", 2, 2],
        shell: useShell,
        timeout: 300_000,
      });
      const stagedCli = path.join(stage, "node_modules", "@minimax-ai", "code", "cli.js");
      if (run.status !== 0 || !existsSync(stagedCli)) {
        throw new Error(`Could not install @minimax-ai/code@${MINIMAX_RUNTIME_VERSION}.`);
      }
      try {
        renameSync(stage, targetDir);
      } catch (renameErr) {
        if (!existsSync(cliPath)) throw renameErr;
      }
      return cliPath;
    } catch (err) {
      lastError = err;
      break;
    } finally {
      rmSync(stage, { recursive: true, force: true });
      if (lockFd !== null) {
        try {
          closeSync(lockFd);
        } catch {
          // Ignore close error.
        }
      }
      rmSync(lockPath, { force: true });
    }
  }

  // Last-resort fallback to any previously installed older runtime (e.g. offline host).
  const legacyCli = findCachedMiniMaxCli({ minMajor: 0, minMinor: 0 });
  if (legacyCli) return legacyCli;
  throw lastError ?? new Error(`Timed out installing @minimax-ai/code@${MINIMAX_RUNTIME_VERSION}.`);
}

export async function resolveMiniMaxInvocation() {
  const names = win ? ["mcode.exe", "mcode.cmd"] : ["mcode"];
  const directories = [
    path.join(home, ".minimax-code", "bin"),
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
    ...(win
      ? [
          path.join(
            process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
            "Dongliyun",
            "Paseo",
            "npm-global",
          ),
          path.join(
            process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
            "Paseo",
            "npm-global",
          ),
          path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm"),
        ]
      : [
          path.join(home, ".local", "bin"),
          path.join(home, ".npm-global", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
        ]),
  ];
  const installed = firstInstalled(
    directories.flatMap((dir) => names.map((name) => path.join(dir, name))),
    null,
  );
  if (installed) {
    return { bin: installed, prefix: [], useShell: needsWindowsShell(installed) };
  }
  const cliPath = await ensureManagedMiniMaxCli();
  return { bin: process.execPath, prefix: [cliPath], useShell: false };
}

export async function launch(preset, action = "acp") {
  let bin;
  let args;
  let useShell = win;
  if (preset === "trae") {
    const name = win ? "traecli.exe" : "traecli";
    const directories = [
      ...(win
        ? [
            path.join(
              process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
              "Programs",
              "TraeCLI",
              "bin",
            ),
          ]
        : []),
      path.join(home, ".local", "bin"),
      path.join(home, ".trae", "bin"),
      ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
      ...(!win ? [path.join(home, ".npm-global", "bin"), "/opt/homebrew/bin", "/usr/local/bin"] : []),
    ];
    bin = firstInstalled(directories.map((dir) => path.join(dir, name)), name);
    if (process.env.TRAECLI_PERSONAL_ACCESS_TOKEN) {
      configure(bin, ["login", "--with-trae-pat"], "TRAE PAT sign-in failed on this host.");
    }
    args = ["acp", "serve"];
  } else if (preset === "workbuddy") {
    // Desktop's lite bundle can exit silently after ACP initialize. The standalone
    // CLI supports ACP stdio and reads the same account directory.
    const rawDir = (process.env.CODEBUDDY_CONFIG_DIR || "").trim();
    const configDir = expandHomeDir(rawDir) || path.join(home, ".workbuddy");
    process.env.CODEBUDDY_CONFIG_DIR = configDir;
    if (!process.env.CODEBUDDY_API_KEY && !process.env.CODEBUDDY_AUTH_TOKEN) {
      const explicitSnap = (process.env.CODEBUDDY_AUTH_SNAPSHOT_PATH || "").trim();
      if (explicitSnap) {
        process.env.CODEBUDDY_AUTH_SNAPSHOT_PATH = expandHomeDir(explicitSnap);
        process.env.CODEBUDDY_CREDENTIALS_IN_MEMORY ||= "1";
      } else {
        const syncedSnap = path.join(configDir, "paseo-auth-snapshot.json");
        if (existsSync(syncedSnap)) {
          process.env.CODEBUDDY_AUTH_SNAPSHOT_PATH = syncedSnap;
          process.env.CODEBUDDY_CREDENTIALS_IN_MEMORY = "1";
        }
      }
    }
    const pathDirs = (process.env.PATH ?? "")
      .split(path.delimiter)
      .filter((dir) => dir && !/workbuddy/i.test(dir));
    const candidates = win
      ? [
          ...pathDirs.map((dir) => path.join(dir, "codebuddy.cmd")),
          path.join(
            process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
            "Dongliyun",
            "Paseo",
            "npm-global",
            "codebuddy.cmd",
          ),
          path.join(
            process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
            "Paseo",
            "npm-global",
            "codebuddy.cmd",
          ),
          path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm", "codebuddy.cmd"),
        ]
      : [
          ...pathDirs.map((dir) => path.join(dir, "codebuddy")),
          path.join(home, ".npm-global/bin/codebuddy"),
          path.join(home, ".local/bin/codebuddy"),
          "/usr/local/bin/codebuddy",
          "/opt/homebrew/bin/codebuddy",
        ];
    bin = firstInstalled(candidates, npm);
    args =
      bin === npm
        ? ["-y", "--package=@tencent-ai/codebuddy-code@2.185.0", "codebuddy", "--acp"]
        : ["--acp"];
  } else if (preset === "minimax-code") {
    const rawDataDir = (process.env.MINIMAX_DATA_DIR || "").trim();
    if (rawDataDir) {
      const resolvedDataDir = expandHomeDir(rawDataDir);
      mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
      process.env.MINIMAX_DATA_DIR = resolvedDataDir;
    }
    const resolved = await resolveMiniMaxInvocation();
    bin = resolved.bin;
    useShell = resolved.useShell;
    if (action === "login") {
      args = [...resolved.prefix, "login", "--no-browser"];
    } else if (action === "logout") {
      args = [...resolved.prefix, "logout"];
    } else {
      if (process.env.MINIMAX_API_KEY) {
        configure(
          bin,
          [...resolved.prefix, "provider", "set-minimax-key", "--api-key-env", "MINIMAX_API_KEY"],
          "MiniMax Code could not configure the account API key.",
          useShell,
        );
      }
      args = [...resolved.prefix, "acp"];
    }
  } else if (preset === "zcode") {
    if (process.env.ZCODE_CODING_PLAN_API_KEY) {
      process.env.ZCODE_PROVIDER = "builtin:bigmodel-coding-plan";
    }
    const names = win ? ["zcode-acp-server.cmd", "zcode-acp-server.exe"] : ["zcode-acp-server"];
    const directories = [
      ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
      ...(win
        ? [
            path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Dongliyun", "Paseo", "npm-global"),
            path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm"),
          ]
        : [
            path.join(home, ".npm-global", "bin"),
            path.join(home, ".local", "bin"),
            "/opt/homebrew/bin",
            "/usr/local/bin",
          ]),
    ];
    bin = firstInstalled(directories.flatMap((dir) => names.map((name) => path.join(dir, name))), npm);
    args = bin === npm ? ["-y", "zcode-acp-server@0.88.1", "server"] : ["server"];
  } else {
    throw new Error("Unknown ACP preset.");
  }

  const child = spawn(useShell ? quoteWindowsBinary(bin) : bin, args, {
    windowsHide: true,
    stdio: "inherit",
    shell: useShell,
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
  child.once("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.once("exit", (code) => {
    process.exitCode = code ?? 1;
  });
}
