import { getPaseoClient, type PluginHostSummary } from "@getpaseo/plugin/client";
import { utf8ToBase64 } from "../shared/encoding";
import {
  detectRemoteIsWindows,
  hasEnabledLocalPlugin,
  randomNonce,
  runRemoteOneShotProviderJson,
} from "./remote-exec";

export const CODEX_BRIDGE_ERROR =
  "Could not establish the Codex bridge. Check plugin versions, host permissions and connections.";

export interface CodexPaseoLinkInput {
  sourceId: string;
  targetId: string;
  providerId: string;
}

export type PreparePaseoLink = (
  input: CodexPaseoLinkInput,
) => Promise<{ coordinatorId: string; label: string } | null>;

async function bounded<T>(operation: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(CODEX_BRIDGE_ERROR)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Only a complete, negative directory lookup permits the legacy SSH path.
// A timeout or an unexpected host identity leaves the connection state unknown.
async function findCoordinator(
  { sourceId, targetId }: CodexPaseoLinkInput,
  hosts: readonly PluginHostSummary[],
) {
  const ids = new Set([
    targetId,
    sourceId,
    ...hosts.filter((h) => h.status === "online").map((h) => h.serverId),
  ]);
  const results = await Promise.allSettled(
    [...ids].map(async (coordinatorId) => {
      const { self, hosts: peers } = await bounded(
        getPaseoClient(coordinatorId).hosts.list(),
        4_000,
      );
      if (self.serverId !== coordinatorId) throw new Error(CODEX_BRIDGE_ERROR);
      const reaches = (id: string) =>
        id === coordinatorId ||
        peers.some(
          (peer) =>
            peer.serverId === id &&
            peer.enabled &&
            peer.status === "online" &&
            !/^ssh:\/\//i.test(peer.targetDescription.trim()) &&
            (peer.permissions === undefined || peer.permissions.includes("daemon.manage")),
        );
      if (!reaches(sourceId) || !reaches(targetId)) return null;
      const label =
        hosts.find((h) => h.serverId === coordinatorId)?.label.trim() ||
        self.label ||
        coordinatorId;
      return { coordinatorId, label };
    }),
  );
  for (const result of results) {
    if (result.status === "fulfilled" && result.value) return result.value;
  }
  if (results.some((result) => result.status === "rejected")) throw new Error(CODEX_BRIDGE_ERROR);
  return null;
}

// The one-shot ACP probe reads a framed result from stderr. Keep the command
// on one line without double quotes for Windows, and keep all input in env.
const SETUP_SCRIPT = `
import { readFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const finish = ok => {
  const nonce = process.env.PASEO_LINK_NONCE;
  const data = ok ? { ok: true } : { ok: false, error: '${CODEX_BRIDGE_ERROR}' };
  const frame = Buffer.from(JSON.stringify(data)).toString('base64');
  writeSync(2, 'PASEO_LINK_B:' + nonce + ':' + frame + ':PASEO_LINK_E:' + nonce);
  process.exit(1);
};
setTimeout(() => finish(false), 30000);
try {
  const home = process.env.PASEO_HOME || join(homedir(), '.paseo');
  const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  const plugin = config.plugins?.['provider-accounts'];
  if (config.pluginsEnabled === false || !plugin?.path || plugin.enabled === false) finish(false);
  const path = join(plugin.path, 'server', 'codex-paseo-setup.mjs');
  const { preparePaseoLink } = await import(pathToFileURL(path).href);
  const input = JSON.parse(Buffer.from(process.env.PASEO_LINK_IDS, 'base64').toString('utf8'));
  const result = await preparePaseoLink(input);
  finish(result?.ok === true);
} catch { finish(false); }
`
  .trim()
  .split("\n")
  .map((line) => line.trim())
  .join(" ");

export async function prepareCodexPaseoLink(
  input: CodexPaseoLinkInput,
  hosts: readonly PluginHostSummary[],
): ReturnType<PreparePaseoLink> {
  const { sourceId, targetId, providerId } = input;
  const coordinator = await findCoordinator(input, hosts);
  if (!coordinator) return null;
  const { coordinatorId } = coordinator;
  const getClient = () => getPaseoClient(coordinatorId);
  const cleanupIds = new Set<string>();
  try {
    const client = getClient();
    const { config } = await bounded(client.config.get(), 5_000);
    if (!hasEnabledLocalPlugin(config)) throw new Error(CODEX_BRIDGE_ERROR);
    const isWindows = await bounded(detectRemoteIsWindows(client, config), 5_000);
    const nonce = randomNonce();
    const result = await bounded(
      runRemoteOneShotProviderJson<{ ok: boolean }>(client, {
        idPrefix: "paseo-codex-link",
        script: SETUP_SCRIPT,
        env: {
          PASEO_LINK_NONCE: nonce,
          PASEO_LINK_IDS: utf8ToBase64(
            JSON.stringify({ sourceId, targetId, providerId, coordinatorId }),
          ),
        },
        beginMarker: `PASEO_LINK_B:${nonce}:`,
        endMarker: `:PASEO_LINK_E:${nonce}`,
        isWindows,
        cleanupIds,
        getClient,
      }),
      45_000,
    );
    if (result?.ok !== true) throw new Error(CODEX_BRIDGE_ERROR);
    return coordinator;
  } catch {
    // The underlying SDK or probe may include raw process output.
    throw new Error(CODEX_BRIDGE_ERROR);
  } finally {
    if (cleanupIds.size) {
      try {
        await bounded(getClient().config.patch({ removeProviders: [...cleanupIds] }), 5_000);
      } catch {
        // A disconnected host may still be completing the helper's own cleanup.
      }
    }
  }
}
