#!/usr/bin/env node
import { editorOptions } from "./client-options.mjs";
import metadata from "./extension/manifest.json" with { type: "json" };
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { transport, GatewayRequestError } from "./extension/transport.mjs";

const sessions = new Map();
const lifetime = new AbortController();
function send(message) {
  if (!lifetime.signal.aborted)
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}
const result = (id, value) => send({ id, result: value });
const fail = (id, code, message) => send({ id, error: { code, message } });
const options = editorOptions(process.env);
const historyLimit = options.historyChars;
let initialized = false;

function client() {
  return transport({
    url: options.url,
    timeout: options.timeout,
    key: process.env.PASEO_GATEWAY_KEY,
    channel: "acp",
  });
}

function modelOptions(session) {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: session.model,
      options: session.models.map((value) => ({ value, name: value })),
    },
  ];
}
async function prompt(id, sessionId, session, blocks) {
  if (
    !Array.isArray(blocks) ||
    !blocks.length ||
    blocks.some((b) => b?.type !== "text" || typeof b.text !== "string")
  )
    return fail(id, -32602, "Only text prompts are supported");
  const text = blocks.map((b) => b.text).join("\n");
  if (!text.trim() || text.length > historyLimit)
    return fail(id, -32602, "Empty or oversized input");
  const current = { role: "user", content: text };
  const controller = new AbortController();
  session.active = controller;
  let content = "";
  try {
    for await (const chunk of client().stream(session.model, [...session.history, current], {
      signal: controller.signal,
    })) {
      if (controller.signal.aborted) break;
      content += chunk;
      if (content.length > historyLimit) throw Error("Answer too large");
      send({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } },
        },
      });
    }
    if (controller.signal.aborted) return result(id, { stopReason: "cancelled" });
    session.history.push(current, { role: "assistant", content });
    while (
      session.history.length > options.historyMessages ||
      session.history.reduce((sum, m) => sum + m.content.length, 0) > historyLimit
    )
      session.history.splice(0, 2);
    result(id, { stopReason: "end_turn" });
  } catch (error) {
    if (controller.signal.aborted) return result(id, { stopReason: "cancelled" });
    throw error;
  } finally {
    session.active = null;
  }
}
async function newSession(id) {
  const models = await client().models({
    signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(options.discovery)]),
  });
  if (lifetime.signal.aborted) return;
  if (!models.length) return fail(id, -32000, "No models granted");
  const model = process.env.PASEO_GATEWAY_MODEL || models[0];
  if (!models.includes(model)) return fail(id, -32602, "Selected model unavailable");
  if (sessions.size >= options.maxSessions) return fail(id, -32000, "Close an existing session");
  const sessionId = randomUUID();
  const session = { model, models, history: [], active: null };
  sessions.set(sessionId, session);
  return result(id, {
    sessionId,
    models: {
      currentModelId: model,
      availableModels: models.map((modelId) => ({ modelId, name: modelId })),
    },
    configOptions: modelOptions(session),
  });
}
async function handle(message) {
  const { id, method, params = {} } = message;
  if (method === "session/cancel") {
    sessions.get(params?.sessionId)?.active?.abort();
    return;
  }
  if (id === undefined) return;
  if (method === "initialize") {
    initialized = true;
    return result(id, {
      protocolVersion: 1,
      agentInfo: { name: "paseo-gateway", title: "Paseo", version: metadata.version },
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        sessionCapabilities: { close: {} },
      },
      authMethods: [],
    });
  }
  if (!initialized) return fail(id, -32600, "Initialize first");
  if (method === "session/new") return newSession(id);
  if (
    !["session/prompt", "session/close", "session/set_model", "session/set_config_option"].includes(
      method,
    )
  )
    return fail(id, -32601, "Method not found");
  const session = sessions.get(params?.sessionId);
  if (!session) return fail(id, -32602, "Unknown session");
  if (method === "session/close") {
    session.active?.abort();
    sessions.delete(params.sessionId);
    return result(id, {});
  }
  if (session.active) return fail(id, -32000, "Session busy");
  if (method === "session/prompt") return prompt(id, params.sessionId, session, params.prompt);
  return switchModel(id, method, params, session);
}
function switchModel(id, method, params, session) {
  const model = method === "session/set_model" ? params.modelId : params.value;
  if (
    (method === "session/set_config_option" && params.configId !== "model") ||
    !session.models.includes(model)
  )
    return fail(id, -32602, "Invalid model");
  if (session.model !== model) session.history = [];
  session.model = model;
  return result(id, method === "session/set_model" ? {} : { configOptions: modelOptions(session) });
}
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return fail(null, -32700, "Parse error");
  }
  if (!message || typeof message.method !== "string" || message.jsonrpc !== "2.0")
    return fail(null, -32600, "Invalid request");
  void handle(message).catch((error) =>
    fail(
      message.id,
      -32000,
      error instanceof GatewayRequestError
        ? error.message
        : "Check gateway address, permissions and connection",
    ),
  );
});
process.stdout.on("error", () => {
  lines.close();
  process.stdin.destroy();
});
lines.on("close", () => {
  lifetime.abort();
  for (const session of sessions.values()) session.active?.abort();
  sessions.clear();
});
