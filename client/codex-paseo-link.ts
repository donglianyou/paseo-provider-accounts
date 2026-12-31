import { getPaseoClient, type PluginHostSummary } from "@getpaseo/plugin/client";
import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer-wire";
import {
  parseRelayConnectionUri,
  serializeConnectionUriForStorage,
  serializeRelayConnectionUri,
  shouldUseTlsForDefaultHostedRelay,
} from "@getpaseo/protocol/daemon-endpoints";
import type { HostDirectory, HostSummary } from "@getpaseo/protocol/hosts";
import en from "./locales/en.json";
import { pluginSource } from "../shared/project";
import { utf8ToBase64 } from "../shared/encoding";
import {
  delay,
  detectRemoteIsWindows,
  hasEnabledLocalPlugin,
  isTransientHostError,
  randomNonce,
  runRemoteOneShotProviderJson,
  withFreshPaseoClient,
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

export const CODEX_PLUGIN_SOURCE = pluginSource;

const pluginErrors = {
  source: {
    missing: en.diagnostics.codexSourcePluginMissing,
    disabled: en.diagnostics.codexSourcePluginDisabled,
    unknown: en.diagnostics.codexSourcePluginUnknown,
  },
  target: {
    missing: en.diagnostics.codexTargetPluginMissing,
    disabled: en.diagnostics.codexTargetPluginDisabled,
    unknown: en.diagnostics.codexTargetPluginUnknown,
  },
};

type PluginProblem = keyof typeof pluginErrors.target;

// The editor checks routes and installation state together. Share only the
// pending read. Submitting later must recheck the target's current settings.
const checking = new Map<string, Promise<PluginProblem | null>>();

function checkCodexPlugin(serverId: string) {
  const current = checking.get(serverId);
  if (current) return current;
  const pending = readCodexPlugin(serverId).finally(() => {
    checking.delete(serverId);
  });
  checking.set(serverId, pending);
  return pending;
}

async function readCodexPlugin(serverId: string): Promise<PluginProblem | null> {
  try {
    const { config } = await bounded(
      withFreshPaseoClient(serverId, (client) => client.config.get(), { delaysMs: [350, 700] }),
      5_000,
    );
    if (!config.plugins?.["provider-accounts"]?.path?.trim()) return "missing";
    return hasEnabledLocalPlugin(config) ? null : "disabled";
  } catch {
    return "unknown";
  }
}

export async function checkCodexBridgePlugins(sourceId: string, targetIds: readonly string[]) {
  // Only the source must expose the subscription. An uninstalled target
  // can use its own daemon route. An explicitly disabled plugin stays disabled.
  const checks = await Promise.all(
    [...new Set([sourceId, ...targetIds])].map(async (id) => {
      const problem = await checkCodexPlugin(id);
      if (!problem || (id !== sourceId && problem === "missing")) return null;
      const role = id === sourceId ? "source" : "target";
      return { id, problem, message: pluginErrors[role][problem] };
    }),
  );
  return checks.filter((issue) => issue !== null);
}

export type CodexPluginIssue = Awaited<ReturnType<typeof checkCodexBridgePlugins>>[number];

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

const connectionWaitMs = 15_000;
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

async function requiredDirectory(id: string) {
  try {
    const directory = await bounded(
      withFreshPaseoClient(id, (client) => client.hosts.list(), { delaysMs: [350, 700, 1_400] }),
      4_000,
    );
    if (directory.self.serverId !== id) throw new Error(CODEX_BRIDGE_ERROR);
    return directory;
  } catch {
    throw new Error(CODEX_BRIDGE_ERROR);
  }
}

function readDirectory(id: string, optional: boolean) {
  const directory = requiredDirectory(id);
  return optional ? directory.catch(() => null) : directory;
}

function reconnecting(peer: HostSummary) {
  return peer.status === "connecting" || (peer.status === "offline" && Boolean(peer.nextRetryAt));
}

function routeStatus(directory: HostDirectory, sourceId: string, targetId: string) {
  let connecting = false;
  for (const id of [sourceId, targetId]) {
    if (id === directory.self.serverId) continue;
    const peers = directory.hosts.filter((peer) => eligible(peer, id));
    if (peers.some((peer) => peer.status === "online")) continue;
    if (!peers.some(reconnecting)) return null;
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
  const states = await Promise.all(targetIds.map(checkCodexPlugin));
  // Standalone targets can only initiate their own route. Do not contact an
  // unrelated workstation or wait on its retries when all targets are standalone.
  const ids = states.every((state) => state === "missing")
    ? new Set(targetIds)
    : new Set([sourceId, ...targetIds, ...onlineIds]);
  const directories = await Promise.all(
    [...ids].map((id) => readDirectory(id, id !== sourceId && !targetIds.includes(id))),
  );
  return targetIds.some(
    (targetId, index) =>
      !directories.some(
        (directory) =>
          directory &&
          (states[index] !== "missing" || directory.self.serverId === targetId) &&
          routeStatus(directory, sourceId, targetId),
      ),
  );
}

// Only a complete, negative directory lookup permits the legacy SSH path.
// A timeout or an unexpected host identity leaves the connection state unknown.
async function findCoordinators(
  { sourceId, targetId }: CodexPaseoLinkInput,
  hosts: readonly PluginHostSummary[],
  pairingConfirmed: boolean,
  standalone: boolean,
) {
  const ids = standalone ? new Set([targetId]) : new Set([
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
      hosts.find((h) => h.serverId === coordinatorId)?.label.trim() ||
      directory.self.label ||
      coordinatorId;
    return { coordinatorId, label, connecting: status === "connecting" };
  };
  // During daemon startup the app can reconnect before the saved routes.
  // Retry only plausible paths, without delaying an already usable one.
  let candidates = [...ids];
  let failed = false;
  const deadline = Date.now() + connectionWaitMs;
  let wait = 500;
  while (candidates.length) {
    const results = await Promise.allSettled(candidates.map(inspect));
    const online: Coordinator[] = [];
    candidates = [];
    for (const result of results) {
      if (result.status === "rejected") {
        failed = true;
      } else if (result.value) {
        const { coordinatorId, label, connecting } = result.value;
        if (connecting) candidates.push(coordinatorId);
        else online.push({ coordinatorId, label });
      }
    }
    if (online.length) return online;
    const remaining = deadline - Date.now();
    if (!candidates.length || remaining <= 0) break;
    await delay(Math.min(wait, remaining));
    wait = Math.min(wait * 2, 3_000);
  }
  if (failed) throw new Error(CODEX_BRIDGE_ERROR);
  return [];
}

interface Coordinator {
  coordinatorId: string;
  label: string;
}

const setupErrors = {
  probe:
    "Could not run the bridge check. Verify Node.js and provider management access on the coordinator.",
  coordinator:
    "The coordinator could not start the Codex bridge. Check that Provider Accounts is running there.",
  route:
    "The connection between the hosts was interrupted. Check that both hosts are online and have management access.",
  source:
    "The source did not accept the Codex bridge. Check Provider Accounts and management permissions on the source.",
  target:
    "The target could not open the Codex bridge. Check its Paseo CLI, Node.js and direct connection to the source.",
  version:
    "The source Codex version check failed. Check the selected account and Codex executable on the source.",
} as const;

type SetupStage = keyof typeof setupErrors;

class BridgeSetupError extends Error {
  constructor(
    readonly stage: SetupStage,
    readonly retryable = stage !== "version",
  ) {
    super(setupErrors[stage]);
  }
}

// The one-shot ACP probe reads a framed result from stderr. Keep the command
// on one line without double quotes for Windows, and keep all input in env.
const SETUP_SCRIPT = `
import { readFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const finish = (ok, stage) => {
  const nonce = process.env.PASEO_LINK_NONCE;
  const data = ok ? { ok: true } : { ok: false, error: '${CODEX_BRIDGE_ERROR}' };
  if (!ok && ['coordinator','route','source','target','version'].includes(stage)) data.stage = stage;
  const frame = Buffer.from(JSON.stringify(data)).toString('base64');
  writeSync(2, 'PASEO_LINK_B:' + nonce + ':' + frame + ':PASEO_LINK_E:' + nonce);
  process.exit(1);
};
setTimeout(() => finish(false, 'coordinator'), 30000);
try {
  const home = process.env.PASEO_HOME || join(homedir(), '.paseo');
  const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  const plugin = config.plugins?.['provider-accounts'];
  const input = JSON.parse(Buffer.from(process.env.PASEO_LINK_IDS, 'base64').toString('utf8'));
  if (!plugin && input.targetId === input.coordinatorId) {
    try {
      const entry = join(home, 'plugin-data', 'provider-accounts', 'runtime', 'codex-paseo-target.mjs');
      const { connectPaseoCodexTarget } = await import(pathToFileURL(entry).href);
      const probe = await connectPaseoCodexTarget({ ...input, home, mode: 'version', probe: true });
      let bytes = 0;
      for await (const chunk of probe.stdout) bytes += chunk.length;
      finish(bytes > 0 && !(await probe.finished), 'version');
    } catch { finish(false, 'target'); }
  }
  if (config.pluginsEnabled === false || !plugin?.path || plugin.enabled === false) finish(false, 'coordinator');
  const path = join(plugin.path, 'server', 'codex-paseo-setup.mjs');
  const { preparePaseoLink } = await import(pathToFileURL(path).href);
  const result = await preparePaseoLink(input);
  finish(result?.ok === true, result?.stage || 'coordinator');
} catch { finish(false, 'coordinator'); }
`
  .trim()
  .split("\n")
  .map((line) => line.trim())
  .join(" ");

export async function prepareCodexPaseoLink(
  input: CodexPaseoLinkInput,
  hosts: readonly PluginHostSummary[],
  pairing?: CodexPairing,
  stageTarget?: () => Promise<void>,
): ReturnType<PreparePaseoLink> {
  const state = stageTarget ? await checkCodexPlugin(input.targetId) : undefined;
  const coordinators = await findCoordinators(input, hosts, Boolean(pairing), state === "missing");
  if (!coordinators.length && !pairing) return null;

  // Recheck on submit before requesting an offer or saving a host password.
  const [source, target] = await Promise.all([
    checkCodexPlugin(input.sourceId),
    state === undefined ? checkCodexPlugin(input.targetId) : state,
  ]);
  if (source) throw new Error(pluginErrors.source[source]);
  if (target && target !== "missing") throw new Error(pluginErrors.target[target]);
  if (target === "missing") {
    const direct = coordinators.filter((route) => route.coordinatorId === input.targetId);
    if (!direct.length && !pairing) return null;
    if (!stageTarget) throw new Error(setupErrors.target);
    await stageTarget();
    if (direct.length) return setupExistingRoute(input, direct);
  } else if (coordinators.length) return setupExistingRoute(input, coordinators);
  return pairing ? pairAndSetup(input, hosts, pairing) : null;
}

async function pairAndSetup(
  input: CodexPaseoLinkInput,
  hosts: readonly PluginHostSummary[],
  pairing: CodexPairing,
) {
  // An app connection is not a daemon registration. Only the explicit pairing
  // action may persist a management connection, and only on the selected target.
  const { sourceId, targetId } = input;
  const directory = () => getPaseoClient(targetId).hosts;
  const read = () => requiredDirectory(targetId);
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
  try {
    let row: HostSummary | undefined = existing;
    let status: ConnectionStatus;
    try {
      if (connection) {
        // Never guess which registration to remove if the acknowledgement is lost.
        row = await bounded(directory().add({ connection }), 8_000);
        created = row.registrationId;
      }
      if (!row) throw new Error(CODEX_BRIDGE_ERROR);
      status = await waitForSource(row, sourceId, read);
    } catch {
      if (!created && !existing) throw new Error(cleanupError);
      status = "unavailable";
    }
    if (status === "rejected" && created) {
      throw new Error(pairing.password ? authenticationFailed : passwordRequired);
    }
    if (!row || status !== "ready") {
      throw new Error(
        existing
          ? "The target already has a connection to the source. Check its status and management permissions on the target."
          : "Could not pair the hosts. Check the source password, relay, and management permissions.",
      );
    }
    return await setupWithRetry(input, target, row.registrationId);
  } catch (error) {
    if (created) {
      try {
        await bounded(directory().remove(created), 5_000);
      } catch {
        throw new Error(cleanupError);
      }
    }
    throw error;
  }
}

type ConnectionStatus = "unavailable" | "rejected" | "ready";

async function waitForSource(
  initial: HostSummary,
  sourceId: string,
  read: () => Promise<HostDirectory>,
): Promise<ConnectionStatus> {
  let row: HostSummary | undefined = initial;
  const registrationId = row.registrationId;
  const deadline = Date.now() + connectionWaitMs;
  while (row?.enabled && reconnecting(row) && Date.now() < deadline) {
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

// Try only routes established by the directory lookup. No fallback may create
// another registration or silently switch to SSH.
async function setupExistingRoute(input: CodexPaseoLinkInput, routes: Coordinator[]) {
  for (const route of routes) {
    try {
      return await setupWithRetry(input, route);
    } catch (error) {
      if (
        !(error instanceof BridgeSetupError) ||
        error.stage === "version" ||
        route === routes.at(-1)
      ) {
        throw error;
      }
    }
  }
  throw new Error(CODEX_BRIDGE_ERROR);
}

async function routeRecovered(
  input: CodexPaseoLinkInput,
  coordinatorId: string,
  registrationId?: string,
) {
  const read = () => requiredDirectory(coordinatorId);
  const deadline = Date.now() + connectionWaitMs;
  const directory = await read();
  if (registrationId) {
    const row = directory.hosts.find((peer) => peer.registrationId === registrationId);
    return !!row && (await waitForSource(row, input.sourceId, read)) === "ready";
  }
  let status = routeStatus(directory, input.sourceId, input.targetId);
  while (status === "connecting" && Date.now() < deadline) {
    await delay(400);
    status = routeStatus(await read(), input.sourceId, input.targetId);
  }
  return status === "online";
}

async function setupWithRetry(
  input: CodexPaseoLinkInput,
  coordinator: Coordinator,
  registrationId?: string,
) {
  // Carry unconfirmed cleanup across reconnects so the next client removes
  // this attempt's temporary provider before launching a second one.
  const cleanupIds = new Set<string>();
  try {
    return await setup(input, coordinator, cleanupIds);
  } catch (error) {
    if (!(error instanceof BridgeSetupError) || !error.retryable) throw error;
    // Setup is idempotent for one binding. Wait for the original registration
    // to recover, never replay hosts.add or use a replacement registration.
    await delay(800);
    const recovered = await routeRecovered(input, coordinator.coordinatorId, registrationId).catch(
      () => false,
    );
    if (!recovered) throw error;
    return setup(input, coordinator, cleanupIds);
  }
}

async function setup(
  { sourceId, targetId, providerId }: CodexPaseoLinkInput,
  coordinator: Coordinator,
  cleanupIds: Set<string>,
) {
  const { coordinatorId } = coordinator;
  const getClient = () => getPaseoClient(coordinatorId);
  try {
    const client = getClient();
    const { config } = await bounded(client.config.get(), 5_000);
    if (
      !hasEnabledLocalPlugin(config) &&
      (coordinatorId !== targetId || config.plugins?.["provider-accounts"])
    ) {
      throw new BridgeSetupError("coordinator", false);
    }
    const isWindows = await bounded(detectRemoteIsWindows(client, config), 5_000);
    const nonce = randomNonce();
    const result = await bounded(
      runRemoteOneShotProviderJson<{ ok: boolean; stage?: SetupStage }>(client, {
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
    if (result?.ok !== true) {
      const stage =
        typeof result?.stage === "string" && Object.hasOwn(setupErrors, result.stage)
          ? result.stage
          : "coordinator";
      throw new BridgeSetupError(stage);
    }
    return coordinator;
  } catch (error) {
    // The underlying SDK or probe may include raw process output.
    if (error instanceof BridgeSetupError) throw error;
    if (isTransientHostError(error)) throw new BridgeSetupError("route");
    throw new BridgeSetupError("probe", false);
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
