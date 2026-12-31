import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import type { ClientCall } from "./gateway-tool-decision";
import type { Wire } from "./gateway-tool-request";
import type { Input } from "./gateway-message";

function data(item: Input) {
  return "data: " + JSON.stringify(item) + "\n\n";
}

function event(type: string, fields: Input) {
  return "event: " + type + "\n" + data({ type, ...fields });
}

function chat(model: string, calls: ClientCall[], usage?: Input) {
  const base = { id: "chatcmpl-" + randomUUID(), created: Math.floor(Date.now() / 1000), model };
  const tool_calls = calls.map(({ id, name, args }) => ({
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  }));
  const choice = {
    index: 0,
    message: { role: "assistant", content: null, tool_calls },
    finish_reason: "tool_calls",
  };
  function chunk(delta: Input, finish_reason: string | null = null) {
    return data({
      ...base,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason }],
    });
  }
  function* frames() {
    yield chunk({ role: "assistant" });
    for (const [index, call] of tool_calls.entries()) {
      yield chunk({
        tool_calls: [{ index, ...call, function: { name: call.function.name, arguments: "" } }],
      });
      yield chunk({ tool_calls: [{ index, function: { arguments: call.function.arguments } }] });
    }
    yield chunk({}, "tool_calls");
    if (usage) yield data({ ...base, object: "chat.completion.chunk", choices: [], usage });
    yield "data: [DONE]\n\n";
  }
  return { payload: { ...base, object: "chat.completion", choices: [choice], usage }, frames };
}

function responses(model: string, calls: ClientCall[], usage?: Input) {
  const base = {
    id: "resp_" + randomUUID(),
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    model,
    error: null,
  };
  const output = calls.map(({ id, name, args }) => ({
    id: "fc_" + randomUUID(),
    type: "function_call",
    status: "completed",
    name,
    arguments: JSON.stringify(args),
    call_id: id,
  }));
  const payload = { ...base, status: "completed", output, usage };
  function* frames() {
    let seq = 0;
    const frame = (type: string, details: Input) =>
      event(type, { sequence_number: seq++, ...details });
    const progress = { response: { ...base, status: "in_progress", output: [] } };
    yield frame("response.created", progress);
    yield frame("response.in_progress", progress);
    for (const [output_index, item] of output.entries()) {
      const offset = { output_index, item_id: item.id };
      yield frame("response.output_item.added", {
        output_index,
        item: { ...item, arguments: "", status: "in_progress" },
      });
      yield frame("response.function_call_arguments.delta", { ...offset, delta: item.arguments });
      yield frame("response.function_call_arguments.done", {
        ...offset,
        name: item.name,
        arguments: item.arguments,
      });
      yield frame("response.output_item.done", { output_index, item });
    }
    yield frame("response.completed", { response: payload });
  }
  return { payload, frames };
}

function anthropic(model: string, calls: ClientCall[], usage?: Input) {
  const base = {
    id: "msg_" + randomUUID(),
    role: "assistant",
    type: "message",
    model,
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
  const content = calls.map(({ id, name, args }) => ({ type: "tool_use", id, name, input: args }));
  const payload = { ...base, usage: usage ?? base.usage, content, stop_reason: "tool_use" };
  function* frames() {
    yield event("message_start", {
      message: {
        ...base,
        usage: { ...payload.usage, output_tokens: 0 },
        content: [],
        stop_reason: null,
      },
    });
    for (const [index, block] of content.entries()) {
      yield event("content_block_start", { index, content_block: { ...block, input: {} } });
      yield event("content_block_delta", {
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
      });
      yield event("content_block_stop", { index });
    }
    yield event("message_delta", {
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: usage ?? { output_tokens: 0 },
    });
    yield event("message_stop", {});
  }
  return { payload, frames };
}

const formats = { chat, responses, anthropic };

export async function writeClientCalls(
  wire: Wire,
  res: ServerResponse,
  model: string,
  calls: ClientCall[],
  stream: boolean,
  signal: AbortSignal,
  usage?: Input,
) {
  const result = formats[wire](model, calls, usage);
  if (!stream) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result.payload));
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "X-Accel-Buffering": "no",
  });
  for (const frame of result.frames()) {
    if (signal.aborted) return;
    if (!res.write(frame)) await once(res, "drain", { signal });
  }
  res.end();
}
