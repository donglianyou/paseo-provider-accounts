import { getPaseoClient, type PluginHostSummary } from "@getpaseo/plugin/client";
import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer-wire";
import {
  parseRelayConnectionUri,
  serializeConnectionUriForStorage,
  serializeRelayConnectionUri,
  shouldUseTlsForDefaultHostedRelay,
} from "@getpaseo/protocol/daemon-endpoints";
import type { HostDirectory, HostSummary } from "@getpaseo/protocol/hosts";
import { utf8ToBase64 } from "../shared/encoding";
import {
  delay,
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

export class CodexPairingRequired extends Error {
  constructor() {
    super("No Codex bridge is available. Confirm pairing below or connect the hosts directly.");
  }
}

export interface CodexPairing {
  link: string;
  password: string;
}

// The published 0.22.4 SDK predates pairingInfo on the app's host directory.
function sourceDirectory(source: ReturnType<typeof getPaseoClient>) {
  const directory: typeof source.hosts & {
    pairingInfo?: () => Promise<{
      serverId: string;
      link: string | null;
      passwordRequired: boolean;
    }>;
  } = source.hosts;
  return directory;
}

// Suggest a destination for the user to review, never a silent password
// fallback. An app URL alone can point to a separate web frontend.
export async function suggestCodexSourceOrigin(sourceId: string): Promise<string> {
  try {
    const client = getPaseoClient(sourceId);
    const { config } = await bounded(client.config.get(), 4_000);
    if (config.relay?.enabled && sourceDirectory(client).pairingInfo) return "";
    const base = config.app?.baseUrl?.trim();
    if (!base || !/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/?$/i.test(base)) return "";
    const url = new URL(base);
    const host = url.hostname.toLowerCase();
    if (
      !host.includes(".") ||
      host.endsWith(".") ||
      host === "app.paseo.sh" ||
      host.endsWith(".localhost") ||
      /^[0-9.]+$/.test(host) ||
      url.port === "0" ||
      !Array.isArray(config.hostnames) ||
      !config.hostnames.some((name) => name.toLowerCase() === host)
    ) return "";
    return url.origin;
  } catch {
    // A read failure must leave manual input available without leaking raw configuration.
    return "";
  }
}

const passwordRequired = "Enter the source host's Paseo password to pair.";
const authenticationFailed = "The source rejected authentication. Check its Paseo password and HTTPS address.";

function sourceConnection(sourceId: string, pairing: CodexPairing): string {
  try {
    const link = pairing.link.trim();
    // Direct connections must be bare HTTPS origins.
    // Never infer a password destination from an offer's app URL.
    if (/^https:\/\/[^/?#@\\\s]+\/?$/i.test(link)) {
      const url = new URL(link);
      const isIpv6 = url.hostname.startsWith("[");
      return serializeConnectionUriForStorage({
        host: isIpv6 ? url.hostname.slice(1, -1) : url.hostname,
        port: Number(url.port || 443),
        useTls: true,
        isIpv6,
        password: pairing.password,
      });
    }
    const { offer, password } =
      link.startsWith("relay://") || link.includes("#connect=")
        ? parseRelayConnectionUri(link)
        : { offer: parseConnectionOfferFromUrl(link), password: undefined };
    if (offer?.serverId === sourceId && !/[/?#@\\]/.test(offer.relay.endpoint)) {
      offer.relay.useTls ??= shouldUseTlsForDefaultHostedRelay(offer.relay.endpoint);
      return serializeRelayConnectionUri({ offer, password: pairing.password || password });
    }
  } catch {
    // Never surface a parser error containing the pasted connection.
  }
  throw new Error("Use a pairing link from the selected Codex source host.");
}

function eligible(peer: HostSummary, id: string) {
  return (
    peer.serverId === id &&
    peer.enabled &&
    !/^ssh:\/\//i.test(peer.targetDescription.trim()) &&
    (peer.permissions === undefined || peer.permissions.includes("daemon.manage"))
  );
}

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

async function readDirectory(id: string, optional: boolean) {
  try {
    const directory = await bounded(getPaseoClient(id).hosts.list(), 4_000);
    if (directory.self.serverId !== id) throw new Error(CODEX_BRIDGE_ERROR);
    return directory;
  } catch {
    if (optional) return null;
    throw new Error(CODEX_BRIDGE_ERROR);
  }
}

function routeStatus(directory: HostDirectory, sourceId: string, targetId: string) {
  let connecting = false;
  for (const id of [sourceId, targetId]) {
    if (id === directory.self.serverId) continue;
    const peers = directory.hosts.filter((peer) => eligible(peer, id));
    if (peers.some((peer) => peer.status === "online")) continue;
    if (!peers.some((peer) => peer.status === "connecting")) return null;
    connecting = true;
  }
  return connecting ? "connecting" : "online";
}

// A hint for the confirmation button only. Never obtain an offer, probe SSH,
// create a registration or install a provider while the user selects hosts.
export async function checkCodexPairing(
  sourceId: string,
  targetIds: readonly string[],
  onlineIds: readonly string[],
): Promise<boolean> {
  const ids = new Set([sourceId, ...targetIds, ...onlineIds]);
  const directories = await Promise.all(
    [...ids].map((id) => readDirectory(id, id !== sourceId && !targetIds.includes(id))),
  );
  return targetIds.some((targetId) =>
    !directories.some((directory) => directory && routeStatus(directory, sourceId, targetId)),
  );
}

// Only a complete, negative directory lookup permits the legacy SSH path.
// A timeout or an unexpected host identity leaves the connection state unknown.
async function findCoordinator(
  { sourceId, targetId }: CodexPaseoLinkInput,
  hosts: readonly PluginHostSummary[],
  pairingConfirmed: boolean,
) {
  const ids = new Set([
    targetId,
    sourceId,
    ...hosts.filter((h) => h.status === "online").map((h) => h.serverId),
  ]);
  const inspect = async (coordinatorId: string) => {
    // Only a confirmed direct pairing can proceed with an unknown third-party route.
    const optional = pairingConfirmed && coordinatorId !== sourceId && coordinatorId !== targetId;
    const directory = await readDirectory(coordinatorId, optional);
    if (!directory) return null;
    const status = routeStatus(directory, sourceId, targetId);
    if (!status) return null;
    const label =
      hosts.find((h) => h.serverId === coordinatorId)?.label.trim() || directory.self.label || coordinatorId;
    return { coordinatorId, label, connecting: status === "connecting" };
  };
  // During daemon startup the app can reconnect before the saved routes.
  // Retry only plausible paths, without delaying an already usable one.
  let candidates = [...ids];
  let failed = false;
  for (const wait of [0, 500, 1_500]) {
    if (wait) await delay(wait);
    const results = await Promise.allSettled(candidates.map(inspect));
    candidates = [];
    for (const result of results) {
      if (result.status === "rejected") {
        failed = true;
      } else if (result.value) {
        const { coordinatorId, label, connecting } = result.value;
        if (!connecting) return { coordinatorId, label };
        candidates.push(coordinatorId);
      }
    }
    if (!candidates.length) break;
  }
  if (failed) throw new Error(CODEX_BRIDGE_ERROR);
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
  pairing?: CodexPairing,
): ReturnType<PreparePaseoLink> {
  const coordinator = await findCoordinator(input, hosts, Boolean(pairing));
  if (coordinator) return setup(input, coordinator);
  if (!pairing) return null;

  // An app connection is not a daemon registration. Only the explicit pairing
  // action may persist a management connection, and only on the selected target.
  const { sourceId, targetId } = input;
  const directory = getPaseoClient(targetId).hosts;
  const read = async () => {
    const result = await bounded(directory.list(), 4_000);
    if (result.self.serverId !== targetId) throw new Error(CODEX_BRIDGE_ERROR);
    return result;
  };
  const { self, hosts: peers } = await read();
  const target = {
    coordinatorId: targetId,
    label: hosts.find((h) => h.serverId === targetId)?.label.trim() || self.label || targetId,
  };
  const existing = peers.find((peer) => peer.serverId === sourceId);
  const cleanupError =
    "Pairing failed. Check the saved connections on the target and remove the new entry if present.";
  const connection = existing ? null : await pairingConnection(sourceId, pairing);
  let created: string | undefined;
  let status: "unavailable" | "rejected" | "ready" = "unavailable";
  try {
    let row: HostSummary | undefined = existing;
    if (connection) {
      // With no sourceKey, add always creates a fresh registration. Do not
      // guess which one to remove if the acknowledgement is lost.
      row = await bounded(directory.add({ connection }), 8_000);
      created = row.registrationId;
    }
    if (!row) throw new Error(CODEX_BRIDGE_ERROR);
    status = await waitForSource(row, sourceId, read);
    if (status !== "ready") throw new Error(CODEX_BRIDGE_ERROR);
    return await setup(input, target);
  } catch {
    if (created) {
      try {
        await bounded(directory.remove(created), 5_000);
      } catch {
        throw new Error(cleanupError);
      }
    } else if (!existing) {
      throw new Error(cleanupError);
    }
    if (status === "ready") throw new Error(CODEX_BRIDGE_ERROR);
    if (created && status === "rejected") {
      throw new Error(pairing.password ? authenticationFailed : passwordRequired);
    }
    throw new Error(
      existing
        ? "The target already has a connection to the source. Check its status and management permissions on the target."
        : "Could not pair the hosts. Check the source password, relay, and management permissions.",
    );
  }
}

async function waitForSource(
  initial: HostSummary,
  sourceId: string,
  read: () => Promise<HostDirectory>,
): Promise<"unavailable" | "rejected" | "ready"> {
  let row: HostSummary | undefined = initial;
  const registrationId = row.registrationId;
  const deadline = Date.now() + 15_000;
  while (
    row?.enabled &&
    (row.status === "connecting" || (row.status === "offline" && row.nextRetryAt)) &&
    Date.now() < deadline
  ) {
    await delay(400);
    row = (await read()).hosts.find((peer) => peer.registrationId === registrationId);
  }
  if (row?.error?.code === "authentication_failed") return "rejected";
  return row?.status === "online" && eligible(row, sourceId) ? "ready" : "unavailable";
}

async function pairingConnection(sourceId: string, pairing: CodexPairing) {
  if (pairing.link.trim()) return sourceConnection(sourceId, pairing);

  const directory = sourceDirectory(getPaseoClient(sourceId));
  const offer = directory.pairingInfo
    ? await bounded(directory.pairingInfo(), 8_000).catch(() => null)
    : null;
  if (!offer?.link) {
    throw new Error(
      "Cannot get a pairing link. Enable the source relay or enter the source HTTPS address or pairing link.",
    );
  }
  if (offer.serverId !== sourceId) throw new Error(CODEX_BRIDGE_ERROR);
  const connection = sourceConnection(sourceId, { link: offer.link, password: pairing.password });
  if (offer.passwordRequired && !pairing.password) {
    throw new Error(passwordRequired);
  }
  return connection;
}

async function setup(
  { sourceId, targetId, providerId }: CodexPaseoLinkInput,
  coordinator: { coordinatorId: string; label: string },
) {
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
