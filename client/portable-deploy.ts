import {
  delay,
  extractProviderSnapshotEntries,
  isHostLivenessTimeout,
  withFreshPaseoClient,
  type HostRetryOptions,
} from "./remote-exec";

// Only opt in for repeatable deployment operations. A lost reply does not mean
// an arbitrary remote command (for example, a check-in) never ran.
export const portableHostRetry = { retryLiveness: true } as const;

// The provider ID identifies a card. The launcher and login payload use the
// vendor preset even when the card is named workbuddy2 or workbuddy-3.
export function portableDeploymentPreset(id?: string, preset?: string) {
  if (!id) return;
  if (preset === "workbuddy") return "workbuddy";
  if (id === "workbuddy" || id === "minimax-code" || id === "zcode") return id;
}

function isRefreshDeadline(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  return /^(?:No response to refresh_providers_snapshot_request after \d+ms|Timed out refreshing .+ after \d+ms\b)/i.test(
    text
  );
}

export async function verifyPortableProvider(
  serverId: string,
  id: string,
  options: HostRetryOptions = portableHostRetry
) {
  // A cold npm install can outlast the daemon's first discovery deadline.
  // Give the installed runtime or warmed npm cache one more probe, never
  // repeat the configuration replacement or accept an old ready snapshot.
  for (let attempt = 0; ; attempt++) {
    let refreshed = false;
    try {
      const live = await withFreshPaseoClient(
        serverId,
        async (target) => {
          if (!refreshed) {
            await target.providers.refresh({ providers: [id] });
            refreshed = true;
          }
          const entries = extractProviderSnapshotEntries(
            await target.providers.snapshot()
          );
          const entry = entries.find((p) => p.provider === id);
          // A failed probe can be reported as an entry instead of an RPC error.
          if (
            entry?.status !== "ready" &&
            entry?.error &&
            isHostLivenessTimeout(entry.error)
          ) {
            refreshed = false;
            throw new Error(entry.error);
          }
          return entry;
        },
        options
      );
      // Keep arbitrary provider stderr out of transport error classification.
      if (live?.status !== "ready" || !live.models?.length) {
        throw new Error(live?.error || "No available models");
      }
      return;
    } catch (error) {
      if (attempt || !isRefreshDeadline(error)) throw error;
      await delay(2_000);
    }
  }
}
