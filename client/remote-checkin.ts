import { getPaseoClient } from "@getpaseo/plugin/client";
import * as checkin from "../shared/remote-checkin";
import type { FleetRunReply, FleetRunRequest } from "../shared/contracts";
import { delay, randomNonce, withTransientHostRetry } from "../shared/remote-exec";

export * from "../shared/remote-checkin";
export const discoverFleetCheckinCatalog = checkin.discoverFleetCheckinCatalog.bind(
  null,
  getPaseoClient,
);
export const runRemoteHostCheckinViaPaseoClient = checkin.runRemoteHostCheckinViaPaseoClient.bind(
  null,
  getPaseoClient,
);
export const runScheduledRemoteCheckin = checkin.runScheduledRemoteCheckin.bind(
  null,
  getPaseoClient,
);
export const runFleetCheckin = checkin.runFleetCheckin.bind(null, getPaseoClient);
export const readRemoteCheckinAccounts = checkin.readRemoteCheckinAccounts.bind(
  null,
  getPaseoClient,
);

interface FleetRunClient {
  begin: (input: FleetRunRequest) => Promise<FleetRunReply>;
  renew: (input: { runId: string }) => Promise<boolean>;
  end: (input: { runId: string }) => Promise<unknown>;
}

export interface FleetRun {
  runId: string;
  release: () => Promise<void>;
}

// Poll only for ownership. Never retry the actual check-in on a lost RPC reply.
export async function acquireFleetRun(
  client: FleetRunClient,
  manual?: { onWaiting: () => void; timeoutMessage: string },
): Promise<FleetRun | null> {
  const request = { requestId: randomNonce(), background: !manual };
  const deadline = Date.now() + 5 * 60_000;
  const begin = () => withTransientHostRetry(() => client.begin(request));
  let reply = await begin();
  if (reply && typeof reply !== "string") manual?.onWaiting();
  while (reply && typeof reply !== "string") {
    if (!manual) return null;
    await delay(1_000);
    if (Date.now() >= deadline) throw Error(manual.timeoutMessage);
    reply = await begin();
  }
  if (!reply) return null;
  const runId = reply;
  // Direct PC calls can spend minutes starting a desktop without polling the daemon.
  const timer = setInterval(() => {
    void client
      .renew({ runId })
      .then((active) => {
        if (!active) clearInterval(timer);
        return active;
      })
      .catch(() => undefined);
  }, 10_000);
  return {
    runId,
    release: async () => {
      clearInterval(timer);
      await client.end({ runId }).catch(() => undefined);
    },
  };
}
