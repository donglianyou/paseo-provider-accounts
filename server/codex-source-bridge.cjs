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

const activeSockets = new Set();
let child = null;
let shuttingDown = false;
let requestedExitCode = null;
let finished = false;

function closeBridgeSockets() {
  try {
    server.close();
  } catch {
    // Ignore close errors.
  }
  for (const sock of activeSockets) {
    try {
      sock.destroy();
    } catch {
      // Ignore destroy errors.
    }
  }
  activeSockets.clear();
}

function exitAfterFlush(code) {
  if (finished) return;
  finished = true;
  shuttingDown = true;
  closeBridgeSockets();
  const finalCode = requestedExitCode !== null ? requestedExitCode : (code ?? 1);
  let pending = 2;
  let exited = false;
  const done = () => {
    if (exited) return;
    pending -= 1;
    if (pending <= 0) {
      exited = true;
      process.exit(finalCode);
    }
  };
  const flushTimer = setTimeout(() => {
    if (!exited) {
      exited = true;
      process.exit(finalCode);
    }
  }, 1_000);
  flushTimer.unref?.();
  for (const stream of [process.stdout, process.stderr]) {
    try {
      if (stream.destroyed || !stream.writable) done();
      else stream.write("", done);
    } catch {
      done();
    }
  }
}

function shutdown(exitCode) {
  if (requestedExitCode === null && exitCode !== undefined) {
    requestedExitCode = exitCode;
  }
  if (shuttingDown) return;
  shuttingDown = true;
  closeBridgeSockets();
  if (child && child.exitCode === null && child.signalCode === null) {
    try {
      child.stdin?.end();
    } catch {
      // Ignore end errors.
    }
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore kill errors.
    }
    const forceKill = setTimeout(() => {
      try {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      } catch {
        // Ignore kill errors.
      }
      exitAfterFlush(exitCode ?? 0);
    }, 3_000);
    forceKill.unref?.();
    return;
  }
  if (exitCode !== undefined) {
    exitAfterFlush(exitCode);
  }
}

const server = createServer((incoming) => {
  const executor = createConnection(socket);
  activeSockets.add(incoming);
  activeSockets.add(executor);
  incoming.on("error", () => executor.destroy());
  executor.on("error", (error) => {
    process.stderr.write(`Target host execution link error: ${error.code ?? "connection failed"}\n`);
    incoming.destroy();
  });
  incoming.on("close", () => {
    activeSockets.delete(incoming);
    executor.destroy();
  });
  executor.on("close", () => {
    activeSockets.delete(executor);
    incoming.destroy();
  });
  incoming.pipe(executor).pipe(incoming);
});

function startCodex() {
  // Emit the bridge port line before piping child output, and isolate child stdio
  // through dedicated pipes so Node's O_NONBLOCK flag on process.stdout/stderr is
  // never inherited by codex app-server (which expects blocking pipes and drops its
  // stdout writer on EAGAIN / os error 11 when writing large JSON-RPC responses).
  if (server.listening) process.stdout.write(`paseo-exec-port:${server.address().port}\n`);
  child = spawn(command[0], [...command.slice(1), ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });
  child.stdout.pipe(process.stdout, { end: false });
  child.stderr.pipe(process.stderr, { end: false });
  child.stdout.on("end", () => {
    if (shuttingDown || !child || child.exitCode !== null || child.signalCode !== null) return;
    // If codex closes stdout without exiting, reclaim the process instead of leaking a slot.
    const orphanTimer = setTimeout(() => {
      if (!shuttingDown && child && child.exitCode === null && child.signalCode === null) {
        shutdown(1);
      }
    }, 2_000);
    orphanTimer.unref?.();
  });
  process.stdout.on("error", () => shutdown(1));
  process.stderr.on("error", () => shutdown(1));
  process.stdin.pipe(child.stdin);
  process.stdin.on("end", () => shutdown(0));
  process.stdin.on("close", () => shutdown(0));
  process.stdin.on("error", () => shutdown(1));
  child.stdin.on("error", () => shutdown(1));
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  child.on("error", () => shutdown(1));
  child.on("close", (code) => {
    exitAfterFlush(code);
  });
}

if (socket === "quota") startCodex();
else server.listen(0, "127.0.0.1", startCodex);
