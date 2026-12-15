import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ManagedAccount } from "../shared/contracts";
import { readSharedTunnelProxy } from "./ssh-proxy-launcher.mjs";

export type AccountQuotaRoute = Partial<Pick<ManagedAccount, "proxyUrl" | "proxySource">>;
interface QuotaResponse {
  status: number;
  body: unknown;
}

export async function accountProxy(route: AccountQuotaRoute): Promise<string | null> {
  if (!route.proxySource) return route.proxyUrl || null;
  const proxy =
    route.proxySource.fixedProxyUrl || (await readSharedTunnelProxy(route.proxySource.serverId));
  if (!proxy) throw new Error("Account proxy is unavailable");
  return proxy;
}

// Callers select a fixed provider endpoint before passing its credential here.
export async function getQuotaJson(
  endpoint: string,
  token: string,
  route: AccountQuotaRoute,
  extraHeaders: Record<string, string> = {},
  method: "GET" | "POST" = "GET",
  body?: unknown,
  timeoutMs = 8500,
): Promise<QuotaResponse> {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("Invalid quota endpoint");
  const headers: Record<string, string> = {
    ...extraHeaders,
    ...(token ? { Authorization: "Bearer " + token } : {}),
    Accept: "application/json",
  };
  const serializedBody =
    method === "POST" ? (body === undefined ? "{}" : JSON.stringify(body)) : undefined;
  if (method === "POST") headers["Content-Type"] = "application/json";
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[a-z0-9-]+$/i.test(name) || /[\r\n]/.test(value))
      throw new Error("Invalid quota header");
  }
  const effectiveTimeoutMs = Math.max(1000, Math.trunc(timeoutMs));
  const proxy = await accountProxy(route);
  if (proxy) return getThroughProxy(endpoint, headers, proxy, method, serializedBody, effectiveTimeoutMs);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), effectiveTimeoutMs);
  try {
    const response = await fetch(endpoint, {
      redirect: "error",
      signal: controller.signal,
      method,
      ...(method === "POST" ? { body: serializedBody } : {}),
      headers,
    });
    if (!response.ok) return { status: response.status, body: null };
    try {
      return { status: response.status, body: await response.json() };
    } catch {
      return { status: response.status, body: null };
    }
  } finally {
    clearTimeout(timeout);
  }
}

async function getThroughProxy(
  endpoint: string,
  headers: Record<string, string>,
  proxy: string,
  method: "GET" | "POST",
  serializedBody?: string,
  timeoutMs = 8500,
): Promise<QuotaResponse> {
  if (
    !["https:", "http:", "socks:", "socks5:", "socks5h:", "socks4:", "socks4a:"].includes(
      new URL(proxy).protocol,
    )
  )
    throw new Error("Invalid account proxy");
  const maxSecs = String(Math.max(2, Math.ceil(timeoutMs / 1000)));
  // curl handles the SOCKS and HTTP routes supported by the plugin. Credentials travel on stdin.
  const launch = promisify(execFile)(
    process.platform === "win32" ? "curl.exe" : "curl",
    [
      "--disable",
      "--proto",
      "=https",
      "--silent",
      "--max-time",
      maxSecs,
      "--noproxy",
      "",
      "--header",
      "@-",
      ...(method === "POST" ? ["--data-binary", serializedBody ?? "{}"] : []),
      "--write-out",
      "\n%{http_code}",
      endpoint,
    ],
    {
      env: { ...process.env, https_proxy: proxy, HTTPS_PROXY: proxy },
      timeout: timeoutMs + 2500,
      maxBuffer: 256 * 1024,
    },
  );
  launch.child.stdin?.on("error", () => {});
  launch.child.stdin?.end(
    Object.entries(headers)
      .map(([name, value]) => name + ": " + value + "\n")
      .join(""),
  );
  const { stdout } = await launch;
  const end = stdout.lastIndexOf("\n");
  const status = Number(stdout.slice(end + 1));
  if (status < 200 || status >= 300) return { status, body: null };
  try {
    return { status, body: JSON.parse(stdout.slice(0, end)) };
  } catch {
    return { status, body: null };
  }
}
