import { isObject, type Input } from "./gateway-message";
import type { Wire } from "./gateway-tool-request";

interface ProviderUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
}

export type AgentAnswer = string | { text: string; usage?: ProviderUsage };

export function unpack(answer: AgentAnswer) {
  return typeof answer === "string" ? { text: answer, usage: undefined } : answer;
}

function count(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

// Only expose reported token counts. Provider-specific fields and the rest of
// the session snapshot stay private. Do not estimate counts from the text.
export function wireUsage(wire: Wire, request: Input, usage?: ProviderUsage): Input | undefined {
  const { inputTokens: input, outputTokens: output, cachedInputTokens: cached } = usage ?? {};
  if (
    !count(input) ||
    !count(output) ||
    !Number.isSafeInteger(input + output) ||
    input + output === 0
  )
    return;
  const cache = count(cached) && cached <= input ? cached : undefined;
  if (wire === "anthropic") {
    // Messages accounts for cache reads separately from fresh input.
    return {
      input_tokens: input - (cache ?? 0),
      output_tokens: output,
      ...(cache !== undefined && { cache_read_input_tokens: cache }),
    };
  }
  const details = cache === undefined ? undefined : { cached_tokens: cache };
  if (wire === "responses") {
    return {
      input_tokens: input,
      output_tokens: output,
      total_tokens: input + output,
      input_tokens_details: details,
    };
  }
  if (
    request.stream &&
    (!isObject(request.stream_options) || request.stream_options.include_usage !== true)
  )
    return;
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    prompt_tokens_details: details,
  };
}
