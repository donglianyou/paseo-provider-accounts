import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";

function localAddress(home, serverId) {
  const record = JSON.parse(readFileSync(join(home, "paseo.pid"), "utf8"));
  const match = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]|\[::1\]):([1-9]\d{0,4})$/.exec(
    record.listen,
  );
  if (
    record.serverId !== serverId ||
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 0 ||
    !match ||
    Number(match[2]) > 65535
  )
    throw new Error("Invalid local Paseo endpoint.");
  const address = (match[1].startsWith("[") ? "[::1]:" : "127.0.0.1:") + match[2];
  return { address, pid: record.pid, listen: record.listen };
}

// A local credential must stay on loopback and belong to the same daemon
// instance throughout the handshake. Saved hosts keep their own grants.
export function localPaseoConnection(home, serverId) {
  const { address, pid, listen } = localAddress(home, serverId);
  return {
    address,
    localCredential: () => {
      const current = localAddress(home, serverId);
      if (current.pid !== pid || current.listen !== listen) throw new Error("Paseo restarted.");
      return readFileSync(join(home, "local-credential"), "utf8").trim();
    },
  };
}

// Paseo 0.21.4 supplies the plugin API to handlers only. Invoke our own
// read-only handler so the scheduler can use that same plugin session when
// the daemon starts without an app. This connection never targets a peer.
export async function requestCheckinContext(home) {
  const serverId = readFileSync(join(home, "server-id"), "utf8").trim();
  const { address, localCredential } = localPaseoConnection(home, serverId);
  const client = createHostClient(address, {
    clientId: randomUUID(),
    localCredential,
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
