import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

// Runs in the one-shot provider on the elected host. Only host and provider
// identifiers pass through the client. The listener secret stays on this host.
export async function preparePaseoLink({ sourceId, targetId, providerId, coordinatorId }) {
  const home = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  const file = join(home, "plugin-data", "provider-accounts", "codex-bridge.json");
  const { token, port, serverId } = JSON.parse(await readFile(file, "utf8"));
  if (
    serverId !== coordinatorId ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65535 ||
    typeof token !== "string" ||
    !token
  )
    throw new Error("Invalid Paseo Codex coordinator.");
  const socket = createConnection({ host: "127.0.0.1", port });
  const deadline = setTimeout(
    () => socket.destroy(new Error("Paseo Codex setup timed out.")),
    25000,
  );
  try {
    socket.write(
      JSON.stringify({ type: "prepare", token, sourceId, targetId, providerId, coordinatorId }) +
        "\n",
    );
    let line = "";
    for await (const chunk of socket.setEncoding("utf8")) {
      line += chunk;
      if (line.length > 1024) break;
      if (line.includes("\n")) {
        const reply = JSON.parse(line);
        if (reply.ok === true) return { ok: true };
        if (reply.ok === false) return { ok: false, stage: reply.stage };
        break;
      }
    }
    throw new Error("Paseo Codex setup failed.");
  } finally {
    clearTimeout(deadline);
    socket.destroy();
  }
}
