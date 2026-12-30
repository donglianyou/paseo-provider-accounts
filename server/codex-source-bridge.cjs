// Embedded for standalone node -e use. Updated by npm run config:sync.
const vendorEndpoints = {"openai":{"subscriptions":"https://chatgpt.com/backend-api/subscriptions","accountCheck":"https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27"}};
const { execFile, spawn } = require("node:child_process");
const { existsSync, readFileSync } = require("node:fs");
const { createConnection, createServer } = require("node:net");
const { homedir } = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

function resolveSourceProfile(
  paseoHome,
  sourceId,
  providerId,
  { strict = false, quota = false } = {},
) {
  const identity = readFileSync(path.join(paseoHome, "server-id"), "utf8").trim();
  if (identity !== sourceId) throw new Error("Connected to a different Paseo host.");

  const config = JSON.parse(readFileSync(path.join(paseoHome, "config.json"), "utf8"));
  const providers = config.agents?.providers ?? {};
  const isBuiltinCodex = providerId === "codex";
  const provider = Object.hasOwn(providers, providerId)
    ? providers[providerId]
    : isBuiltinCodex
      ? {}
      : null;
  if (
    !provider ||
    (!isBuiltinCodex && provider.extends !== "codex") ||
    provider.enabled === false
  ) {
    throw new Error("The source Codex account is unavailable on the selected host.");
  }
  const providerEnv = provider.env ?? {};
  if (
    providerEnv.PASEO_CODEX_SOURCE_SERVER ||
    providerEnv.CODEX_API_KEY ||
    providerEnv.CODEX_ACCESS_TOKEN ||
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
    if (
      strict &&
      /^\s*["']?(?:openai_base_url|chatgpt_base_url|model_providers\.openai|profile)["']?\s*=|^\s*\[\s*model_providers\.openai\s*\]/m.test(
        toml,
      )
    ) {
      throw new Error("The source Codex profile overrides the official account endpoint.");
    }
    const root = toml.split(/^\s*\[/m)[0];
    const selectedProvider = root.match(
      /^\s*["']?model_provider["']?\s*=\s*["']([^"']+)["']/m,
    )?.[1];
    if ((strict || quota) && selectedProvider && selectedProvider !== "openai") {
      throw new Error("The source Codex profile selects a different model provider.");
    }
    if (/^\s*openai_base_url\s*=\s*["'][^"']+["']/m.test(toml)) {
      throw new Error(
        "The source Codex directory is configured with a relay openai_base_url. Switch it back to official sign-in on the source host first.",
      );
    }
  }

  const env = { ...process.env, CODEX_HOME: rawCodexHome, CODEX_EXEC_SERVER_URL: "none" };
  for (const key of Object.keys(env)) {
    if (
      (strict &&
        /^(paseo_|codex_exec_server_(?!url$)|openai_|codex_api_key|codex_access_token|node_options)/i.test(
          key,
        )) ||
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

  if (strict) {
    const executable = command[0];
    if (
      command.length !== 1 ||
      typeof executable !== "string" ||
      !/^(?:paseo-)?codex(?:\.exe)?$/i.test(path.basename(executable)) ||
      (!path.isAbsolute(executable) && path.basename(executable) !== executable)
    ) {
      throw new Error(
        "The selected source must use a local Codex executable without extra arguments.",
      );
    }
  }
  return { command, env, readSubscription: () => readSourceSubscription(rawCodexHome, env) };
}

module.exports = { resolveSourceProfile };

// The SSH launcher runs this file with node -e. Importing the profile helper must not open a socket.
const [socket, paseoHome, sourceId, providerId, ...args] = process.argv.slice(1);
const profile =
  __filename === "[eval]" || require.main === module
    ? resolveSourceProfile(paseoHome, sourceId, providerId, { quota: socket === "quota" })
    : null;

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

const server = profile && createServer((incoming) => {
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

function decodeJwtPayload(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const norm = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(Buffer.from(norm + "=".repeat((4 - (norm.length % 4)) % 4), "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function parseIsoTime(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value > 1e12 ? value : value * 1000).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  }
  return null;
}

function fetchJsonForQuota(endpoint, headers, proxy) {
  if (proxy) {
    return new Promise((resolve) => {
      const childProc = execFile(
        process.platform === "win32" ? "curl.exe" : "curl",
        ["--disable", "--proto", "=https", "--silent", "--max-time", "6", "--noproxy", "", "--header", "@-", "--write-out", "\n%{http_code}", endpoint],
        { env: { ...process.env, https_proxy: proxy, HTTPS_PROXY: proxy }, timeout: 8000, maxBuffer: 256 * 1024 },
        (err, stdout) => {
          if (err || typeof stdout !== "string") return resolve({ status: 0, body: null });
          const end = stdout.lastIndexOf("\n");
          const status = Number(stdout.slice(end + 1));
          if (status < 200 || status >= 300) return resolve({ status, body: null });
          try {
            resolve({ status, body: JSON.parse(stdout.slice(0, end)) });
          } catch {
            resolve({ status, body: null });
          }
        },
      );
      childProc.stdin?.on("error", () => {});
      childProc.stdin?.end(Object.entries(headers).map(([k, v]) => `${k}: ${v}\n`).join(""));
    });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  return fetch(endpoint, { redirect: "error", signal: controller.signal, headers })
    .then(async (res) => ({ status: res.status, body: res.ok ? await res.json().catch(() => null) : null }))
    .catch(() => ({ status: 0, body: null }))
    .finally(() => clearTimeout(timer));
}

async function readSourceSubscription(rawCodexHome, env) {
  try {
    const raw = JSON.parse(readFileSync(path.join(rawCodexHome, "auth.json"), "utf8"));
    const token = typeof raw?.tokens?.access_token === "string" ? raw.tokens.access_token.trim() : "";
    if (!token) return { isActive: false, planType: null, planExpiresAt: null };
    const accJwt = decodeJwtPayload(token);
    const idJwt = decodeJwtPayload(raw?.tokens?.id_token);
    const accountId =
      (typeof raw?.tokens?.account_id === "string" && raw.tokens.account_id.trim()) ||
      (typeof accJwt?.["https://api.openai.com/auth"]?.chatgpt_account_id === "string" &&
        accJwt["https://api.openai.com/auth"].chatgpt_account_id.trim()) ||
      (typeof idJwt?.["https://api.openai.com/auth"]?.chatgpt_account_id === "string" &&
        idJwt["https://api.openai.com/auth"].chatgpt_account_id.trim()) ||
      "";
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
    };
    const proxy = env.HTTPS_PROXY || env.ALL_PROXY || env.https_proxy || env.all_proxy || "";
    const subUrl = accountId
      ? `${vendorEndpoints.openai.subscriptions}?account_id=${encodeURIComponent(accountId)}`
      : vendorEndpoints.openai.subscriptions;
    const subRes = await fetchJsonForQuota(subUrl, headers, proxy);
    if (subRes.status >= 200 && subRes.status < 300 && subRes.body && typeof subRes.body === "object") {
      const b = subRes.body;
      const ent = b.entitlement && typeof b.entitlement === "object" ? b.entitlement : {};
      const planExpiresAt =
        parseIsoTime(b.active_until) ||
        parseIsoTime(ent.renews_at) ||
        parseIsoTime(ent.cancels_at) ||
        parseIsoTime(ent.expires_at);
      const isActive = b.is_active === true || ent.has_active_subscription === true;
      const planType = typeof b.plan_type === "string" && b.plan_type.trim() ? b.plan_type.trim() : null;
      if (planExpiresAt || !isActive) return { isActive, planType, planExpiresAt };
    }
    const checkRes = await fetchJsonForQuota(vendorEndpoints.openai.accountCheck, headers, proxy);
    if (checkRes.status >= 200 && checkRes.status < 300 && checkRes.body && typeof checkRes.body === "object") {
      const accounts = checkRes.body.accounts && typeof checkRes.body.accounts === "object" ? checkRes.body.accounts : {};
      const entry = (accountId && accounts[accountId]) || accounts.default || Object.values(accounts)[0];
      const ent = entry?.entitlement && typeof entry.entitlement === "object" ? entry.entitlement : {};
      return {
        isActive: ent.has_active_subscription === true,
        planType: typeof entry?.account?.plan_type === "string" ? entry.account.plan_type : null,
        planExpiresAt: parseIsoTime(ent.renews_at) || parseIsoTime(ent.cancels_at) || parseIsoTime(ent.expires_at),
      };
    }
  } catch {
    // Non-fatal: quota still returns rate limits.
  }
  return { isActive: false, planType: null, planExpiresAt: null };
}

function startCodex() {
  const { command, env, readSubscription } = profile;
  // Emit the bridge port line before piping child output, and isolate child stdio
  // through dedicated pipes so Node's O_NONBLOCK flag on process.stdout/stderr is
  // never inherited by codex app-server (which expects blocking pipes and drops its
  // stdout writer on EAGAIN / os error 11 when writing large JSON-RPC responses).
  if (server.listening) process.stdout.write(`paseo-exec-port:${server.address().port}\n`);
  child = spawn(command[0], [...command.slice(1), ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });
  if (socket === "quota") {
    const childLines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    childLines.on("line", (line) => {
      if (!shuttingDown && !process.stdout.destroyed) {
        process.stdout.write(`${line}\n`);
      }
    });
  } else {
    child.stdout.pipe(process.stdout, { end: false });
  }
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
  if (socket === "quota") {
    const stdinLines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    stdinLines.on("line", (line) => {
      let msg = null;
      try {
        msg = JSON.parse(line);
      } catch {
        // Forward non-JSON lines unchanged.
      }
      if (msg && msg.method === "paseo/subscription/read" && msg.id !== undefined) {
        void readSubscription().then((result) => {
          if (!shuttingDown && !process.stdout.destroyed) {
            process.stdout.write(`${JSON.stringify({ id: msg.id, result })}\n`);
          }
        });
        return;
      }
      if (child && !child.stdin.destroyed) {
        child.stdin.write(`${line}\n`);
      }
    });
    stdinLines.on("close", () => shutdown(0));
  } else {
    process.stdin.pipe(child.stdin);
    process.stdin.on("end", () => shutdown(0));
    process.stdin.on("close", () => shutdown(0));
  }
  process.stdin.on("error", () => shutdown(1));
  child.stdin.on("error", () => shutdown(1));
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  child.on("error", () => shutdown(1));
  child.on("close", (code) => {
    exitAfterFlush(code);
  });
}

if (profile && socket === "quota") startCodex();
else if (server) server.listen(0, "127.0.0.1", startCodex);
