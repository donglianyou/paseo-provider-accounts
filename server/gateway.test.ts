import { createGateway } from "../connect/sdk.mjs";
import { gatewayDeployment } from "./gateway-access";
import { gatewaySettings } from "../shared/gateway";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { gatewayCatalog, peerCatalog } from "./gateway-catalog";
import { Gateway } from "./gateway";
import type { GatewayRoute } from "./gateway-routes";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});

async function fixture(peers?: (hosts: string[]) => Promise<GatewayRoute[]>) {
  const dir = await mkdtemp(join(tmpdir(), "gateway-test-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "gateway.json");
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const routes: GatewayRoute[] = [{ id: "demo/text", kind: "agent", run: async () => "answer" }];
  const catalog = vi.fn(async () => routes);
  const gateway = new Gateway(file, catalog, peers);
  cleanup.push(() => gateway.dispose());
  await gateway.start();
  const initial = await gateway.manage({ action: "status" });
  const issued = await gateway.manage({ action: "issue", name: "app", agents: true });
  const settings = {
    ...initial.settings,
    port,
    enabled: true,
    models: routes.map((route) => route.id),
  };
  const base = "http://127.0.0.1:" + port + "/v1";
  const headers = { authorization: "Bearer " + issued.secret, "content-type": "application/json" };
  return { gateway, settings, issued, headers, base, catalog, file, routes };
}

test("off by default, only a new key is shown once, revoke takes effect on a reused connection", async () => {
  const { gateway, settings, issued, base, headers, file, catalog } = await fixture();
  expect(issued.running).toBe(false);
  expect(issued.secret).toMatch(/^sk-/);
  const state = await gateway.manage({ action: "save", settings });
  expect(state.running).toBe(true);
  expect(JSON.stringify(state)).not.toContain(issued.secret);
  expect(await readFile(file, "utf8")).not.toContain(issued.secret);
  const models = () => fetch(base + "/models", { headers });
  expect((await fetch(base + "/models")).status).toBe(401);
  catalog.mockClear();
  expect(await (await models()).json()).toMatchObject({ data: [{ id: "demo/text" }] });
  expect((await models()).status).toBe(200);
  expect(catalog.mock.calls.length).toBeLessThanOrEqual(1);
  await gateway.manage({ action: "revoke", id: issued.keys[0].id });
  expect((await models()).status).toBe(401);
});

function post(
  base: string,
  headers: Record<string, string>,
  input: Record<string, unknown> = {},
  endpoint = "/chat/completions",
  signal?: AbortSignal,
) {
  return fetch(base + endpoint, {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({
      model: "demo/text",
      messages: [{ role: "user", content: "hello" }],
      ...input,
    }),
  });
}
async function upstream() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { server, url: "http://127.0.0.1:" + address.port + "/v1", port: address.port };
}

test("explicit agent permission, model allowlist and exact origins are independent", async () => {
  const { gateway, settings, headers, base } = await fixture();
  const web = await gateway.manage({ action: "issue", name: "web", agents: false });
  await gateway.manage({
    action: "save",
    settings: { ...settings, origins: ["https://example.org"] },
  });
  expect((await post(base, { ...headers, authorization: "Bearer " + web.secret })).status).toBe(
    404,
  );
  expect((await post(base, { ...headers, origin: "https://example.org.evil.test" })).status).toBe(
    403,
  );
  const browser = { ...headers, origin: "https://example.org" };
  const preflight = await fetch(base + "/chat/completions", {
    method: "OPTIONS",
    headers: {
      origin: browser.origin,
      "access-control-request-headers": "authorization, x-stainless-lang",
    },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-headers")).toContain("x-stainless-lang");
  expect(preflight.headers.get("access-control-allow-origin")).toBe(browser.origin);
  expect((await post(base, browser)).status).toBe(404);
  expect((await post(base, headers, { model: "private" })).status).toBe(404);
  expect((await post(base, headers, { tools: [{}] })).status).toBe(400);
  expect(await (await post(base, headers)).json()).toMatchObject({
    choices: [{ message: { content: "answer" } }],
  });
  const stream = await (await post(base, headers, { stream: true })).text();
  expect(stream).toContain('"content":"answer"');
  expect(stream.endsWith("data: [DONE]\n\n")).toBe(true);
});

test("OpenAI passthrough uses only the upstream credential, preserves tool deltas and masks errors", async () => {
  const { gateway, settings, headers, base, routes } = await fixture();
  const { server, url } = await upstream();
  const calls: Array<{
    path?: string;
    token?: string;
    body: string;
    privateHeader?: string | string[];
  }> = [];
  server.on("request", async (req, res) => {
    let body = "";
    for await (const bytes of req) body += bytes;
    calls.push({
      path: req.url,
      token: req.headers.authorization,
      body,
      privateHeader: req.headers["x-private"],
    });
    if (calls.length === 1) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "set-cookie": "private" });
      res.end('data: {"tool_calls":[]}\n\ndata: [DONE]\n\n');
    } else if (calls.length === 2) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"output":[]}');
    } else {
      res.writeHead(429);
      res.end("private upstream error");
    }
  });
  routes[0] = {
    id: "demo/text",
    kind: "openai",
    model: "text",
    credential: "fixture",
    base: url,
    bearer: true,
  };
  await gateway.manage({ action: "save", settings });
  const stream = await post(base, { ...headers, "x-private": "private" }, { stream: true });
  expect(stream.headers.get("set-cookie")).toBeNull();
  expect(await stream.text()).toContain("tool_calls");
  expect(calls[0]).toMatchObject({
    path: "/v1/chat/completions",
    token: "Bearer fixture",
    privateHeader: undefined,
  });
  expect(JSON.parse(calls[0].body).model).toBe("text");
  expect(await (await post(base, headers, { input: "hi" }, "/responses")).json()).toEqual({
    output: [],
  });
  expect(calls[1].path).toBe("/v1/responses");
  const failed = await post(base, headers);
  expect(failed.status).toBe(429);
  expect(await failed.text()).not.toContain("private");
});

test("translates Claude SSE across TCP chunks, retaining Unicode and finish reason", async () => {
  const { gateway, settings, headers, base, routes } = await fixture();
  const { server, url } = await upstream();
  routes[0] = {
    id: "demo/text",
    kind: "anthropic",
    model: "text",
    credential: "fixture",
    base: url,
    bearer: false,
  };
  const sent = vi.fn();
  server.on("request", async (req, res) => {
    let payload = "";
    for await (const chunk of req) payload += chunk;
    sent(req.url, req.headers["x-api-key"], JSON.parse(payload));
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    const bytes = Buffer.from(
      'event: content_block_delta\r\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}\r\n\r\n',
    );
    const split = bytes.indexOf("你") + 1;
    res.write(bytes.subarray(0, split));
    setImmediate(() => {
      res.write(bytes.subarray(split));
      res.end(
        'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n\ndata: {"type":"message_stop"}\n\n',
      );
    });
  });
  await gateway.manage({ action: "save", settings });
  const text = await (
    await post(base, headers, {
      stream: true,
      messages: [
        { role: "system", content: "brief" },
        { role: "user", content: "hi" },
      ],
    })
  ).text();
  expect(sent).toHaveBeenCalledWith(
    "/v1/messages",
    "fixture",
    expect.objectContaining({
      model: "text",
      system: "brief",
      messages: [{ role: "user", content: "hi" }],
    }),
  );
  expect(text).toContain("你好");
  expect(text).toContain('"finish_reason":"length"');
  expect(text).toContain("[DONE]");
});

test("port conflicts preserve the prior listener and restart restores only saved data", async () => {
  const { gateway, settings, base, headers, file, catalog } = await fixture();
  await gateway.manage({ action: "save", settings });
  const { port } = await upstream();
  const result = await gateway.manage({ action: "save", settings: { ...settings, port } });
  expect(result.problem).toBe("port");
  expect(result.settings.port).toBe(settings.port);
  expect((await post(base, headers)).status).toBe(200);
  await gateway.dispose();
  const restored = new Gateway(file, catalog);
  cleanup.push(() => restored.dispose());
  await restored.start();
  expect((await post(base, headers)).status).toBe(200);
});

test("concurrency is bounded and client cancellation releases the slot", async () => {
  const { gateway, settings, base, headers, routes } = await fixture();
  const aborted = vi.fn(),
    started = vi.fn();
  routes[0] = {
    kind: "agent",
    id: "demo/text",
    run: async (_prompt, signal) =>
      new Promise((_, reject) => {
        started();
        signal.addEventListener(
          "abort",
          () => {
            aborted();
            reject(Error());
          },
          { once: true },
        );
      }),
  };
  await gateway.manage({ action: "save", settings: { ...settings, concurrency: 1 } });
  const controller = new AbortController();
  const result = post(base, headers, {}, "/chat/completions", controller.signal).catch(() => null);
  await vi.waitFor(() => expect(started).toHaveBeenCalled());
  expect((await post(base, headers)).status).toBe(429);
  controller.abort();
  await result;
  await vi.waitFor(() => expect(aborted).toHaveBeenCalled());
  expect((await fetch(base + "/models", { headers })).status).toBe(200);
});

test("catalog uses enabled selectable models and keeps keys, credentials and proxy choices private", async () => {
  const config = {
    providers: {
      demo: {
        extends: "codex",
        env: { OPENAI_BASE_URL: "https://example.org/v1", OPENAI_API_KEY: "fixture" },
        models: [{ id: "model" }, { id: "hidden", isSelectable: false }],
      },
      off: {
        extends: "codex",
        enabled: false,
        env: { OPENAI_BASE_URL: "https://example.org", OPENAI_API_KEY: "fixture" },
        models: [{ id: "model" }],
      },
      proxied: {
        extends: "claude",
        env: {
          ANTHROPIC_BASE_URL: "https://example.org",
          ANTHROPIC_AUTH_TOKEN: "fixture",
          HTTPS_PROXY: "http://127.0.0.1:8080",
        },
      },
      broken: { extends: "codex", env: { OPENAI_BASE_URL: "https://example.org/" } },
    },
  };
  const entries = ["demo", "off", "proxied", "broken"].map((provider) => ({
    provider,
    status: "ready",
    models: [{ id: "chat" }],
  }));
  const archive = vi.fn(async () => undefined);
  const unsubscribe = Object.assign(vi.fn(), { ready: Promise.resolve() });
  const create = vi.fn(async () => ({
    archive,
    timeline: { subscribe: () => unsubscribe },
    run: async () => ({ status: "idle", lastMessage: "answer" }),
  }));
  const catalog = await gatewayCatalog({
    config: { get: async () => ({ config }) },
    providers: { snapshot: async () => ({ entries }) },
    agents: { create },
  } as unknown as Parameters<typeof gatewayCatalog>[0]);
  expect(catalog.map((item) => item.id)).toEqual([
    "demo/model",
    "agent/demo/model",
    "agent/proxied/chat",
  ]);
  expect(catalog[0]).toMatchObject({
    kind: "openai",
    base: "https://example.org/v1",
    credential: "fixture",
  });
  const agent = catalog[1];
  if (agent.kind !== "agent") throw Error();
  expect(await agent.run("test", new AbortController().signal, vi.fn())).toBe("answer");
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      background: true,
      config: expect.objectContaining({
        provider: "demo/model",
        modeId: "read-only",
        toolPolicy: { preapproved: [], unmatched: "deny" },
      }),
    }),
  );
  expect(archive).toHaveBeenCalledOnce();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

test("limits requests per key and rejects non JSON or oversized requests", async () => {
  const { gateway, settings, base, headers } = await fixture();
  await gateway.manage({ action: "save", settings: { ...settings, rpm: 2 } });
  expect((await post(base, { ...headers, "content-type": "text/plain" })).status).toBe(415);
  expect((await post(base, headers, { extra: "a".repeat(4194304) })).status).toBe(413);
  const limited = await post(base, headers);
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
});

test("agent text can be consumed via Responses or Messages including incremental output", async () => {
  const { gateway, settings, headers, base, routes } = await fixture();
  const prompts: string[] = [];
  routes[0] = {
    kind: "agent",
    id: "demo/text",
    run: async (prompt, _, emit) => {
      prompts.push(prompt);
      emit?.("an");
      emit?.("swer");
      return "answer";
    },
  };
  await gateway.manage({ action: "save", settings });
  const responses = {
    instructions: "brief",
    input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
  };
  expect(await (await post(base, headers, responses, "/responses")).json()).toMatchObject({
    object: "response",
    status: "completed",
    output: [{ content: [{ type: "output_text", text: "answer" }] }],
  });
  expect(prompts[0]).toBe("system: brief\n\nuser: hello");
  const stream = await (
    await post(base, headers, { ...responses, stream: true }, "/responses")
  ).text();
  expect(stream).toContain("event: response.completed");
  expect(stream).toContain('"delta":"an"');
  expect(stream).toContain('"delta":"swer"');
  const claude = {
    "content-type": "application/json",
    "x-api-key": headers.authorization.slice(7),
  };
  const message = await post(base, claude, { system: "brief" }, "/messages");
  expect(await message.json()).toMatchObject({ type: "message", content: [{ text: "answer" }] });
  expect(prompts[2]).toBe(prompts[0]);
  const events = await (await post(base, claude, { stream: true }, "/messages")).text();
  expect(events).toContain("event: message_stop");
  expect(events).toContain("event: content_block_delta");
});

test("revocation cancels outstanding work, even while a provider ignores its abort signal", async () => {
  const { gateway, settings, headers, base, routes, issued } = await fixture();
  const started = vi.fn();
  routes[0] = {
    kind: "agent",
    id: "demo/text",
    run: async (_prompt, signal) =>
      new Promise(() => {
        started(signal);
      }),
  };
  await gateway.manage({ action: "save", settings });
  const pending = post(base, headers);
  await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
  await gateway.manage({ action: "revoke", id: issued.keys[0].id });
  const response = await pending;
  expect(response.status).toBe(503);
  expect(started.mock.calls[0][0].aborted).toBe(true);
  expect((await post(base, headers)).status).toBe(401);
});

test("an unresponsive upstream times out and the listener remains usable", async () => {
  const { gateway, settings, headers, base, routes } = await fixture();
  const { server, url } = await upstream();
  const closed = vi.fn();
  server.on("request", (req, res) => {
    req.resume();
    res.on("close", closed);
  });
  routes[0] = {
    id: "demo/text",
    kind: "openai",
    model: "text",
    credential: "fixture",
    base: url,
    bearer: true,
  };
  await gateway.manage({ action: "save", settings: { ...settings, timeout: 5 } });
  const response = await post(base, headers);
  expect(response.status).toBe(504);
  expect(await response.json()).toMatchObject({ error: { code: "upstream_timeout" } });
  await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
  expect((await fetch(base + "/models", { headers })).status).toBe(200);
}, 10000);

test("redirects cannot forward credentials to another server", async () => {
  const { gateway, settings, headers, base, routes } = await fixture();
  const { server, url } = await upstream();
  const destination = await upstream();
  const reached = vi.fn();
  destination.server.on("request", (_, res) => {
    reached();
    res.end();
  });
  server.on("request", (_, res) => {
    res.writeHead(307, { location: destination.url });
    res.end();
  });
  routes[0] = {
    id: "demo/text",
    kind: "anthropic",
    model: "text",
    credential: "fixture",
    base: url,
    bearer: false,
  };
  await gateway.manage({ action: "save", settings });
  expect((await post(base, headers, {}, "/messages")).status).toBe(502);
  expect(reached).not.toHaveBeenCalled();
});

test("parallel key edits serialize and corrupted storage fails closed", async () => {
  const { gateway, file, catalog } = await fixture();
  const commands = ["one", "two", "three"].map((name) =>
    gateway.manage({ action: "issue", name, agents: false }),
  );
  await Promise.all(commands);
  expect((await gateway.manage({ action: "status" })).keys.map((k) => k.name)).toEqual([
    "app",
    "one",
    "two",
    "three",
  ]);
  await gateway.dispose();
  await writeFile(file, "{");
  const restored = new Gateway(file, catalog);
  cleanup.push(() => restored.dispose());
  await restored.start();
  expect(await restored.manage({ action: "status" })).toMatchObject({
    running: false,
    problem: "storage",
  });
  await expect(restored.manage({ action: "issue", name: "new", agents: false })).rejects.toThrow();
  expect(await readFile(file, "utf8")).toBe("{");
});

test("the gateway rejects wildcard, path and non-local HTTP origins", () => {
  for (const value of [
    "*",
    "null",
    "https://example.org/path",
    "http://example.org",
    "https://*.example.org",
  ]) {
    expect(gatewaySettings.shape.origins.safeParse([value]).success, value).toBe(false);
  }
  for (const value of ["https://example.org", "http://localhost:3000"]) {
    expect(gatewaySettings.shape.origins.safeParse([value]).success, value).toBe(true);
  }
});

test("existing keys keep only API access and new grants restrict channels, models, expiry and browser access", async () => {
  const { gateway, settings, base, headers, routes } = await fixture();
  routes.push({ kind: "agent", id: "demo/other", run: async () => "hidden" });
  await gateway.manage({
    action: "save",
    settings: { ...settings, models: routes.map((r) => r.id) },
  });
  const channel = (name: string) => base.replace("/v1", "/" + name + "/v1");
  expect((await fetch(channel("sdk") + "/models", { headers })).status).toBe(403);
  const grant = await gateway.manage({
    action: "issue",
    agents: true,
    name: "IDE",
    channels: ["acp", "sdk", "desktop", "extension"],
    models: ["demo/text"],
    days: 7,
  });
  const scoped = { ...headers, authorization: "Bearer " + grant.secret };
  expect((await post(base, scoped)).status).toBe(403);
  for (const name of ["acp", "sdk", "desktop"]) {
    expect(
      (await (await fetch(channel(name) + "/models", { headers: scoped })).json()).data.map(
        (r: { id: string }) => r.id,
      ),
    ).toEqual(["demo/text"]);
    expect((await post(channel(name), scoped, { model: "demo/other" })).status).toBe(404);
    expect((await post(channel(name), scoped)).status).toBe(200);
  }
  expect((await post(channel("extension"), scoped)).status).toBe(404);
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 86400000);
  try {
    expect((await post(channel("sdk"), scoped)).status).toBe(401);
  } finally {
    now.mockRestore();
  }
});

test("MCP is a stateless JSON-RPC endpoint with scoped discovery and tool calls", async () => {
  const { gateway, settings, base, headers } = await fixture();
  await gateway.manage({ action: "save", settings });
  const url = base.replace("/v1", "/mcp");
  const grant = await gateway.manage({
    action: "issue",
    name: "tools",
    agents: true,
    channels: ["mcp"],
  });
  const scoped = { ...headers, authorization: "Bearer " + grant.secret };
  expect((await fetch(url, { method: "POST", headers })).status).toBe(403);
  expect((await fetch(url, { headers: scoped })).status).toBe(405);
  expect(
    (
      await fetch(url, {
        method: "POST",
        headers: { ...scoped, "mcp-protocol-version": "invalid" },
        body: "{}",
      })
    ).status,
  ).toBe(400);
  const call = (method: string, params: object = {}, id: number | undefined = 1) =>
    fetch(url, {
      method: "POST",
      headers: scoped,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: method.startsWith("notifications/") ? undefined : id,
        method,
        params,
      }),
    });
  expect(await (await call("initialize", { protocolVersion: "2025-06-18" })).json()).toMatchObject({
    result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
  });
  expect((await call("notifications/initialized")).status).toBe(202);
  expect(
    (await (await call("tools/list")).json()).result.tools.map(
      (tool: { name: string }) => tool.name,
    ),
  ).toEqual(["list_models", "ask_model"]);
  const tool = async (name: string, args: object) =>
    (await call("tools/call", { name, arguments: args })).json();
  expect((await tool("list_models", {})).result.content[0].text).toContain("demo/text");
  expect(
    (await tool("ask_model", { model: "demo/text", prompt: "Hello" })).result.content[0].text,
  ).toBe("answer");
  expect((await tool("ask_model", { model: "missing", prompt: "Hello" })).result.isError).toBe(
    true,
  );
  expect((await (await call("unknown")).json()).error.code).toBe(-32601);
});

test("remote models require an opted-in host and a dedicated workspace, never use the host's ordinary project", async () => {
  const launch = vi.fn(async () => ({
    archive: async () => undefined,
    run: async () => ({ status: "idle", lastMessage: "from peer" }),
  }));
  const workspace = { id: "isolated", workspaceDirectory: "/work/paseo-gateway" };
  const dispose = vi.fn(async () => undefined);
  const peer = {
    workspaces: {
      list: async () => ({ entries: [workspace] }),
      ref: () => ({ refresh: async () => workspace, agents: { create: launch } }),
    },
    providers: {
      snapshot: async () => ({
        entries: [{ provider: "demo", status: "ready", models: [{ id: "model" }] }],
      }),
    },
    dispose,
  };
  const client = vi.fn(async () => peer);
  const host = { hosts: { client } } as unknown as Parameters<typeof peerCatalog>[0];
  expect(await peerCatalog(host, [])).toEqual([]);
  expect(client).not.toHaveBeenCalled();
  const routes = await peerCatalog(host, ["trusted-host"]);
  expect(routes).toHaveLength(1);
  const route = routes[0];
  expect(route.id).not.toContain("trusted-host");
  if (route.kind !== "agent") throw Error();
  expect(await route.run("hi", new AbortController().signal)).toBe("from peer");
  expect(launch).toHaveBeenCalledWith(
    expect.objectContaining({ config: expect.objectContaining({ provider: "demo/model" }) }),
  );
  workspace.workspaceDirectory = "/work/real-project";
  await expect(route.run("hi", new AbortController().signal)).rejects.toThrow();
  expect(await peerCatalog(host, ["trusted-host"])).toEqual([]);
  expect(launch).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledTimes(4);
});

test("only an explicit HTTPS proxy deployment can change the loopback listener", () => {
  for (const raw of [
    undefined,
    "http://workbench.example.org",
    "https://name:password@example.org/ai",
    "https://workbench.example.org/ai?token=bad",
  ]) {
    expect(
      gatewayDeployment({ PASEO_ACCOUNTS_PROXY: "1", PASEO_ACCOUNTS_PUBLIC_URL: raw }),
    ).toEqual({ proxyMode: false });
  }
  const config = { PASEO_ACCOUNTS_PUBLIC_URL: "https://workbench.example.org/ai/" };
  expect(gatewayDeployment(config)).toMatchObject({ proxyMode: false });
  expect(gatewayDeployment({ ...config, PASEO_ACCOUNTS_PROXY: "1" })).toEqual({
    proxyMode: true,
    publicUrl: "https://workbench.example.org/ai",
  });
});

test("the SDK enforces secure URLs and streams only scoped text", async () => {
  const { gateway, base, settings, issued } = await fixture();
  const url = base.slice(0, -3);
  expect(() => createGateway({ url: "http://example.org/ai", key: "test" })).toThrow();
  expect(() => createGateway({ url: url + "?invalid", key: "test" })).toThrow();
  await gateway.manage({ action: "save", settings });
  await expect(createGateway({ url, key: issued.secret! }).models()).rejects.toMatchObject({
    status: 403,
  });
  const grant = await gateway.manage({
    action: "issue",
    name: "app",
    channels: ["sdk"],
    models: ["demo/text"],
    agents: true,
  });
  const sdk = createGateway({ url, key: grant.secret! });
  expect(await sdk.models()).toEqual(["demo/text"]);
  const messages = [{ role: "user", content: "你好" }] as const;
  expect(await sdk.chat("demo/text", messages)).toBe("answer");
  let answer = "";
  for await (const chunk of sdk.stream("demo/text", messages)) answer += chunk;
  expect(answer).toBe("answer");
  await expect(sdk.chat("hidden", messages)).rejects.toMatchObject({ status: 404 });
  const cancelled = new AbortController();
  cancelled.abort();
  await expect(sdk.models({ signal: cancelled.signal })).rejects.toMatchObject({
    name: "AbortError",
  });
});

test("a slow remote refresh does not hold up local MCP requests, discovery or revocation", async () => {
  const remoteId = "agent/remote~abcd/demo/peer";
  const route: GatewayRoute = {
    id: remoteId,
    kind: "agent",
    hostId: "peer",
    run: async () => "peer answer",
  };
  const peers = vi.fn(async (_hosts: string[]): Promise<GatewayRoute[]> => [route]);
  const { gateway, base, settings, headers, issued } = await fixture(peers);
  await gateway.manage({
    action: "save",
    settings: { ...settings, hosts: ["peer"], models: [...settings.models, remoteId] },
  });
  // Legacy API keys were created before remote access existed.
  expect((await post(base, headers, { model: remoteId })).status).toBe(404);
  const grant = await gateway.manage({
    action: "issue",
    name: "app",
    channels: ["api", "mcp"],
    agents: true,
    models: [remoteId, "demo/text"],
  });
  const scoped = { ...headers, authorization: "Bearer " + grant.secret };
  expect((await post(base, scoped, { model: remoteId })).status).toBe(200);
  let finish!: (routes: GatewayRoute[]) => void;
  const delay = new Promise<GatewayRoute[]>((resolve) => {
    finish = resolve;
  });
  peers.mockClear();
  peers.mockImplementationOnce(() => delay);
  const refresh = gateway.manage({ action: "status" });
  try {
    await vi.waitFor(() => expect(peers).toHaveBeenCalledOnce());
    const response = await fetch(base.replace("/v1", "/mcp"), {
      method: "POST",
      headers: scoped,
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/call",
        id: 1,
        params: { name: "ask_model", arguments: { model: "demo/text", prompt: "hello" } },
      }),
    });
    expect((await response.json()).result.content[0].text).toBe("answer");
    expect((await (await fetch(base + "/models", { headers })).json()).data).toHaveLength(1);
    const revoked = await gateway.manage({ action: "revoke", id: issued.keys[0].id });
    expect(revoked.keys).toHaveLength(1);
    expect((await fetch(base + "/models", { headers })).status).toBe(401);
  } finally {
    finish([route]);
    await refresh;
  }
});

test("reopening the panel shares a fresh catalog while manual refresh forces discovery", async () => {
  const { gateway, catalog } = await fixture();
  catalog.mockClear();
  await gateway.manage({ action: "status", cached: true });
  expect(catalog).not.toHaveBeenCalled();
  await gateway.manage({ action: "status" });
  expect(catalog).toHaveBeenCalledOnce();
});

test("discovery disposes stalled peer connections and ignores duplicate hosts", async () => {
  vi.useFakeTimers();
  try {
    const dispose = vi.fn(async () => undefined);
    const client = vi.fn(async () => ({
      workspaces: { list: () => new Promise(() => {}) },
      providers: { snapshot: async () => ({ entries: [] }) },
      dispose,
    }));
    const host = { hosts: { client } } as unknown as Parameters<typeof peerCatalog>[0];
    const pending = peerCatalog(host, ["slow", "slow"]);
    await vi.advanceTimersByTimeAsync(4500);
    expect(await pending).toEqual([]);
    expect(client).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

test("the ACP stdio adapter negotiates a text session, streams an answer and closes", async () => {
  const { gateway, settings, base } = await fixture();
  await gateway.manage({ action: "save", settings });
  const { secret } = await gateway.manage({
    action: "issue",
    name: "editor",
    channels: ["acp"],
    agents: true,
  });
  const adapter = fileURLToPath(new URL("../connect/acp.mjs", import.meta.url));
  const child = spawn(process.execPath, [adapter], {
    windowsHide: true,
    env: {
      SystemRoot: process.env.SystemRoot,
      PASEO_GATEWAY_URL: base.slice(0, -3),
      PASEO_GATEWAY_KEY: secret,
    },
  });
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const lines = createInterface({ input: child.stdout });
  const stream = lines[Symbol.asyncIterator]();
  cleanup.push(async () => {
    lines.close();
    if (child.exitCode === null) child.kill();
    await closed;
  });
  function send(id: number, method: string, params: object) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  }
  async function receive() {
    const { value, done } = await stream.next();
    if (done) throw Error("Unexpected ACP exit");
    expect(value).not.toContain(secret);
    return JSON.parse(value);
  }
  send(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
  expect(await receive()).toMatchObject({ id: 1, result: { protocolVersion: 1 } });
  send(2, "session/new", { cwd: process.cwd(), mcpServers: [] });
  const {
    result: { sessionId, models },
  } = await receive();
  expect(models.currentModelId).toBe("demo/text");
  send(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: "hello" }] });
  expect(await receive()).toMatchObject({
    method: "session/update",
    params: { sessionId, update: { content: { text: "answer" } } },
  });
  expect(await receive()).toMatchObject({ id: 3, result: { stopReason: "end_turn" } });
  send(4, "session/close", { sessionId });
  expect(await receive()).toMatchObject({ id: 4, result: {} });
  child.stdin.end();
  expect(await closed).toBe(0);
});
