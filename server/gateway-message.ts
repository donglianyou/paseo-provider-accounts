import { z } from "zod";
import { clientTools as limits } from "../shared/access-defaults.json";

export class GatewayError extends Error {
  constructor(
    readonly status: number,
    code: string,
  ) {
    super(code);
  }
}

export const text = z.union([
  z.string(),
  z
    .array(z.object({ type: z.enum(["text", "input_text", "output_text"]), text: z.string() }))
    .min(1)
    .transform((parts) => parts.map((p) => p.text).join("")),
]);
export type Input = Record<string, unknown>;

export function validateTurn(input: Input) {
  if (input.previous_response_id) throw new GatewayError(400, "send_full_conversation");
  if (input.n !== undefined && input.n !== 1) throw new GatewayError(400, "one_choice_only");
  const format = input.response_format;
  if (format != null && format !== "text" && (!isObject(format) || format.type !== "text")) {
    throw new GatewayError(400, "unsupported_response_format");
  }
}

// Untrusted nested JSON can appear in schemas and in string-encoded arguments.
// Check the entire tree, including fields outside the declared properties.
export function boundedJson(value: unknown, depth = 0): boolean {
  if (depth > limits.schemaDepth) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (value === null || typeof value !== "object") return true;
  return Object.values(value).every((child) => boundedJson(child, depth + 1));
}

export function isObject(value: unknown): value is Input {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
