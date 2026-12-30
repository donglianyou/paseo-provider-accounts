import { gatewaySettings } from "../shared/gateway";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { gatewayCatalog } from "./gateway-catalog";
import { Gateway } from "./gateway";
import type { GatewayRoute } from "./gateway-routes";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});

async function fixture() {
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
  const gateway = new Gateway(file, catalog);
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
