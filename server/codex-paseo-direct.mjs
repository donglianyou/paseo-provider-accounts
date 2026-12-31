import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { launcherConfig } from "./runtime-config.generated.mjs";
import { localPaseoConnection } from "./local-endpoint.mjs";
import { windowsPaseoBins } from "./installation-paths.mjs";

const plugin = "provider-accounts";
const { connectTimeoutMs, maxPendingBytes } = launcherConfig.codexBridge;
const options = { reconnect: { enabled: false }, connectTimeoutMs };
const failure = () => new Error("The direct Paseo Codex connection is unavailable.");

// Never resolve packages from the agent workspace. These are Paseo installation
// roots on the target. A custom layout can supply the CLI's absolute package root.
export async function loadPaseoClient(home, env = process.env) {
  const prefix = dirname(process.execPath);
  const configured = env.PASEO_CODEX_CLIENT_ROOT?.trim();
  const roots = configured
    ? [configured]
    : [
        join(home, "stable", "cli"),
        env.PASEO_INSTALL_DIR?.trim(),
        ...(process.platform === "win32"
          ? [...windowsPaseoBins(), prefix, env.APPDATA && join(env.APPDATA, "npm")]
          : [resolvePath(prefix, "..", "lib"), join(homedir(), ".npm-global", "lib")]),
      ];
  for (const base of new Set(roots)) {
    if (!base || !isAbsolute(base)) continue;
    for (const root of [base, join(base, "node_modules", "@getpaseo", "cli")]) {
      const pkg = join(root, "node_modules", "@getpaseo", "client", "package.json");
      if (!existsSync(pkg)) continue;
      // Resolve through the package's own exports, including symlinked installs.
      const entry = createRequire(pkg).resolve("@getpaseo/client/node");
      const sdk = await import(pathToFileURL(entry).href);
      if (
        typeof sdk.createHostClient === "function" &&
        typeof sdk.createHostChannelTransport === "function"
      )
        return sdk;
    }
  }
  throw new Error(
    "Paseo client not found. Set PASEO_CODEX_CLIENT_ROOT to the target's Paseo CLI installation directory.",
  );
}

export async function checkDirectTarget(home, link, mode, probe) {
  const [id, raw] = await Promise.all([
    readFile(join(home, "server-id"), "utf8"),
    readFile(join(home, "config.json"), "utf8"),
  ]);
  if (
    id.trim() !== link.targetId ||
    link.coordinatorId !== link.targetId ||
    link.sourceId === link.targetId
  )
    throw failure();
  const config = JSON.parse(raw);
  const installed = config.plugins?.[plugin];
  if (installed) {
    if (config.pluginsEnabled === false || installed.enabled === false || !installed.path)
      throw failure();
    return false;
  }
  if (probe && mode === "version") return true;
  const bound = Object.entries(config.agents?.providers ?? {}).some(([key, row]) => {
    const env = row?.env;
    return (
      row?.enabled !== false &&
      (key === "codex" || row?.extends === "codex") &&
      env?.PASEO_CODEX_SOURCE_TRANSPORT === "paseo" &&
      env.PASEO_CODEX_SOURCE_SERVER === link.sourceId &&
      env.PASEO_CODEX_SOURCE_PROVIDER === link.providerId &&
      env.PASEO_CODEX_SOURCE_COORDINATOR === link.targetId
    );
  });
  if (!bound) throw failure();
  return true;
}

// A pluginless target already has an authenticated daemon route to the source.
// Use one short-lived subscription per launch. No listening port, saved channel
// key, background service, automatic pairing or retry of application frames.
export async function openDirectSource({ home, link, signal, receive, onLost }) {
  signal.throwIfAborted();
  const { createHostClient, createHostChannelTransport } = await loadPaseoClient(home);
  signal.throwIfAborted();
  const { address, legacyLocalCredential } = localPaseoConnection(home, link.targetId);
  const clients = [];
  const releases = [];
  const id = randomUUID();
  const key = randomBytes(32).toString("base64url");
  let closed = false;
  let ready;
  let reject;
  const attached = new Promise((resolve, fail) => {
    ready = resolve;
    reject = fail;
  });
  // Consent can be withdrawn before the subscription is first awaited.
  void attached.catch(() => {});
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    reject(failure());
    for (const release of releases.toReversed()) release();
    for (const client of clients.toReversed()) void client.close().catch(() => {});
  }
  function lost() {
    if (closed) return;
    close();
    onLost(failure());
  }
  signal.addEventListener("abort", close, { once: true });
  async function connect(serverId, config) {
    if (closed) throw failure();
    const client = createHostClient(address, { ...options, ...config });
    clients.push(client);
    await client.connect();
    if (closed || client.getLastServerInfoMessage()?.serverId !== serverId) throw failure();
    const unsubscribe = client.subscribeConnectionStatus(({ status }) => {
      if (status !== "connected") lost();
    });
    if (closed) {
      unsubscribe();
      throw failure();
    }
    releases.push(unsubscribe);
    return client;
  }
  try {
    const local = await connect(link.targetId, { clientId: randomUUID(), legacyLocalCredential });
    const { hosts } = await local.listHosts();
    if (
      closed ||
      !hosts.some(
        (peer) =>
          peer.serverId === link.sourceId &&
          peer.enabled &&
          peer.status === "online" &&
          !/^ssh:\/\//i.test(peer.targetDescription.trim()) &&
          (!peer.permissions || peer.permissions.includes("daemon.manage")),
      )
    )
      throw failure();
    const scope = randomUUID();
    const route = await local.openHostRoute(link.sourceId, scope);
    const remote = await connect(link.sourceId, {
      clientId: scope,
      transportFactory: createHostChannelTransport(local, link.sourceId, scope, route),
    });
    if (!remote.getLastServerInfoMessage()?.features?.pluginSubscriptions) throw failure();
    const sub = remote.observePluginRpc(plugin, "accounts.codex.link.watch", {
      ...link,
      key,
      role: "source",
    });
    let queued = Promise.resolve();
    let pending = 0;
    releases.push(() => {
      void sub.release().catch(() => {});
    });
    const unsubscribe = sub.subscribe({
      snapshot() {},
      error: lost,
      update(message) {
        if (closed) return;
        if (message.type !== "plugin.rpc.event") return lost();
        const event = message.payload.event;
        if (event?.type === "attached") return ready();
        if (event?.id !== id || !event.frame) return lost();
        const size = (event.frame.data?.length ?? 0) + 128;
        pending += size;
        if (pending > maxPendingBytes) return lost();
        queued = queued
          .then(async () => {
            pending -= size;
            if (!closed) await receive(event.frame);
            return undefined;
          })
          .catch(lost);
      },
    });
    if (closed) {
      unsubscribe();
      throw failure();
    }
    releases.push(unsubscribe);
    await Promise.all([sub.ready, attached]);
    if (closed) throw failure();
    let sent = Promise.resolve();
    return {
      send(frame) {
        sent = sent.then(async () => {
          if (closed) throw failure();
          const result = await remote.invokePluginRpc(plugin, "accounts.codex.link.frame", {
            key,
            id,
            frame,
          });
          if (result?.ok !== true) throw failure();
          return undefined;
        });
        return sent;
      },
      close,
    };
  } catch {
    close();
    throw failure();
  }
}
