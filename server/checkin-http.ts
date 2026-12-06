import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { accountProxy, type AccountQuotaRoute } from "./quota-http";

export interface CheckinHttpRequest {
  url: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  route?: AccountQuotaRoute;
  allowHttp?: boolean;
  timeoutMs?: number;
}

export interface CheckinHttpResponse {
  status: number;
  body: unknown;
  rawText: string;
  isChallenge: boolean;
}

const CHALLENGE_PATTERN =
  /cf-turnstile|just a moment|attention required|cloudflare|captcha|verify you are human|challenge-platform/i;

function detectChallenge(contentType: string | null, rawText: string, status: number): boolean {
  const ct = (contentType ?? "").toLowerCase();
  const looksHtml = ct.includes("text/html") || /^\s*<(?:!doctype|html)\b/i.test(rawText);
  if (CHALLENGE_PATTERN.test(rawText)) return true;
  if (looksHtml && (status === 403 || status === 429 || status === 503)) return true;
  return false;
}

function tryParseJson(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export async function checkinHttpRequest(req: CheckinHttpRequest): Promise<CheckinHttpResponse> {
  const parsedUrl = new URL(req.url);
  const allowedProtocols = req.allowHttp ? ["https:", "http:"] : ["https:"];
  if (!allowedProtocols.includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
    throw new Error("Invalid check-in endpoint URL");
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(req.headers ?? {}),
  };
  const payload =
    req.method === "POST"
      ? typeof req.body === "string"
        ? req.body
        : JSON.stringify(req.body ?? {})
      : undefined;
  if (req.method === "POST" && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
    headers["Content-Type"] = "application/json";
  }
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[a-z0-9-]+$/i.test(name) || /[\r\n]/.test(value)) {
      throw new Error("Invalid check-in request header");
    }
  }

  const timeoutMs = req.timeoutMs ?? 12_000;
  const proxy = req.route ? await accountProxy(req.route) : null;
  if (proxy) {
    return requestThroughProxy(req.url, req.method, headers, payload, proxy, Boolean(req.allowHttp), timeoutMs);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(req.url, {
      method: req.method,
      redirect: "manual",
      signal: controller.signal,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
    });
    const rawText = await response.text();
    const contentType = response.headers.get("content-type");
    return {
      status: response.status,
      body: tryParseJson(rawText),
      rawText: rawText.slice(0, 512),
      isChallenge: detectChallenge(contentType, rawText, response.status),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function requestThroughProxy(
  endpoint: string,
  method: "GET" | "POST",
  headers: Record<string, string>,
  payload: string | undefined,
  proxy: string,
  allowHttp: boolean,
  timeoutMs: number,
): Promise<CheckinHttpResponse> {
  if (
    !["https:", "http:", "socks:", "socks5:", "socks5h:", "socks4:", "socks4a:"].includes(
      new URL(proxy).protocol,
    )
  ) {
    throw new Error("Invalid account proxy");
  }
  const maxSecs = String(Math.max(5, Math.ceil(timeoutMs / 1000)));
  const launch = promisify(execFile)(
    process.platform === "win32" ? "curl.exe" : "curl",
    [
      "--disable",
      "--proto",
      allowHttp ? "=http,https" : "=https",
      "--silent",
      "--max-time",
      maxSecs,
      "--noproxy",
      "",
      "-X",
      method,
      "--header",
      "@-",
      ...(payload !== undefined ? ["--data-binary", payload] : []),
      "--write-out",
      "\n%{http_code}\n%{content_type}",
      endpoint,
    ],
    {
      env: { ...process.env, http_proxy: proxy, HTTP_PROXY: proxy, https_proxy: proxy, HTTPS_PROXY: proxy },
      timeout: timeoutMs + 2_000,
      maxBuffer: 512 * 1024,
    },
  );
  launch.child.stdin?.on("error", () => {});
  launch.child.stdin?.end(
    Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}\n`)
      .join(""),
  );
  const { stdout } = await launch;
  const lastNl = stdout.lastIndexOf("\n");
  const contentType = lastNl >= 0 ? stdout.slice(lastNl + 1).trim() : "";
  const beforeCt = lastNl >= 0 ? stdout.slice(0, lastNl) : stdout;
  const codeNl = beforeCt.lastIndexOf("\n");
  const status = codeNl >= 0 ? Number(beforeCt.slice(codeNl + 1).trim()) : 0;
  const rawText = codeNl >= 0 ? beforeCt.slice(0, codeNl) : beforeCt;
  return {
    status: Number.isFinite(status) ? status : 0,
    body: tryParseJson(rawText),
    rawText: rawText.slice(0, 512),
    isChallenge: detectChallenge(contentType, rawText, status),
  };
}
