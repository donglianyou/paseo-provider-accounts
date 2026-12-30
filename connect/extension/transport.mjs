// The extension reads its bundled asset on older Chromium versions as well.
const access = import.meta.url.startsWith("chrome-extension:")
  ? await (await fetch(new URL("./access.json", import.meta.url))).json()
  : (await import("./access.json", { with: { type: "json" } })).default;
export const defaults = access.clients;
export const localUrl = "http://" + access.local.host + ":" + access.local.port;

export function gatewayRoot(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Error("Invalid gateway URL");
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^[a-z0-9/_-]+$/i.test(url.pathname)
  )
    throw Error("Use an HTTPS gateway or local loopback URL");
  return url.href.replace(/\/+$/, "").replace(/\/v1$/, "");
}

export class GatewayRequestError extends Error {
  constructor(status) {
    super("Gateway HTTP " + status);
    this.status = status;
  }
}

export function transport({ url, key, channel, timeout = defaults.timeoutMs }) {
  const root = gatewayRoot(url);
  if (typeof key !== "string" || !key.trim() || /\s/.test(key.trim()))
    throw Error("A gateway key is required");
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > defaults.limits.timerMs)
    throw Error("Invalid gateway timeout");
  const target = access.channels[channel];
  if (target?.protocol !== "chat") throw Error("Invalid gateway channel");
  const base = root + target.prefix + "/v1";
  async function request(path, payload, signal) {
    const response = await fetch(base + path, {
      method: payload ? "POST" : "GET",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      headers: {
        Authorization: "Bearer " + key.trim(),
        ...(payload ? { "Content-Type": "application/json" } : {}),
      },
      signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
      body: payload ? JSON.stringify(payload) : undefined,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new GatewayRequestError(response.status);
    }
    return response;
  }
  return {
    async models({ signal } = {}) {
      const response = await request("/models", null, signal);
      const { data } = await response.json();
      return data.map((model) => model.id);
    },
    async chat(model, messages, { signal } = {}) {
      const response = await request(
        "/chat/completions",
        { model, messages, stream: false },
        signal,
      );
      const answer = (await response.json()).choices?.[0]?.message?.content;
      if (typeof answer !== "string") throw Error("No text response");
      return answer;
    },
    async *stream(model, messages, { signal } = {}) {
      const response = await request(
        "/chat/completions",
        { model, messages, stream: true },
        signal,
      );
      if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream"))
        throw Error("Expected an event stream");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (true) {
          const { value, done } = await reader.read();
          buffer += decoder.decode(value, { stream: !done });
          if (done) buffer += "\n";
          let end;
          while ((end = buffer.indexOf("\n")) >= 0) {
            if (end > defaults.maxEventBytes) throw Error("Event too large");
            const line = buffer.slice(0, end).trimEnd();
            buffer = buffer.slice(end + 1);
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (data === "[DONE]") return;
            if (!data) continue;
            const chunk = JSON.parse(data);
            if (chunk.error) throw Error("Stream failed");
            const text = chunk.choices?.[0]?.delta?.content;
            if (typeof text === "string" && text) yield text;
          }
          if (buffer.length > defaults.maxEventBytes) throw Error("Event too large");
          if (done) throw Error("Incomplete event stream");
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    },
  };
}
