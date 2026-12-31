import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { stream as streamLimits } from "../shared/access-defaults.json";
import { anthropic } from "../shared/provider-adapters.json";

import { GatewayError, text, validateTurn, type Input } from "./gateway-message";
import { toolRequest } from "./gateway-tool-request";
import { clientTurn, parseDecision } from "./gateway-tool-decision";
import { writeClientCalls } from "./gateway-tool-output";
import { unpack, wireUsage, type AgentAnswer } from "./gateway-usage";

export { GatewayError };

export type GatewayRoute =
  | {
      id: string;
      kind: "agent";
      hostId?: string;
      loginDeadline?: number;
      loginRejected?: () => boolean;
      run: (
        prompt: string,
        signal: AbortSignal,
        emit?: (text: string) => void,
        outputSchema?: Record<string, unknown>,
      ) => Promise<AgentAnswer>;
    }
  | {
      id: string;
      kind: "openai" | "anthropic";
      base: string;
      model: string;
      credential: string;
      bearer: boolean;
    };

const messages = z
  .array(z.object({ role: z.enum(["developer", "system", "user", "assistant"]), content: text }))
  .min(1);

function conversation(input: Input, responses: boolean) {
  let data = responses ? input.input : input.messages;
  if (responses && typeof data === "string") data = [{ role: "user", content: data }];
  const parsed = messages.safeParse(data);
  if (!parsed.success) throw new GatewayError(400, "expected_text_messages");
  const rows = parsed.data;
  if (responses && typeof input.instructions === "string")
    rows.unshift({ role: "system", content: input.instructions });
  return rows;
}

function anthropicBody(input: Input) {
  validateTurn(input);
  if (
    (input.tools && (!Array.isArray(input.tools) || input.tools.length)) ||
    (input.tool_choice && input.tool_choice !== "none" && input.tool_choice !== "auto")
  )
    throw new GatewayError(400, "use_native_messages_for_tools");
  const rows = conversation(input, false);
  const system = rows
    .filter((r) => r.role === "system" || r.role === "developer")
    .map((r) => r.content)
    .join("\n");
  return {
    messages: rows.filter((r) => r.role === "user" || r.role === "assistant"),
    system: system || undefined,
    stream: input.stream,
    max_tokens: input.max_completion_tokens ?? input.max_tokens ?? anthropic.outputTokens,
    temperature: input.temperature,
    top_p: input.top_p,
    stop_sequences: typeof input.stop === "string" ? [input.stop] : input.stop,
  };
}

async function upstream(
  route: Exclude<GatewayRoute, { kind: "agent" }>,
  path: string,
  input: Input,
  signal: AbortSignal,
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: input.stream ? "text/event-stream" : "application/json",
  };
  if (route.kind === "anthropic") headers["anthropic-version"] = anthropic.apiVersion;
  if (route.bearer) headers.authorization = "Bearer " + route.credential;
  else headers["x-api-key"] = route.credential;
  const response = await fetch(route.base + path, {
    method: "POST",
    redirect: "error",
    signal,
    headers,
    body: JSON.stringify({ ...input, model: route.model }),
  });
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (
    !response.ok ||
    !response.body ||
    type !== (input.stream ? "text/event-stream" : "application/json")
  ) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 429) throw new GatewayError(429, "upstream_rate_limit");
    if ([400, 404, 413, 422].includes(response.status))
      throw new GatewayError(response.status, "upstream_rejected_request");
    throw new GatewayError(502, "upstream_failed");
  }
  return response;
}

export async function completeText(route: GatewayRoute, prompt: string, signal: AbortSignal) {
  if (route.kind === "agent") return unpack(await route.run("user: " + prompt, signal)).text;
  const input = { messages: [{ role: "user", content: prompt }] };
  const claude = route.kind === "anthropic";
  const response = await upstream(
    route,
    claude ? "/messages" : "/chat/completions",
    claude ? anthropicBody(input) : input,
    signal,
  );
  const data = await response.json();
  const content = claude
    ? data.content
        ?.filter((b: { type: string }) => b.type === "text")
        .map((b: { text: string }) => b.text)
        .join("")
    : data.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content) throw new GatewayError(502, "no_text");
  return content;
}

function streamHeaders(res: ServerResponse) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "X-Accel-Buffering": "no",
  });
}

function chatOutput(model: string, res: ServerResponse) {
  const base = { id: "chatcmpl-" + randomUUID(), model, created: Math.floor(Date.now() / 1000) };
  function chunk(delta: Input, finish_reason: string | null = null) {
    if (res.writableLength > streamLimits.highWaterBytes) {
      res.destroy();
      return;
    }
    res.write(
      "data: " +
        JSON.stringify({
          ...base,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n",
    );
  }
  return {
    emit(content: string) {
      if (!res.headersSent) {
        streamHeaders(res);
        chunk({ role: "assistant" });
      }
      chunk({ content });
    },
    finish(content: string, stream: boolean, usage?: Input, reason = "stop") {
      if (stream) {
        if (!res.headersSent) this.emit(content);
        chunk({}, reason);
        if (usage)
          res.write(
            "data: " +
              JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [], usage }) +
              "\n\n",
          );
        res.end("data: [DONE]\n\n");
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ...base,
            object: "chat.completion",
            usage,
            choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: reason }],
          }),
        );
      }
    },
  };
}

function agentOutput(model: string, res: ServerResponse, claude: boolean) {
  const messageId = "msg_" + randomUUID();
  const message = { id: messageId, role: "assistant", type: "message" };
  const response = {
    id: "resp_" + randomUUID(),
    object: "response",
    model,
    created_at: Math.floor(Date.now() / 1000),
    error: null,
  };
  const item = { ...message, status: "in_progress", content: [] };
  const offset = { item_id: messageId, output_index: 0, content_index: 0 };
  const block = { type: "output_text", annotations: [], text: "" };
  const usage = { input_tokens: 0, output_tokens: 0 };
  let sequence = 0;
  function event(type: string, fields: Input) {
    if (res.writableLength > streamLimits.highWaterBytes) {
      res.destroy();
      return;
    }
    res.write(
      "event: " +
        type +
        "\n" +
        "data: " +
        JSON.stringify({ type, ...fields, ...(!claude && { sequence_number: sequence++ }) }) +
        "\n\n",
    );
  }
  function emit(value: string, reported?: Input) {
    if (!res.headersSent) {
      streamHeaders(res);
      if (claude) {
        event("message_start", {
          message: {
            ...message,
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: reported ? { ...reported, output_tokens: 0 } : usage,
          },
        });
        event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      } else {
        const progress = { response: { ...response, output: [], status: "in_progress" } };
        event("response.created", progress);
        event("response.in_progress", progress);
        event("response.output_item.added", { output_index: 0, item });
        event("response.content_part.added", { ...offset, part: block });
      }
    }
    if (claude)
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: value } });
    else event("response.output_text.delta", { ...offset, delta: value });
  }
  function finish(value: string, stream: boolean, reported?: Input) {
    const part = { ...block, text: value };
    const completed = { ...item, status: "completed", content: [part] };
    const result = claude
      ? {
          ...message,
          model,
          content: [{ type: "text", text: value }],
          usage: reported ?? usage,
          stop_reason: "end_turn",
          stop_sequence: null,
        }
      : { ...response, output: [completed], status: "completed", usage: reported };
    if (!stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }
    if (!res.headersSent) emit(value, reported);
    if (claude) {
      event("content_block_stop", { index: 0 });
      event("message_delta", {
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: reported ?? { output_tokens: 0 },
      });
      event("message_stop", {});
    } else {
      event("response.output_text.done", { ...offset, text: value });
      event("response.content_part.done", { ...offset, part });
      event("response.output_item.done", { output_index: 0, item: completed });
      event("response.completed", { response: result });
    }
    res.end();
  }
  return { emit, finish };
}

async function translateAnthropic(
  response: Response,
  res: ServerResponse,
  model: string,
  stream: boolean,
  signal: AbortSignal,
) {
  const output = chatOutput(model, res);
  const finish = (reason: unknown) => (reason === "max_tokens" ? "length" : "stop");
  if (!stream) {
    const result = (await response.json()) as {
      content: Array<{ type: string; text: string }>;
      stop_reason: string;
    };
    output.finish(
      result.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join(""),
      false,
      undefined,
      finish(result.stop_reason),
    );
    return;
  }
  const decoder = new TextDecoder();
  let pending = "",
    reason = "stop";
  for await (const bytes of response.body!) {
    pending += decoder.decode(bytes, { stream: true });
    let index: number;
    while ((index = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, index).trimEnd();
      pending = pending.slice(index + 1);
      if (!line.startsWith("data:")) continue;
      const event = JSON.parse(line.slice(5));
      if (event.type === "error") throw new GatewayError(502, "upstream_failed");
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        output.emit(event.delta.text);
        if (res.writableNeedDrain) await once(res, "drain", { signal });
      }
      if (event.type === "message_delta") reason = finish(event.delta.stop_reason);
      if (event.type === "message_stop") {
        output.finish("", true, undefined, reason);
        return;
      }
    }
    if (pending.length > streamLimits.pendingChars) throw new GatewayError(502, "upstream_failed");
  }
  throw new GatewayError(502, "incomplete_stream");
}

function toolProtocol(path: string) {
  if (path === "/v1/messages") return "anthropic";
  if (path === "/v1/responses") return "responses";
  return "chat";
}

async function clientFunctionTurn(
  route: Extract<GatewayRoute, { kind: "agent" }>,
  path: string,
  input: Input,
  res: ServerResponse,
  signal: AbortSignal,
) {
  const wire = toolProtocol(path);
  const request = toolRequest(wire, input);
  if (!request) return false;
  const { prompt, outputSchema } = clientTurn(request);
  // A timeline can contain intermediate text, including a partial decision.
  // Wait for the final message and verify all calls before sending any part.
  const answer = unpack(await route.run(prompt, signal, undefined, outputSchema));
  if (signal.aborted) throw new GatewayError(503, "request_cancelled");
  const { content, calls } = parseDecision(answer.text, request);
  const usage = wireUsage(wire, input, answer.usage);
  if (calls.length) {
    await writeClientCalls(wire, res, route.id, calls, !!input.stream, signal, usage);
  } else {
    const output =
      wire === "chat"
        ? chatOutput(route.id, res)
        : agentOutput(route.id, res, wire === "anthropic");
    output.finish(content, !!input.stream, usage);
  }
  return true;
}

export async function dispatch(
  route: GatewayRoute,
  path: string,
  input: Input,
  res: ServerResponse,
  signal: AbortSignal,
) {
  const chat = path === "/v1/chat/completions";
  if (route.kind === "agent") {
    validateTurn(input);
    if (await clientFunctionTurn(route, path, input, res, signal)) return;
    const rows = conversation(input, path === "/v1/responses");
    if (path === "/v1/messages" && input.system !== undefined) {
      const system = text.safeParse(input.system);
      if (!system.success) throw new GatewayError(400, "expected_text_messages");
      rows.unshift({ role: "system", content: system.data });
    }
    const prompt =
      rows.length === 1 && rows[0].role === "user" && !rows[0].content.trimStart().startsWith("/")
        ? rows[0].content
        : rows.map((row) => row.role + ": " + row.content).join("\n\n");
    const output = chat
      ? chatOutput(route.id, res)
      : agentOutput(route.id, res, path === "/v1/messages");
    const result = unpack(await route.run(prompt, signal, input.stream ? output.emit : undefined));
    if (signal.aborted) throw new GatewayError(503, "request_cancelled");
    output.finish(
      result.text,
      Boolean(input.stream),
      wireUsage(toolProtocol(path), input, result.usage),
    );
    return;
  }
  const translate = chat && route.kind === "anthropic";
  if (!chat && (route.kind === "anthropic") !== (path === "/v1/messages"))
    throw new GatewayError(400, "unsupported_endpoint");
  const stream = await upstream(
    route,
    translate ? "/messages" : path.slice(3),
    translate ? anthropicBody(input) : input,
    signal,
  );
  if (translate) return translateAnthropic(stream, res, route.id, Boolean(input.stream), signal);
  if (input.stream) streamHeaders(res);
  else res.writeHead(200, { "Content-Type": "application/json" });
  await pipeline(Readable.fromWeb(stream.body!), res, { signal });
}
