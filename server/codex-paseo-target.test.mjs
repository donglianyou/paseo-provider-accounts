import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";

const runtime = fileURLToPath(new URL("./codex-source.mjs", import.meta.url));
const cleanup = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function listen() {
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return server;
}

const ids = {
  sourceId: "srv_idc",
  targetId: "srv_cloud",
  coordinatorId: "srv_mac",
  providerId: "codex-user",
};
const frame = (data, stream = 0) => ({
  type: "data",
  stream,
  data: Buffer.from(data).toString("base64"),
});
const send = (socket, message) => socket.write(JSON.stringify(message) + "\n");
const dataOf = (message) => Buffer.from(message.data, "base64");
async function fixture(serverId = ids.targetId) {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-codex-target-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const server = await listen();
  const directory = path.join(home, "plugin-data", "provider-accounts");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(home, "server-id"), ids.targetId);
  await writeFile(
    path.join(directory, "codex-bridge.json"),
    JSON.stringify({
      port: server.address().port,
      token: "test-token",
      serverId,
    }),
  );
  const accepted = once(server, "connection").then(async ([socket]) => {
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const next = async () => JSON.parse((await lines.next()).value);
    return { socket, next, hello: await next() };
  });
  return { home, server, accepted };
}

function run(home, mode, extra = {}, launcher = runtime) {
  const child = spawn(
    process.execPath,
    [launcher, mode === "version" ? "--version" : "app-server"],
    {
      env: {
        HOME: home,
        PATH: process.env.PATH,
        PASEO_HOME: home,
        PASEO_CODEX_SOURCE_SERVER: ids.sourceId,
        PASEO_CODEX_SOURCE_PROVIDER: ids.providerId,
        PASEO_CODEX_SOURCE_TRANSPORT: "paseo",
        PASEO_CODEX_SOURCE_COORDINATOR: ids.coordinatorId,
        ...(mode === "quota" ? { PASEO_CODEX_SOURCE_QUOTA_PROBE: "1" } : {}),
        ...extra,
      },
    },
  );
  cleanup.push(() => {
    if (child.exitCode === null) child.kill();
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (bytes) => {
    stdout += bytes;
  });
  child.stderr.on("data", (bytes) => {
    stderr += bytes;
  });
  const result = once(child, "close").then(([code]) => ({ code, stdout, stderr }));
  return { child, result };
}

test("a Paseo source rejects a mismatched target before sending its handshake", async () => {
  const { home, server } = await fixture("srv_wrong");
  let connections = 0;
  server.on("connection", () => {
    connections++;
  });
  const result = await run(home, "version").result;
  expect(result.code).toBe(1);
  expect(result.stderr).toMatch(/Paseo.*target/i);
  expect(result.stderr).not.toMatch(/test-token|SSH/);
  expect(connections).toBe(0);
});

test("legacy sources still require an SSH route and allow explicit local command passthrough", async () => {
  const { home } = await fixture();
  const legacy = { PASEO_CODEX_SOURCE_TRANSPORT: undefined };
  expect(await run(home, "version", legacy).result).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("no SSH route"),
  });
  const passthrough = await run(home, "version", {
    ...legacy,
    PASEO_CODEX_SOURCE_BYPASS: "1",
    PASEO_ORIGINAL_COMMAND: JSON.stringify([process.execPath]),
  }).result;
  expect(passthrough.code).toBe(0);
  expect(passthrough.stdout.trim()).toBe(process.version);
});

test.each(["version", "quota"])("%s works without SSH or a local Codex login", async (mode) => {
  const { home, accepted } = await fixture();
  const { child, result } = run(home, mode, {
    OPENAI_API_KEY: "stale-test-key",
    PASEO_ORIGINAL_COMMAND: '["unavailable-test-command"]',
  });
  const { hello, socket, next } = await accepted;
  expect(hello).toEqual({ ...ids, token: "test-token", mode });
  send(socket, { type: "ready", port: 0 });
  if (mode === "quota") {
    const query = '{"id":7,"method":"account/rateLimits/read"}\n';
    child.stdin.end(query);
    expect(await next()).toEqual(frame(query));
    expect(await next()).toEqual({ type: "end", stream: 0 });
  }
  const response = mode === "version" ? "codex-cli 0.160.0\n" : '{"id":7,"result":{}}\n';
  send(socket, frame(response));
  send(socket, { type: "close" });
  expect(await result).toEqual({ code: 0, stdout: response, stderr: "" });
});

test("a failed Paseo handshake surfaces the error without retry or fallback", async () => {
  const { home, accepted, server } = await fixture();
  let attempts = 0;
  server.on("connection", () => {
    attempts++;
  });
  const { result } = run(home, "version");
  const { socket } = await accepted;
  send(socket, { type: "close", error: "Source unavailable" });
  expect(await result).toMatchObject({
    code: 1,
    stdout: "",
    stderr: expect.stringContaining("Source unavailable"),
  });
  expect(attempts).toBe(1);
});

test("a source version is published only after a successful close", async () => {
  const { home, accepted } = await fixture();
  const { result } = run(home, "version");
  const { socket } = await accepted;
  send(socket, { type: "ready", port: 0 });
  send(socket, frame("codex-cli 0.160.0\n"));
  send(socket, { type: "close", error: "Source failed" });
  expect(await result).toMatchObject({
    code: 1,
    stdout: "",
    stderr: expect.stringContaining("Source failed"),
  });
});

async function connectApp(executorPort, options = {}) {
  const { connectPaseoCodexTarget } = await import("./codex-paseo-target.mjs");
  const { home, accepted } = await fixture();
  const connected = connectPaseoCodexTarget({
    ...ids,
    home,
    mode: "app",
    executorPort,
    ...options,
  });
  const peer = await accepted;
  send(peer.socket, { type: "ready", port: 1234 });
  const bridge = await connected;
  cleanup.push(() => bridge.kill());
  return { ...peer, bridge };
}

test("splits stdio into bounded frames and routes binary streams only to this executor", async () => {
  const executor = await listen();
  const { hello, socket, next, bridge } = await connectApp(executor.address().port);
  expect(hello).toEqual({ ...ids, token: "test-token", mode: "app" });
  const bytes = Buffer.alloc(65537, 0xde);
  bridge.stdin.write(bytes);
  const sent = await Promise.all([next(), next(), next()]);
  expect(sent.map((message) => [message.stream, dataOf(message).length])).toEqual([
    [0, 32768],
    [0, 32768],
    [0, 1],
  ]);
  expect(Buffer.concat(sent.map(dataOf)).equals(bytes)).toBe(true);

  const connection = once(executor, "connection");
  send(socket, { type: "connect", stream: 5, host: "invalid.test", port: 1 });
  const [local] = await connection;
  const inbound = once(local, "data");
  const binary = Buffer.from([0, 13, 10, 254, 255]);
  send(socket, frame(binary, 5));
  expect((await inbound)[0]).toEqual(binary);
  local.write(binary);
  expect(await next()).toEqual(frame(binary, 5));
  const closed = once(local, "close");
  send(socket, { type: "end", stream: 5 });
  await closed;
  const output = once(bridge.stdout, "data");
  send(socket, frame("app response"));
  expect((await output)[0].toString()).toBe("app response");
  bridge.kill();
  expect(await next()).toEqual({ type: "close" });
});

test.each([
  frame(Buffer.alloc(32769)),
  { type: "data", stream: 0, data: "not base64" },
  { type: "data", stream: 13, data: "YQ==" },
  { type: "connect", stream: 0 },
])("aborts an invalid or oversized bridge frame %#", async (payload) => {
  const { socket, bridge } = await connectApp(1234);
  send(socket, payload);
  expect(await bridge.finished).toBeInstanceOf(Error);
});

test("fails a disconnected session and closes existing executor streams", async () => {
  const executor = await listen();
  const { socket, bridge } = await connectApp(executor.address().port);
  const connection = once(executor, "connection");
  send(socket, { type: "connect", stream: 6 });
  const [local] = await connection;
  const closed = once(local, "close");
  socket.destroy();
  expect((await bridge.finished).message).toMatch(/disconnected/i);
  await closed;
});

test("closing source stdio ends an app session without waiting indefinitely for another frame", async () => {
  const executor = await listen();
  const { socket, bridge } = await connectApp(executor.address().port);
  send(socket, { type: "end", stream: 0 });
  expect(await bridge.finished).toBeInstanceOf(Error);
});

test("a stalled bridge handshake times out without replaying the request", async () => {
  const { connectPaseoCodexTarget } = await import("./codex-paseo-target.mjs");
  const { home, accepted } = await fixture();
  const connected = connectPaseoCodexTarget({ ...ids, home, mode: "version", timeoutMs: 100 });
  const { socket } = await accepted;
  const closed = once(socket, "close");
  await expect(connected).rejects.toThrow(/timed out/i);
  await closed;
});

test("a target without codex on PATH starts the plugin executor before opening the source", async () => {
  const { home, accepted } = await fixture();
  const { result } = run(home, "app", {
    PATH: home,
    PASEO_ORIGINAL_COMMAND: JSON.stringify(["codex"]),
  });
  const { socket, hello } = await Promise.race([
    accepted,
    result.then(({ stderr }) => {
      throw new Error(stderr);
    }),
  ]);
  expect(hello).toEqual({ ...ids, token: "test-token", mode: "app" });
  send(socket, { type: "close", error: "Source offline" });
  expect(await result).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("Source offline"),
  });
});

test("missing custom executor paths fail without substituting the plugin CLI", async () => {
  const { home } = await fixture();
  const custom = path.join(home, "missing", "codex");
  expect(
    await run(home, "app", { PASEO_ORIGINAL_COMMAND: JSON.stringify([custom]) }).result,
  ).toMatchObject({ code: 1, stderr: expect.stringContaining(custom) });
});

test("standalone targets require an exact enabled binding except for an explicit version probe", async () => {
  const { checkDirectTarget } = await import("./codex-paseo-direct.mjs");
  const { home } = await fixture();
  const link = { ...ids, coordinatorId: ids.targetId };
  const config = (data) => writeFile(path.join(home, "config.json"), JSON.stringify(data));
  await config({ pluginsEnabled: false });
  await expect(checkDirectTarget(home, link, "version", true)).resolves.toBe(true);
  for (const mode of ["app", "quota", "version"]) {
    await expect(checkDirectTarget(home, link, mode, false)).rejects.toThrow();
  }
  await expect(checkDirectTarget(home, link, "app", true)).rejects.toThrow();
  const env = {
    PASEO_CODEX_SOURCE_TRANSPORT: "paseo",
    PASEO_CODEX_SOURCE_SERVER: link.sourceId,
    PASEO_CODEX_SOURCE_PROVIDER: link.providerId,
    PASEO_CODEX_SOURCE_COORDINATOR: link.targetId,
  };
  for (const override of [
    { enabled: false },
    { extends: "acp" },
    ...Object.keys(env).map((key) => ({ env: { ...env, [key]: "another" } })),
  ]) {
    await config({ agents: { providers: { shared: { extends: "codex", env, ...override } } } });
    await expect(checkDirectTarget(home, link, "quota")).rejects.toThrow();
  }
  await config({ agents: { providers: { shared: { extends: "codex", env } } } });
  await expect(checkDirectTarget(home, link, "quota")).resolves.toBe(true);
  await expect(checkDirectTarget(home, link, "app")).resolves.toBe(true);
  await expect(checkDirectTarget(home, ids, "version", true)).rejects.toThrow();
  await expect(
    checkDirectTarget(
      home,
      { ...link, targetId: "other", coordinatorId: "other" },
      "version",
      true,
    ),
  ).rejects.toThrow();
  await config({ plugins: { "provider-accounts": { path: home, enabled: false } } });
  await expect(checkDirectTarget(home, link, "version", true)).rejects.toThrow();
  await config({ plugins: { "provider-accounts": { path: home, enabled: true } } });
  await expect(checkDirectTarget(home, link, "version", true)).resolves.toBe(false);
});

test("a standalone target never looks for the SDK in an untrusted relative path", async () => {
  const { loadPaseoClient } = await import("./codex-paseo-direct.mjs");
  const { home } = await fixture();
  for (const root of [".", "workspace", path.join(home, "absent")]) {
    await expect(loadPaseoClient(home, { PASEO_CODEX_CLIENT_ROOT: root })).rejects.toThrow(
      /PASEO_CODEX_CLIENT_ROOT/,
    );
  }
  const sdk = await loadPaseoClient(home, {
    PASEO_CODEX_CLIENT_ROOT: path.dirname(path.dirname(runtime)),
  });
  expect(typeof sdk.createHostClient).toBe("function");
  expect(typeof sdk.createHostChannelTransport).toBe("function");
});

test("missing executor recovery is optional, pinned, abortable and scoped to the current platform", async () => {
  const { restoreCachedExecutor } = await import("./codex-executor.mjs");
  const { default: metadata } = await import("./codex-executor-lock.generated.mjs");
  const { home } = await fixture();
  const previous = process.env.PASEO_CODEX_EXECUTOR_CACHE;
  try {
    const expected = JSON.parse(
      await readFile(path.join(path.dirname(runtime), "..", "package-lock.json"), "utf8"),
    );
    for (const [id, pkg] of Object.entries(metadata.lock.packages)) {
      if (!id) continue;
      expect(pkg).toEqual(expected.packages[id]);
      expect(pkg.integrity).toMatch(/^sha512-/);
    }
    const tool = path.join(
      home,
      "plugin-data",
      "provider-accounts",
      "executors",
      [metadata.manifest.version, process.platform, process.arch].join("-"),
      "node_modules",
      metadata.entry,
    );
    await mkdir(path.dirname(tool), { recursive: true });
    await writeFile(tool, "");
    process.env.PASEO_CODEX_EXECUTOR_CACHE = "disabled";
    expect(await restoreCachedExecutor(home)).toBeNull();
    process.env.PASEO_CODEX_EXECUTOR_CACHE = "offline";
    expect(await restoreCachedExecutor(home)).toBe(tool);
    expect(await restoreCachedExecutor(".")).toBeNull();
    await expect(restoreCachedExecutor(home, AbortSignal.abort())).rejects.toThrow();
  } finally {
    if (previous === undefined) delete process.env.PASEO_CODEX_EXECUTOR_CACHE;
    else process.env.PASEO_CODEX_EXECUTOR_CACHE = previous;
  }
});

test("standalone targets without either CLI explain where to install Codex", async () => {
  const { home } = await fixture();
  const dir = path.join(home, "runtime");
  await mkdir(dir);
  for (const file of ["codex-source.mjs", "codex-source-input.mjs"]) {
    await copyFile(path.join(path.dirname(runtime), file), path.join(dir, file));
  }
  const { result } = run(
    home,
    "app",
    {
      PATH: home,
      PASEO_ORIGINAL_COMMAND: JSON.stringify(["codex"]),
    },
    path.join(dir, "codex-source.mjs"),
  );
  expect(await result).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("Codex CLI is missing on the target host"),
  });
});

test.skipIf(process.platform === "win32")(
  "the launcher binds the source app to the local workspace and executor",
  async () => {
    const { home, accepted } = await fixture();
    const fake = path.join(home, "fake-executor");
    await writeFile(
      fake,
      [
        "#!/usr/bin/env node",
        "if (process.argv[2] !== 'exec-server') process.exit(2);",
        "console.log('ws://127.0.0.1:17373');",
        "process.stdin.resume();",
      ].join("\n"),
      { mode: 0o700 },
    );
    const { child, result } = run(home, "app", {
      PASEO_ORIGINAL_COMMAND: JSON.stringify([fake]),
      PASEO_ACCOUNT_EMAIL: "source@example.com",
      PASEO_CODEX_CAPACITY_FALLBACK: "1",
    });
    const { socket, next, hello } = await accepted;
    expect(hello.mode).toBe("app");
    send(socket, { type: "ready", port: 31091 });
    const request = (message) => child.stdin.write(JSON.stringify(message) + "\n");
    const reply = (message) => send(socket, frame(JSON.stringify(message) + "\n"));
    const readMessage = async () => JSON.parse(dataOf(await next()).toString());
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    request({ id: 1, method: "initialize", params: {} });
    expect((await readMessage()).params.capabilities.experimentalApi).toBe(true);
    reply({ id: 1, result: {} });
    await lines.next();
    request({ method: "initialized" });
    expect((await readMessage()).method).toBe("initialized");
    const account = await readMessage();
    expect(account.method).toBe("account/read");
    const signedIn = { account: { type: "chatgpt", email: "Source@example.com" } };
    reply({ id: account.id, result: signedIn });
    const environment = await readMessage();
    expect(environment.method).toBe("environment/add");
    expect(environment.params).toMatchObject({
      environmentId: ids.targetId,
      execServerUrl: "ws://127.0.0.1:31091",
      authBearerToken: expect.any(String),
    });
    expect(environment.params.authBearerToken).not.toBe("test-token");
    reply({ id: environment.id, result: {} });
    request({ id: 2, method: "thread/start", params: { cwd: home } });
    const thread = await readMessage();
    expect(thread.params.environments).toEqual([
      { environmentId: ids.targetId, cwd: home, runtimeWorkspaceRoots: [home] },
    ]);
    reply({ id: 2, result: { thread: { id: "th-1", environments: thread.params.environments } } });
    await lines.next();
    const binding = path.join(
      home,
      "plugin-data",
      "provider-accounts",
      "codex-source-threads",
      ids.sourceId,
      ids.providerId,
      "th-1.json",
    );
    expect(JSON.parse(await readFile(binding, "utf8"))).toEqual({
      cwd: home,
      environmentId: ids.targetId,
    });
    const image = path.join(home, "test.png");
    await writeFile(image, Buffer.from([1, 2, 3]));
    request({
      id: 3,
      method: "turn/start",
      params: { threadId: "th-1", model: "gpt-6.3-astra", input: [{ type: "localImage", path: image }] },
    });
    const verify = async (login = signedIn) => {
      const check = await readMessage();
      expect(check.method).toBe("account/read");
      expect(check.params.refreshToken).toBe(false);
      reply({ id: check.id, result: login });
    };
    await verify();
    const turn = await readMessage();
    expect(turn.params.input).toEqual([{ type: "image", url: "data:image/png;base64,AQID" }]);
    expect(turn.params.cwd).toBe(home);
    reply({ id: 3, result: { turn: { id: "first" } } });
    await lines.next();
    const failed = { method: "turn/completed", params: { threadId: "th-1", turn: {
      id: "first", status: "failed", error: { message: "Selected model is at capacity." },
    } } };
    reply(failed);
    const line = async () => JSON.parse((await lines.next()).value);
    expect((await line()).method).toBe("warning");
    expect(await line()).toEqual(failed);

    const nextParams = {
      threadId: "th-1", model: "gpt-6.3-astra", input: [{ type: "text", text: "continue" }],
      collaborationMode: { mode: "default", settings: { model: "gpt-6.3-astra" } },
    };
    request({ id: 4, method: "turn/start", params: nextParams });
    await verify();
    const models = await readMessage();
    expect(models.method).toBe("model/list");
    reply({ id: models.id, result: { data: [{ model: "gpt-6.2-astra" }] } });
    expect(await readMessage()).toMatchObject({
      id: 4, method: "turn/start", params: {
        model: "gpt-6.2-astra", input: nextParams.input,
        collaborationMode: { settings: { model: "gpt-6.2-astra" } },
      },
    });
    expect((await line()).params.message).toContain("gpt-6.2-astra");
    reply({ id: 4, result: { turn: { id: "second" } } });
    await line();
    request({ id: 5, method: "turn/start", params: nextParams });
    await verify({ account: { type: "chatgpt", email: "wrong@example.com" } });
    const denied = await line();
    expect(denied.error.message).toMatch(/account changed/i);
    expect(JSON.stringify(denied)).not.toContain("@example.com");
    send(socket, { type: "close", error: "Bridge connection lost" });
    expect(await result).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Bridge connection lost"),
    });
  },
);
