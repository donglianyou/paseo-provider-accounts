import { randomBytes, randomUUID } from "node:crypto";
import { localPaseoConnection } from "./local-paseo.mjs";
import { createHostChannelTransport, createHostClient } from "@getpaseo/client/node";

const plugin = "provider-accounts";
const options = { reconnect: { enabled: false }, connectTimeoutMs: 5500 };
// Each peer is one hop from the elected host. Only the local connection
// receives a local credential. Routed connections use the saved host grants.
export async function connectCodexLink({
  home,
  link,
  signal,
  onLost,
  onRemoved,
  restoring,
  onStage,
}) {
  const { address, legacyLocalCredential } = localPaseoConnection(home, link.coordinatorId);
  const clients = new Set();
  const releases = [];
  const peers = {};
  const failure = new Error("Paseo Codex link unavailable.");
  let rejectLost;
  const lost = new Promise((_, reject) => {
    rejectLost = reject;
  });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    for (const release of releases) release();
    for (const client of [...clients].toReversed()) void client.close().catch(() => {});
    rejectLost(failure);
    onLost();
  };
  signal.addEventListener("abort", close, { once: true });
  const deadline = setTimeout(close, 17000);
  async function connect(id, config) {
    if (closed || signal.aborted) throw failure;
    const client = createHostClient(address, { ...options, ...config });
    clients.add(client);
    await client.connect();
    const info = client.getLastServerInfoMessage();
    if (closed || info?.serverId !== id || !info.features?.pluginSubscriptions) throw failure;
    releases.push(
      client.subscribeConnectionStatus(({ status }) => {
        if (status !== "connected") close();
      }),
    );
    return client;
  }

  async function start() {
    const origin = await connect(link.coordinatorId, {
      clientId: randomUUID(),
      legacyLocalCredential,
    });
    onStage?.("route");
    const { hosts } = await origin.listHosts();
    async function peer(id) {
      if (id === link.coordinatorId) return origin;
      if (
        !hosts.some(
          (h) =>
            h.serverId === id &&
            h.enabled &&
            h.status === "online" &&
            !/^ssh:\/\//i.test(h.targetDescription.trim()) &&
            (!h.permissions || h.permissions.includes("daemon.manage")),
        )
      )
        throw failure;
      const scope = randomUUID();
      const channel = await origin.openHostRoute(id, scope);
      return connect(id, {
        clientId: scope,
        transportFactory: createHostChannelTransport(origin, id, scope, channel),
      });
    }
    const target = await peer(link.targetId);
    const check = async () => {
      const result = await target.invokePluginRpc(plugin, "accounts.codex.link.bound", link);
      if (!closed && result?.bound === false && onRemoved()) close();
    };
    // Setup precedes the target patch. Give that patch time to land, then
    // retire abandoned or replaced bindings, including after plugin reloads.
    if (restoring) await check();
    if (closed) throw failure;
    peers.target = { client: target, key: randomBytes(32).toString("base64url") };
    peers.source = {
      client: await peer(link.sourceId),
      key: randomBytes(32).toString("base64url"),
    };
    // Verify the selected profile before the client changes any target settings.
    const probe = randomUUID();
    let completeProbe;
    const probed = new Promise((resolve) => {
      completeProbe = resolve;
    });
    let version = false;
    async function subscribe(role, opposite) {
      if (closed) throw failure;
      const { client, key } = peers[role];
      const subscription = client.observePluginRpc(plugin, "accounts.codex.link.watch", {
        ...link,
        key,
        role,
      });
      let attached;
      const active = new Promise((resolve) => {
        attached = resolve;
      });
      let queue = Promise.resolve();
      let pending = 0;
      const unsubscribe = subscription.subscribe({
        snapshot() {},
        error: close,
        update(message) {
          if (message.type !== "plugin.rpc.event") return close();
          const event = message.payload.event;
          if (event.type === "attached") return attached();
          if (role === "source" && event.id === probe) {
            if (event.frame.type === "data") version = true;
            if (event.frame.type === "close") {
              if (event.frame.error || !version) {
                onStage?.("version");
                return close();
              }
              completeProbe();
            }
            return;
          }
          // Preserve order independently in each direction. A lost channel
          // tears down its sessions; never replay a request on a new channel.
          const size = (event.frame.data?.length || 0) + 128;
          pending += size;
          if (pending > 48 * 1024 * 1024) return close();
          queue = queue
            .then(async () => {
              pending -= size;
              if (closed) return undefined;
              const dst = peers[opposite];
              return dst.client.invokePluginRpc(plugin, "accounts.codex.link.frame", {
                key: dst.key,
                id: event.id,
                frame: event.frame,
              });
            })
            .catch(close);
        },
      });
      releases.push(() => {
        unsubscribe();
        void subscription.release().catch(() => {});
      });
      await Promise.all([subscription.ready, active]);
    }
    onStage?.("source");
    await subscribe("source", "target");
    await peers.source.client.invokePluginRpc(plugin, "accounts.codex.link.frame", {
      key: peers.source.key,
      id: probe,
      frame: { type: "open", mode: "version" },
    });
    await probed;
    onStage?.("target");
    await subscribe("target", "source");
    if (closed) throw failure;
    const timer = setInterval(() => {
      void check().catch(close);
    }, 120000);
    timer.unref();
    releases.push(() => clearInterval(timer));
  }
  try {
    await Promise.race([start(), lost]);
  } catch {
    close();
    throw failure;
  } finally {
    clearTimeout(deadline);
  }
}
