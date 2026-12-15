import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";

const MAX_BYTES = 32 * 1024;
const MAX_LINE = 45 * 1024;
const validPort = (value) => Number.isInteger(value) && value > 0 && value <= 65535;
const validId = (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value);

function write(stream, data) {
  return new Promise((resolve, reject) => {
    stream.write(data, (error) => (error ? reject(error) : resolve()));
  });
}

async function readEndpoint(home, targetId) {
  let endpoint;
  try {
    endpoint = JSON.parse(
      await readFile(
        path.join(home, "plugin-data", "provider-accounts", "codex-bridge.json"),
        "utf8",
      ),
    );
  } catch {
    throw new Error(
      "The target host's Paseo Codex bridge is unavailable. Check the Provider Accounts plugin.",
    );
  }
  if (
    endpoint?.serverId !== targetId ||
    !validPort(endpoint.port) ||
    typeof endpoint.token !== "string" ||
    !endpoint.token.trim()
  ) {
    throw new Error("Invalid Paseo Codex bridge configuration for this target host.");
  }
  return endpoint;
}

// Stream 0 is app-server stdio. Each positive stream is a separate connection
// to the local executor started for this session, never a peer-selected port.
export async function connectPaseoCodexTarget({
  home,
  sourceId,
  targetId,
  providerId,
  coordinatorId,
  mode,
  executorPort,
  signal,
  timeoutMs = mode === "quota" ? 22_000 : 15_000,
}) {
  if (
    ![sourceId, targetId, providerId, coordinatorId].every(validId) ||
    sourceId === targetId ||
    !["app", "quota", "version"].includes(mode) ||
    (mode === "app" && !validPort(executorPort))
  ) {
    throw new Error("Invalid Paseo Codex source or execution host configuration.");
  }
  const { port, token } = await readEndpoint(home, targetId);
  signal?.throwIfAborted();
  const wire = createConnection({ host: "127.0.0.1", port });
  wire.setNoDelay(true);
  const executors = new Map();
  const stdout = new PassThrough();
  let settle;
  const finished = new Promise((resolve) => {
    settle = resolve;
  });
  let ready = false;
  let stopped = false;
  let resolveReady, rejectReady;
  const connected = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const timeout = setTimeout(
    () => stop(new Error("Timed out waiting for the Paseo Codex bridge.")),
    timeoutMs,
  );
  const abort = () => stop(new Error("Paseo Codex bridge cancelled."));
  signal?.addEventListener("abort", abort, { once: true });

  const send = (message) => write(wire, JSON.stringify(message) + "\n");
  async function sendData(stream, bytes) {
    for (let offset = 0; offset < bytes.length; offset += MAX_BYTES) {
      const data = bytes.subarray(offset, offset + MAX_BYTES).toString("base64");
      await send({ type: "data", stream, data });
    }
  }
  const stdin = new Writable({
    write(chunk, _encoding, done) {
      sendData(0, chunk).then(() => done(), done);
    },
    final(done) {
      send({ type: "end", stream: 0 }).then(() => done(), done);
    },
  });
  stdin.on("error", stop);

  function stop(error, peerClosed = false) {
    if (stopped) return;
    stopped = true;
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
    if (!ready) rejectReady(error ?? new Error("Paseo Codex bridge closed before it was ready."));
    for (const socket of executors.values()) socket.destroy();
    executors.clear();
    stdin.destroy();
    stdout.end();
    if (peerClosed || !wire.writable || wire.connecting) wire.destroy();
    else {
      wire.end('{"type":"close"}\n');
      wire.destroySoon();
    }
    settle(error);
  }

  async function openExecutor(stream) {
    const socket = createConnection({ host: "127.0.0.1", port: executorPort });
    executors.set(stream, socket);
    try {
      for await (const bytes of socket) await sendData(stream, bytes);
    } catch (error) {
      if (executors.get(stream) === socket) throw error;
    }
    if (executors.get(stream) === socket) {
      executors.delete(stream);
      await send({ type: "end", stream });
    }
  }

  async function receive(line) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      throw new Error("Malformed Paseo Codex frame.");
    }
    if (frame?.type === "close") {
      stop(frame.error ? new Error(String(frame.error)) : undefined, true);
      return;
    }
    if (!ready) {
      if (frame?.type !== "ready" || (mode === "app" ? !validPort(frame.port) : frame.port !== 0)) {
        throw new Error("Invalid Paseo Codex bridge handshake.");
      }
      ready = true;
      if (mode === "app") clearTimeout(timeout);
      resolveReady({ stdin, stdout, bridgePort: frame.port, finished, kill: () => stop() });
      return;
    }
    const { type, stream, data } = frame ?? {};
    if (!Number.isSafeInteger(stream) || stream < 0 || (stream > 0 && mode !== "app")) {
      throw new Error("Invalid Paseo Codex stream.");
    }
    if (type === "connect" && stream > 0 && !executors.has(stream) && executors.size < 64) {
      void openExecutor(stream).catch(stop);
      return;
    }
    if (type === "end") {
      if (stream === 0 && mode === "app")
        throw new Error("The Paseo Codex source closed its app stream.");
      if (stream === 0) stdout.end();
      else {
        executors.get(stream)?.destroy();
        executors.delete(stream);
      }
      return;
    }
    const sink = stream === 0 ? stdout : executors.get(stream);
    if (type !== "data" || !sink || typeof data !== "string")
      throw new Error("Invalid Paseo Codex frame.");
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > MAX_BYTES || bytes.toString("base64") !== data) {
      throw new Error("Invalid or oversized Paseo Codex payload.");
    }
    await write(sink, bytes);
  }

  async function readFrames() {
    let buffer = "";
    wire.setEncoding("utf8");
    for await (const chunk of wire) {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\n")) !== -1) {
        if (end > MAX_LINE) throw new Error("Oversized Paseo Codex frame.");
        await receive(buffer.slice(0, end));
        if (stopped) return;
        buffer = buffer.slice(end + 1);
      }
      if (buffer.length > MAX_LINE) throw new Error("Oversized Paseo Codex frame.");
    }
    if (!stopped) throw new Error("Disconnected from the Paseo Codex bridge.");
  }

  wire.on("error", stop);
  void readFrames().catch(stop);
  void send({ token, sourceId, targetId, providerId, coordinatorId, mode }).catch(stop);
  return connected;
}
