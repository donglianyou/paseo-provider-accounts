import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openCodexSource } from "./codex-paseo-source.mjs";
import { localPaseoConnection } from "./local-paseo.mjs";

describe("Codex coordinator local connection", () => {
  let dir;
  const lock = { pid: process.pid, serverId: "source", listen: "0.0.0.0:6767" };
  const ownerEndpoint =
    process.platform === "win32"
      ? "\\\\.\\pipe\\paseo-owner-" + "a".repeat(32)
      : "/tmp/paseo-1000/owner-0123456789abcdef.sock";
  const worker = {
    pid: process.pid,
    supervisorPid: lock.pid,
    serverId: lock.serverId,
    startedAt: new Date().toISOString(),
    ownerEndpoint,
  };
  const save = (file, value) => writeFile(path.join(dir, file), JSON.stringify(value));
  const connection = () => localPaseoConnection(dir, lock.serverId);
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "paseo-local-"));
    await save("paseo.pid", lock);
  });
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  it("uses owner IPC without reading a legacy credential or stale worker record", async () => {
    await save("paseo.pid", { ...lock, ownerEndpoint });
    await save("worker-owner-endpoint.json", { ...worker, serverId: "another" });
    expect(connection()).toEqual({ address: ownerEndpoint });
  });

  it("resolves a live worker behind an older supervisor", async () => {
    await save("worker-owner-endpoint.json", worker);
    expect(connection()).toEqual({ address: ownerEndpoint });
  });

  it.each([
    { serverId: "another" },
    { supervisorPid: lock.pid + 1 },
    { pid: -1 },
    { startedAt: "1970-01-01T00:00:00Z" },
    { ownerEndpoint: "tcp://127.0.0.1:6767" },
  ])("rejects unrelated or invalid worker records %j", async (invalid) => {
    await save("worker-owner-endpoint.json", { ...worker, ...invalid });
    await writeFile(path.join(dir, "local-credential"), "old");
    expect(connection).toThrow();
  });

  it("keeps pre-IPC daemons on verified loopback only", async () => {
    await writeFile(path.join(dir, "local-credential"), "old\n");
    expect(connection()).toEqual({ address: "127.0.0.1:6767", legacyLocalCredential: "old" });
    await save("paseo.pid", { ...lock, listen: "example.com:6767" });
    expect(connection).toThrow();
    await save("paseo.pid", { ...lock, serverId: "another", ownerEndpoint });
    expect(connection).toThrow();
    await save("paseo.pid", { ...lock, ownerEndpoint: "wss://example.com" });
    expect(connection).toThrow();
  });
});

const fakeCodex = String.raw`#!/usr/bin/env node
const readline = require("node:readline");
if (process.argv[2] === "--version") {
  console.log("codex-cli 0.145.0");
  process.exit(0);
}
if (process.argv[2] !== "app-server" || process.env.CODEX_EXEC_SERVER_URL !== "none") process.exit(2);
const fs = require("node:fs");
const state = fs.existsSync("fixture-mode") ? fs.readFileSync("fixture-mode", "utf8") : "live";
const thread = id => ({
  id, cwd: "/work", preview: id === "foreign" ? "private" : "safe",
  environments: state === "cold" ? null : [{ environmentId: id === "foreign" || state === "conflict" ? "other" : "target", cwd: "/work" }]
});
const write = msg => console.log(JSON.stringify(msg));
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let result = {};
  switch (method) {
    case "initialize": result = { userAgent: "codex-cli 0.145.0" }; break;
    case "account/read": result = { account: { type: "chatgpt", email: "test@example.org", accessToken: "private" } }; break;
    case "account/rateLimits/read": result = { rateLimits: { limitId: "codex" } }; break;
    case "environment/add": break;
    case "model/list": result = { data: [{ id: "test", name: "大".repeat(25000) }] }; break;
    case "thread/list": result = { data: [thread("mine"), thread("foreign")] }; break;
    case "thread/loaded/list": result = { data: ["mine", "foreign"] }; break;
    case "thread/read":
    case "thread/resume":
    case "thread/start":
      result = { thread: thread(params.threadId || "mine"), config: params.config };
      if (state === "cold" && method === "thread/resume") result.thread.environments = [];
      break;
    case "turn/start":
      write({ method: "item/started", params: { threadId: "foreign", value: "private" } });
      write({ method: "item/commandExecution/requestApproval", id: 900, params: { threadId: "mine" } });
      result = { turn: { id: "turn" }, environments: params.environments };
      break;
    case "thread/fork":
      result = { thread: thread("new"), beforeTurnId: params.beforeTurnId };
      if (state === "cold") result.thread.environments = [];
      break;
    case "thread/backgroundTerminals/terminate": result = { terminated: params.processId === "p1" }; break;
    case "turn/steer": result = { clientUserMessageId: params.clientUserMessageId }; break;
    case "thread/archive": result = { archived: true }; break;
    default: result = { secret: "private" };
  }
  write({ id, result });
});
`;

const base = { sourceId: "source", targetId: "target", providerId: "codex", mode: "app" };
const workspace = { environmentId: "target", cwd: "/work", runtimeWorkspaceRoots: ["/work"] };
let home, account, binary, bridge, frames;
async function configure(overrides = {}) {
  const codex = { command: [binary], env: { CODEX_HOME: account }, ...overrides };
  await writeFile(
    path.join(home, "config.json"),
    JSON.stringify({ agents: { providers: { codex } } }),
  );
}
async function open(options = {}) {
  bridge = await openCodexSource({
    home,
    ...base,
    ...options,
    send: async (frame) => {
      frames.push(frame);
    },
  });
  return frames[0].port;
}
function data(bytes, stream = 0) {
  return { type: "data", stream, data: Buffer.from(bytes).toString("base64") };
}
function output() {
  return Buffer.concat(
    frames
      .filter((f) => f.type === "data" && f.stream === 0)
      .map((frame) => Buffer.from(frame.data, "base64")),
  ).toString("utf8");
}
function responses() {
  return output()
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line));
}
let nextId;
async function request(method, params) {
  const id = ++nextId;
  await bridge.receive(data(JSON.stringify({ id, method, params }) + "\n"));
  await vi.waitFor(
    () =>
      expect(
        responses().some((reply) => reply.id === id),
        method + " has no response, last frame " + frames.at(-1)?.type,
      ).toBe(true),
    { interval: 5, timeout: 3000 },
  );
  return responses().find((reply) => reply.id === id);
}
async function initialize() {
  await request("initialize", { clientInfo: { name: "paseo", version: "1" } });
  await bridge.receive(data('{"method":"initialized"}\n'));
  const { result } = await request("account/read", { refreshToken: false });
  expect(result.account).toEqual({ type: "chatgpt", email: "test@example.org" });
}
function environment(port) {
  return {
    environmentId: "target",
    execServerUrl: "ws://127.0.0.1:" + port,
    authBearerToken: "x".repeat(43),
  };
}

async function reconnect(state, targetId = "target") {
  await bridge?.close();
  frames = [];
  await writeFile(path.join(account, "fixture-mode"), state);
  const port = await open({ targetId });
  await initialize();
  expect(
    (await request("environment/add", { ...environment(port), environmentId: targetId })).result,
  ).toEqual({});
}

describe.skipIf(process.platform === "win32")("Paseo Codex source", () => {
  beforeEach(async () => {
    frames = [];
    nextId = 0;
    home = await mkdtemp(path.join(tmpdir(), "paseo-codex-source-"));
    account = path.join(home, "account");
    binary = path.join(home, "paseo-codex");
    await mkdir(account);
    await writeFile(path.join(home, "server-id"), "source\n");
    await writeFile(binary, fakeCodex, { mode: 0o700 });
    await configure();
  });
  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
    await rm(home, { recursive: true, force: true });
  });

  it("rejects the wrong host, chained providers, overridden commands and relay settings", async () => {
    await expect(open({ sourceId: "elsewhere" })).rejects.toThrow();
    await expect(open({ targetId: "source" })).rejects.toThrow();
    await expect(open({ providerId: "__proto__" })).rejects.toThrow();
    await configure({ env: { CODEX_HOME: account, PASEO_CODEX_SOURCE_SERVER: "chain" } });
    await expect(open()).rejects.toThrow();
    await configure({ command: [process.execPath, "-e", "process.exit(0)"] });
    await expect(open()).rejects.toThrow();
    await configure();
    await writeFile(path.join(account, "config.toml"), 'model_provider = "relay"\n');
    await expect(open()).rejects.toThrow();
    expect(frames).toEqual([]);
  });

  it("isolates quota and version requests without starting a relay or returning login secrets", async () => {
    expect(await open({ mode: "version" })).toBe(0);
    await vi.waitFor(() => expect(frames.at(-1)).toEqual({ type: "close" }));
    expect(output()).toBe("codex-cli 0.145.0\n");
    frames = [];
    expect(await open({ mode: "quota" })).toBe(0);
    await initialize();
    expect((await request("account/rateLimits/read")).result.rateLimits.limitId).toBe("codex");
    expect((await request("paseo/subscription/read")).result.isActive).toBe(false);
    expect((await request("environment/add", environment(1))).error).toBeDefined();
    expect((await request("thread/list", {})).error).toBeDefined();
    expect(output()).not.toContain("private");
    await bridge.receive({ type: "end", stream: 0 });
    await vi.waitFor(() => expect(frames.at(-1)).toEqual({ type: "close" }));
  });

  it("binds only one authenticated environment and filters thread IDs on both sides", async () => {
    const port = await open();
    expect(port).toBeGreaterThan(0);
    await initialize();
    expect(
      (await request("environment/add", { ...environment(port), environmentId: "other" })).error,
    ).toBeDefined();
    expect((await request("environment/add", environment(port + 1))).error).toBeDefined();
    expect((await request("environment/add", environment(port))).result).toEqual({});
    expect((await request("environment/add", environment(port))).error).toBeDefined();
    for (const method of [
      "account/login/start",
      "getAuthStatus",
      "command/exec",
      "fs/readFile",
      "config/value/write",
      "mcpServer/tool/call",
    ]) {
      expect((await request(method, { includeToken: true })).error).toBeDefined();
    }
    expect((await request("thread/archive", { threadId: "foreign" })).error).toBeDefined();
    expect((await request("thread/read", { threadId: "foreign" })).error).toBeDefined();
    const start = { cwd: "/work", environments: [workspace] };
    expect((await request("thread/start", { ...start, environments: [] })).error).toBeDefined();
    expect(
      (await request("thread/start", { ...start, config: { model_provider: "relay" } })).error,
    ).toBeDefined();
    const started = await request("thread/start", {
      ...start,
      config: { "mcp_servers.test": { command: "bad" }, service_tier: "default" },
    });
    expect(started.result.config).toEqual({ service_tier: "default" });
    expect((await request("thread/list", {})).result.data.map((item) => item.id)).toEqual(["mine"]);
    expect((await request("thread/loaded/list", {})).result.data).toEqual(["mine"]);
    expect(
      (await request("thread/resume", { ...start, threadId: "mine", path: "/private" })).error,
    ).toBeDefined();
    expect(
      (
        await request("turn/start", {
          ...start,
          threadId: "mine",
          input: [{ type: "localImage", path: "/private" }],
        })
      ).error,
    ).toBeDefined();
    expect(
      (await request("turn/start", { ...start, threadId: "mine", input: [] })).result.turn.id,
    ).toBe("turn");
    expect(responses().some((reply) => reply.id === 900)).toBe(true);
    expect(output()).not.toContain("private");
  });

  it("preserves Paseo 0.21.4 rewind, terminal and steer parameters after checking an uncached thread", async () => {
    const port = await open();
    await initialize();
    expect((await request("thread/archive", { threadId: "mine" })).error).toBeDefined();
    await request("environment/add", environment(port));
    const fork = await request("thread/fork", {
      threadId: "mine",
      cwd: "/work",
      environments: [workspace],
      beforeTurnId: "cut",
      persistExtendedHistory: true,
    });
    expect(fork.result.beforeTurnId).toBe("cut");
    const terminate = await request("thread/backgroundTerminals/terminate", {
      threadId: "mine",
      processId: "p1",
    });
    expect(terminate.result.terminated).toBe(true);
    const steer = await request("turn/steer", {
      threadId: "mine",
      expectedTurnId: "t",
      clientUserMessageId: "m1",
      input: [],
    });
    expect(steer.result.clientUserMessageId).toBe("m1");
  });

  it("recovers only previously bound cold threads and reattaches the target on the next turn and fork", async () => {
    const start = { cwd: "/work", environments: [workspace] };
    await reconnect("live");
    expect((await request("thread/start", start)).result.thread.id).toBe("mine");
    await reconnect("cold");
    expect(
      (await request("thread/resume", { ...start, threadId: "mine" })).result.thread.environments,
    ).toEqual([workspace]);
    expect((await request("thread/list", {})).result.data.map((t) => t.id)).toEqual(["mine"]);
    expect((await request("thread/read", { threadId: "unknown" })).error).toBeDefined();
    const turn = await request("turn/start", {
      ...start,
      threadId: "mine",
      input: [{ type: "text", text: "resume" }],
    });
    expect(turn.result.environments).toEqual([workspace]);
    const fork = await request("thread/fork", { ...start, threadId: "mine" });
    expect(fork.result.thread.environments).toEqual([workspace]);
    await reconnect("cold");
    expect((await request("thread/read", { threadId: "new" })).result.thread.environments).toEqual([
      workspace,
    ]);
    expect((await request("thread/start", start)).error).toBeDefined();
  });

  it("rejects cold threads on a different target or account and refuses an explicit conflicting environment", async () => {
    const start = { cwd: "/work", environments: [workspace] };
    await reconnect("live");
    await request("thread/start", start);
    await reconnect("cold", "other");
    expect((await request("thread/read", { threadId: "mine" })).error).toBeDefined();
    expect((await request("thread/archive", { threadId: "mine" })).error).toBeDefined();
    await reconnect("conflict");
    expect((await request("thread/read", { threadId: "mine" })).error).toBeDefined();
    account = path.join(home, "changed-account");
    await mkdir(account);
    await configure();
    await reconnect("cold");
    expect((await request("thread/read", { threadId: "mine" })).error).toBeDefined();
  });

  it("keeps the existing node -e bridge entrypoint usable without a live account", async () => {
    const code = await readFile(new URL("./codex-source-bridge.cjs", import.meta.url), "utf8");
    const { stdout } = await promisify(execFile)(process.execPath, [
      "-e",
      code,
      "--",
      "quota",
      home,
      "source",
      "codex",
      "--version",
    ]);
    expect(stdout.trim()).toBe("codex-cli 0.145.0");
  });

  it("keeps split UTF-8 JSON and binary streams intact and closes resources exactly once", async () => {
    const port = await open();
    await initialize();
    await request("environment/add", environment(port));
    const line = Buffer.from('{"id":312,"method":"model/list","params":{"name":"汉"}}\n');
    await bridge.receive(data(line.subarray(0, -4)));
    await bridge.receive(data(line.subarray(-4)));
    const isModelReply = (reply) => reply.id === 312;
    const modelReply = () => responses().find(isModelReply);
    await vi.waitFor(() => expect(modelReply()?.result.data[0].name.length).toBe(25000));
    for (const frame of frames) {
      if (frame.type === "data")
        expect(Buffer.from(frame.data, "base64").length).toBeLessThanOrEqual(32768);
    }
    const socket = createConnection(port, "127.0.0.1");
    try {
      await once(socket, "connect");
      const isConnection = (frame) => frame.type === "connect";
      const connection = () => frames.find(isConnection);
      const { stream } = await vi.waitUntil(connection);
      const bytes = Buffer.from([0xff, 0, 1]);
      socket.write(bytes);
      await vi.waitFor(() => expect(frames).toContainEqual(data(bytes, stream)));
      const reply = once(socket, "data");
      await bridge.receive(data(bytes, stream));
      expect((await reply)[0]).toEqual(bytes);
      const ended = once(socket, "close");
      await bridge.receive({ type: "end", stream });
      await ended;
    } finally {
      socket.destroy();
    }
    await bridge.close();
    await bridge.close();
    expect(frames.filter((f) => f.type === "close")).toHaveLength(1);
  });
});
