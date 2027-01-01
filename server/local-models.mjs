import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { readFile } from "node:fs/promises";
import { freemem } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const read = async (file) => JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));

function registration(root, account, settings, provider) {
  const { engine, model, baseUrl, minVramMiB = 0, minRamMiB = 0 } = settings;
  const { env } = provider;
  const entry = provider.models?.find((m) => m.id === model);
  if (
    !/^[a-z0-9_-]+$/i.test(account) ||
    !["ollama", "strata", "fermion"].includes(engine) ||
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}\/v1$/.test(baseUrl) ||
    Number(new URL(baseUrl).port) < 1024 ||
    provider.extends !== "codex" ||
    env?.OPENAI_BASE_URL !== baseUrl ||
    !env.OPENAI_API_KEY ||
    !env.CODEX_HOME ||
    resolve(env.CODEX_HOME) !== resolve(root, account, "home") ||
    typeof model !== "string" ||
    !model.trim() ||
    !entry ||
    ![minVramMiB, minRamMiB].every((n) => Number.isSafeInteger(n) && n >= 0)
  )
    throw new Error("Invalid local model registration: " + account);
  return {
    account,
    engine,
    model,
    baseUrl,
    key: env.OPENAI_API_KEY,
    minVramMiB,
    minRamMiB,
    vision: settings.vision === true,
    label: entry.label || model,
  };
}

// A host-local allowlist pins the service, endpoint and model independently
// of editable relay settings. Only the requested service may be started.
export async function localPool(home, id) {
  const root = join(home, "provider-accounts");
  const members = await read(join(root, "local-models.json"));
  const providers = (await read(join(home, "config.json"))).agents.providers;
  const pool = [];
  for (const [account, settings] of Object.entries(members)) {
    const provider = providers[account];
    if (provider && provider.enabled !== false)
      pool.push(registration(root, account, settings, provider));
  }
  const target = pool.find((item) => item.account === id);
  if (!target) throw new Error("Local model account is missing or disabled.");
  if (new Set(pool.map((entry) => entry.baseUrl)).size !== pool.length)
    throw new Error("Local accounts must use separate endpoints.");
  if (members[id].startOnDemand === true) {
    const { ollamaPath } = members[id];
    if (
      target.engine === "ollama" &&
      (!isAbsolute(ollamaPath) || !/^ollama(?:\.exe)?$/i.test(basename(ollamaPath)))
    )
      throw new Error("Set ollamaPath to the absolute path of the Ollama executable.");
    target.start = target.engine === "ollama" ? ollamaPath : join(root, id, "launch.mjs");
  }
  return { target, peers: pool.filter((item) => item !== target) };
}

class Busy extends Error {}

// Direct loopback sockets only. Do not follow redirects or use a global
// proxy agent with another account's control credentials.
async function control(peer, path, signal, body) {
  const req = request(new URL(path, peer.baseUrl), {
    agent: false,
    method: body ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      ...(peer.engine !== "ollama" && { authorization: "Bearer " + peer.key }),
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]),
  });
  const pending = once(req, "response");
  req.end(body && JSON.stringify(body));
  const [response] = await pending;
  // A timeout can race the body even after the response event.
  req.once("error", (error) => response.destroy(error));
  const code = response.statusCode;
  if (code !== 200 || !response.headers["content-type"]?.startsWith("application/json")) {
    response.destroy();
    if ([409, 429].includes(code)) throw new Busy(peer.model + " is still active.");
    throw new Error("Unexpected local control response (HTTP " + code + ").");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 262144) throw new Error("Local control response too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function status(peer, signal) {
  if (peer.engine === "ollama") {
    const { models } = await control(peer, "/api/ps", signal);
    return { loaded: models.some((m) => (m.model || m.name) === peer.model) };
  }
  const state = await control(peer, "/health", signal);
  if (
    state.model !== peer.model ||
    typeof state.loaded !== "boolean" ||
    (peer.engine === "strata" && (state.service !== "strata" || state.api_key !== true)) ||
    (peer.engine === "fermion" &&
      (state.idle_unload !== true ||
        !Number.isSafeInteger(state.active) ||
        state.active < 0 ||
        typeof state.loading !== "boolean" ||
        typeof state.releasing !== "boolean"))
  )
    throw new Error("Unexpected local model service.");
  return state;
}

async function waitForReady(target, signal, running) {
  // On Windows the port can be open during driver discovery. Only retry
  // readiness probes, and never start a second process in this window.
  for (let attempt = 0; attempt < 50; attempt++) {
    await delay(200, undefined, { signal });
    try {
      return await status(target, signal);
    } catch (error) {
      if (
        signal.aborted ||
        !running() ||
        !["ECONNREFUSED", "ECONNRESET", "ABORT_ERR"].includes(error.code)
      )
        throw error;
    }
  }
  throw new Error("Local model service did not start.");
}

async function ensureTarget(target, signal) {
  try {
    return await status(target, signal);
  } catch (error) {
    if (error.code === "ABORT_ERR" && !signal.aborted)
      return waitForReady(target, signal, () => true);
    if (error.code !== "ECONNREFUSED" || !target.start) throw error;
  }
  if (target.engine !== "ollama") {
    // The account's existing bootstrap retains its offline profile and auth.
    try {
      await promisify(execFile)(process.execPath, [target.start, "--serve-local"], {
        windowsHide: true,
        timeout: 35000,
        signal,
        env: { ...process.env, OPENAI_BASE_URL: target.baseUrl, OPENAI_API_KEY: target.key },
      });
    } catch (error) {
      // A detached worker may finish starting just after the bootstrap timed out.
      if (error.code !== 1) throw error;
      return waitForReady(target, signal, () => true);
    }
    return status(target, signal);
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(OLLAMA_.*|PATH|SystemRoot|WINDIR|USERPROFILE|APPDATA|LOCALAPPDATA|ProgramData|ProgramFiles|TEMP|TMP|HOME|LD_LIBRARY_PATH|CUDA_VISIBLE_DEVICES)$/i.test(
        key,
      ),
    ),
  );
  env.OLLAMA_HOST = new URL(target.baseUrl).host;
  const child = spawn(target.start, ["serve"], {
    env,
    windowsHide: true,
    detached: true,
    stdio: "ignore",
  });
  let failed = false;
  child.on("error", () => {
    failed = true;
  });
  child.unref();
  return waitForReady(target, signal, () => !failed && child.exitCode === null);
}

async function releaseIdle(peer, signal) {
  let state;
  try {
    state = await status(peer, signal);
  } catch (error) {
    // Never start an offline peer just to evict it.
    if (error.code === "ECONNREFUSED") return;
    throw error;
  }
  if (peer.engine === "ollama") {
    if (!state.loaded) return;
    // Ask Ollama to expire only this runner when its last request ends.
    await control(peer, "/api/generate", signal, {
      model: peer.model,
      stream: false,
      keep_alive: 0,
    });
    while ((await status(peer, signal)).loaded) await delay(250, undefined, { signal });
    return;
  }
  const busy = new Busy(peer.model + " is still active.");
  if (peer.engine === "fermion") {
    if (state.active || state.loading || state.releasing) throw busy;
    if (!state.loaded) return;
  } else if (state.loaded) {
    const slots = await control(peer, "/slots", signal);
    if (!Array.isArray(slots) || slots.some((slot) => slot.is_processing !== false)) throw busy;
  }
  // Both services check their queue atomically. A cold Strata may already
  // hold the loading lock even when /health and /slots still look idle.
  const result = await control(peer, "/unload", signal, {});
  if (!["unloaded", "not loaded"].includes(result.status)) throw busy;
}

async function freeVram(signal) {
  const smi =
    process.platform === "win32"
      ? join(process.env.SystemRoot, "System32", "nvidia-smi.exe")
      : "nvidia-smi";
  const { stdout } = await promisify(execFile)(
    smi,
    ["-i", "0", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
    { windowsHide: true, timeout: 7000, signal },
  );
  return Number(stdout.trim());
}

// Retry only control-plane operations. Never replay prompts, streams or tool calls.
export async function prepareLocalModel({ target, peers }, signal, gpu = freeVram) {
  await ensureTarget(target, signal);
  for (;;) {
    signal.throwIfAborted();
    try {
      for (const peer of peers) await releaseIdle(peer, signal);
      if ((await status(target, signal)).loaded) return;
      if (
        freemem() < target.minRamMiB * 1048576 ||
        (target.minVramMiB && !((await gpu(signal)) >= target.minVramMiB))
      ) {
        throw new Busy(target.model + " needs more free GPU or system memory.");
      }
      return;
    } catch (error) {
      if (!(error instanceof Busy)) throw error;
      await delay(650, undefined, { signal });
    }
  }
}
