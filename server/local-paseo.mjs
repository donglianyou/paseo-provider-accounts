import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";

import { localPaseoConnection } from "./local-endpoint.mjs";

export { localPaseoConnection };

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
