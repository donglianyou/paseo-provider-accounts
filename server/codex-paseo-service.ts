import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const identity = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const linkSchema = z.object({
  sourceId: identity,
  targetId: identity,
  providerId: identity,
  coordinatorId: identity,
});
const mode = z.enum(["app", "quota", "version"]);
const key = z.string().regex(/^[\w-]{43}$/);
const stream = z.number().int().nonnegative();
const frame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("open"), mode }),
  z.object({ type: z.literal("ready"), port: z.number().int().min(0).max(65535) }),
  z.object({ type: z.literal("connect"), stream: stream.positive() }),
  z.object({ type: z.literal("data"), stream, data: z.string().min(1).max(43692) }),
  z.object({ type: z.literal("end"), stream }),
  z.object({ type: z.literal("close"), error: z.string().max(256).optional() }),
]);
const envelope = z.object({ id: z.string().uuid(), frame });
const watch = defineSubscription({
  name: "accounts.codex.link.watch",
  input: linkSchema.extend({ role: z.enum(["source", "target"]), key }),
  event: z.union([z.object({ type: z.literal("attached") }), envelope]),
});
const checkBinding = defineRpc({
  name: "accounts.codex.link.bound",
  input: linkSchema,
  output: z.object({ bound: z.boolean() }),
});
const sendFrame = defineRpc({
  name: "accounts.codex.link.frame",
  input: envelope.extend({ key }),
  output: z.object({ ok: z.boolean() }),
});
type Link = z.infer<typeof linkSchema>;
type SetupStage = "coordinator" | "route" | "source" | "version" | "target";
class SetupFailure extends Error {
  constructor(readonly stage: SetupStage) {
    super("Codex bridge setup failed");
  }
}
type Frame = z.infer<typeof frame>;
type Receiver = { receive(frame: Frame): Promise<void>; close(): Promise<void> };
type Push = (event: { id: string; frame: Frame }) => Promise<void>;
type Channel = {
  push: Push;
  sessions: Map<string, Receiver>;
  dispose(): void;
  open?: (id: string, launchMode: z.infer<typeof mode>) => Promise<void>;
};
const unavailable = "Paseo Codex link unavailable. Check the source and coordinator connections.";
function binding(link: Link) {
  return [link.sourceId, link.targetId, link.providerId, link.coordinatorId].join("/");
}
async function readJson(file: string) {
  return JSON.parse(await readFile(file, "utf8"));
}
async function writePrivate(file: string, data: unknown) {
  const temp = file + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}
async function* messages(socket: Socket) {
  let buffer = "";
  for await (const bytes of socket.setEncoding("utf8")) {
    buffer += bytes;
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      if (end > 46080) throw new Error(unavailable);
      yield JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
    }
    if (buffer.length > 46080) throw new Error(unavailable);
  }
}

export function startCodexLinks(
  server: PluginServerContext,
  home = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo"),
) {
  const dir = join(home, "plugin-data", "provider-accounts");
  const saved = join(dir, "codex-links");
  const endpoint = join(dir, "codex-bridge.json");
  const token = randomBytes(32).toString("base64url");
  const sockets = new Set<Socket>();
  const channels = new Map<string, Channel>();
  const targets = new Map<string, Channel>();
  const active = new Map<string, { ready: Promise<void>; controller: AbortController }>();
  const preparing = new Map<string, Promise<void>>();
  const abort = new AbortController();
  const timers = new Map<string, NodeJS.Timeout>();
  const durable = new Set<string>();
  const config = () => readJson(join(home, "config.json"));
  const self = async () => (await readFile(join(home, "server-id"), "utf8")).trim();
  // The server contribution is evaluated in memory. Resolve the standalone
  // Node entry points relative to this host's installed plugin snapshot.
  async function runtime(file: string) {
    const plugin = (await config()).plugins?.["provider-accounts"];
    if (!plugin?.path || plugin.enabled === false) throw new Error(unavailable);
    return import(pathToFileURL(join(plugin.path, "server", file)).href);
  }

  function fileFor(name: string) {
    return join(saved, createHash("sha256").update(name).digest("hex") + ".json");
  }

  async function isBound(link: Link, requireEnabled: boolean) {
    const providers = (await config()).agents?.providers ?? {};
    return Object.entries<{ enabled?: boolean; extends?: string; env?: Record<string, string> }>(
      providers,
    ).some(([id, row]) => {
      const env = row?.env;
      return (
        (!requireEnabled || row?.enabled !== false) &&
        (id === "codex" || row?.extends === "codex") &&
        env?.PASEO_CODEX_SOURCE_TRANSPORT === "paseo" &&
        env.PASEO_CODEX_SOURCE_SERVER === link.sourceId &&
        env.PASEO_CODEX_SOURCE_PROVIDER === link.providerId &&
        env.PASEO_CODEX_SOURCE_COORDINATOR === link.coordinatorId
      );
    });
  }

  server.handle(checkBinding, async (link) => {
    if (link.targetId !== (await self())) throw new Error(unavailable);
    return { bound: await isBound(link, false) };
  });

  function ensure(link: Link, delay = 1000) {
    const name = binding(link);
    const existing = active.get(name);
    if (existing) return existing;
    clearTimeout(timers.get(name));
    timers.delete(name);
    const controller = new AbortController();
    const lost = () => {
      if (active.get(name) !== task) return;
      active.delete(name);
      if (abort.signal.aborted || !durable.has(name)) return;
      const timer = setTimeout(() => {
        void ensure(link, Math.min(60000, delay * 2)).ready.catch(() => {});
      }, delay);
      timer.unref();
      timers.set(name, timer);
    };
    const removed = () => {
      if (active.get(name) !== task || preparing.has(name)) return false;
      durable.delete(name);
      void rm(fileFor(name), { force: true }).catch(() => {});
      return true;
    };
    let stage: SetupStage = "coordinator";
    const ready = (async () => {
      const { connectCodexLink } = await runtime("codex-paseo-coordinator.mjs");
      await connectCodexLink({
        home,
        link,
        signal: controller.signal,
        onLost: lost,
        onStage: (next: SetupStage) => {
          stage = next;
        },
        onRemoved: removed,
        restoring: durable.has(name) && !preparing.has(name),
      });
      delay = 1000;
    })().catch(() => {
      throw new SetupFailure(stage);
    });
    const task = { ready, controller };
    active.set(name, task);
    void ready.catch(lost);
    return task;
  }

  function prepare(link: Link) {
    const name = binding(link);
    const pending = preparing.get(name);
    if (pending) return pending;
    const task = (async () => {
      const current = ensure(link);
      await current.ready;
      try {
        await writePrivate(fileFor(name), link);
      } catch (error) {
        if (!durable.has(name)) current.controller.abort();
        throw error;
      }
      durable.add(name);
      if (abort.signal.aborted) throw new Error(unavailable);
      if (active.get(name) !== current) await ensure(link).ready;
    })().finally(() => preparing.delete(name));
    preparing.set(name, task);
    return task;
  }

  server.handle(watch, async (input, { push, signal }) => {
    const link = linkSchema.parse(input);
    const host = await self();
    if (input.role === "target") {
      await started;
      if (!listener.listening || (await readJson(endpoint)).token !== token)
        throw new Error(unavailable);
    }
    if (
      signal.aborted ||
      abort.signal.aborted ||
      link.sourceId === link.targetId ||
      host !== (input.role === "source" ? link.sourceId : link.targetId) ||
      channels.has(input.key) ||
      channels.size >= 128
    )
      throw new Error(unavailable);
    const sessions = new Map<string, Receiver>();
    const name = binding(link);
    const channel: Channel = {
      sessions,
      push,
      dispose() {
        channels.delete(input.key);
        if (targets.get(name) === channel) targets.delete(name);
        for (const session of sessions.values()) void session.close().catch(() => {});
        sessions.clear();
      },
    };
    if (input.role === "target") {
      targets.set(name, channel);
    } else {
      channel.open = async (id, mode) => {
        if (sessions.has(id) || sessions.size >= 32) throw new Error(unavailable);
        // A short version probe can send its close frame during construction.
        let live = true;
        let session: Receiver | undefined;
        sessions.set(id, {
          async close() {
            live = false;
            await session?.close();
          },
          async receive(value) {
            if (!session) throw new Error(unavailable);
            await session.receive(value);
          },
        });
        const send = async (frame: Frame) => {
          if (!live || signal.aborted) return;
          if (frame.type === "close") {
            live = false;
            sessions.delete(id);
          }
          await push({ id, frame });
        };
        try {
          const { openCodexSource } = await runtime("codex-paseo-source.mjs");
          if (!live || signal.aborted) return;
          session = await openCodexSource({ home, ...link, mode, send });
          if (!live || signal.aborted) await session?.close();
        } catch {
          await send({ type: "close", error: "Source Codex account unavailable." });
        }
      };
    }
    channels.set(input.key, channel);
    try {
      await push({ type: "attached" });
      return channel.dispose;
    } catch (error) {
      channel.dispose();
      throw error;
    }
  });
  server.handle(sendFrame, async ({ key, id, frame }) => {
    const channel = channels.get(key);
    if (!channel) throw new Error(unavailable);
    if (frame.type === "open") {
      if (!channel.open) throw new Error(unavailable);
      await channel.open(id, frame.mode);
    } else {
      const session = channel.sessions.get(id);
      if (session) {
        try {
          await session.receive(frame);
        } catch {
          channel.sessions.delete(id);
          await session.close();
          await channel.push({ id, frame: { type: "close", error: unavailable } });
        }
        if (frame.type === "close") channel.sessions.delete(id);
      }
    }
    return { ok: true };
  });

  async function replyToSetup(socket: Socket, link: Link) {
    try {
      await prepare(link);
      socket.end('{"ok":true}\n');
    } catch (error) {
      // Never forward RPC errors or process output to the setup helper.
      const stage = error instanceof SetupFailure ? error.stage : "coordinator";
      socket.end(JSON.stringify({ ok: false, stage }) + "\n");
    }
  }

  async function accept(socket: Socket) {
    let channel: Channel | undefined;
    const id = randomUUID();
    let first = true;
    socket.setTimeout(5000, () => socket.destroy());
    try {
      for await (const input of messages(socket)) {
        if (first) {
          first = false;
          if (
            !key.safeParse(input?.token).success ||
            !timingSafeEqual(Buffer.from(token), Buffer.from(input.token))
          )
            throw new Error(unavailable);
          const host = await self();
          socket.setTimeout(0);
          if (input.type === "prepare") {
            const link = linkSchema.parse(input);
            if (host !== link.coordinatorId || link.sourceId === link.targetId)
              throw new Error(unavailable);
            await replyToSetup(socket, link);
            return;
          }
          if (host !== input.targetId || input.type != null) throw new Error(unavailable);
          const launchMode = mode.parse(input.mode);
          const link = linkSchema.parse(input);
          if (!(await isBound(link, true))) throw new Error(unavailable);
          channel = targets.get(binding(link));
          if (!channel || channel.sessions.size >= 32 || socket.destroyed)
            throw new Error(unavailable);
          channel.sessions.set(id, {
            async receive(frame) {
              if (frame.type === "close") {
                channel?.sessions.delete(id);
                socket.end(JSON.stringify(frame) + "\n");
                return;
              }
              await new Promise<void>((resolve, reject) => {
                socket.write(JSON.stringify(frame) + "\n", (error) =>
                  error ? reject(error) : resolve(),
                );
              });
            },
            async close() {
              socket.destroy();
            },
          });
          await channel.push({ id, frame: { type: "open", mode: launchMode } });
          continue;
        }
        const packet = frame.parse(input);
        if (
          !channel ||
          (packet.type !== "data" && packet.type !== "end" && packet.type !== "close")
        )
          throw new Error(unavailable);
        await channel.push({ id, frame: packet });
      }
    } finally {
      if (channel?.sessions.delete(id)) await channel.push({ id, frame: { type: "close" } });
    }
  }

  const listener = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    void accept(socket).catch(() => {
      if (!socket.destroyed)
        socket.end(JSON.stringify({ type: "close", error: unavailable }) + "\n");
    });
  });
  listener.maxConnections = 64;
  const started = (async () => {
    await mkdir(saved, { recursive: true, mode: 0o700 });
    const serverId = await self();
    await new Promise<void>((resolve, reject) => {
      listener.on("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    listener.unref();
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error(unavailable);
    await writePrivate(endpoint, { token, serverId, port: address.port });
    for (const file of await readdir(saved)) {
      if (!/^[0-9a-f]{64}\.json$/.test(file)) continue;
      const result = linkSchema.safeParse(await readJson(join(saved, file)).catch(() => null));
      if (
        !result.success ||
        result.data.coordinatorId !== serverId ||
        result.data.sourceId === result.data.targetId ||
        abort.signal.aborted
      )
        continue;
      durable.add(binding(result.data));
      void ensure(result.data).ready.catch(() => {});
    }
  })().catch(() => {
    console.warn("Paseo Codex bridge could not start.");
  });
  return async () => {
    abort.abort();
    for (const task of active.values()) task.controller.abort();
    for (const timer of timers.values()) clearTimeout(timer);
    for (const channel of channels.values()) channel.dispose();
    await started;
    listener.close();
    for (const socket of sockets) socket.destroy();
    if ((await readJson(endpoint).catch(() => null))?.token === token)
      await rm(endpoint, { force: true });
  };
}
