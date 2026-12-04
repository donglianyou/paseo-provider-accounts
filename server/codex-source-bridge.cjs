const { spawn } = require("node:child_process");
const { existsSync, readFileSync } = require("node:fs");
const { createConnection, createServer } = require("node:net");
const { homedir } = require("node:os");
const path = require("node:path");

const [socket, paseoHome, sourceId, providerId, ...args] = process.argv.slice(1);
const identity = readFileSync(path.join(paseoHome, "server-id"), "utf8").trim();
if (identity !== sourceId) throw new Error("SSH connected to a different Paseo host.");

const config = JSON.parse(readFileSync(path.join(paseoHome, "config.json"), "utf8"));
const providers = config.agents?.providers ?? {};
const isBuiltinCodex = providerId === "codex";
const provider = providers[providerId] ?? (isBuiltinCodex ? {} : null);
if (!provider || (!isBuiltinCodex && provider.extends !== "codex") || provider.enabled === false) {
  throw new Error("The source Codex account is unavailable on the selected host.");
}
const providerEnv = provider.env ?? {};
if (
  providerEnv.PASEO_CODEX_SOURCE_SERVER ||
  providerEnv.OPENAI_BASE_URL ||
  providerEnv.OPENAI_API_KEY
) {
  throw new Error("The source must be an official Codex account on the selected host.");
}
const home = homedir();
const rawCodexHome =
  typeof providerEnv.CODEX_HOME === "string" && providerEnv.CODEX_HOME.trim()
    ? providerEnv.CODEX_HOME.trim().replace(/^~(?=\/|$)/, home)
    : isBuiltinCodex
      ? path.join(home, ".codex")
      : "";
if (!rawCodexHome || !path.isAbsolute(rawCodexHome)) {
  throw new Error("The source Codex account is missing an absolute CODEX_HOME path.");
}

// Guard against bridging a built-in codex directory that is configured as a custom relay in config.toml.
const configTomlPath = path.join(rawCodexHome, "config.toml");
if (existsSync(configTomlPath)) {
  const toml = readFileSync(configTomlPath, "utf8");
  const root = toml.split(/^\s*\[/m)[0];
  const selectedProvider = root.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m)?.[1];
  if (socket === "quota" && selectedProvider && selectedProvider !== "openai") {
    throw new Error("The source Codex profile selects a different model provider.");
  }
  if (/^\s*openai_base_url\s*=\s*["'][^"']+["']/m.test(toml)) {
    throw new Error("The source Codex directory is configured with a relay openai_base_url. Switch it back to official sign-in on the source host first.");
  }
}

const env = { ...process.env, CODEX_HOME: rawCodexHome, CODEX_EXEC_SERVER_URL: "none" };
for (const key of Object.keys(env)) {
  if (
    /^(openai_api_key|codex_api_key|codex_access_token|openai_base_url|codex_exec_server_noise_.*)$/i.test(
      key,
    )
  ) {
    delete env[key];
  }
}
for (const key of [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
]) {
  if (typeof providerEnv[key] === "string") env[key] = providerEnv[key];
}

// Inherit built-in codex.command (e.g. ~/.local/opt/codex/paseo-codex) when derived provider omits command.
const command =
  Array.isArray(provider.command) && provider.command.length > 0
    ? provider.command
    : Array.isArray(providers.codex?.command) && providers.codex.command.length > 0
      ? providers.codex.command
      : ["codex"];

const server = createServer((incoming) => {
  const executor = createConnection(socket);
  incoming.on("error", () => executor.destroy());
  executor.on("error", (error) => {
    process.stderr.write(`Target host execution link error: ${error.code ?? "connection failed"}\n`);
    incoming.destroy();
  });
  incoming.on("close", () => executor.destroy());
  executor.on("close", () => incoming.destroy());
  incoming.pipe(executor).pipe(incoming);
});

function startCodex() {
  const child = spawn(command[0], [...command.slice(1), ...args], {
    stdio: ["pipe", "inherit", "inherit"],
    env,
  });
  if (server.listening) process.stdout.write(`paseo-exec-port:${server.address().port}\n`);
  process.stdin.pipe(child.stdin);
  process.stdin.on("end", () => child.kill());
  child.stdin.on("error", () => child.kill());
  process.on("SIGINT", () => child.kill());
  process.on("SIGTERM", () => child.kill());
  child.on("error", () => process.exit(1));
  child.on("exit", (code) => process.exit(code ?? 1));
}

if (socket === "quota") startCodex();
else server.listen(0, "127.0.0.1", startCodex);
