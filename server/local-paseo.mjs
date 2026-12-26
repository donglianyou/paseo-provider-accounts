import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";

function ownerConnection(address) {
  const local =
    process.platform === "win32"
      ? /^\\\\\.\\pipe\\paseo-owner-[a-f0-9]{32}$/
      : /^\/[^?#]*\/owner-[a-f0-9]{16}\.sock$/;
  if (typeof address !== "string" || address.includes("\0") || !local.test(address))
    throw new Error("Invalid local Paseo owner endpoint.");
  return { address };
}

// An in-place upgrade can leave an older supervisor writing only the TCP
// listener to paseo.pid. Its new worker publishes the owner socket separately.
function workerConnection(home, lock) {
  let worker;
  try {
    worker = JSON.parse(readFileSync(join(home, "worker-owner-endpoint.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const started = Date.parse(worker.startedAt);
  const sameBoot =
    lock.bootId && worker.bootId
      ? lock.bootId === worker.bootId
      : started >= Date.now() - uptime() * 1000 - 60000;
  if (
    worker.serverId !== lock.serverId ||
    worker.supervisorPid !== lock.pid ||
    !Number.isSafeInteger(worker.pid) ||
    worker.pid <= 0 ||
    !Number.isFinite(started) ||
    !sameBoot
  )
    throw new Error("Invalid Paseo worker.");
  process.kill(worker.pid, 0);
  return ownerConnection(worker.ownerEndpoint);
}

export function localPaseoConnection(home, serverId) {
  const readLock = () => JSON.parse(readFileSync(join(home, "paseo.pid"), "utf8"));
  const record = readLock();
  if (
    !serverId ||
    record.serverId !== serverId ||
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 0
  )
    throw new Error("Invalid local Paseo instance.");
  if (record.ownerEndpoint !== undefined) return ownerConnection(record.ownerEndpoint);
  const worker = workerConnection(home, record);
  if (worker) return worker;

  // Only pre-IPC daemons use the legacy loopback credential.
  const match = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]|\[::1\]):([1-9]\d{0,4})$/.exec(
    record.listen,
  );
  if (!match || Number(match[2]) > 65535) throw new Error("Invalid local Paseo endpoint.");
  const address = (match[1].startsWith("[") ? "[::1]:" : "127.0.0.1:") + match[2];
  const legacyLocalCredential = readFileSync(join(home, "local-credential"), "utf8").trim();
  const current = readLock();
  if (
    current.pid !== record.pid ||
    current.listen !== record.listen ||
    current.serverId !== serverId ||
    current.ownerEndpoint !== undefined ||
    workerConnection(home, current)
  )
    throw new Error("Paseo restarted.");
  return { address, legacyLocalCredential };
}

// Paseo 0.21.4 supplies the plugin API to handlers only. Invoke our own
// read-only handler so the scheduler can use that same plugin session when
// the daemon starts without an app. This connection never targets a peer.
export async function requestCheckinContext(home) {
  const serverId = readFileSync(join(home, "server-id"), "utf8").trim();
  const { address, legacyLocalCredential } = localPaseoConnection(home, serverId);
  const client = createHostClient(address, {
    clientId: randomUUID(),
    legacyLocalCredential,
    reconnect: { enabled: false },
    connectTimeoutMs: 5500,
  });
  try {
    await client.connect();
    if (client.getLastServerInfoMessage()?.serverId !== serverId)
      throw new Error("Unexpected host.");
    await client.invokePluginRpc("provider-accounts", "accounts.checkin.state", {});
  } finally {
    await client.close();
  }
}
