import type { IncomingMessage, ServerResponse } from "node:http";
import type { Channel } from "../shared/gateway";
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

export function endpoint(req: IncomingMessage, res: ServerResponse, scopes: Channel[]) {
  const raw = req.url?.split("?")[0] ?? "";
  const prefix = /^\/(sdk|desktop|acp|extension)(?=\/v1\/)/.exec(raw);
  const path = prefix ? raw.slice(prefix[0].length) : raw;
  const channel: Channel =
    path === "/mcp" ? "mcp" : ((prefix?.[1] as Channel | undefined) ?? "api");
  const list = req.method === "GET" && path === "/v1/models";
  if (
    channel !== "mcp" &&
    !list &&
    (req.method !== "POST" ||
      !["/v1/chat/completions", "/v1/responses", "/v1/messages"].includes(path))
  )
    throw new GatewayError(404, "unknown_endpoint");
  if (!scopes.includes(channel)) throw new GatewayError(403, "channel_denied");
  if (channel === "mcp") validateMcp(req, res);
  if (channel !== "api" && channel !== "mcp" && !list && path !== "/v1/chat/completions")
    throw new GatewayError(404, "unknown_endpoint");
  return { channel, list, path };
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
