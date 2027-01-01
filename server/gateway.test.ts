import * as quotaHttp from "./quota-http";
import { buildManagedAccount } from "./accounts";
import { workBuddyDeadline } from "../shared/workbuddy-session";
import { clientTools as limits } from "../shared/access-defaults.json";
import { createGateway } from "../connect/sdk.mjs";
import { gatewayDeployment } from "./gateway-access";
import { gatewayRpc, gatewaySettings } from "../shared/gateway";
import * as storage from "./account-storage";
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

test("off by default, routine responses hide credentials, revoke takes effect on a reused connection", async () => {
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

function targetKey({ id, revision }: { id: string; revision: number }) {
  return { id, revision };
}

test("a pre-upgrade digest can be edited offline and rebound only with its own original secret", async () => {
  const { gateway, issued, file, catalog, settings, headers, base } = await fixture();
  const [{ id, created }] = issued.keys;
  const secret = issued.secret!;
  await gateway.dispose();
  const before = JSON.parse(await readFile(file, "utf8"));
  const { digest } = before.keys[0];
  const expiresAt = created + 86400000;
  before.keys = [{ id, name: "legacy", agents: true, created, digest, expiresAt }];
  await writeFile(file, JSON.stringify(before));
  const master = join(file, "..", "gateway.key");
  await rm(master);
  const legacy = new Gateway(file, catalog);
  cleanup.push(() => legacy.dispose());
  await legacy.start();
  const list = await legacy.manage({ action: "status" });
  expect(list.keys[0]).toMatchObject({
    copyable: false,
    localOnly: true,
    revision: 0,
    channels: ["api"],
  });
  expect(list.settings.models).toEqual([]);
  expect(JSON.stringify(list)).not.toContain(digest);
  const edit = await legacy.manage({
    action: "edit",
    id,
    revision: 0,
    name: "updated",
    channels: ["api"],
    agents: true,
    models: null,
  });
  expect(edit.keys[0]).toMatchObject({
    id,
    name: "updated",
    created,
    expiresAt,
    localOnly: true,
    copyable: false,
    revision: 1,
  });
  expect(edit.keys[0].models).toBeUndefined();
  expect(edit.secret).toBeUndefined();
  const target = targetKey(edit.keys[0]);
  const unchanged = await readFile(file, "utf8");
  const noCopy = await legacy.manage({ action: "reveal", ...target });
  expect(noCopy.keyError).toBe("unavailable");
  expect(noCopy.secret).toBeUndefined();
  const wrong = await legacy.manage({ action: "restore", ...target, secret: "incorrect" });
  expect(wrong.keyError).toBe("mismatch");
  expect(wrong.secret).toBeUndefined();
  expect(await readFile(file, "utf8")).toEqual(unchanged);
  await expect(readFile(master)).rejects.toMatchObject({ code: "ENOENT" });
  await legacy.manage({ action: "save", settings });
  expect((await post(base, headers)).status).toBe(200);
  // An incoming Bearer token must never silently opt the caller into storage.
  await expect(readFile(master)).rejects.toMatchObject({ code: "ENOENT" });
  const bound = await legacy.manage({ action: "restore", ...target, secret });
  expect(bound.keys[0]).toMatchObject({ id, expiresAt, calls: 1, revision: 2, copyable: true });
  expect(bound.secret).toBeUndefined();
  const saved = await readFile(file, "utf8");
  expect(saved).not.toContain(secret);
  expect(JSON.parse(saved).keys[0].digest).toBe(digest);
  expect(JSON.stringify(bound)).not.toContain(JSON.parse(saved).keys[0].sealed);
  expect((await post(base, headers)).status).toBe(200);
  await legacy.dispose();
  const reloaded = new Gateway(file, catalog);
  cleanup.push(() => reloaded.dispose());
  await reloaded.start();
  const copied = await reloaded.manage({ action: "reveal", ...targetKey(bound.keys[0]) });
  expect(copied.secret).toBe(secret);
  expect((await reloaded.manage({ action: "status" })).secret).toBeUndefined();
  expect((await post(base, headers)).status).toBe(200);
});

test("editing applies scopes immediately and keeps key, expiry, offline grants and counters", async () => {
  const { gateway, settings, catalog, base, routes } = await fixture();
  routes.push({ id: "demo/other", kind: "agent", run: async () => "other" });
  await gateway.manage({
    action: "save",
    settings: { ...settings, models: routes.map((route) => route.id) },
  });
  const grant = await gateway.manage({
    action: "issue",
    channels: ["api", "sdk"],
    agents: true,
    name: "app",
    days: 30,
    models: ["demo/text", "demo/other", "demo/paused"],
  });
  const first = grant.keys[1];
  const headers = { authorization: "Bearer " + grant.secret, "content-type": "application/json" };
  const sdk = base.replace("/v1", "/sdk/v1");
  expect((await post(sdk, headers)).status).toBe(200);
  catalog.mockClear();
  const edited = await gateway.manage({
    action: "edit",
    ...targetKey(first),
    name: "renamed",
    agents: true,
    channels: ["api"],
    models: ["demo/text", "demo/paused"],
  });
  expect(edited.keys[1]).toMatchObject({
    name: "renamed",
    calls: 1,
    created: first.created,
    expiresAt: first.expiresAt,
    models: ["demo/text", "demo/paused"],
    revision: 1,
  });
  expect(edited.secret).toBeUndefined();
  expect((await gateway.manage({ action: "reveal", ...targetKey(edited.keys[1]) })).secret).toBe(
    grant.secret,
  );
  expect(catalog).not.toHaveBeenCalled();
  expect((await post(sdk, headers)).status).toBe(403);
  expect((await post(base, headers, { model: "demo/other" })).status).toBe(404);
  expect((await post(base, headers)).status).toBe(200);
  const blocked = await gateway.manage({
    action: "edit",
    ...targetKey(edited.keys[1]),
    name: "paused",
    agents: false,
    channels: ["api"],
    models: null,
    days: 0,
  });
  expect(blocked.keys[1].expiresAt).toBeUndefined();
  expect((await post(base, headers)).status).toBe(404);
  expect(
    (
      await gateway.manage({
        action: "edit",
        ...targetKey(blocked.keys[1]),
        name: "ignored",
        agents: true,
        channels: ["api"],
        models: ["unknown"],
      })
    ).keyError,
  ).toBe("policy");
});

test("reset changes only the credential, rejects stale actions and survives a restart", async () => {
  const { gateway, settings, catalog, file, base } = await fixture();
  await gateway.manage({ action: "save", settings });
  const grant = await gateway.manage({
    action: "issue",
    name: "terminal",
    agents: true,
    channels: ["api"],
    days: 7,
    models: settings.models,
  });
  const key = grant.keys[1];
  const target = targetKey(key);
  const access = (secret?: string) =>
    fetch(base + "/models", { headers: { authorization: "Bearer " + secret } });
  expect((await access(grant.secret)).status).toBe(200);
  const [reset, concurrent] = await Promise.all([
    gateway.manage({ action: "rotate", ...target }),
    gateway.manage({ action: "rotate", ...target }),
  ]);
  expect(reset.secret).toBeTruthy();
  expect(reset.secret).not.toBe(grant.secret);
  expect(reset.keys[1]).toMatchObject({ ...key, calls: 1, revision: 1 });
  expect(concurrent.keyError).toBe("stale");
  expect(concurrent.secret).toBeUndefined();
  expect((await gateway.manage({ action: "reveal", ...target })).secret).toBeUndefined();
  expect((await gateway.manage({ action: "revoke", ...target })).keyError).toBe("stale");
  expect(
    (
      await gateway.manage({
        action: "edit",
        ...target,
        name: "old",
        agents: false,
        channels: ["sdk"],
        models: null,
      })
    ).keyError,
  ).toBe("stale");
  expect((await access(grant.secret)).status).toBe(401);
  expect((await access(reset.secret)).status).toBe(200);
  const data = await readFile(file, "utf8");
  expect(data).not.toContain(grant.secret);
  expect(data).not.toContain(reset.secret);
  await gateway.dispose();
  const next = new Gateway(file, catalog);
  cleanup.push(() => next.dispose());
  await next.start();
  const latest = targetKey(reset.keys[1]);
  expect((await next.manage({ action: "reveal", ...latest })).secret).toBe(reset.secret);
  expect((await access(grant.secret)).status).toBe(401);
  await next.manage({ action: "revoke", ...latest });
  expect((await next.manage({ action: "reveal", ...latest })).keyError).toBe("stale");
  expect((await access(reset.secret)).status).toBe(401);
  expect(await readFile(file, "utf8")).not.toContain(JSON.parse(data).keys[1].sealed);
});

test("missing, damaged or swapped encrypted copies never interfere with API authentication", async () => {
  const { gateway, issued, catalog, headers, base, settings, file } = await fixture();
  await gateway.manage({ action: "save", settings });
  const other = await gateway.manage({
    action: "issue",
    name: "other",
    agents: false,
    channels: ["api"],
  });
  await gateway.dispose();
  const stored = JSON.parse(await readFile(file, "utf8"));
  stored.keys[0].sealed = stored.keys[1].sealed;
  await writeFile(file, JSON.stringify(stored));
  const reload = new Gateway(file, catalog);
  cleanup.push(() => reload.dispose());
  await reload.start();
  const target = targetKey(issued.keys[0]);
  const reveal = await reload.manage({ action: "reveal", ...target });
  expect(reveal.keyError).toBe("unavailable");
  expect(reveal.secret).toBeUndefined();
  expect((await post(base, headers)).status).toBe(200);
  const master = join(file, "..", "gateway.key");
  await rm(master);
  const valid = targetKey(other.keys[1]);
  expect((await reload.manage({ action: "reveal", ...valid })).keyError).toBe("unavailable");
  await expect(readFile(master)).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(master, "incomplete");
  const failed = await reload.manage({ action: "rotate", ...target });
  expect(failed.keyError).toBe("storage");
  expect(failed.secret).toBeUndefined();
  expect(await readFile(master, "utf8")).toBe("incomplete");
  expect(await readFile(file, "utf8")).toBe(JSON.stringify(stored));
  expect((await post(base, headers)).status).toBe(200);
});

test("key commands reject missing scope, duplicate grants, invalid changes and unversioned edits", () => {
  const edit = {
    action: "edit",
    id: "demo",
    revision: 0,
    name: "label",
    channels: ["api"],
    agents: false,
  };
  const valid = { ...edit, models: ["demo/local"] };
  expect(gatewayRpc.input.safeParse(edit).success).toBe(false);
  for (const patch of [
    { models: [] },
    { models: ["demo/local", "demo/local"] },
    { channels: [] },
    { channels: ["api", "api"] },
    { revision: undefined },
    { days: -1 },
    { name: "  " },
  ])
    expect(gatewayRpc.input.safeParse({ ...valid, ...patch }).success).toBe(false);
  expect(gatewayRpc.input.safeParse({ ...edit, models: null, days: 0 }).success).toBe(true);
  for (const action of ["restore", "rotate", "reveal"]) {
    expect(gatewayRpc.input.safeParse({ action, id: "demo" }).success).toBe(false);
  }
});

test("a failed atomic write cannot replace, reveal, edit or revoke the active credential", async () => {
  const { gateway, settings, headers, base, issued, file } = await fixture();
  await gateway.manage({ action: "save", settings });
  const target = targetKey(issued.keys[0]);
  const stored = await readFile(file, "utf8");
  const save = vi.spyOn(storage, "writeFileAtomic").mockRejectedValue(new Error("unwritable"));
  try {
    for (const command of [
      { action: "rotate" as const, ...target },
      { action: "revoke" as const, ...target },
      {
        action: "edit" as const,
        ...target,
        name: "edit",
        agents: false,
        channels: ["api" as const],
        models: null,
      },
      { action: "issue" as const, name: "client", agents: true },
    ]) {
      const result = await gateway.manage(command);
      expect(result.keyError).toBe("storage");
      expect(result.secret).toBeUndefined();
      expect(result.keys).toEqual(issued.keys);
    }
  } finally {
    save.mockRestore();
  }
  expect(await readFile(file, "utf8")).toBe(stored);
  expect((await gateway.manage({ action: "reveal", ...target })).secret).toBe(issued.secret);
  expect((await post(base, headers)).status).toBe(200);
});

test.each(["edit", "rotate"] as const)(
  "%s interrupts only the affected key's in-flight request",
  async (action) => {
    const { gateway, base, settings, issued, headers, routes } = await fixture();
    let finish = () => {};
    const gate = new Promise<string>((resolve) => {
      finish = () => resolve("finished");
    });
    const run = vi.fn(() => gate);
    routes[0] = { id: "demo/text", kind: "agent", run };
    await gateway.manage({ action: "save", settings });
    const other = await gateway.manage({
      action: "issue",
      name: "other",
      agents: true,
      channels: ["api"],
    });
    const response = post(base, headers);
    const unaffected = post(base, { ...headers, authorization: "Bearer " + other.secret });
    try {
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      const target = targetKey(issued.keys[0]);
      await gateway.manage(
        action === "rotate"
          ? { action, ...target }
          : {
              action,
              ...target,
              name: "restricted",
              agents: false,
              channels: ["api"],
              models: null,
            },
      );
      expect((await response).status).toBe(503);
    } finally {
      finish();
    }
    expect((await unaffected).status).toBe(200);
  },
);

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
  const workspace = { agents: { create } };
  const workspaces = {
    create: vi.fn(async () => workspace),
    archive: vi.fn(async () => undefined),
  };
  const catalog = await gatewayCatalog({
    config: { get: async () => ({ config }) },
    providers: { snapshot: async () => ({ entries }) },
  } as unknown as Parameters<typeof gatewayCatalog>[0], undefined, undefined, async (run) => {
    return run(workspaces as unknown as Parameters<typeof run>[0]);
  });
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
        modeId: "auto",
        options: {
          sandbox_mode: "read-only",
          approval_policy: "on-request",
          web_search: "disabled",
        },
        toolPolicy: { preapproved: [], unmatched: "deny" },
      }),
    }),
  );
  expect(archive).toHaveBeenCalledOnce();
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(workspaces.create).toHaveBeenCalledWith({
    source: { kind: "managed_directory" },
    background: true,
    title: "API",
  });
  expect(workspaces.archive).toHaveBeenCalledWith(workspace);
  create.mockRejectedValueOnce(new Error("launch failed"));
  await expect(agent.run("test", new AbortController().signal)).rejects.toThrow("launch failed");
  expect(workspaces.archive).toHaveBeenCalledTimes(2);
  const controller = new AbortController();
  controller.abort();
  await expect(agent.run("test", controller.signal)).rejects.toThrow();
  expect(workspaces.create).toHaveBeenCalledTimes(2);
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
  // Editing a key issued before remote access existed cannot implicitly add peers.
  await gateway.manage({
    action: "edit",
    ...targetKey(issued.keys[0]),
    name: "updated",
    agents: true,
    channels: ["api", "sdk"],
    models: null,
  });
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

const inventoryTool = {
  type: "function",
  function: {
    name: "lookup_stock",
    description: "Read stock from the client inventory",
    parameters: {
      type: "object",
      properties: { sku: { type: "string" }, limit: { type: "integer" } },
      required: ["sku"],
      additionalProperties: false,
    },
  },
};
const stock = { sku: "茶叶", limit: 1 };
const decision = JSON.stringify({
  content: "",
  calls: [{ name: inventoryTool.function.name, arguments: JSON.stringify(stock) }],
});
const answer = JSON.stringify({ content: "库存 12 件", calls: [] });
const events = (value: string) =>
  value
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)));

test("DBX Chat streams a client tool request, accepts its result and returns only the answer", async () => {
  const { routes, gateway, settings, base, headers } = await fixture();
  const prompts: string[] = [];
  routes[0] = {
    id: "demo/text",
    kind: "agent",
    run: async (prompt, _signal, emit) => {
      expect(emit).toBeUndefined();
      prompts.push(prompt);
      return prompts.length === 1 ? decision : answer;
    },
  };
  await gateway.manage({ action: "save", settings });
  const messages = [
    { role: "system", content: "Use the client's stock data" },
    { role: "user", content: "How many tea packs?" },
  ];
  const params = {
    stream: true,
    tools: [inventoryTool],
    tool_choice: "auto",
    stream_options: { include_usage: true },
    messages,
  };
  const first = await post(base, headers, params);
  expect(first.status).toBe(200);
  const body = await first.text();
  expect(body).toContain("data: [DONE]");
  expect(body).not.toContain('"calls":');
  const chunks = events(body).map((e) => e.choices[0]);
  expect(chunks.at(-1)?.finish_reason).toBe("tool_calls");
  const deltas = chunks.flatMap((c) => c.delta.tool_calls ?? []);
  const start = deltas.find((d) => d.id);
  expect(start).toMatchObject({ index: 0, type: "function", function: { name: "lookup_stock" } });
  expect(start.id).toMatch(/^call_/);
  const args = deltas.map((d) => d.function.arguments ?? "").join("");
  expect(JSON.parse(args)).toEqual(stock);
  expect(prompts[0]).toContain(inventoryTool.function.description);
  const second = await post(base, headers, {
    ...params,
    messages: [
      ...messages,
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: start.id,
            type: "function",
            function: { name: start.function.name, arguments: args },
          },
        ],
      },
      { role: "tool", tool_call_id: start.id, content: "Stock available: 12" },
    ],
  });
  expect(second.status).toBe(200);
  const final = events(await second.text());
  expect(final.map((e) => e.choices[0].delta.content ?? "").join("")).toBe("库存 12 件");
  expect(final.at(-1)?.choices[0].finish_reason).toBe("stop");
  expect(prompts[1]).toContain(start.id);
  expect(prompts[1]).toContain("Stock available: 12");
  expect(prompts).toHaveLength(2);
});

const toolParams = { tools: [inventoryTool] };
const callTurn = {
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: "a",
      type: "function",
      function: { name: "lookup_stock", arguments: JSON.stringify(stock) },
    },
  ],
};
const toolResult = { role: "tool", tool_call_id: "a", content: "Stock available: 12" };

test("reports available provider token counts in the client's protocol, including the final Chat usage chunk", async () => {
  const { gateway, settings, headers, base, routes } = await fixture();
  const usage = { inputTokens: 141, outputTokens: 23, cachedInputTokens: 60 };
  const chat = {
    prompt_tokens: 141,
    completion_tokens: 23,
    total_tokens: 164,
    prompt_tokens_details: { cached_tokens: 60 },
  };
  const responses = {
    input_tokens: 141,
    output_tokens: 23,
    total_tokens: 164,
    input_tokens_details: { cached_tokens: 60 },
  };
  const messages = { input_tokens: 81, output_tokens: 23, cache_read_input_tokens: 60 };
  routes[0] = {
    id: "demo/text",
    kind: "agent",
    run: async (_prompt, _signal, _emit, schema) => ({ text: schema ? decision : "ok", usage }),
  };
  await gateway.manage({ action: "save", settings });
  for (const params of [{}, toolParams]) {
    expect((await (await post(base, headers, params)).json()).usage).toEqual(chat);
    const stream = events(
      await (
        await post(base, headers, {
          ...params,
          stream: true,
          stream_options: { include_usage: true },
        })
      ).text(),
    );
    expect(stream.at(-1)).toMatchObject({ choices: [], usage: chat });
    expect(stream.at(-1).id).toBe(stream[0].id);
    const usual = events(await (await post(base, headers, { ...params, stream: true })).text());
    expect(usual.at(-1).choices[0].finish_reason).toBe(
      params === toolParams ? "tool_calls" : "stop",
    );
  }
  const nativeTools = [{ type: "function", ...inventoryTool.function }];
  for (const tools of [[], nativeTools]) {
    const frames = events(
      await (
        await post(base, headers, { tools, stream: true, input: "test" }, "/responses")
      ).text(),
    );
    expect(frames.at(-1).response.usage).toEqual(responses);
    const claude = tools.map((t) => ({ name: t.name, input_schema: t.parameters }));
    const nativeMessage = await (await post(base, headers, { tools: claude }, "/messages")).json();
    expect(nativeMessage.usage).toEqual(messages);
    const message = events(
      await (await post(base, headers, { tools: claude, stream: true }, "/messages")).text(),
    );
    expect(message.at(-2).usage).toEqual(messages);
  }
  for (const report of [
    { inputTokens: 2 },
    { ...usage, inputTokens: NaN },
    { ...usage, outputTokens: -1 },
  ]) {
    routes[0] = {
      id: "demo/text",
      kind: "agent",
      run: async () => ({ text: "ok", usage: report }),
    };
    await gateway.manage({ action: "save", settings });
    const reply = await (await post(base, headers)).json();
    expect(reply.usage).toBeUndefined();
    expect(reply.choices[0].message.content).toBe("ok");
  }
});

test("a Motty Ask request can advertise a function without requesting a tool", async () => {
  const { routes, gateway, settings, base, headers } = await fixture();
  const run = vi.fn(async () => JSON.stringify({ content: "I am a test assistant.", calls: [] }));
  routes[0] = { id: "demo/text", kind: "agent", run };
  await gateway.manage({ action: "save", settings });
  const result = await post(base, headers, {
    stream: true,
    stream_options: { include_usage: true },
    model: "demo/text",
    messages: [
      { role: "system", content: "Only answer. Ask before switching modes." },
      { role: "user", content: "Which model?" },
    ],
    tools: [
      {
        type: "function",
        function: { name: "request_agent_mode", parameters: { type: "object" } },
      },
    ],
  });
  expect(result.status).toBe(200);
  const stream = await result.text();
  expect(
    events(stream)
      .map((e) => e.choices[0].delta.content ?? "")
      .join(""),
  ).toBe("I am a test assistant.");
  expect(stream).not.toContain("tool_calls");
  expect(stream).not.toContain("request_agent_mode");
  expect(run).toHaveBeenCalledWith(
    expect.stringContaining("request_agent_mode"),
    expect.anything(),
    undefined,
    expect.objectContaining({ type: "object", additionalProperties: false }),
  );
});

test("Chat accepts several client calls and reverse-order results with no additional tools", async () => {
  const { routes, gateway, settings, base, headers } = await fixture();
  const call = { name: "lookup_stock", arguments: JSON.stringify(stock) };
  const run = vi
    .fn()
    .mockResolvedValueOnce(
      JSON.stringify({ content: "", calls: [call, { ...call, arguments: '{"sku":"B"}' }] }),
    )
    .mockResolvedValueOnce(answer);
  routes[0] = { id: "demo/text", kind: "agent", run };
  await gateway.manage({ action: "save", settings });
  const reply = await (
    await post(base, headers, { ...toolParams, tool_choice: "required" })
  ).json();
  const assistant = reply.choices[0].message;
  expect(assistant.content).toBeNull();
  expect(assistant.tool_calls).toHaveLength(2);
  const [a, b] = assistant.tool_calls;
  expect(a.id).not.toEqual(b.id);
  expect(JSON.parse(a.function.arguments)).toEqual(stock);
  const follow = await post(base, headers, {
    messages: [
      { role: "user", content: "Compare stock" },
      assistant,
      { ...toolResult, tool_call_id: b.id },
      { ...toolResult, tool_call_id: a.id },
    ],
  });
  expect((await follow.json()).choices[0].message.content).toBe("库存 12 件");
  expect(run.mock.calls[1][0]).toContain('"choice":"none"');
});

test("does not accept an undeclared or malformed call, even as the last call of a stream", async () => {
  const { routes, gateway, settings, base, headers } = await fixture();
  const valid = { name: "lookup_stock", arguments: JSON.stringify(stock) };
  const run = vi.fn();
  routes[0] = { id: "demo/text", kind: "agent", run };
  await gateway.manage({ action: "save", settings });
  const bad = [
    "not a decision",
    JSON.stringify({ content: "", calls: [] }),
    ...[
      { ...valid, name: "not_offered" },
      { ...valid, arguments: "not-json" },
      { ...valid, arguments: "[]" },
      { ...valid, arguments: '{"limit":1}' },
      { ...valid, arguments: '{"sku":"x","limit":0.3}' },
      { ...valid, arguments: '{"sku":"x","extra":"fixture-private"}' },
    ].map((invalid) => JSON.stringify({ content: "fixture-private", calls: [valid, invalid] })),
  ];
  for (const raw of bad) {
    run.mockResolvedValueOnce(raw);
    const result = await post(base, headers, { ...toolParams, stream: true });
    expect(result.status).toBe(502);
    expect(result.headers.get("content-type")).toContain("application/json");
    const body = await result.text();
    expect(body).not.toContain("fixture-private");
    expect(body).not.toContain("tool_calls");
    expect(JSON.parse(body).error.code).toBe("invalid_client_tool_call");
  }
});

test("limits client schemas, previous calls and arguments before sending them to the model or client", async () => {
  const { routes, gateway, settings, base, headers } = await fixture();
  const run = vi.fn();
  routes[0] = { id: "demo/text", kind: "agent", run };
  await gateway.manage({ action: "save", settings });
  const deep = Array.from({ length: limits.schemaDepth + 1 }).reduce<object>(
    (nested) => ({ nested }),
    {},
  );
  const history = (args: unknown) => [
    {
      ...callTurn,
      tool_calls: [
        { id: "a", type: "function", function: { name: "lookup_stock", arguments: args } },
      ],
    },
    toolResult,
  ];
  const offered = (parameters: object) => [
    { type: "function", function: { name: "lookup_stock", parameters } },
  ];
  for (const params of [
    { tools: offered(deep) },
    { messages: history(JSON.stringify(deep)) },
    { messages: history({ sku: "a".repeat(limits.argumentBytes) }) },
    { messages: history('{"qty":1e400}') },
    {
      tools: Array.from({ length: limits.definitions + 1 }, (_, i) => ({
        type: "function",
        function: { name: "fn" + i },
      })),
    },
  ]) {
    expect((await post(base, headers, params)).status).toBe(400);
  }
  expect(run).not.toHaveBeenCalled();
  for (const args of [
    JSON.stringify(deep),
    '{"qty":1e400}',
    JSON.stringify({ sku: "a".repeat(limits.argumentBytes) }),
  ]) {
    run.mockResolvedValueOnce(
      JSON.stringify({ content: "", calls: [{ name: "lookup_stock", arguments: args }] }),
    );
    const result = await post(base, headers, { tools: offered({}), stream: true });
    expect(result.status).toBe(502);
    expect((await result.json()).error.code).toBe("invalid_client_tool_call");
  }
});

test("respects disabled, required, explicitly selected and serial tool choices", async () => {
  const { routes, gateway, settings, base, headers } = await fixture();
  const run = vi
    .fn()
    .mockResolvedValueOnce("plain text")
    .mockResolvedValueOnce(answer)
    .mockResolvedValueOnce(decision)
    .mockResolvedValueOnce(
      JSON.stringify({
        content: "",
        calls: [...JSON.parse(decision).calls, ...JSON.parse(decision).calls],
      }),
    );
  routes[0] = { id: "demo/text", kind: "agent", run };
  await gateway.manage({ action: "save", settings });
  const plain = await post(base, headers, {
    ...toolParams,
    tool_choice: "none",
    response_format: { type: "text" },
  });
  expect((await plain.json()).choices[0].message.content).toBe("plain text");
  expect(run.mock.calls[0][0]).not.toContain("lookup_stock");
  expect((await post(base, headers, { ...toolParams, tool_choice: "required" })).status).toBe(502);
  const selected = await post(base, headers, {
    ...toolParams,
    tools: [inventoryTool, { type: "function", function: { name: "other" } }],
    tool_choice: { type: "function", function: { name: "other" } },
  });
  expect(selected.status).toBe(502);
  expect(run.mock.calls[2][0]).not.toContain("lookup_stock");
  expect((await post(base, headers, { ...toolParams, parallel_tool_calls: false })).status).toBe(
    502,
  );
});

test("malformed history or schemas fail before creating a host agent", async () => {
  const { routes, gateway, settings, base, headers } = await fixture();
  const run = vi.fn();
  routes[0] = { id: "demo/text", kind: "agent", run };
  await gateway.manage({ action: "save", settings });
  for (const input of [
    { tools: [inventoryTool, inventoryTool] },
    { tools: [{ type: "function", function: { name: "bad name" } }] },
    { tools: [{ type: "function", function: { name: "invalid", parameters: { type: "array" } } }] },
    { tool_choice: { type: "function", function: { name: "not_offered" } } },
    { messages: [toolResult] },
    { messages: [callTurn] },
    { messages: [callTurn, { ...toolResult, tool_call_id: "wrong" }] },
    { messages: [callTurn, toolResult, toolResult] },
    { messages: [callTurn, callTurn] },
    {
      messages: [
        { role: "user", content: [{ type: "image_url", image_url: "https://example.org" }] },
      ],
    },
    { previous_response_id: "other" },
    { n: 2 },
  ])
    expect((await post(base, headers, { ...toolParams, ...input })).status).toBe(400);
  expect(run).not.toHaveBeenCalled();
});

const stockQuestion = [{ role: "user", content: "Check stock" }];

test("Responses emits function events and replays the call and its output", async () => {
  const { routes, gateway, settings, base, headers } = await fixture();
  const run = vi.fn().mockResolvedValueOnce(decision).mockResolvedValueOnce(answer);
  routes[0] = { id: "demo/text", kind: "agent", run };
  await gateway.manage({ action: "save", settings });
  const tools = [{ type: "function", ...inventoryTool.function, strict: false }];
  const input = [{ role: "developer", content: "Use the client" }, ...stockQuestion];
  const first = await post(
    base,
    headers,
    { tools, store: false, stream: true, input },
    "/responses",
  );
  const frames = events(await first.text());
  expect(frames.map((f) => f.sequence_number)).toEqual(frames.map((_, i) => i));
  expect(frames.map((f) => f.type)).toEqual([
    "response.created",
    "response.in_progress",
    "response.output_item.added",
    "response.function_call_arguments.delta",
    "response.function_call_arguments.done",
    "response.output_item.done",
    "response.completed",
  ]);
  const call = frames.at(-1).response.output[0];
  expect(call).toMatchObject({
    type: "function_call",
    status: "completed",
    name: inventoryTool.function.name,
  });
  expect(frames[3].item_id).toBe(call.id);
  expect(JSON.parse(frames[3].delta)).toEqual(stock);
  const after = await post(
    base,
    headers,
    {
      tools,
      input: [
        ...input,
        call,
        { type: "function_call_output", call_id: call.call_id, output: toolResult.content },
      ],
    },
    "/responses",
  );
  expect((await after.json()).output[0].content[0].text).toBe("库存 12 件");
  expect(run.mock.calls[1][0]).toContain(toolResult.content);
});

test("Messages maps tool_use and tool_result and does not emit reasoning or invalid tool fragments", async () => {
  const { routes, gateway, settings, base, headers } = await fixture();
  const run = vi
    .fn()
    .mockResolvedValueOnce(decision)
    .mockResolvedValueOnce(decision)
    .mockResolvedValueOnce(answer);
  routes[0] = { id: "demo/text", kind: "agent", run };
  await gateway.manage({ action: "save", settings });
  const tools = [
    { name: inventoryTool.function.name, input_schema: inventoryTool.function.parameters },
  ];
  const params = {
    system: [{ type: "text", text: "Client functions only" }],
    tools,
    messages: stockQuestion,
    tool_choice: { type: "auto" },
  };
  const result = await post(base, headers, { ...params, stream: true }, "/messages");
  const frames = events(await result.text());
  expect(frames[1].content_block).toMatchObject({
    type: "tool_use",
    name: "lookup_stock",
    input: {},
  });
  expect(JSON.parse(frames[2].delta.partial_json)).toEqual(stock);
  expect(frames.at(-2).delta.stop_reason).toBe("tool_use");
  expect(frames.at(-1).type).toBe("message_stop");
  const full = await (await post(base, headers, params, "/messages")).json();
  expect(full.content[0].input).toEqual(stock);
  const messages = [
    ...stockQuestion,
    { role: "assistant", content: full.content },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: full.content[0].id,
          content: [{ type: "text", text: toolResult.content }],
        },
      ],
    },
  ];
  const after = await post(base, headers, { ...params, messages }, "/messages");
  expect((await after.json()).content[0].text).toBe("库存 12 件");
  expect(run.mock.calls[2][0]).toContain(toolResult.content);
});

test("revoking the key before the decision finishes cannot release a client function", async () => {
  const { routes, gateway, settings, base, headers, issued } = await fixture();
  let release = () => {};
  const run = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        release = () => resolve(decision);
      }),
  );
  routes[0] = { id: "demo/text", kind: "agent", run };
  await gateway.manage({ action: "save", settings });
  const response = post(base, headers, { ...toolParams, stream: true });
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  await gateway.manage({ action: "revoke", id: issued.keys[0].id });
  release();
  const res = await response;
  expect(res.status).toBe(503);
  expect(await res.text()).not.toContain("lookup_stock");
});

test("a client function never becomes a Paseo host tool or overrides a permission refusal", async () => {
  const { gateway, settings, base, headers, routes } = await fixture();
  const config = {
    providers: {
      demo: {
        extends: "codex",
        env: { OPENAI_BASE_URL: "https://example.org/v1", OPENAI_API_KEY: "fixture" },
      },
    },
  };
  const entries = [{ provider: "demo", status: "ready", models: [{ id: "chat" }] }];
  const archive = vi.fn(async () => undefined);
  const waitForFinish = vi
    .fn()
    .mockResolvedValueOnce({ status: "permission" })
    .mockResolvedValueOnce({ status: "idle", lastMessage: answer });
  const create = vi.fn(async () => ({ archive, waitForFinish }));
  const unscoped = vi.fn();
  const workspace = { agents: { create } };
  const workspaces = {
    create: vi.fn(async () => workspace),
    archive: vi.fn(async () => undefined),
  };
  const catalog = await gatewayCatalog({
    config: { get: async () => ({ config }) },
    providers: { snapshot: async () => ({ entries }) },
    agents: { create: unscoped },
    workspaces,
  } as unknown as Parameters<typeof gatewayCatalog>[0]);
  const agent = catalog.find((r) => r.kind === "agent");
  if (!agent || agent.kind !== "agent") throw Error("test model unavailable");
  routes[0] = { ...agent, id: "demo/text" };
  await gateway.manage({ action: "save", settings });
  const blocked = await post(base, headers, toolParams);
  expect(blocked.status).toBe(403);
  expect((await blocked.json()).error.code).toBe("agent_permission_required");
  expect((await post(base, headers, toolParams)).status).toBe(200);
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      prompt: expect.stringContaining(inventoryTool.function.name),
      outputSchema: expect.objectContaining({ type: "object", additionalProperties: false }),
      config: expect.objectContaining({
        toolPolicy: { preapproved: [], unmatched: "deny" },
        mcpServers: {},
        modeId: "auto",
        options: {
          sandbox_mode: "read-only",
          approval_policy: "on-request",
          web_search: "disabled",
        },
      }),
    }),
  );
  expect(archive).toHaveBeenCalledTimes(2);
  // Creating a workspace with a prompt can also send it to Paseo's title generator.
  expect(unscoped).not.toHaveBeenCalled();
  expect(workspaces.create).toHaveBeenCalledTimes(2);
  expect(workspaces.create).toHaveBeenCalledWith({
    source: { kind: "managed_directory" },
    background: true,
    title: "API",
  });
  expect(workspaces.archive).toHaveBeenCalledTimes(2);
  expect(workspaces.archive).toHaveBeenCalledWith(workspace);
});

test("WorkBuddy only expires after both access and refresh have ended", () => {
  const session = (auth: object) => JSON.stringify({session:{auth:{accessToken:"fixture", ...auth}}});
  expect(workBuddyDeadline(session({expiresAt: 1700000000}))).toBe(1700000000000);
  expect(workBuddyDeadline(session({expiresAt: 1700000000123, refreshToken:"fixture"}))).toBeUndefined();
  expect(workBuddyDeadline(session({expiresAt: 1700000000123, refreshExpiresAt: 1700086400123,
    refreshToken: "fixture"}))).toBe(1700086400123);
  expect(workBuddyDeadline(session({}))).toBeUndefined();
  expect(workBuddyDeadline("invalid json")).toBeUndefined();
});

test("a ready WorkBuddy ACP session cannot expose an expired login or start an agent", async () => {
  const { gateway, settings, base, headers, routes } = await fixture();
  const provider = "workbuddy";
  const model = "agent/workbuddy/hy4.1-flash";
  const env = {
    PASEO_ACP_PRESET: provider,
    PASEO_ACCOUNT_LOGIN: JSON.stringify({provider, version: 1, session: {auth: {
      accessToken: "access-fixture", expiresAt: Date.now() - 3000,
      refreshToken: "refresh-fixture", refreshExpiresAt: Date.now() - 1000,
    }}}),
  };
  const cfg = {
    extends: "acp",
    command: ["node", "--import=data:text/javascript;base64,bGVnYWN5", "-e", "0", provider],
    env,
  };
  const entry = { provider, status: "ready" as const, models: [{id:"hy4.1-flash", label:"Flash"}] };
  const account = await buildManagedAccount(provider, cfg, entry, {quick:true});
  expect(account).toMatchObject({ authState:"logged_out", providerStatus:"error" });
  expect(account.authSummary).toContain("WorkBuddy login expired");
  const create = vi.fn();
  const catalog = await gatewayCatalog({
    config: {get: async () => ({config: {providers: {workbuddy: cfg}}})},
    providers: {snapshot: async () => ({entries:[entry]})},
    workspaces: { create },
  } as unknown as Parameters<typeof gatewayCatalog>[0]);
  expect(catalog.map(r => r.id)).toEqual([model]);
  routes.push(...catalog);
  const status = await gateway.manage({
    action: "save", settings: { ...settings, models: [...settings.models, model] },
  });
  expect(status.routes.map(r => r.id)).toEqual(["demo/text"]);
  expect(status.settings.models).toContain(model);
  const list = await (await fetch(base + "/models", {headers})).json();
  expect(list.data.map((item: {id:string}) => item.id)).toEqual(["demo/text"]);
  const response = await post(base, headers, {model, stream:true});
  expect(response.status).toBe(424);
  expect((await response.json()).error.code).toBe("upstream_login_expired");
  expect(create).not.toHaveBeenCalled();
  expect((await post(base, headers)).status).toBe(200);
});

test("WorkBuddy checks its own snapshot while leaving API keys and renewable sessions usable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wb-expiry-"));
  cleanup.push(() => rm(dir, {recursive:true,force:true}));
  const file = join(dir, "paseo-auth-snapshot.json");
  const env = {PASEO_ACP_PRESET:"workbuddy", CODEBUDDY_CONFIG_DIR:dir};
  const cfg = {extends:"acp",command:["codebuddy","--acp"],env};
  const entry = {provider:"workbuddy",status:"ready" as const, models:[]};
  const auth = {accessToken:"fixture",expiresAt:Date.now()-500,refreshToken:"refresh",refreshExpiresAt:Date.now()-100};
  await writeFile(file, JSON.stringify({session:{auth}}));
  expect((await buildManagedAccount("workbuddy",cfg,entry)).authState).toBe("logged_out");
  const keyed = {...cfg,env:{...env,CODEBUDDY_API_KEY:"fresh-key"}};
  expect((await buildManagedAccount("workbuddy",keyed,entry)).authState).toBe("api_key");
  auth.refreshExpiresAt = Date.now()+60000;
  await writeFile(file, JSON.stringify({session:{auth}}));
  expect((await buildManagedAccount("workbuddy",cfg,entry)).authState).toBe("logged_in");
});

test("a cached route stops accepting requests at login expiry and recovers after renewal", async () => {
  const { gateway, settings, base, headers, routes } = await fixture();
  const run = vi.fn(async () => "ok");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    routes[0] = { id: "demo/text", kind: "agent", loginDeadline: now + 500, run };
    await gateway.manage({ action: "save", settings });
    expect((await post(base, headers)).status).toBe(200);
    clock.mockReturnValue(now + 500);
    expect((await (await fetch(base + "/models", { headers })).json()).data).toEqual([]);
    expect((await post(base, headers)).status).toBe(424);
    expect(run).toHaveBeenCalledOnce();
    routes[0] = { id: "demo/text", kind: "agent", run };
    await gateway.manage({ action: "status" });
    expect((await post(base, headers)).status).toBe(200);
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

test("a rejected workbuddy2 login fails as 424 before streaming, independent of workbuddy", async () => {
  const { gateway, settings, base, headers, catalog } = await fixture();
  const model = "agent/workbuddy2/hy4.1-flash";
  const first = "agent/workbuddy/hy4.1-flash";
  const login = (token: string) => JSON.stringify({
    provider: "workbuddy", version: 1,
    session: {
      account: { type: "personal", uid: "user" },
      auth: {
        accessToken: token, domain: "www.codebuddy.cn", expiresAt: Date.now() + 3_600_000,
        refreshToken: "refresh", refreshExpiresAt: Date.now() + 7_200_000,
      },
    },
  });
  const cfg = (token: string) => ({
    extends: "acp",
    command: ["node", "--import=data:text/javascript;base64,bGVnYWN5", "-e", "0", "workbuddy"],
    env: { PASEO_ACP_PRESET: "workbuddy", PASEO_ACCOUNT_LOGIN: login(token) },
  });
  const providers = { workbuddy: cfg("primary"), workbuddy2: cfg("denied") };
  const entries = Object.keys(providers).map((provider) => ({
    provider, status: "ready" as const, models: [{ id: "hy4.1-flash", label: "Flash" }],
  }));
  const archive = vi.fn(async () => undefined);
  const create = vi.fn(async ({ config }: { config: { provider: string } }) => ({
    archive,
    timeline: { subscribe: () => Object.assign(vi.fn(), { ready: Promise.resolve() }) },
    run: async () => ({
      status: "idle",
      lastMessage: config.provider.startsWith("workbuddy2/") &&
        providers.workbuddy2.env.PASEO_ACCOUNT_LOGIN.includes("denied") ? "" : "ok",
    }),
  }));
  catalog.mockImplementation(() => gatewayCatalog({
    config: { get: async () => ({ config: { providers } }) },
    providers: { snapshot: async () => ({ entries }) },
    workspaces: {
      create: async () => ({ agents: { create } }),
      archive: async () => undefined,
    },
  } as unknown as Parameters<typeof gatewayCatalog>[0]));
  const probe = vi.spyOn(quotaHttp, "getQuotaJson").mockResolvedValue({ status: 401, body: null });
  try {
    await gateway.manage({ action: "save", settings: { ...settings, models: [first, model] } });
    const listed = async () => (await (await fetch(base + "/models", { headers })).json())
      .data.map((item: { id: string }) => item.id);
    expect(await listed()).toEqual([first, model]);
    expect(probe).not.toHaveBeenCalled();
    const failed = await post(base, headers, { model, stream: true });
    expect(failed.status).toBe(424);
    expect((await failed.json()).error.code).toBe("upstream_login_expired");
    expect(probe).toHaveBeenCalledWith(
      "https://www.codebuddy.cn/billing/meter/get-user-resource-summary",
      "denied", expect.objectContaining({ id: "workbuddy2" }), {}, "POST", undefined, 4000,
    );
    expect(archive).toHaveBeenCalledOnce();
    expect(await listed()).toEqual([first]);
    const state = await gateway.manage({ action: "status" });
    expect(state.routes.map((r) => r.id)).toEqual([first]);
    expect(state.settings.models).toContain(model);
    const account = await buildManagedAccount("workbuddy2", providers.workbuddy2, entries[1]);
    expect(account).toMatchObject({ authState: "logged_out", providerStatus: "error" });
    expect(account.authSummary).toContain("WorkBuddy rejected");
    expect((await post(base, headers, { model })).status).toBe(424);
    expect(create).toHaveBeenCalledOnce();
    expect((await post(base, headers, { model: first })).status).toBe(200);
    providers.workbuddy2 = cfg("new-login");
    await gateway.manage({ action: "status" });
    expect(await listed()).toEqual([first, model]);
    expect((await post(base, headers, { model })).status).toBe(200);
    expect(probe).toHaveBeenCalledOnce();
  } finally {
    probe.mockRestore();
  }
});
