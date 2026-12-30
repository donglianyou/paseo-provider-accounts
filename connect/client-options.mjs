import { defaults, localUrl, gatewayRoot } from "./extension/transport.mjs";

function positive(env, name, fallback, max = defaults.limits.timerMs) {
  if (!env[name]?.trim()) return fallback;
  const value = Number(env[name]);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw Error("Invalid " + name);
  return value;
}

export function clientOptions(env) {
  return {
    url: gatewayRoot(env.PASEO_GATEWAY_URL?.trim() || localUrl),
    timeout: positive(env, "PASEO_GATEWAY_TIMEOUT_MS", defaults.timeoutMs),
    discovery: positive(env, "PASEO_GATEWAY_DISCOVERY_MS", defaults.discoveryMs),
  };
}

export function editorOptions(env) {
  const acp = defaults.acp;
  return {
    ...clientOptions(env),
    maxSessions: positive(
      env,
      "PASEO_ACP_MAX_SESSIONS",
      acp.maxSessions,
      defaults.limits.maxSessions,
    ),
    historyChars: positive(
      env,
      "PASEO_ACP_HISTORY_CHARS",
      acp.historyChars,
      defaults.limits.historyChars,
    ),
    historyMessages: positive(
      env,
      "PASEO_ACP_HISTORY_MESSAGES",
      acp.historyMessages,
      defaults.limits.historyMessages,
    ),
  };
}

export function desktopOptions(env) {
  const requested = env.PASEO_GATEWAY_SHORTCUT?.trim() || defaults.hotkey;
  return {
    ...clientOptions(env),
    window: defaults.desktopWindow,
    shortcut: requested.toLowerCase() === "off" ? "" : requested,
  };
}
