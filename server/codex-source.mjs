import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  CREATE_SOURCE_DIRECTORY,
  createCodexSourceIdleTracker,
  createSourceCapacity,
  isTransientSshDisconnect,
  prepareCodexSourceRequest,
  removeSourceDirectory,
  resolveCodexSourceIdleTimeoutMs,
  runSourceSshCommand,
  shell,
  withSourceDirectoryCleanup,
} from "./codex-source-input.mjs";

function resolveLocalCodexBinary(configuredExecutor) {
  if (typeof configuredExecutor === "string" && configuredExecutor.trim()) {
    return configuredExecutor.trim();
  }
  const origRaw = process.env.PASEO_ORIGINAL_COMMAND;
  if (origRaw) {
    try {
      const parsed = JSON.parse(origRaw);
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0].trim()) {
        return parsed[0].trim();
      }
    } catch {
      // Ignore malformed original command.
    }
  }
  const homeDir = homedir();
  const findWinPaseo = (segs) => {
    if (process.platform !== "win32") return [];
    const localAppData = process.env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local");
    const out = [path.join(localAppData, "Paseo", ...segs)];
    try {
      for (const entry of readdirSync(localAppData, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = path.join(localAppData, entry.name, "Paseo", ...segs);
        if (existsSync(candidate)) out.push(candidate);
      }
    } catch {
      // Ignore unreadable %LOCALAPPDATA%.
    }
    return out;
  };
  const candidates =
    process.platform === "win32"
      ? [
          path.join(
            process.env.APPDATA ?? path.join(homeDir, "AppData", "Roaming"),
            "npm",
            "node_modules",
            "@openai",
            "codex",
            "node_modules",
            "@openai",
            `codex-win32-${process.arch}`,
            "vendor",
            process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc",
            "bin",
            "codex.exe",
          ),
          ...findWinPaseo(["providers", "codex", "codex.exe"]),
          ...findWinPaseo(["npm-global", "codex.cmd"]),
          path.join(homeDir, ".local", "opt", "codex", "codex.exe"),
          path.join(homeDir, ".local", "opt", "codex", "codex.cmd"),
        ]
      : [
          path.join(homeDir, ".local", "opt", "codex", "paseo-codex"),
          path.join(homeDir, ".npm-global", "bin", "codex"),
          "/opt/homebrew/bin/codex",
          "/usr/local/bin/codex",
          path.join(homeDir, ".local", "bin", "codex"),
        ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "codex";
}

// Safeguard: if a derived provider (`extends: "codex"`) inherits command from a built-in codex
// that is bound to a remote Codex source, detect relay or custom isolated CODEX_HOME and pass
// straight through to the local codex binary without touching the remote source.
function shouldPassthroughToLocalCodex() {
  if (process.env.PASEO_CODEX_SOURCE_BYPASS === "1") return true;
  if (process.env.PASEO_CODEX_SOURCE_FOR_BUILTIN === "0") return false;
  if (process.env.OPENAI_BASE_URL || process.env.OPENAI_API_KEY) return true;
  if (process.env.PASEO_CODEX_SOURCE_FOR_BUILTIN === "1" && process.env.CODEX_HOME) {
    const defaultCodexHome = path.resolve(path.join(homedir(), ".codex"));
    if (path.resolve(process.env.CODEX_HOME) !== defaultCodexHome) {
      return true;
    }
  }
  return false;
}

const usePaseo = process.env.PASEO_CODEX_SOURCE_TRANSPORT === "paseo";
if (!usePaseo && shouldPassthroughToLocalCodex()) {
  const localBin = resolveLocalCodexBinary();
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (/^(paseo_codex_source_|paseo_original_command$)/i.test(key)) {
      delete childEnv[key];
    }
  }
  const child = spawn(localBin, process.argv.slice(2), {
    stdio: "inherit",
    env: childEnv,
  });
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.once(sig, () => child.kill(sig));
  }
  child.on("error", (err) => {
    process.stderr.write(`Failed to start local Codex process (${localBin}): ${err.message}\n`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 1);
  });
} else {
  const sourceServer = process.env.PASEO_CODEX_SOURCE_SERVER;
  const provider = process.env.PASEO_CODEX_SOURCE_PROVIDER;
  const home = process.env.PASEO_HOME || path.join(homedir(), ".paseo");
  const sshOptions = [
    "-T",
    "-oBatchMode=yes",
    "-oStrictHostKeyChecking=yes",
    "-oConnectTimeout=8",
    "-oExitOnForwardFailure=yes",
    "-oServerAliveInterval=15",
    "-oServerAliveCountMax=2",
    "-oProxyCommand=none",
    "-oProxyJump=none",
  ];
  const exec = promisify(execFile);
  const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
  const isolatedEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^(http_proxy|https_proxy|all_proxy|openai_api_key|openai_base_url|codex_api_key|codex_access_token|codex_exec_server_.*|paseo_codex_source_.*|paseo_original_command)$/i.test(
          name,
        ),
    ),
  );
  let sshHost;
  let pendingSourceDirectory;
  let executor;
  let executorHome;
  let app;
  let creatingExecutorHome;
  let creatingSourceDirectory;
  let idleTracker;
  let stopping;
  const lifetime = new AbortController();

  function waitForLine(lines, childProc, prefix) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => complete(new Error("Timed out connecting to Codex source host.")), 15_000);
      const onLine = (line) => {
        if (line.startsWith(prefix)) complete(null, line.slice(prefix.length));
      };
      const onExit = () => complete(new Error("Codex source host process exited unexpectedly."));
      function complete(error, value) {
        clearTimeout(timeout);
        lines.off("line", onLine);
        childProc.off("error", complete);
        childProc.off("close", onExit);
        if (error) reject(error);
        else resolve(value);
      }
      lines.on("line", onLine);
      childProc.once("close", onExit);
      childProc.once("error", complete);
    });
  }

  async function route() {
    let routes;
    try {
      routes = JSON.parse(
        await readFile(
          path.join(home, "plugin-data", "provider-accounts", "codex-source-routes.json"),
          "utf8",
        ),
      );
    } catch {
      throw new Error(
        "The target host has no SSH route configured for the selected source host. Open SSH Routes in Provider Accounts to add one.",
      );
    }
    if (
      !safeId.test(sourceServer ?? "") ||
      !safeId.test(provider ?? "") ||
      !Object.hasOwn(routes, sourceServer)
    ) {
      throw new Error(
        "The target host has no SSH route configured for the selected Codex source host. Add it in SSH Routes.",
      );
    }
    const entry = routes[sourceServer];
    if (
      typeof entry.sshHost !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._@:-]*$/.test(entry.sshHost)
    ) {
      throw new Error("Invalid Codex source SSH route configuration (sshHost).");
    }
    for (const key of ["container", "containerUser"]) {
      if (typeof entry[key] !== "string" || !safeId.test(entry[key])) {
        throw new Error(`Invalid Codex source SSH route configuration (${key}).`);
      }
    }
    for (const key of ["volumeHome", "containerHome"]) {
      if (
        typeof entry[key] !== "string" ||
        !/^\/[a-zA-Z0-9_./-]+$/.test(entry[key]) ||
        path.posix.normalize(entry[key]) !== entry[key]
      ) {
        throw new Error(`Invalid Codex source SSH route configuration (${key}).`);
      }
    }
    if (!/^\d+:\d+$/.test(entry.owner)) throw new Error("Invalid Codex source container UID:GID configuration.");
    return entry;
  }

  const sshBin =
    process.platform === "win32"
      ? [
          path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe"),
          "C:\\Program Files\\Git\\usr\\bin\\ssh.exe",
        ].find((c) => existsSync(c)) ?? "ssh"
      : existsSync("/usr/bin/ssh")
        ? "/usr/bin/ssh"
        : "ssh";

  async function runSsh(command, operation, cacheVersion = false) {
    try {
      return await runSourceSshCommand(
        { home, sshHost, versionKey: cacheVersion ? command : null },
        async (control) => {
          const { stdout } = await exec(
            sshBin,
            [...sshOptions, ...control, "-oClearAllForwardings=yes", sshHost, command],
            {
              env: isolatedEnv,
              timeout: 15_000,
            },
          );
          return stdout;
        },
      );
    } catch (error) {
      if (!error.cmd) throw error;
      const detail =
        error.stderr?.trim().slice(-1200) ||
        (error.killed
          ? "SSH command timed out."
          : `SSH exited with ${error.code ?? error.signal}.`);
      throw new Error(`${operation} on ${sshHost}: ${detail}`, { cause: error });
    }
  }

  async function write(stream, line) {
    if (!stream.write(`${line}\n`)) await once(stream, "drain");
  }

  function stop() {
    stopping ??= cleanup();
    return stopping;
  }

  async function cleanup() {
    idleTracker?.dispose();
    lifetime.abort();
    executor?.kill();
    app?.stdin.end();
    app?.kill();
    await Promise.allSettled([creatingExecutorHome, creatingSourceDirectory]);
    if (executorHome) await rm(executorHome, { recursive: true, force: true });
    if (pendingSourceDirectory) {
      await runSsh(
        removeSourceDirectory(pendingSourceDirectory),
        "Removing the Codex socket directory",
      ).catch(() => {});
    }
  }

  async function main() {
    const args = process.argv.slice(2);
    const version = args.length === 1 && args[0] === "--version";
    const quota = process.env.PASEO_CODEX_SOURCE_QUOTA_PROBE === "1";
    if (!version && args[0] !== "app-server") {
      throw new Error("This provider launches Codex app-server from the selected source host.");
    }
    const environmentId =
      usePaseo || (!version && !quota)
        ? (await readFile(path.join(home, "server-id"), "utf8")).trim()
        : null;
    if (environmentId !== null && (!safeId.test(environmentId) || environmentId === sourceServer)) {
      throw new Error("Invalid Codex source host and execution host configuration.");
    }

    async function connectPaseo(mode, executorPort) {
      const { connectPaseoCodexTarget } = await import("./codex-paseo-target.mjs");
      return connectPaseoCodexTarget({
        home,
        sourceId: sourceServer,
        targetId: environmentId,
        providerId: provider,
        coordinatorId: process.env.PASEO_CODEX_SOURCE_COORDINATOR,
        mode,
        executorPort,
        signal: lifetime.signal,
      });
    }

    if (usePaseo && (version || quota)) {
      app = await connectPaseo(version ? "version" : "quota");
      if (!version) process.stdin.pipe(app.stdin);
      let versionLine = "";
      let received = false;
      for await (const chunk of app.stdout) {
        received ||= chunk.length > 0;
        if (version) {
          versionLine += chunk.toString("utf8");
          if (versionLine.length > 2048) throw new Error("Invalid Paseo Codex version response.");
        } else if (!process.stdout.write(chunk)) {
          await once(process.stdout, "drain");
        }
      }
      const error = await app.finished;
      if (error) throw error;
      if (!received || (version && !versionLine.trim()))
        throw new Error("The Paseo Codex source returned no response.");
      if (version) process.stdout.write(versionLine);
      return;
    }

    const settings = usePaseo ? null : await route();
    sshHost = settings?.sshHost;
    const sourceHome = settings && `${settings.containerHome}/.paseo`;
    const containerExec = settings && [
      "docker",
      "exec",
      "-i",
      "-u",
      settings.containerUser,
      "-w",
      settings.containerHome,
      "-e",
      `HOME=${settings.containerHome}`,
      settings.container,
    ];
    if (version) {
      const result = await runSsh(
        shell([
          ...containerExec,
          "sh",
          "-c",
          'if [ -x "$HOME/.local/opt/codex/paseo-codex" ]; then exec "$HOME/.local/opt/codex/paseo-codex" --version; else exec codex --version; fi',
        ]),
        "Checking the source Codex version",
        true,
      );
      process.stdout.write(result);
      return;
    }
    if (quota) {
      // The quota reader only exchanges account RPCs. It needs the source login but no executor.
      const bridge = await readFile(new URL("./codex-source-bridge.cjs", import.meta.url), "utf8");
      if (stopping) return;
      const start = shell([...containerExec, "node", "-e", bridge, "--", "quota", sourceHome, sourceServer, provider, "app-server"]);
      app = spawn(sshBin, [...sshOptions, "-oClearAllForwardings=yes", sshHost, start], {
        env: isolatedEnv, stdio: ["pipe", "inherit", "inherit"],
      });
      app.stdin.on("error", () => {});
      process.stdin.pipe(app.stdin);
      const [code] = await once(app, "close");
      if (code !== 0 && !stopping) throw new Error("The source account quota probe failed.");
      return;
    }

    const authToken = randomBytes(32).toString("base64url");
    const digest = createHash("sha256").update(authToken).digest("hex");
    if (stopping) return;
    creatingExecutorHome = mkdtemp(path.join(tmpdir(), "paseo-codex-exec-"));
    executorHome = await creatingExecutorHome;
    if (stopping) return;
    const localExecutor = resolveLocalCodexBinary(settings?.executor);
    function startExecutor(command, prefix = []) {
      executor = spawn(
        command,
        [
          ...prefix,
          "exec-server",
          "--listen",
          "ws://127.0.0.1:0",
          "--ws-auth",
          "capability-token",
          "--ws-token-sha256",
          digest,
        ],
        { env: { ...isolatedEnv, CODEX_HOME: executorHome }, stdio: ["pipe", "pipe", "inherit"] },
      );
      const lines = createInterface({ input: executor.stdout });
      return waitForLine(lines, executor, "ws://127.0.0.1:");
    }
    const port = await startExecutor(localExecutor).catch(async (error) => {
      if (error.code !== "ENOENT" || localExecutor !== "codex") throw error;
      // A staged launcher can run without the plugin or its npm dependencies.
      const cli = fileURLToPath(
        new URL("../node_modules/@openai/codex/bin/codex.js", import.meta.url),
      );
      if (existsSync(cli)) return startExecutor(process.execPath, [cli]);
      const helper = new URL("./codex-executor.mjs", import.meta.url);
      if (existsSync(helper)) {
        const { restoreCachedExecutor } = await import(helper.href);
        const restored = await restoreCachedExecutor(home, lifetime.signal);
        if (restored) return startExecutor(process.execPath, [restored]);
      }
      throw new Error(
        "Codex CLI is missing on the target host. Install Codex CLI on the target and retry.",
        { cause: error },
      );
    });
    if (!/^\d+$/.test(port)) throw new Error("Codex executor did not return a valid port.");
    async function startBridgeConnection(retry) {
      const suffix = `codex-link-${randomBytes(8).toString("hex")}`;
      const sourceDirectory = `${sourceHome}/${suffix}`;
      const absoluteRemoteDirectory = `${settings.volumeHome}/.paseo/${suffix}`;
      const remoteSocket = `${absoluteRemoteDirectory}/s`;
      if (Buffer.byteLength(remoteSocket) >= 108) throw new Error("Codex SSH socket path is too long.");
      const makeDirectory = shell([...containerExec, "node", "-e", CREATE_SOURCE_DIRECTORY, sourceDirectory]);
      if (stopping) return;
      creatingSourceDirectory = runSsh(makeDirectory, "Creating the private Codex socket directory");
      await creatingSourceDirectory;
      pendingSourceDirectory = absoluteRemoteDirectory;
      if (stopping) return;

      const bridge = await readFile(new URL("./codex-source-bridge.cjs", import.meta.url), "utf8");
      if (stopping) return;
      const startBridge = shell([
        ...containerExec,
        "node",
        "-e",
        bridge,
        "--",
        `${sourceDirectory}/s`,
        sourceHome,
        sourceServer,
        provider,
        ...args,
      ]);
      const command = [
        shell(["chmod", "600", remoteSocket]),
        shell(["chown", settings.owner, remoteSocket]),
        startBridge,
      ].join(" && ");
      app = spawn(
        sshBin,
        [
          ...sshOptions,
          "-oControlMaster=no",
          "-oControlPath=none",
          "-oClearAllForwardings=no",
          "-R",
          `${remoteSocket}:127.0.0.1:${port}`,
          sshHost,
          withSourceDirectoryCleanup(absoluteRemoteDirectory, command),
        ],
        { env: isolatedEnv, stdio: ["pipe", "pipe", "pipe"] },
      );
      const upstream = createInterface({ input: app.stdout, crlfDelay: Infinity });
      const child = app;
      let bridgePort;
      let stderr = "";
      const capture = (chunk) => { stderr = (stderr + chunk).slice(-2048); };
      app.stderr.on("data", capture);
      app.stderr.pipe(process.stderr, { end: false });
      try {
        bridgePort = await waitForLine(upstream, app, "paseo-exec-port:");
      } catch (error) {
        if (!retry || stopping || !isTransientSshDisconnect(app.exitCode, stderr)) throw error;
        upstream.close();
        await runSsh(removeSourceDirectory(absoluteRemoteDirectory), "Removing the Codex socket directory").catch(() => {});
        pendingSourceDirectory = undefined;
        await delay(350 + Math.random() * 350);
        if (stopping) return;
        return await startBridgeConnection(false);
      } finally {
        child.stderr.off("data", capture);
      }
      if (!/^\d+$/.test(bridgePort)) throw new Error("The selected source host did not return a valid port.");
      pendingSourceDirectory = undefined;
      return { upstream, bridgePort };
    }
    async function startPaseoConnection() {
      app = await connectPaseo("app", Number(port));
      const upstream = createInterface({ input: app.stdout, crlfDelay: Infinity });
      return { upstream, bridgePort: app.bridgePort };
    }
    const connection = usePaseo ? await startPaseoConnection() : await startBridgeConnection(true);
    if (!connection || stopping) return;
    const { upstream, bridgePort } = connection;

    const requests = new Map();
    const listingRequests = new Set();
    const modelListRequests = new Set();
    const modelServiceTiers = new Map();
    let defaultModelId = null;
    const threadModels = new Map();
    const pendingThreadModels = new Map();
    const creatingThreads = new Map();
    const threads = new Map();

    const pendingTurns = new Map();
    const activeModels = new Map();
    const allowFallback = process.env.PASEO_CODEX_CAPACITY_FALLBACK !== "0";
    let expectedEmail = process.env.PASEO_ACCOUNT_EMAIL?.trim().toLowerCase();
    let capacity;

    async function verifySourceAccount() {
      const { account } = await rpc("account/read", { refreshToken: false });
      if (account?.type !== "chatgpt") {
        throw new Error("Sign in to ChatGPT for this Codex account on the source host.");
      }
      const email = account.email?.trim().toLowerCase();
      if (expectedEmail && expectedEmail !== email) {
        throw new Error("Source Codex account changed. Verify the login and send the account again.");
      }
      expectedEmail ||= email;
      capacity ??= createSourceCapacity({ home, sourceServer, provider, email });
    }

    function warn(threadId, message) {
      return write(process.stdout, JSON.stringify({ method: "warning", params: { threadId, message } }));
    }

    async function observeTurnReply(message) {
      const pending = pendingTurns.get(message.id);
      if (!pending) return;
      pendingTurns.delete(message.id);
      if (!message.error) {
        pending.turnId = message.result?.turn?.id;
        return;
      }
      if (activeModels.get(pending.threadId) === pending) activeModels.delete(pending.threadId);
      if (await capacity.record(pending.model, message.error)) {
        await warn(pending.threadId, pending.model + " is at capacity on the source host.");
      }
    }

    async function observeTurn(message) {
      if (!message.method) return observeTurnReply(message);
      if (message.method !== "error" && message.method !== "turn/completed") return;
      const { threadId, turnId, turn, error } = message.params ?? {};
      const active = activeModels.get(threadId);
      const id = turnId ?? turn?.id;
      if (!active || (active.turnId && id && active.turnId !== id)) return;
      if (message.method === "turn/completed") {
        activeModels.delete(threadId);
        if (turn?.status === "completed" && active.warned) await capacity.recovered(active.model);
      }
      if (await capacity.record(active.model, error ?? turn?.error)) {
        if (!active.warned) {
          active.warned = true;
          await warn(threadId, active.model + " is at capacity on the source host. " +
            (allowFallback ? "The next turn will look for a compatible model on the same account."
              : "Choose another available model on this account or try again later."));
        }
      }
    }

    async function prepareTurn(message, requested) {
      await verifySourceAccount();
      const params = message.params;
      const model = allowFallback && requested
        ? await capacity.select(params, requested, async () =>
            (await rpc("model/list", { includeHidden: false })).data)
        : requested;
      if (model !== requested) {
        await warn(params.threadId, requested + " is at capacity. Using " + model +
          " for this turn on the same source account.");
      }
      if (allowFallback && model) {
        params.model = model;
        if (params.collaborationMode?.settings) params.collaborationMode.settings.model = model;
      }
      const active = { threadId: params.threadId, model };
      activeModels.set(params.threadId, active);
      pendingTurns.set(message.id, active);
    }

    function modelSupportsServiceTier(modelId, tierId) {
      const tiers =
        (modelId ? modelServiceTiers.get(modelId) : null) ??
        (defaultModelId ? modelServiceTiers.get(defaultModelId) : null);
      return Boolean(tiers && tiers.has(tierId));
    }

    function sanitizeUnsupportedFlexParams(params, targetModel) {
      let next = params;
      if (
        typeof next.serviceTier === "string" &&
        next.serviceTier.trim().toLowerCase() === "flex" &&
        !modelSupportsServiceTier(targetModel, "flex")
      ) {
        next = { ...next, serviceTier: "default" };
      }
      if (
        next.config &&
        typeof next.config === "object" &&
        !Array.isArray(next.config) &&
        typeof next.config.service_tier === "string" &&
        next.config.service_tier.trim().toLowerCase() === "flex" &&
        !modelSupportsServiceTier(targetModel, "flex")
      ) {
        next = { ...next, config: { ...next.config, service_tier: "default" } };
      }
      return next;
    }
    const bindingsDirectory = path.join(
      home,
      "plugin-data",
      "provider-accounts",
      "codex-source-threads",
      sourceServer,
      provider,
    );

    function bindingPath(threadId) {
      if (typeof threadId !== "string" || !safeId.test(threadId)) {
        throw new Error("Invalid Codex thread ID.");
      }
      return path.join(bindingsDirectory, `${threadId}.json`);
    }

    async function readThreadBinding(threadId) {
      if (threads.has(threadId)) return threads.get(threadId);
      const file = bindingPath(threadId);
      try {
        const binding = JSON.parse(await readFile(file, "utf8"));
        if (binding.environmentId !== environmentId || !path.isAbsolute(binding.cwd)) {
          throw new Error("Local workspace binding does not match this Codex thread.");
        }
        threads.set(threadId, binding);
        return binding;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        return null;
      }
    }

    async function rememberThread(threadId, binding) {
      const destination = bindingPath(threadId);
      await mkdir(bindingsDirectory, { recursive: true, mode: 0o700 });
      const temporary = `${destination}.${randomBytes(8).toString("hex")}.pending`;
      try {
        await writeFile(temporary, JSON.stringify(binding), { mode: 0o600, flag: "wx" });
        await rename(temporary, destination);
      } finally {
        await rm(temporary, { force: true });
      }
      threads.set(threadId, binding);
    }
    let requestNumber = 0;
    async function rpc(method, params) {
      const id = `paseo-codex-source:${++requestNumber}`;
      let timer;
      try {
        const reply = new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`${method} timed out on the selected source host.`)), 15_000);
          requests.set(id, resolve);
        });
        await write(app.stdin, JSON.stringify({ id, method, params }));
        const result = await reply;
        if (result.error) {
          const rpcError = new Error(result.error.message ?? `${method} failed on the source host.`);
          rpcError.rpcCode = result.error.code;
          throw rpcError;
        }
        return result.result;
      } finally {
        clearTimeout(timer);
        requests.delete(id);
      }
    }

    let initializedComplete = false;
    let resolveIdleClose;
    const idleClosed = new Promise((resolve) => {
      resolveIdleClose = resolve;
    });

    async function canReclaimIdle() {
      if (!initializedComplete) return true;
      let loaded;
      try {
        loaded = await rpc("thread/loaded/list", {});
      } catch (error) {
        if (
          error?.rpcCode === -32601 ||
          /method not found|unknown method/i.test(String(error?.message ?? ""))
        ) {
          return true;
        }
        return false;
      }
      const loadedIds = Array.isArray(loaded?.data)
        ? loaded.data.filter((id) => typeof id === "string" && id)
        : [];
      const threadIds = new Set([...threads.keys(), ...loadedIds]);
      for (const threadId of threadIds) {
        try {
          const response = await rpc("thread/backgroundTerminals/list", { threadId });
          if (
            (Array.isArray(response?.data) && response.data.length > 0) ||
            (response?.nextCursor !== undefined && response?.nextCursor !== null)
          ) {
            return false;
          }
        } catch (error) {
          if (
            error?.rpcCode === -32601 ||
            /method not found|unknown method/i.test(String(error?.message ?? ""))
          ) {
            return true;
          }
          return false;
        }
      }
      return true;
    }

    idleTracker = createCodexSourceIdleTracker({
      idleTimeoutMs: resolveCodexSourceIdleTimeoutMs(),
      canReclaim: canReclaimIdle,
      onIdle: async () => {
        await stop();
        resolveIdleClose?.();
      },
    });

    const belongsToExecutionHost = (thread) =>
      thread?.environments?.some((item) => item.environmentId === environmentId);

    const startupAndReplies = async () => {
      for await (const line of upstream) {
        const parsed = JSON.parse(line);
        const resolve = requests.get(parsed.id);
        if (resolve) {
          resolve(parsed);
          continue;
        }
        idleTracker.onServerMessage(parsed);
        if (!parsed.method || parsed.method === "error" || parsed.method === "turn/completed") {
          await observeTurn(parsed);
        }
        if (modelListRequests.delete(parsed.id) && Array.isArray(parsed.result?.data)) {
          for (const entry of parsed.result.data) {
            if (!entry || typeof entry !== "object") continue;
            const tierIds = new Set(
              Array.isArray(entry.serviceTiers)
                ? entry.serviceTiers
                    .map((tier) =>
                      typeof tier?.id === "string" ? tier.id.trim().toLowerCase() : "",
                    )
                    .filter(Boolean)
                : [],
            );
            if (typeof entry.id === "string" && entry.id) {
              modelServiceTiers.set(entry.id, tierIds);
              if (entry.isDefault) defaultModelId = entry.id;
            }
            if (typeof entry.model === "string" && entry.model) {
              modelServiceTiers.set(entry.model, tierIds);
              if (entry.isDefault && !defaultModelId) defaultModelId = entry.model;
            }
          }
        }
        if (pendingThreadModels.has(parsed.id)) {
          const pendingModel = pendingThreadModels.get(parsed.id);
          pendingThreadModels.delete(parsed.id);
          const resolvedThreadId = parsed.result?.thread?.id;
          const resolvedModel =
            (typeof parsed.result?.model === "string" && parsed.result.model.trim()) ||
            (typeof parsed.result?.thread?.model === "string" &&
              parsed.result.thread.model.trim()) ||
            pendingModel;
          if (typeof resolvedThreadId === "string" && resolvedModel) {
            threadModels.set(resolvedThreadId, resolvedModel);
          }
        }
        const binding = creatingThreads.get(parsed.id);
        if (binding) {
          creatingThreads.delete(parsed.id);
          if (parsed.result?.thread) {
            const thread = parsed.result.thread;
            if (!belongsToExecutionHost(thread)) {
              throw new Error("Source Codex did not confirm the selected execution host.");
            }
            await rememberThread(thread.id, binding);
          }
        }
        if (listingRequests.delete(parsed.id) && Array.isArray(parsed.result?.data)) {
          const visible = await Promise.all(
            parsed.result.data.map(
              async (thread) =>
                belongsToExecutionHost(thread) || Boolean(await readThreadBinding(thread.id)),
            ),
          );
          parsed.result.data = parsed.result.data.filter((_, index) => visible[index]);
          await write(process.stdout, JSON.stringify(parsed));
        } else {
          await write(process.stdout, line);
        }
      }
      if (usePaseo) {
        const error = await app.finished;
        if (error) throw error;
        if (stopping) return;
      }
      throw new Error("Disconnected from the selected Codex source host.");
    };

    async function worktree(threadId, params) {
      let root = params.cwd;
      if (threadId) {
        let binding = await readThreadBinding(threadId);
        if (!binding) {
          const { thread } = await rpc("thread/read", { threadId, includeTurns: false });
          if (!belongsToExecutionHost(thread)) {
            throw new Error("The target host has no workspace record for this Codex conversation.");
          }
          binding = { environmentId, cwd: thread.cwd };
          await rememberThread(threadId, binding);
        }
        root ||= binding.cwd;
      }
      if (typeof root !== "string" || !path.isAbsolute(root) || !(await stat(root)).isDirectory()) {
        throw new Error("Codex working directory is unavailable on the target host.");
      }
      return {
        environmentId,
        cwd: root,
        runtimeWorkspaceRoots: params.runtimeWorkspaceRoots ?? [root],
      };
    }

    async function replyWithRequestError(id, error) {
      const payload = { id, error: { code: -32000, message: error.message } };
      idleTracker?.onServerMessage(payload);
      await write(process.stdout, JSON.stringify(payload));
    }

    async function forwardRequest(message, originalLine) {
      let request;
      try {
        // The source app-server serializes images on the source host, outside the
        // filesystem of this executor. Send bytes while the local file is available.
        request = await prepareCodexSourceRequest(message);
        if (request.method === "turn/start") {
          const params = request.params;
          await prepareTurn(request, params.model || params.collaborationMode?.settings?.model ||
            threadModels.get(params.threadId) || defaultModelId);
        }
      } catch (error) {
        await replyWithRequestError(message.id, error);
        return;
      }
      await write(
        app.stdin,
        request === message && originalLine ? originalLine : JSON.stringify(request),
      );
    }

    const sendRequests = async () => {
      const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
      for await (const line of input) {
        const message = JSON.parse(line);
        idleTracker.onClientMessage(message);
        if (message.method === "initialize") {
          const params = message.params ?? {};
          message.params = {
            ...params,
            capabilities: { ...params.capabilities, experimentalApi: true },
          };
          await write(app.stdin, JSON.stringify(message));
          continue;
        }
        if (message.method === "initialized") {
          await write(app.stdin, line);
          await verifySourceAccount();
          await rpc("environment/add", {
            environmentId,
            execServerUrl: `ws://127.0.0.1:${bridgePort}`,
            authBearerToken: authToken,
          });
          initializedComplete = true;
          continue;
        }
        if (
          ["thread/start", "thread/resume", "thread/fork", "turn/start"].includes(message.method)
        ) {
          try {
            const params = message.params ?? {};
            const selected = await worktree(params.threadId, params);
            const explicitModel =
              typeof params.model === "string" && params.model.trim() ? params.model.trim() : null;
            const targetModel =
              explicitModel ||
              (params.threadId ? threadModels.get(params.threadId) : null) ||
              defaultModelId;
            if (params.threadId && explicitModel) {
              threadModels.set(params.threadId, explicitModel);
            }
            if (
              (message.method === "thread/start" ||
                message.method === "thread/fork" ||
                message.method === "thread/resume") &&
              message.id !== undefined &&
              targetModel
            ) {
              pendingThreadModels.set(message.id, targetModel);
            }
            message.params = { ...params, cwd: selected.cwd, environments: [selected] };
            if (message.method === "thread/start" || message.method === "thread/fork") {
              creatingThreads.set(message.id, { environmentId, cwd: selected.cwd });
            }
            if (params.config?.mcp_servers) {
              const { mcp_servers: _localMcpServers, ...rest } = params.config;
              message.params.config = rest;
            }
            message.params = sanitizeUnsupportedFlexParams(message.params, targetModel);
            await forwardRequest(message);
          } catch (error) {
            await replyWithRequestError(message.id, error);
          }
          continue;
        }
        if (message.method === "model/list" && message.id !== undefined) {
          modelListRequests.add(message.id);
        }
        if (message.method === "thread/list") listingRequests.add(message.id);
        await forwardRequest(message, line);
      }
    };

    app.stdin.on("error", () => {});
    executor.stdin.on("error", () => {});
    await Promise.race([
      idleClosed,
      startupAndReplies(),
      sendRequests(),
      once(executor, "exit").then(() => {
        throw new Error("The local Codex executor process exited on the target host.");
      }),
    ]);
  }

  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.once(sig, () => void stop().finally(() => process.exit(0)));
  }
  let result = 0;
  try {
    await main();
  } catch (error) {
    if (!stopping) {
      process.stderr.write(`Codex source connection failed: ${error.message}\n`);
      result = 1;
    }
  } finally {
    await stop();
  }
  process.exit(result);
}
