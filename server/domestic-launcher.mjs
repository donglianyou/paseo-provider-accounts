import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const home = homedir();
const win = process.platform === "win32";
const siblingNpx = path.join(path.dirname(process.execPath), win ? "npx.cmd" : "npx");
const npm = existsSync(siblingNpx) ? siblingNpx : win ? "npx.cmd" : "npx";

function quoteWindowsBinary(bin) {
  return win && bin.includes(" ") ? `"${bin}"` : bin;
}

function firstInstalled(candidates, fallback) {
  return candidates.find((candidate) => existsSync(candidate)) ?? fallback;
}

function configure(bin, args, label) {
  const result = spawnSync(quoteWindowsBinary(bin), args, {
    windowsHide: true,
    stdio: "ignore",
    shell: win,
    timeout: 30000,
  });
  if (result.status !== 0) throw new Error(label);
}

export async function launch(preset) {
  let bin;
  let args;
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
    const configDir = !rawDir
      ? path.join(home, ".workbuddy")
      : rawDir === "~"
        ? home
        : rawDir.startsWith("~/") || rawDir.startsWith("~\\")
          ? path.join(home, rawDir.slice(2))
          : rawDir;
    process.env.CODEBUDDY_CONFIG_DIR = configDir;
    if (!process.env.CODEBUDDY_API_KEY && !process.env.CODEBUDDY_AUTH_TOKEN) {
      const explicitSnap = (process.env.CODEBUDDY_AUTH_SNAPSHOT_PATH || "").trim();
      if (explicitSnap) {
        process.env.CODEBUDDY_AUTH_SNAPSHOT_PATH =
          explicitSnap.startsWith("~/") || explicitSnap.startsWith("~\\")
            ? path.join(home, explicitSnap.slice(2))
            : explicitSnap;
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
    const names = win ? ["mcode.exe", "mcode.cmd"] : ["mcode"];
    const directories = [
      path.join(home, ".minimax-code", "bin"),
      ...((process.env.PATH ?? "").split(path.delimiter).filter(Boolean)),
      ...(win
        ? [
            path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Dongliyun", "Paseo", "npm-global"),
            path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm"),
          ]
        : [
            path.join(home, ".local", "bin"),
            path.join(home, ".npm-global", "bin"),
            "/opt/homebrew/bin",
            "/usr/local/bin",
          ]),
    ];
    bin = firstInstalled(directories.flatMap((dir) => names.map((name) => path.join(dir, name))), npm);
    const prefix = bin === npm ? ["-y", "--package=@minimax-ai/code@0.7.7", "mcode"] : [];
    if (process.env.MINIMAX_API_KEY) {
      configure(
        bin,
        [...prefix, "provider", "set-minimax-key", "--api-key-env", "MINIMAX_API_KEY"],
        "MiniMax Code could not configure the account API key.",
      );
    }
    args = [...prefix, "acp"];
  } else if (preset === "zcode") {
    if (process.env.ZCODE_CODING_PLAN_API_KEY) {
      process.env.ZCODE_PROVIDER = "builtin:bigmodel-coding-plan";
    }
    const names = win ? ["zcode-acp-server.cmd", "zcode-acp-server.exe"] : ["zcode-acp-server"];
    const directories = [
      ...((process.env.PATH ?? "").split(path.delimiter).filter(Boolean)),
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

  const child = spawn(quoteWindowsBinary(bin), args, {
    windowsHide: true,
    stdio: "inherit",
    shell: win,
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
