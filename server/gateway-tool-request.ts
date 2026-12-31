import { z } from "zod";
import { clientTools as limits } from "../shared/access-defaults.json";
import { boundedJson, GatewayError, isObject, text, type Input } from "./gateway-message";

export type Wire = "chat" | "responses" | "anthropic";
const name = z
  .string()
  .max(limits.nameChars)
  .regex(/^[a-zA-Z0-9_.:-]+$/);
const id = z.string().min(1).max(limits.idChars);
const parameters = z.record(z.string(), z.unknown());
const fn = z.object({ name, description: z.string().nullish(), parameters: parameters.nullish() });
const definitions = {
  chat: z.object({ type: z.literal("function"), function: fn }).transform((t) => t.function),
  responses: fn.extend({ type: z.literal("function") }),
  anthropic: z
    .object({ name, description: z.string().nullish(), input_schema: parameters })
    .transform((t) => ({ name: t.name, description: t.description, parameters: t.input_schema })),
};
export type Definition = z.infer<typeof fn>;
export type Choice = "none" | "required" | "auto";
export interface Request {
  tools: Definition[];
  choice: Choice;
  maxCalls: number;
  history: Input[];
}

function invalid(reason: string): never {
  throw new GatewayError(400, reason);
}
function parse<T>(schema: z.ZodType<T>, value: unknown, reason = "invalid_tool_history"): T {
  const result = schema.safeParse(value);
  return result.success ? result.data : invalid(reason);
}
function choose(
  value: unknown,
  wire: Wire,
  tools: Definition[],
): Pick<Request, "choice" | "tools"> {
  if (value == null) return { choice: tools.length ? "auto" : "none", tools };
  const choice = wire === "anthropic" && isObject(value) ? value.type : value;
  if (choice === "none") return { choice: "none", tools: [] };
  if (choice === "auto") return { choice: tools.length ? "auto" : "none", tools };
  if (!tools.length) return invalid("invalid_tool_choice");
  if (choice === "required" || (wire === "anthropic" && choice === "any"))
    return { choice: "required", tools };
  if (!isObject(value) || value.type !== (wire === "anthropic" ? "tool" : "function"))
    return invalid("invalid_tool_choice");
  const selected = wire === "chat" ? value.function : value;
  const forced = isObject(selected) && tools.find((item) => item.name === selected.name);
  return forced ? { choice: "required", tools: [forced] } : invalid("invalid_tool_choice");
}

function requestTools(wire: Wire, input: Input) {
  const list = input.tools ?? [];
  if (!Array.isArray(list) || list.length > limits.definitions)
    return invalid("invalid_tool_definitions");
  const names = new Set<string>();
  const tools = list.map((entry): Definition => {
    const tool = parse<Definition>(definitions[wire], entry, "invalid_tool_definition");
    if (names.has(tool.name)) return invalid("duplicate_tool_name");
    names.add(tool.name);
    if (
      !boundedJson(tool.parameters) ||
      (tool.parameters?.type !== undefined && tool.parameters.type !== "object")
    )
      return invalid("invalid_tool_parameters");
    return {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters ?? { type: "object", properties: {} },
    };
  });
  const serial =
    input.parallel_tool_calls === false ||
    (isObject(input.tool_choice) && input.tool_choice.disable_parallel_tool_use === true);
  return { ...choose(input.tool_choice, wire, tools), maxCalls: serial ? 1 : limits.calls };
}

function previousArguments(value: unknown): Input {
  let args = value;
  if (typeof value === "string") {
    if (Buffer.byteLength(value) > limits.argumentBytes) return invalid("invalid_tool_arguments");
    try {
      args = JSON.parse(value);
    } catch {
      return invalid("invalid_tool_arguments");
    }
  }
  if (
    !isObject(args) ||
    !boundedJson(args) ||
    Buffer.byteLength(JSON.stringify(args)) > limits.argumentBytes
  )
    return invalid("invalid_tool_arguments");
  return args;
}

// Only pair results from this request. Nothing is looked up in another
// conversation, even when clients reuse the same provider call identifier.
class Transcript {
  readonly rows: Input[] = [];
  private pending = new Set<string>();
  say(role: unknown, content: unknown) {
    if (role !== "user" && role !== "system" && role !== "developer" && role !== "assistant")
      return invalid("expected_text_messages");
    if (this.pending.size) return invalid("missing_tool_result");
    this.rows.push({ role, content: parse(text, content, "expected_text_messages") });
  }
  call(callId: unknown, tool: unknown, args: unknown) {
    const ref = parse(id, callId);
    if (this.pending.has(ref) || this.pending.size >= limits.calls)
      return invalid("invalid_tool_history");
    this.pending.add(ref);
    this.rows.push({
      role: "assistant",
      call_id: ref,
      name: parse(name, tool),
      arguments: previousArguments(args),
    });
  }
  result(callId: unknown, output: unknown, failed = false) {
    const ref = parse(id, callId);
    if (!this.pending.delete(ref)) return invalid("unexpected_tool_result");
    this.rows.push({
      role: "tool",
      call_id: ref,
      content: parse(text, output),
      ...(failed ? { is_error: true } : {}),
    });
  }
  finish() {
    if (this.pending.size) return invalid("missing_tool_result");
    if (!this.rows.length) return invalid("expected_text_messages");
    return this.rows;
  }
}

function addChat(t: Transcript, item: Input) {
  if (item.role === "tool") return t.result(item.tool_call_id, item.content);
  if (item.tool_calls == null || (Array.isArray(item.tool_calls) && !item.tool_calls.length))
    return t.say(item.role, item.content);
  if (item.role !== "assistant" || !Array.isArray(item.tool_calls))
    return invalid("invalid_tool_history");
  if (item.content != null && item.content !== "") t.say("assistant", item.content);
  for (const call of item.tool_calls) {
    if (!isObject(call) || call.type !== "function" || !isObject(call.function))
      return invalid("invalid_tool_history");
    t.call(call.id, call.function.name, call.function.arguments);
  }
}
function addResponse(t: Transcript, item: Input) {
  switch (item.type) {
    case "function_call":
      return t.call(item.call_id, item.name, item.arguments);
    case "function_call_output":
      return t.result(item.call_id, item.output);
    case "message":
    case undefined:
      return t.say(item.role, item.content);
    default:
      return invalid("unsupported_input_item");
  }
}
function addAnthropic(t: Transcript, item: Input) {
  if (!Array.isArray(item.content)) return t.say(item.role, item.content);
  for (const block of item.content) {
    if (!isObject(block)) return invalid("invalid_tool_history");
    if (item.role === "assistant" && block.type === "tool_use")
      t.call(block.id, block.name, block.input);
    else if (item.role === "user" && block.type === "tool_result")
      t.result(block.tool_use_id, block.content ?? "", block.is_error === true);
    else if (block.type === "text") t.say(item.role, block.text);
    else return invalid("expected_text_messages");
  }
}
const append = { chat: addChat, responses: addResponse, anthropic: addAnthropic };
function carriesTools(row: unknown) {
  if (!isObject(row)) return false;
  if (
    row.role === "tool" ||
    row.type === "function_call" ||
    row.type === "function_call_output" ||
    row.tool_calls != null
  )
    return true;
  return (
    Array.isArray(row.content) &&
    row.content.some(
      (block) => isObject(block) && (block.type === "tool_result" || block.type === "tool_use"),
    )
  );
}

export function toolRequest(wire: Wire, input: Input): Request | undefined {
  const raw = wire === "responses" ? input.input : input.messages;
  const history = Array.isArray(raw) && raw.some(carriesTools);
  const hasTools = input.tools != null && (!Array.isArray(input.tools) || input.tools.length > 0);
  if (!history && !hasTools && input.tool_choice == null) return;
  const options = requestTools(wire, input);
  if (!history && !options.tools.length) return;
  const t = new Transcript();
  if (wire === "responses" && input.instructions != null) t.say("system", input.instructions);
  if (wire === "anthropic" && input.system != null) t.say("system", input.system);
  if (wire === "responses" && typeof raw === "string") t.say("user", raw);
  else {
    if (!Array.isArray(raw) || !raw.length) return invalid("expected_text_messages");
    for (const row of raw) {
      if (!isObject(row)) return invalid("expected_text_messages");
      append[wire](t, row);
    }
  }
  return { ...options, history: t.finish() };
}
