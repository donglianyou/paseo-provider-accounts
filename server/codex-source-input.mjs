import { createHash, randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";

const MIME_BY_EXTENSION = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".bmp", "image/bmp"],
  [".tiff", "image/tiff"],
]);

export async function prepareCodexSourceRequest(request) {
  if (request.method !== "turn/start" && request.method !== "turn/steer") return request;
  const { params } = request;
  if (!Array.isArray(params?.input) || !params.input.some((item) => item?.type === "localImage")) {
    return request;
  }
  const input = [];
  for (const item of params.input) {
    if (item?.type !== "localImage") {
      input.push(item);
      continue;
    }
    const mime =
      typeof item.path === "string" && MIME_BY_EXTENSION.get(path.extname(item.path).toLowerCase());
    if (!mime)
      throw new Error(
        "Unsupported image format for Codex SSH source. Re-attach the image as PNG, JPEG, or WebP.",
      );
    let bytes;
    try {
      bytes = await readFile(item.path);
    } catch {
      throw new Error(
        "Failed to read Codex image attachment. Please re-attach the image and try again.",
      );
    }
    const { path: _localPath, ...options } = item;
    input.push({
      ...options,
      type: "image",
      url: `data:${mime};base64,${bytes.toString("base64")}`,
    });
  }
  return { ...request, params: { ...params, input } };
}

function quote(arg) {
  return "'" + arg.replaceAll("'", "'\\''") + "'";
}

export function shell(args) {
  return args.map(quote).join(" ");
}

// The SSH master can drop its reply after the source has already created the directory.
export const CREATE_SOURCE_DIRECTORY = `
const { mkdirSync, lstatSync, readdirSync } = require("node:fs");
const dir = process.argv[1];
try {
  mkdirSync(dir, { mode: 0o700 });
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() ||
      (info.mode & 0o7777) !== 0o700 || readdirSync(dir).length !== 0) {
    throw new Error("Cannot reuse the existing Codex socket directory.");
  }
}
`;

export function removeSourceDirectory(directory) {
  return `${shell(["rm", "-f", "--", `${directory}/s`])} && ${shell(["rmdir", "--", directory])}`;
}

export function withSourceDirectoryCleanup(directory, command) {
  // Paseo can terminate the local launcher before another SSH handshake finishes.
  // The remote shell owns the directory for the lifetime of its SSH channel.
  const cleanup = quote(removeSourceDirectory(directory));
  return `trap ${cleanup} 0; trap 'exit 1' HUP INT TERM; ${command}`;
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

async function readRecentVersion(file) {
  try {
    const { mtimeMs } = await stat(file);
    if (Date.now() - mtimeMs < 60_000) return await readFile(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return null;
}

async function reclaimAbandonedLock(lock) {
  // A killed launcher can leave its directory behind. Only unlink a dead process's
  // unique marker; rmdir cannot remove a directory that a new owner has populated.
  try {
    if (Date.now() - (await stat(lock)).mtimeMs < 2_000) return;
    for (const marker of await readdir(lock)) {
      const pid = Number(marker.split("-")[0]);
      try {
        process.kill(pid, 0);
        return;
      } catch (error) {
        if (error.code !== "ESRCH") return;
        await rm(path.join(lock, marker));
      }
    }
    await rmdir(lock);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

export const DEFAULT_CODEX_SOURCE_IDLE_TIMEOUT_MS = 30 * 60_000;

export function resolveCodexSourceIdleTimeoutMs(raw = process.env.PASEO_CODEX_SOURCE_IDLE_TIMEOUT_MS) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_CODEX_SOURCE_IDLE_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_CODEX_SOURCE_IDLE_TIMEOUT_MS;
  return Math.floor(parsed);
}

export function createCodexSourceIdleTracker({
  idleTimeoutMs = DEFAULT_CODEX_SOURCE_IDLE_TIMEOUT_MS,
  now = Date.now,
  canReclaim,
  onIdle,
} = {}) {
  const pendingClientRequests = new Set();
  const pendingTurnStartRequests = new Set();
  const pendingServerRequests = new Set();
  const activeTurns = new Set();
  let lastActivityAt = now();
  let timer = null;
  let checking = false;
  let stopped = false;

  const isBusy = () =>
    pendingClientRequests.size > 0 || pendingServerRequests.size > 0 || activeTurns.size > 0;

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function arm() {
    clearTimer();
    if (stopped || idleTimeoutMs <= 0 || checking || isBusy()) return;
    const elapsed = now() - lastActivityAt;
    const waitMs = Math.max(1, idleTimeoutMs - elapsed);
    timer = setTimeout(() => {
      timer = null;
      void evaluate();
    }, waitMs);
    timer.unref?.();
  }

  async function evaluate() {
    if (stopped || checking || isBusy()) return;
    if (now() - lastActivityAt < idleTimeoutMs) {
      arm();
      return;
    }
    checking = true;
    let allowed = true;
    try {
      if (canReclaim) {
        allowed = (await canReclaim()) === true;
      }
    } catch {
      allowed = false;
    } finally {
      checking = false;
    }
    if (stopped) return;
    if (isBusy() || now() - lastActivityAt < idleTimeoutMs) {
      arm();
      return;
    }
    if (!allowed) {
      lastActivityAt = now();
      arm();
      return;
    }
    stopped = true;
    clearTimer();
    await onIdle?.();
  }

  function touch() {
    lastActivityAt = now();
    arm();
  }

  function onClientMessage(message) {
    if (message && typeof message === "object") {
      if (typeof message.method === "string") {
        if (message.id !== undefined) {
          pendingClientRequests.add(message.id);
          if (message.method === "turn/start") {
            pendingTurnStartRequests.add(message.id);
          }
        }
      } else if (message.id !== undefined) {
        pendingServerRequests.delete(message.id);
      }
    }
    touch();
  }

  function onServerMessage(message) {
    if (message && typeof message === "object") {
      if (typeof message.method === "string") {
        if (message.id !== undefined) {
          pendingServerRequests.add(message.id);
        } else if (message.method === "turn/started") {
          const turnId = message.params?.turn?.id ?? message.params?.turnId;
          activeTurns.add(typeof turnId === "string" && turnId ? turnId : "__active__");
        } else if (message.method === "turn/completed") {
          const turnId = message.params?.turn?.id ?? message.params?.turnId;
          if (typeof turnId === "string" && turnId) {
            activeTurns.delete(turnId);
            activeTurns.delete("__active__");
          } else {
            activeTurns.clear();
          }
        }
      } else if (message.id !== undefined) {
        pendingClientRequests.delete(message.id);
        if (pendingTurnStartRequests.delete(message.id) && !message.error) {
          const turnId = message.result?.turn?.id ?? message.result?.turnId;
          if (typeof turnId === "string" && turnId) {
            activeTurns.add(turnId);
          }
        }
      }
    }
    touch();
  }

  function dispose() {
    stopped = true;
    clearTimer();
  }

  arm();

  return {
    onClientMessage,
    onServerMessage,
    isBusy,
    dispose,
  };
}

export function isTransientSshDisconnect(code, stderr) {
  return code === 255 && /(?:Connection (?:closed|reset) by [^\r\n]+ port [0-9]+|mux_client_request_session: read from master failed: (?:Broken pipe|Connection reset by peer))\s*$/m.test(stderr);
}

export async function runSourceSshCommand({ home, sshHost, versionKey }, run) {
  const state = path.join(home, "plugin-data", "provider-accounts", "codex-ssh-runtime");
  await mkdir(state, { mode: 0o700, recursive: true });
  const route = digest(sshHost);
  const lock = path.join(state, route + ".lock");
  const version = versionKey && path.join(state, route + "-" + digest(versionKey) + ".version");
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (version) {
      const cached = await readRecentVersion(version);
      if (cached !== null) return cached;
    }
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    await reclaimAbandonedLock(lock);
    if (Date.now() >= deadline)
      throw new Error(`Timed out waiting for other Codex SSH requests to ${sshHost}.`);
    await delay(50 + Math.random() * 70);
  }

  const marker = path.join(lock, `${process.pid}-${randomBytes(8).toString("hex")}`);
  try {
    await writeFile(marker, "", { mode: 0o600 });
    if (version) {
      const cached = await readRecentVersion(version);
      if (cached !== null) return cached;
    }
    const direct = ["-oControlMaster=no", "-oControlPath=none"];
    let control = direct;
    if (process.getuid && process.platform !== "win32") {
      const uid = process.getuid();
      const directory = path.join("/tmp", "paseo-codex-ssh-" + uid);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const info = await lstat(directory);
      if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
        throw new Error("Codex SSH needs a private, user-owned control socket directory.");
      }
      const socket = path.join(directory, digest(home + "\0" + sshHost));
      control = ["-oControlMaster=auto", "-oControlPersist=45s", "-oControlPath=" + socket];
    }
    const result = await run(control).catch(async (error) => {
      if (!isTransientSshDisconnect(error.code, error.stderr)) throw error;
      await delay(350 + Math.random() * 350);
      return run(direct);
    });
    if (version && result.trim()) {
      const pending = version + "." + process.pid + ".pending";
      try {
        await writeFile(pending, result, { mode: 0o600 });
        await rename(pending, version);
      } finally {
        await rm(pending, { force: true });
      }
    }
    return result;
  } finally {
    await rm(marker, { force: true });
    await rmdir(lock).catch((error) => {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
    });
  }
}

// Each app-server has its own process. Persist only a timestamp per account/model,
// so a new workspace can avoid a busy model without storing prompts or credentials.
export function createSourceCapacity({ home, sourceServer, provider, email, now = Date.now }) {
  const directory = path.join(home, "plugin-data", "provider-accounts", "codex-capacity");
  const cooldown = 10 * 60_000;
  const identity = email?.trim().toLowerCase() || "";
  function marker(model) {
    const key = JSON.stringify([sourceServer, provider, identity, model]);
    return path.join(directory, createHash("sha256").update(key).digest("hex"));
  }

  async function record(model, error) {
    if (!model || !error) return false;
    const info = error.codexErrorInfo ?? error.code;
    const code = typeof info === "object" && info ? Object.keys(info)[0] : info;
    if (/usage|quota|auth|rate.?limit|billing/i.test(String(code))) return false;
    if (
      !/^(server_?overloaded|model_?at_?capacity)$/i.test(String(code)) &&
      ![error.message, error.additionalDetails].some(
        (text) => typeof text === "string" && /^selected model is at capacity\b/i.test(text.trim()),
      )
    ) return false;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(marker(model), String(now()), { mode: 0o600 });
    } catch {
      // Failure to save a cooldown must never suppress the original error.
    }
    return true;
  }

  async function recovered(model) {
    if (model) await rm(marker(model), { force: true }).catch(() => {});
  }

  async function busy(model) {
    try {
      const age = now() - Number(await readFile(marker(model), "utf8"));
      return age >= 0 && age < cooldown;
    } catch {
      return false;
    }
  }

  function supportsRequest(entry, params) {
    const effort = params.effort ?? params.collaborationMode?.settings?.reasoning_effort;
    if (effort && entry.supportedReasoningEfforts?.length &&
        !entry.supportedReasoningEfforts.some((option) => option.reasoningEffort === effort)) return false;
    const tier = params.serviceTier ?? params.config?.service_tier;
    if (tier && tier !== "default" && !entry.serviceTiers?.some((option) => option.id === tier)) return false;
    return !params.input?.some((item) => ["image", "localImage"].includes(item.type)) ||
      !entry.inputModalities || entry.inputModalities.includes("image");
  }

  const family = /^gpt-(\d+)(?:\.(\d+))?(-[a-z0-9-]+)?$/;

  async function select(params, model, list) {
    const match = family.exec(model);
    if (!match || !(await busy(model))) return model;
    try {
      const entries = await list();
      for (const entry of entries) {
        const candidate = entry?.model || entry?.id;
        const other = family.exec(candidate);
        if (
          !other || other[1] !== match[1] || other[3] !== match[3] ||
          candidate === model ||
          entry.hidden || entry.isSelectable === false ||
          !supportsRequest(entry, params) || await busy(candidate)
        ) continue;
        return candidate;
      }
    } catch {
      // Model discovery is optional. Send the user's original request unchanged.
    }
    return model;
  }

  return { record, select, recovered };
}
