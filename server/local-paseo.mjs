import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPaseoApi } from "@getpaseo/client";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { createHostClient } from "@getpaseo/client/node";

import { localPaseoConnection } from "./local-endpoint.mjs";

export { localPaseoConnection };

// Paseo 0.21.4 supplies the plugin API to handlers only. Invoke our own
// read-only handler so the scheduler can use that same plugin session when
// the daemon starts without an app. This connection never targets a peer.
export async function requestCheckinContext(home) {
  return withLocalClient(home, {}, (client) =>
    client.invokePluginRpc("provider-accounts", "accounts.checkin.state", {}),
  );
}

// The plugin IPC session does not opt in to projectless workspaces. Limit the
// capability to this request and keep the local client alive through archival.
export async function withChatWorkspaces(home, run) {
  return withLocalClient(home, {
    [CLIENT_CAPS.projectlessWorkspaces]: true,
    [CLIENT_CAPS.workspaceArchiveWarnings]: true,
  }, async (client) => {
    const api = createPaseoApi(client);
    try {
      return await run(api.workspaces);
    } finally {
      await api.dispose();
    }
  });
}

async function withLocalClient(home, capabilities, run) {
  const serverId = readFileSync(join(home, "server-id"), "utf8").trim();
  const { address, legacyLocalCredential } = localPaseoConnection(home, serverId);
  const client = createHostClient(address, {
    clientId: randomUUID(),
    legacyLocalCredential,
    capabilities,
    reconnect: { enabled: false },
    connectTimeoutMs: 5500,
  });
  try {
    await client.connect();
    if (client.getLastServerInfoMessage()?.serverId !== serverId)
      throw new Error("Unexpected host.");
    return await run(client);
  } finally {
    await client.close();
  }
}
