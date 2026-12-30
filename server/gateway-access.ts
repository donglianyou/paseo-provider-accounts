import type { IncomingMessage, ServerResponse } from "node:http";
import { channels, channelProfiles, type Channel } from "../shared/access-config";
import { versions } from "./gateway-mcp";
import { GatewayError } from "./gateway-routes";

function validateMcp(req: IncomingMessage, res: ServerResponse) {
  const version = req.headers["mcp-protocol-version"];
  if (version !== undefined && (typeof version !== "string" || !versions.includes(version)))
    throw new GatewayError(400, "unsupported_protocol_version");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    throw new GatewayError(405, "method_not_allowed");
  }
}

const registered = new Map<string, { channel: Channel; path: string; method: string }>();
for (const channel of channels) {
  const { prefix, protocol } = channelProfiles[channel];
  const paths = protocol === "mcp" ? [""] : ["/v1/models", "/v1/chat/completions"];
  if (protocol === "native") paths.push("/v1/responses", "/v1/messages");
  for (const path of paths) {
    const raw = prefix + path;
    if (registered.has(raw)) throw Error("Duplicate gateway endpoint");
    registered.set(raw, {
      channel,
      path: path || prefix,
      method: path === "/v1/models" ? "GET" : "POST",
    });
  }
}

export function endpoint(req: IncomingMessage, res: ServerResponse, scopes: Channel[]) {
  const raw = req.url?.split("?")[0] ?? "";
  const target = registered.get(raw);
  if (!target) throw new GatewayError(404, "unknown_endpoint");
  const { channel, path, method } = target;
  if (!scopes.includes(channel)) throw new GatewayError(403, "channel_denied");
  const mcp = channelProfiles[channel].protocol === "mcp";
  if (mcp) validateMcp(req, res);
  if (req.method !== method) throw new GatewayError(404, "unknown_endpoint");
  return { channel, list: method === "GET", path, mcp };
}

// A non-loopback listener requires both deployment settings. No HTTP RPC may change the bind address.
export function gatewayDeployment(env: NodeJS.ProcessEnv) {
  const raw = env.PASEO_ACCOUNTS_PUBLIC_URL?.trim();
  if (raw) {
    try {
      const url = new URL(raw);
      if (
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        /^\/[a-zA-Z0-9/_-]*$/.test(url.pathname)
      ) {
        return {
          publicUrl: url.href.replace(/\/+$/, ""),
          proxyMode: env.PASEO_ACCOUNTS_PROXY === "1",
        };
      }
    } catch {
      /* Remain local if the administrator supplied an invalid URL. */
    }
  }
  return { publicUrl: undefined, proxyMode: false };
}
