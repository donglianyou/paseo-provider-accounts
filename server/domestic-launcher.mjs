import spawn from "cross-spawn";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const home = homedir();
const win = process.platform === "win32";

const npm = win ? "npx.cmd" : "npx";

function firstInstalled(candidates, fallback) {
  return candidates.find(candidate => existsSync(candidate)) ?? fallback;
}

function configure(bin, args, label) {
  const result = spawn.sync(bin, args, { windowsHide: true, stdio: "ignore", timeout: 30000 });
  if (result.status !== 0) throw new Error(label);
}

async function prepareZcode() {
  const require = createRequire(import.meta.url);
  if (process.env.ZCODE_CODING_PLAN_API_KEY) {
    const { codingPlanCatalog, readBridgeAccounts, saveBridgeAccount } = await import("zcode-acp-server/dist/config/bridge-accounts.js");
    codingPlanCatalog("bigmodel");
    if (readBridgeAccounts().bigmodel?.apiKey !== process.env.ZCODE_CODING_PLAN_API_KEY) {
      await saveBridgeAccount("bigmodel", process.env.ZCODE_CODING_PLAN_API_KEY);
    }
    process.env.ZCODE_PROVIDER = "builtin:bigmodel-coding-plan";
  }
  const { zcodeCredentialsPresent } = await import("zcode-acp-server/dist/config/account-provider.js");
  if (!zcodeCredentialsPresent()) {
    throw new Error("Authentication required: sign in to ZCode on this host or enter a BigModel Coding Plan API key.");
  }
  return require.resolve("zcode-acp-server/dist/cli.js");
}

export async function launch(preset) {
  let bin;
  let args;
  if (preset === "trae") {
    const name = win ? "traecli.exe" : "traecli";
    const directories = [path.join(home, ".local", "bin"), path.join(home, ".trae", "bin")];
    if (win) directories.unshift(path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Programs", "TraeCLI", "bin"));
    bin = firstInstalled(directories.map(dir => path.join(dir, name)), name);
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
      .filter(dir => dir && !/workbuddy/i.test(dir));
    const candidates = win
      ? [
          ...pathDirs.map(dir => path.join(dir, "codebuddy.cmd")),
          path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Dongliyun", "Paseo", "npm-global", "codebuddy.cmd"),
          path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm", "codebuddy.cmd"),
        ]
      : [
          ...pathDirs.map(dir => path.join(dir, "codebuddy")),
          path.join(home, ".npm-global/bin/codebuddy"),
          "/usr/local/bin/codebuddy",
          "/opt/homebrew/bin/codebuddy",
        ];
    bin = firstInstalled(candidates, npm);
    args = bin === npm ? ["-y", "--package=@tencent-ai/codebuddy-code@2.185.0", "codebuddy", "--acp"] : ["--acp"];
  } else if (preset === "minimax-code") {
    const names = win ? ["mcode.exe", "mcode.cmd"] : ["mcode"];
    const directories = [
      path.join(home, ".minimax-code", "bin"),
      ...((process.env.PATH ?? "").split(path.delimiter).filter(Boolean)),
      ...(win
        ? [path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm")]
        : [path.join(home, ".local", "bin"), path.join(home, ".npm-global", "bin")]),
    ];
    bin = firstInstalled(directories.flatMap(dir => names.map(name => path.join(dir, name))), npm);
    const prefix = bin === npm ? ["-y", "--package=@minimax-ai/code@0.7.7", "mcode"] : [];
    if (process.env.MINIMAX_API_KEY) {
      configure(bin, [...prefix, "provider", "set-minimax-key", "--api-key-env", "MINIMAX_API_KEY"], "MiniMax Code could not configure the account API key.");
    }
    args = [...prefix, "acp"];
  } else if (preset === "zcode") {
    bin = process.execPath;
    args = [await prepareZcode(), "server"];
  } else {
    throw new Error("Unknown ACP preset.");
  }
  const child = spawn(bin, args, { windowsHide: true, stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
  child.once("error", error => { console.error(error.message); process.exitCode = 1; });
  child.once("exit", code => { process.exitCode = code ?? 1; });
}
