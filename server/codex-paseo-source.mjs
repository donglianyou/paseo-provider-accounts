import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";

const { resolveSourceProfile } = createRequire(import.meta.url)("./codex-source-bridge.cjs");
const MAX_FRAME = 32 * 1024;
const MAX_INPUT = 32 * 1024 * 1024;
const validId = (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value);
const validRpcId = (value) =>
  Number.isSafeInteger(value) || (typeof value === "string" && value.length <= 256);
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const pick = (value, keys) =>
  Object.fromEntries(
    keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]),
  );
const workspaceMethods = new Set(["thread/start", "thread/resume", "thread/fork", "turn/start"]);
const threadMethods = new Set([
  "thread/read",
  "thread/turns/list",
  "thread/items/list",
  "thread/archive",
  "thread/unarchive",
  "thread/rollback",
  "thread/backgroundTerminals/list",
  "thread/backgroundTerminals/terminate",
  "thread/compact/start",
  "thread/goal/set",
  "thread/goal/get",
  "thread/goal/clear",
  "turn/interrupt",
  "turn/steer",
]);
const approvals = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/tool/requestUserInput",
  "item/permissions/requestApproval",
]);
const configKeys = [
  "service_tier",
  "approval_policy",
  "sandbox_mode",
  "sandbox_workspace_write",
  "web_search",
  "model_reasoning_effort",
];

function ownsEnvironment(value, targetId) {
  return Array.isArray(value) && value.length === 1 && value[0]?.environmentId === targetId;
}

// Codex 0.169 returns null for unloaded environments and [] on resume or fork.
// Only a source-confirmed creation can establish a durable owner. A target path
// or target-supplied thread ID alone is never evidence of ownership.
function threadBindings({ home, sourceId, providerId, targetId, accountHome, email }) {
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  const namespace = digest(JSON.stringify([sourceId, providerId, accountHome, email]));
  const directory = path.join(
    home,
    "plugin-data",
    "provider-accounts",
    "codex-paseo-threads",
    namespace,
  );
  const file = (id) => path.join(directory, digest(id) + ".json");

  async function read(threadId) {
    try {
      const row = JSON.parse(await readFile(file(threadId), "utf8"));
      if (row?.threadId === threadId && row.targetId === targetId && typeof row.cwd === "string")
        return row;
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    return null;
  }

  async function remember(threadId, cwd) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(file(threadId), JSON.stringify({ targetId, threadId, cwd }), {
        flag: "wx",
        mode: 0o600,
      });
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      return Boolean(await read(threadId));
    }
  }

  async function admit(thread, request) {
    if (!validId(thread?.id)) return false;
    const current = thread.environments;
    const missing = current == null || (Array.isArray(current) && current.length === 0);
    if (!missing && !ownsEnvironment(current, targetId)) return false;
    if (request?.method === "thread/start" || request?.method === "thread/fork") {
      if (request.method === "thread/start" && missing) return false;
      if (request.method === "thread/fork" && thread.id === request.threadId) return false;
      if (!(await remember(thread.id, request.workspace.cwd))) return false;
      if (missing) thread.environments = [request.workspace];
      return true;
    }
    if (!missing) return true;
    const record = await read(thread.id);
    if (!record) return false;
    const cwd = record.cwd;
    thread.environments = [{ environmentId: targetId, cwd, runtimeWorkspaceRoots: [cwd] }];
    return true;
  }
  return { namespace, admit };
}

function safeWorkspace(params, targetId) {
  if (!ownsEnvironment(params.environments, targetId)) return null;
  const workspace = params.environments[0];
  const cwd = workspace.cwd;
  if (
    typeof cwd !== "string" ||
    !(path.posix.isAbsolute(cwd) || path.win32.isAbsolute(cwd)) ||
    params.cwd !== cwd ||
    params.path != null ||
    params.history != null ||
    params.modelProvider != null
  )
    return null;
  const selected = pick(params, [
    "threadId",
    "cwd",
    "model",
    "approvalPolicy",
    "approvalsReviewer",
    "sandbox",
    "sandboxPolicy",
    "developerInstructions",
    "ephemeral",
    "excludeTurns",
    "input",
    "effort",
    "serviceTier",
    "collaborationMode",
    "outputSchema",
    "summary",
    "personality",
    "beforeTurnId",
    "persistExtendedHistory",
  ]);
  selected.environments = [pick(workspace, ["environmentId", "cwd", "runtimeWorkspaceRoots"])];
  if (params.config != null) {
    if (
      !object(params.config) ||
      Object.keys(params.config).some((key) =>
        /^(?:model_provider|openai_base_url|chatgpt_base_url|profile|hooks?|notify|shell_environment_policy)/.test(
          key,
        ),
      )
    )
      return null;
    // Paseo injects both mcp_servers and mcp_servers.<name>. Neither belongs on the source.
    selected.config = pick(params.config, configKeys);
  }
  return selected;
}

function validInput(input) {
  return (
    Array.isArray(input) &&
    input.every(
      (item) =>
        (item?.type === "text" && typeof item.text === "string") ||
        (item?.type === "image" &&
          typeof item.url === "string" &&
          item.url.startsWith("data:image/")),
    )
  );
}

function write(stream, bytes) {
  return new Promise((resolve, reject) => {
    stream.write(bytes, (error) => (error ? reject(error) : resolve()));
  });
}

// The authenticated transport supplies both identities. No request may pick a host, a binary,
// an account directory or a different executor after this point.
export async function openCodexSource({ home, sourceId, targetId, providerId, mode, send }) {
  if (
    ![sourceId, targetId, providerId].every(validId) ||
    sourceId === targetId ||
    !["app", "quota", "version"].includes(mode)
  ) {
    throw new Error("Invalid Paseo Codex source configuration.");
  }
  const { command, env, readSubscription } = resolveSourceProfile(home, sourceId, providerId, {
    strict: true,
  });
  const options = { cwd: env.CODEX_HOME, env, windowsHide: true };
  if (mode === "version") {
    const result = await promisify(execFile)(command[0], ["--version"], {
      ...options,
      timeout: 8000,
      maxBuffer: 4096,
    }).catch(() => {
      throw new Error("The source Codex version check failed.");
    });
    const version = result.stdout.trim();
    if (!/^codex(?:-cli)? [0-9][0-9a-zA-Z.+-]*$/.test(version))
      throw new Error("Invalid source Codex version.");
    await send({ type: "ready", port: 0 });
    await send({ type: "data", stream: 0, data: Buffer.from(version + "\n").toString("base64") });
    await send({ type: "close" });
    return { receive() {}, close() {} };
  }

  let port = 0;
  let nextStream = 0;
  let nextRequest = 0;
  let bindings = null;
  let adding = false;
  let bound = false;
  let closed = false;
  let inputEnded = false;
  let child;
  const sockets = new Map();
  const requests = new Map();
  const questions = new Set();
  const threads = new Set();
  const decoder = new StringDecoder("utf8");
  let input = "";
  const server =
    mode === "app"
      ? createServer((socket) => {
          if (closed || (!adding && !bound) || sockets.size >= 64) {
            socket.destroy();
            return;
          }
          const stream = ++nextStream;
          sockets.set(stream, socket);
          socket.on("error", () => socket.destroy());
          void relay(socket, stream).catch(fail);
        })
      : null;

  // A JSON line split across frames must stay contiguous even if an RPC is refused locally.
  let outbound = Promise.resolve();
  function enqueue(operation) {
    const result = outbound.then(operation);
    outbound = result.catch(() => {});
    return result;
  }

  async function close(error) {
    if (closed) return;
    closed = true;
    server?.close();
    for (const socket of sockets.values()) socket.destroy();
    sockets.clear();
    requests.clear();
    questions.clear();
    if (child && child.exitCode === null && child.signalCode === null) {
      child.stdin.destroy();
      child.kill();
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      timer.unref();
      child.once("exit", () => clearTimeout(timer));
    }
    await enqueue(() =>
      send({ type: "close", ...(error ? { error: "Source Codex session failed." } : {}) }),
    );
  }

  function fail() {
    void close(true).catch(() => {});
  }

  function sendBytes(stream, bytes) {
    return enqueue(async () => {
      for (let offset = 0; offset < bytes.length; offset += MAX_FRAME) {
        const data = bytes.subarray(offset, offset + MAX_FRAME).toString("base64");
        await send({ type: "data", stream, data });
      }
    });
  }

  async function relay(socket, stream) {
    await enqueue(() => send({ type: "connect", stream }));
    try {
      for await (const bytes of socket) await sendBytes(stream, bytes);
    } catch (error) {
      if (!socket.destroyed) throw error;
    } finally {
      if (sockets.delete(stream)) await enqueue(() => send({ type: "end", stream }));
    }
  }

  const reply = (message) => sendBytes(0, Buffer.from(JSON.stringify(message) + "\n"));
  const deny = (id) =>
    reply({ id, error: { code: -32602, message: "Request not permitted for this Codex source." } });
  async function admitThread(thread, request) {
    if (!bound || !bindings) return false;
    if (request?.method === "thread/fork" && !threads.has(request.threadId)) return false;
    if (!(await bindings.admit(thread, request))) {
      threads.delete(thread?.id);
      return false;
    }
    threads.add(thread.id);
    return true;
  }

  async function forward(request, afterCheck) {
    if (requests.size >= 256) throw new Error("Too many pending Codex requests.");
    const id = ++nextRequest;
    requests.set(id, {
      id: request.id,
      method: request.method,
      threadId: request.params?.threadId,
      workspace: request.params?.environments?.[0],
      afterCheck,
    });
    await write(child.stdin, JSON.stringify({ ...request, id }) + "\n");
  }

  async function environment(id, params) {
    if (
      adding ||
      bound ||
      !bindings ||
      params.environmentId !== targetId ||
      params.execServerUrl !== "ws://127.0.0.1:" + port ||
      typeof params.authBearerToken !== "string" ||
      !/^[a-zA-Z0-9_-]{43}$/.test(params.authBearerToken)
    )
      return deny(id);
    adding = true;
    return forward({
      id,
      method: "environment/add",
      params: pick(params, ["environmentId", "execServerUrl", "authBearerToken"]),
    });
  }

  async function threadRequest(id, method, params) {
    const needsWorkspace = workspaceMethods.has(method);
    if (!bound || (!needsWorkspace && !threadMethods.has(method))) return deny(id);
    if (method === "thread/start" ? params.threadId != null : !validId(params.threadId))
      return deny(id);
    if ((method === "turn/start" || method === "turn/steer") && !validInput(params.input))
      return deny(id);
    const selected = needsWorkspace
      ? safeWorkspace(params, targetId)
      : pick(params, [
          "threadId",
          "turnId",
          "expectedTurnId",
          "input",
          "includeTurns",
          "cursor",
          "limit",
          "sortDirection",
          "numTurns",
          "objective",
          "status",
          "tokenBudget",
          "processId",
          "clientUserMessageId",
          "itemsView",
        ]);
    if (!selected) return deny(id);
    const request = { id, method, params: selected };
    if (method !== "thread/start" && method !== "thread/read" && !threads.has(params.threadId)) {
      // A resumed session has no local cache. Verify ownership before *any* mutation.
      return forward(
        { id, method: "thread/read", params: { threadId: params.threadId, includeTurns: false } },
        request,
      );
    }
    return forward(request);
  }

  async function handleRequest(message) {
    if (!object(message)) throw new Error("Invalid Codex message.");
    const { id, method, params = {} } = message;
    if (!method && questions.delete(id)) {
      return write(child.stdin, JSON.stringify(pick(message, ["id", "result", "error"])) + "\n");
    }
    if (method === "initialized" && id === undefined)
      return write(child.stdin, '{"method":"initialized"}\n');
    if (!validRpcId(id)) return;
    if (!object(params)) return deny(id);
    if (method === "initialize")
      return forward({
        id,
        method,
        params: {
          clientInfo: { name: "paseo", version: "1.0" },
          capabilities: { experimentalApi: true },
        },
      });
    if (method === "account/read")
      return forward({ id, method, params: { refreshToken: params.refreshToken === true } });
    if (method === "account/rateLimits/read") return forward({ id, method, params: {} });
    if (mode === "quota" && method === "paseo/subscription/read") {
      return reply({ id, result: await readSubscription() });
    }
    if (mode !== "app") return deny(id);
    if (method === "environment/add") return environment(id, params);
    if (method === "config/read" || method === "getUserSavedConfig")
      return reply({ id, result: { config: {} } });
    if (method === "skills/list") return reply({ id, result: { data: [] } });
    if (
      ["model/list", "collaborationMode/list", "thread/list", "thread/loaded/list"].includes(method)
    ) {
      return forward({
        id,
        method,
        params: pick(params, [
          "cursor",
          "limit",
          "includeHidden",
          "archived",
          "cwd",
          "searchTerm",
          "sourceKinds",
          "sortKey",
          "sortDirection",
        ]),
      });
    }
    return threadRequest(id, method, params);
  }

  async function event(message) {
    const { id, method, params } = message;
    if (method === "account/rateLimits/updated") return reply(message);
    if (mode !== "app" || !bound) return;
    if (method === "thread/started" && !(await admitThread(params?.thread))) return;
    if (!threads.has(params?.threadId ?? params?.thread?.id)) return;
    if (id !== undefined) {
      if (!approvals.has(method)) return;
      questions.add(id);
    } else if (
      !/^(?:item|thread|turn)\//.test(method) &&
      method !== "error" &&
      method !== "serverRequest/resolved"
    )
      return;
    return reply(message);
  }

  async function handleResponse(message) {
    if (message.method) return event(message);
    const request = requests.get(message.id);
    if (!request) return;
    requests.delete(message.id);
    const { id, method, threadId, afterCheck } = request;
    const { result, error } = message;
    if (method === "environment/add") {
      adding = false;
      bound = !error;
    }
    if (error)
      return reply({
        id,
        error: { code: error.code ?? -32000, message: "Source Codex request failed." },
      });
    if (method === "account/read") {
      const account = result?.account;
      const next =
        account?.type === "chatgpt"
          ? threadBindings({
              home,
              sourceId,
              providerId,
              targetId,
              accountHome: await realpath(env.CODEX_HOME),
              email: typeof account.email === "string" ? account.email.trim().toLowerCase() : "",
            })
          : null;
      if (bound && bindings?.namespace !== next?.namespace)
        throw new Error("Source Codex account changed.");
      bindings = next;
      return reply({
        id,
        result: { account: bindings ? pick(account, ["type", "email", "planType"]) : null },
      });
    }
    if (method === "thread/list") {
      const visible = [];
      for (const thread of result.data ?? []) {
        if (await admitThread(thread)) visible.push(thread);
      }
      result.data = visible;
    } else if (method === "thread/loaded/list") {
      result.data = (result.data ?? []).filter((value) => threads.has(value));
    } else if (
      result?.thread ||
      ["thread/read", "thread/start", "thread/resume", "thread/fork"].includes(method)
    ) {
      const thread = result?.thread;
      if ((method === "thread/read" || method === "thread/resume") && thread?.id !== threadId)
        return deny(id);
      if (!(await admitThread(thread, request))) return deny(id);
      if (afterCheck) return forward(afterCheck);
    }
    return reply({ id, result });
  }

  async function readOutput() {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    for await (const line of lines) {
      if (closed) return;
      await handleResponse(JSON.parse(line));
    }
    await close(!inputEnded);
  }

  async function receive(frame) {
    if (closed) return;
    if (frame?.type === "close") return close();
    const { type, stream, data } = frame ?? {};
    if (!Number.isSafeInteger(stream) || stream < 0 || (stream && mode !== "app"))
      throw new Error("Invalid Codex stream.");
    if (type === "end") {
      if (stream === 0) {
        inputEnded = true;
        child.stdin.end();
      } else {
        sockets.get(stream)?.destroy();
        sockets.delete(stream);
      }
      return;
    }
    if (type !== "data" || typeof data !== "string" || data.length > 43692)
      throw new Error("Invalid Codex frame.");
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > MAX_FRAME || bytes.toString("base64") !== data)
      throw new Error("Invalid Codex frame.");
    if (stream) {
      const socket = sockets.get(stream);
      if (!socket) throw new Error("Unknown Codex stream.");
      return write(socket, bytes);
    }
    if (inputEnded) throw new Error("Codex input is closed.");
    input += decoder.write(bytes);
    if (input.length > MAX_INPUT) throw new Error("Codex input is too large.");
    let end;
    while ((end = input.indexOf("\n")) !== -1) {
      const line = input.slice(0, end);
      input = input.slice(end + 1);
      await handleRequest(JSON.parse(line));
    }
  }

  try {
    if (server) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      port = server.address().port;
      server.on("error", fail);
    }
    child = spawn(command[0], ["app-server"], { ...options, stdio: ["pipe", "pipe", "ignore"] });
    child.stdin.on("error", fail);
    await once(child, "spawn");
    child.on("error", fail);
    await send({ type: "ready", port });
    void readOutput().catch(fail);
    return { receive, close };
  } catch {
    await close(true).catch(() => {});
    throw new Error("Unable to start the selected source Codex account.");
  }
}
