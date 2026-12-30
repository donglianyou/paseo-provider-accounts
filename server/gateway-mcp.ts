import { z } from "zod";
import { bounds } from "../shared/access-config";
import { pluginVersion } from "../shared/project";
import { completeText, type GatewayRoute } from "./gateway-routes";

export const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const request = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(bounds.input.rpcIdChars), z.number().int()]).optional(),
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});
const ask = z
  .object({
    model: z.string().min(1).max(bounds.input.modelChars),
    prompt: z.string().trim().min(1).max(bounds.input.promptChars),
  })
  .strict();
const tools = [
  {
    name: "list_models",
    description: "List model IDs allowed by this key.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "ask_model",
    description:
      "Send a text prompt to an authorized model. Agent routes may use host tools. Use only trusted input.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string" },
        prompt: { type: "string", maxLength: bounds.input.promptChars },
      },
      required: ["model", "prompt"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
  },
];
function content(text: string, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

// Stateless Streamable HTTP. Each POST owns its cancellation signal and authorization.
export async function mcpCall(
  body: unknown,
  resolve: (model?: string) => Promise<GatewayRoute[]>,
  signal: AbortSignal,
) {
  const parsed = request.safeParse(body);
  const id = parsed.success ? parsed.data.id : null;
  const error = (code: number, message: string) => ({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  });
  const result = (value: unknown) => ({ jsonrpc: "2.0", id, result: value });
  if (!parsed.success) return error(-32600, "Invalid request");
  const { method, params } = parsed.data;
  if (id === undefined) return null;
  switch (method) {
    case "initialize": {
      const version = String(params?.protocolVersion);
      return result({
        protocolVersion: versions.includes(version) ? version : versions[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "paseo-accounts", version: pluginVersion },
      });
    }
    case "ping":
      return result({});
    case "tools/list":
      return result({ tools });
    case "tools/call": {
      if (params?.name === "list_models")
        return result(content(JSON.stringify((await resolve()).map((route) => route.id))));
      if (params?.name !== "ask_model") return error(-32602, "Unknown tool");
      const args = ask.safeParse(params.arguments);
      if (!args.success) return error(-32602, "Expected model and prompt");
      const route = (await resolve(args.data.model)).find((r) => r.id === args.data.model);
      if (!route) return result(content("Model unavailable", true));
      try {
        return result(content(await completeText(route, args.data.prompt, signal)));
      } catch {
        return result(content("Model request failed", true));
      }
    }
    default:
      return error(-32601, "Method not found");
  }
}
