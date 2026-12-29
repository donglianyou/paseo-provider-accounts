import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { startCodexLinks } from "./codex-paseo-service";

const link = {
  sourceId: "source",
  targetId: "target",
  providerId: "codex",
  coordinatorId: "middle",
};
const secret = () => randomBytes(32).toString("base64url");
const signal = new AbortController().signal;
const key = secret();
const watch = "accounts.codex.link.watch";
const frame = "accounts.codex.link.frame";
const enabled = {
  extends: "codex",
  enabled: true,
  env: {
    PASEO_CODEX_SOURCE_TRANSPORT: "paseo",
    PASEO_CODEX_SOURCE_COORDINATOR: link.coordinatorId,
    PASEO_CODEX_SOURCE_SERVER: link.sourceId,
    PASEO_CODEX_SOURCE_PROVIDER: link.providerId,
  },
};
let home: string;
let stop: () => Promise<void>;
let endpoint: { port: number; token: string };
let file: string;
const handlers = new Map<string, (input: unknown, context?: unknown) => Promise<unknown>>();
const call = (name: string, input: unknown, context?: unknown) =>
  handlers.get(name)!(input, context);
const config = (provider = enabled) =>
  writeFile(
    join(home, "config.json"),
    JSON.stringify({ agents: { providers: { "codex-from-source": provider } } }),
  );
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-codex-service-"));
  await writeFile(join(home, "server-id"), "target");
  await config();
  const server = {
    handle(
      contract: { name: string; input: { parse(input: unknown): unknown } },
      handle: (input: unknown, context: unknown) => Promise<unknown>,
    ) {
      handlers.set(contract.name, async (input, context) =>
        handle(contract.input.parse(input), context),
      );
    },
  } as unknown as PluginServerContext;
  stop = startCodexLinks(server, home);
  file = join(home, "plugin-data", "provider-accounts", "codex-bridge.json");
  await vi.waitFor(async () => {
    endpoint = JSON.parse(await readFile(file, "utf8"));
  });
});
afterEach(async () => {
  await stop();
  await rm(home, { recursive: true, force: true });
});
function launch(changes = {}) {
  const socket = createConnection({ host: "127.0.0.1", port: endpoint.port });
  const done = new Promise<string>((resolve) => {
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk;
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => resolve(data));
  });
  socket.write(JSON.stringify({ ...link, token: endpoint.token, mode: "app", ...changes }) + "\n");
  return { socket, done };
}

test("only reports the failed setup stage to the authenticated local coordinator", async () => {
  const request = { type: "prepare", coordinatorId: "target", targetId: "other" };
  const denied = await launch({ ...request, token: secret() }).done;
  expect(denied).not.toContain("stage");
  const result = await launch(request).done;
  expect(JSON.parse(result)).toEqual({ ok: false, stage: "coordinator" });
});

test("binds each local session to the configured coordinator and a private subscription", async () => {
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  const push = vi.fn(async (_event: { id: string }) => {});
  const dispose = (await call(
    watch,
    { ...link, role: "target", key },
    { push, signal },
  )) as () => void;
  const local = launch();
  await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2));
  const id = push.mock.calls[1][0].id;
  const ready = { type: "ready", port: 4123 };
  await expect(call(frame, { key: secret(), id, frame: ready })).rejects.toThrow();
  await expect(
    call(frame, { key, id, frame: { type: "open", mode: "version" } }),
  ).rejects.toThrow();
  await call(frame, { key, id, frame: ready });
  await call(frame, { key, id, frame: { type: "close" } });
  expect(await local.done).toBe(JSON.stringify(ready) + '\n{"type":"close"}\n');
  const next = launch();
  await vi.waitFor(() =>
    expect(push.mock.calls.at(-1)?.[0]).toMatchObject({ frame: { type: "open" } }),
  );
  dispose();
  await next.done;
  await expect(call(frame, { key, id, frame: ready })).rejects.toThrow();
});

test("does not dispatch an invalid, disabled or retired local binding", async () => {
  const push = vi.fn();
  await call(watch, { ...link, role: "target", key }, { push, signal });
  const bound = () => call("accounts.codex.link.bound", link);
  expect(await bound()).toEqual({ bound: true });
  for (const changes of [
    { token: secret() },
    { targetId: "wrong" },
    { sourceId: "wrong" },
    { coordinatorId: "wrong" },
    { providerId: "other" },
    { mode: "shell" },
    { type: "prepare" },
  ])
    await launch(changes).done;
  await config({ ...enabled, enabled: false });
  await launch().done;
  await config({ ...enabled, env: { ...enabled.env, PASEO_CODEX_SOURCE_TRANSPORT: "ssh" } });
  await launch().done;
  expect(await bound()).toEqual({ bound: false });
  expect(push).toHaveBeenCalledTimes(1);
});

test("rejects wrong host identities, repeated subscription keys, and oversized frames", async () => {
  const ctx = { push: vi.fn(), signal };
  const input = { ...link, role: "target", key };
  await expect(call(watch, { ...input, role: "source" }, ctx)).rejects.toThrow();
  await expect(call(watch, { ...input, sourceId: "target" }, ctx)).rejects.toThrow();
  await call(watch, input, ctx);
  await expect(call(watch, input, ctx)).rejects.toThrow();
  await expect(
    call(frame, {
      key,
      id: randomUUID(),
      frame: { type: "data", stream: 0, data: "a".repeat(43693) },
    }),
  ).rejects.toThrow();
});

test("refuses target setup when the launcher endpoint is stale", async () => {
  await writeFile(file, JSON.stringify({ ...endpoint, token: secret() }));
  const push = vi.fn();
  await expect(call(watch, { ...link, role: "target", key }, { push, signal })).rejects.toThrow();
  expect(push).not.toHaveBeenCalled();
});

test("a previous plugin process does not remove its replacement's endpoint", async () => {
  const replacement = { ...endpoint, token: secret() };
  await writeFile(file, JSON.stringify(replacement));
  await stop();
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(replacement);
});
