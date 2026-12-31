import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  CODEX_BRIDGE_ERROR,
  checkCodexPairing,
  checkCodexBridgePlugins,
  prepareCodexPaseoLink,
  suggestCodexSourceOrigin,
} from "./codex-paseo-link";

const { getClient } = vi.hoisted(() => ({ getClient: vi.fn() }));
vi.mock("@getpaseo/plugin/client", () => ({ getPaseoClient: getClient }));

const probeError =
  "Could not run the bridge check. Verify Node.js and provider management access on the coordinator.";
const input = { sourceId: "source", targetId: "target", providerId: "codex-1" };
const online = (serverId: string, label = serverId) => ({
  serverId,
  label,
  status: "online" as const,
});
const hosts = [online("mac", "MacBook"), online("source", "Source"), online("target", "Target")];
const peer = (serverId: string, overrides = {}) => ({
  serverId,
  enabled: true,
  status: "online",
  targetDescription: "tcp://127.0.0.1",
  ...overrides,
});
interface Probe {
  command: string[];
  env: Record<string, string>;
}
interface Patch {
  providers?: Record<string, Probe>;
  removeProviders?: string[];
}

function fixture(serverId: string, peers = [] as ReturnType<typeof peer>[]) {
  const list = vi.fn(async () => ({ self: { serverId, label: serverId }, hosts: peers }));
  const get = vi.fn(
    async (): Promise<{
      config: {
        pluginsEnabled?: boolean;
        plugins: Record<string, { path: string; enabled?: boolean }>;
      };
    }> => ({
      config: { plugins: { "provider-accounts": { path: "/fixture" } } },
    }),
  );
  const patch = vi.fn(async (_patch: Patch) => {});
  const snapshot = vi.fn(async () => {
    const [provider, probe] = Object.entries(patch.mock.calls[0][0].providers!)[0];
    const nonce = probe.env.PASEO_LINK_NONCE;
    const body = Buffer.from('{"ok":true}').toString("base64");
    return {
      entries: [{ provider, error: `PASEO_LINK_B:${nonce}:${body}:PASEO_LINK_E:${nonce}` }],
    };
  });
  return {
    hosts: { list, add: vi.fn(), remove: vi.fn(), pairingInfo: vi.fn() },
    config: { get, patch },
    providers: { snapshot, refresh: vi.fn() },
    workspaces: { list: vi.fn(async () => ({ entries: [] })) },
  };
}

let clients: Record<string, ReturnType<typeof fixture>>;
beforeEach(() => {
  clients = { source: fixture("source"), target: fixture("target"), mac: fixture("mac") };
  getClient.mockReset().mockImplementation((id: string) => clients[id]);
});

afterEach(() => {
  vi.useRealTimers();
});

const offer = {
  v: 2,
  serverId: "source",
  daemonPublicKeyB64: "fixture-key",
  relay: { endpoint: "relay.example:443", useTls: true },
  minimumSecurityMode: "protected",
};
const pairing = {
  link: "https://app.example/#offer=" + Buffer.from(JSON.stringify(offer)).toString("base64url"),
  password: "private&value",
};

test("does not request a pairing offer without confirmation", async () => {
  await expect(prepareCodexPaseoLink(input, hosts)).resolves.toBeNull();
  expect(clients.source.hosts.pairingInfo).not.toHaveBeenCalled();
  expect(clients.source.config.patch).not.toHaveBeenCalled();
  expect(clients.target.hosts.add).not.toHaveBeenCalled();
});

test("checks a mixed selection once per host and reuses direct and shared paths", async () => {
  clients.mac = fixture("mac", [peer("source"), peer("target")]);
  const ids = ["mac", "source", "target"];
  await expect(checkCodexPairing("source", ["mac", "target"], ids)).resolves.toBe(false);
  for (const client of Object.values(clients)) {
    expect(client.hosts.list).toHaveBeenCalledOnce();
    expect(client.hosts.add).not.toHaveBeenCalled();
    expect(client.hosts.pairingInfo).not.toHaveBeenCalled();
    expect(client.config.patch).not.toHaveBeenCalled();
  }
  clients.mac = fixture("mac", [peer("source")]);
  await expect(checkCodexPairing("source", ["mac", "target"], ids)).resolves.toBe(true);
  clients.target = fixture("target", [peer("source", { status: "offline" }), peer("source")]);
  await expect(checkCodexPairing("source", ["mac", "target"], ids)).resolves.toBe(false);
});

test("a disconnected third host cannot block confirmed direct pairing", async () => {
  clients.mac.hosts.list.mockRejectedValue(new Error("disconnected"));
  await expect(checkCodexPairing("source", ["target"], ["mac"])).resolves.toBe(true);
  await expect(prepareCodexPaseoLink(input, hosts)).rejects.toThrow(CODEX_BRIDGE_ERROR);
  sourceReply({ link: pairing.link.slice(pairing.link.indexOf("#")) });
  clients.target.hosts.add.mockResolvedValue(peer("source", { registrationId: "new" }));
  await expect(prepareCodexPaseoLink(input, hosts, { link: "", password: "" }))
    .resolves.toMatchObject({ coordinatorId: "target" });
  expect(clients.target.hosts.add).toHaveBeenCalledOnce();
  expect(clients.mac.hosts.add).not.toHaveBeenCalled();
});

test.each(["target", "source"])("never pairs if %s cannot be verified", async (id) => {
  clients[id] = fixture("wrong");
  await expect(prepareCodexPaseoLink(input, hosts, pairing)).rejects.toThrow(CODEX_BRIDGE_ERROR);
  expect(clients.target.hosts.add).not.toHaveBeenCalled();
});

function configuredSource(baseUrl: string, hostnames: string[] | boolean, enabled = false) {
  const config = {
    plugins: { "provider-accounts": { path: "/fixture" } },
    app: { baseUrl }, hostnames, relay: { enabled },
  };
  clients.source.config.get.mockResolvedValue({ config });
}

test("offers a reviewable self-hosted origin on the published SDK and pairs after confirmation", async () => {
  Reflect.deleteProperty(clients.source.hosts, "pairingInfo");
  configuredSource("https://Source.example:8443/", ["source.example"]);
  const link = await suggestCodexSourceOrigin("source");
  expect(link).toBe("https://source.example:8443");
  expect(clients.target.hosts.add).not.toHaveBeenCalled();
  clients.target.hosts.add.mockResolvedValue(peer("source", { registrationId: "new" }));
  await prepareCodexPaseoLink(input, hosts, { link, password: pairing.password });
  expect(clients.target.hosts.add).toHaveBeenCalledWith({
    connection: "tcp://source.example:8443?ssl=true&password=private%26value",
  });
});

test("keeps an enabled relay preferred where the source session supports offers", async () => {
  configuredSource("https://source.example", ["source.example"], true);
  expect(await suggestCodexSourceOrigin("source")).toBe("");
  configuredSource("https://source.example", ["source.example"]);
  expect(await suggestCodexSourceOrigin("source")).toBe("https://source.example");
  expect(clients.source.hosts.pairingInfo).not.toHaveBeenCalled();
});

test.each([
  ["https://app.paseo.sh", ["app.paseo.sh"]],
  ["https://source.example", true],
  ["https://source.example", ["*.example"]],
  ["https://source.example", ["other.example"]],
  ["http://source.example", ["source.example"]],
  ["https://user:secret@source.example", ["source.example"]],
  ["https://source.example/path", ["source.example"]],
  ["https://source.example?token=secret", ["source.example"]],
  ["https://source.example/#offer=secret", ["source.example"]],
  ["https://127.0.0.1", ["127.0.0.1"]],
] as const)("does not suggest unsafe app URLs (%#)", async (baseUrl, names) => {
  configuredSource(baseUrl, names === true ? true : [...names]);
  expect(await suggestCodexSourceOrigin("source")).toBe("");
  expect(clients.target.hosts.add).not.toHaveBeenCalled();
});

test.each([
  ["", "Enter the source host's Paseo password to pair."],
  ["invalid-test", "The source rejected authentication. Check its Paseo password and HTTPS address."],
])("reports authentication failure after removing only the failed registration (%#)", async (password, message) => {
  const target = clients.target.hosts;
  target.add.mockResolvedValue(peer("source", {
    registrationId: "new", status: "error", error: { code: "authentication_failed" },
  }));
  await expect(prepareCodexPaseoLink(input, hosts, { link: "https://source.example", password }))
    .rejects.toThrow(message);
  expect(target.remove).toHaveBeenCalledExactlyOnceWith("new");
});

function sourceReply(reply: object) {
  clients.source.hosts.pairingInfo.mockResolvedValue({ serverId: "source", ...reply });
}

test("automatically obtains the selected source offer after confirmation and keeps the password off probes", async () => {
  sourceReply({ link: pairing.link, passwordRequired: true });
  const target = clients.target.hosts;
  target.add.mockResolvedValue(peer("source", { registrationId: "new" }));
  await expect(
    prepareCodexPaseoLink(input, hosts, { link: "", password: pairing.password }),
  ).resolves.toEqual({
    coordinatorId: "target",
    label: "Target",
  });
  const uri = new URL(target.add.mock.calls[0][0].connection);
  expect(uri.searchParams.get("password")).toBe(pairing.password);
  expect(uri.searchParams.get("security")).toBe("protected");
  expect(clients.source.config.patch).not.toHaveBeenCalled();
  expect(clients.source.hosts.pairingInfo).toHaveBeenCalledOnce();
  for (const client of Object.values(clients))
    expect(JSON.stringify(client.config.patch.mock.calls)).not.toContain("private");
});

test.each([
  [{ link: null }, /relay/i],
  [{ link: pairing.link, passwordRequired: true }, /password/i],
  [{ serverId: "other", link: "https://wrong.example" }, /Codex bridge/i],
  [
    {
      link:
        "#offer=" +
        Buffer.from(JSON.stringify({ ...offer, serverId: "wrong" })).toString("base64url"),
    },
    /pairing link/i,
  ],
])(
  "stops before registration when automatic pairing is unavailable (%#)",
  async (reply, message) => {
    sourceReply(reply);
    await expect(prepareCodexPaseoLink(input, hosts, { link: "", password: "" })).rejects.toThrow(
      message,
    );
    expect(clients.target.hosts.add).not.toHaveBeenCalled();
  },
);

test("uses the connected HTTPS origin supplied by an upgraded app with relay disabled", async () => {
  sourceReply({ link: "https://source.example:7443" });
  clients.target.hosts.add.mockResolvedValue(peer("source", { registrationId: "new" }));
  await prepareCodexPaseoLink(input, hosts, { link: "", password: "" });
  expect(clients.target.hosts.add).toHaveBeenCalledWith({
    connection: "tcp://source.example:7443?ssl=true",
  });
});

test("does not pass untrusted directory failures or passwords into diagnostics", async () => {
  clients.source.hosts.pairingInfo.mockRejectedValue(new Error(pairing.password));
  await expect(
    prepareCodexPaseoLink(input, hosts, { link: "", password: pairing.password }),
  ).rejects.toEqual(
    new Error(
      "Cannot get a pairing link. Enable the source relay or enter the source HTTPS address or pairing link.",
    ),
  );
  expect(clients.target.hosts.add).not.toHaveBeenCalled();
});

test("a target without this plugin checks its own daemon route and stages once before the probe", async () => {
  const target = (clients.target = fixture("target", [peer("source")]));
  target.config.get.mockResolvedValue({ config: { pluginsEnabled: false, plugins: {} } });
  clients.source = fixture("source", [peer("target")]);
  clients.mac = fixture("mac", [peer("source"), peer("target")]);
  const stage = vi.fn(async () => {
    expect(target.config.patch).not.toHaveBeenCalled();
  });
  const [needsPairing, issues] = await Promise.all([
    checkCodexPairing("source", ["target"], ["mac"]),
    checkCodexBridgePlugins("source", ["target"]),
  ]);
  expect(needsPairing).toBe(false);
  expect(issues).toEqual([]);
  expect(target.config.get).toHaveBeenCalledOnce();
  await expect(prepareCodexPaseoLink(input, hosts, undefined, stage)).resolves.toEqual({
    coordinatorId: "target",
    label: "Target",
  });
  expect(stage).toHaveBeenCalledOnce();
  expect(clients.mac.hosts.list).not.toHaveBeenCalled();
  expect(clients.source.hosts.list).not.toHaveBeenCalled();
  expect(target.providers.snapshot).toHaveBeenCalledOnce();
  expect(clients.mac.config.patch).not.toHaveBeenCalled();
  expect(target.hosts.add).not.toHaveBeenCalled();
  const [probe] = Object.values(target.config.patch.mock.calls[0][0].providers!);
  expect(probe.command.join(" ")).toContain("codex-paseo-target.mjs");
  expect(JSON.parse(Buffer.from(probe.env.PASEO_LINK_IDS, "base64").toString())).toEqual({
    ...input,
    coordinatorId: "target",
  });
});

test("a reverse-only registration cannot serve a standalone target or trigger silent pairing", async () => {
  clients.source = fixture("source", [peer("target")]);
  clients.target.config.get.mockResolvedValue({ config: { plugins: {} } });
  const stage = vi.fn(async () => {});
  expect(await checkCodexPairing("source", ["target"], [])).toBe(true);
  await expect(prepareCodexPaseoLink(input, hosts, undefined, stage)).resolves.toBeNull();
  expect(stage).not.toHaveBeenCalled();
  expect(clients.source.config.patch).not.toHaveBeenCalled();
  expect(clients.target.hosts.add).not.toHaveBeenCalled();

  clients.target.hosts.add.mockResolvedValue(peer("source", { registrationId: "confirmed" }));
  await expect(prepareCodexPaseoLink(input, hosts, pairing, stage)).resolves.toMatchObject({
    coordinatorId: "target",
  });
  expect(stage).toHaveBeenCalledOnce();
  expect(clients.target.hosts.add).toHaveBeenCalledOnce();
});

test("a failed runtime transfer never requests or saves a new pairing", async () => {
  clients.target.config.get.mockResolvedValue({ config: { plugins: {} } });
  await expect(
    prepareCodexPaseoLink(input, hosts, pairing, async () => {
      throw new Error("runtime unavailable");
    }),
  ).rejects.toThrow("runtime unavailable");
  expect(clients.source.hosts.pairingInfo).not.toHaveBeenCalled();
  expect(clients.target.hosts.add).not.toHaveBeenCalled();
});

test("a fresh host needs a staged runtime before it can receive pairing details", async () => {
  const target = clients.target;
  target.config.get.mockResolvedValue({ config: { pluginsEnabled: false, plugins: {} } });
  await expect(
    checkCodexBridgePlugins(input.sourceId, [input.targetId, input.targetId]),
  ).resolves.toEqual([]);
  expect(target.config.get).toHaveBeenCalledOnce();
  for (const link of ["", "https://source.example", pairing.link]) {
    await expect(
      prepareCodexPaseoLink(input, hosts, { link, password: pairing.password }),
    ).rejects.toThrow(/target could not open/);
  }
  expect(clients.source.hosts.pairingInfo).not.toHaveBeenCalled();
  expect(target.hosts.add).not.toHaveBeenCalled();
  expect(target.hosts.remove).not.toHaveBeenCalled();
  expect(target.config.patch).not.toHaveBeenCalled();
  expect(target.providers.snapshot).not.toHaveBeenCalled();

  target.config.get.mockResolvedValue({
    config: { plugins: { "provider-accounts": { path: "/installed" } } },
  });
  target.hosts.add.mockResolvedValue(peer("source", { registrationId: "confirmed" }));
  await expect(prepareCodexPaseoLink(input, hosts, pairing)).resolves.toEqual({
    coordinatorId: "target",
    label: "Target",
  });
  expect(target.hosts.add).toHaveBeenCalledOnce();
});

test.each(["target", "source"])(
  "a disabled %s prevents a shared bridge without changing settings",
  async (id) => {
    clients.mac = fixture("mac", [peer("source"), peer("target")]);
    for (const globalOff of [true, false]) {
      clients[id].config.get.mockResolvedValue({
        config: {
          pluginsEnabled: !globalOff,
          plugins: { "provider-accounts": { path: "/installed", enabled: globalOff } },
        },
      });
      await expect(prepareCodexPaseoLink(input, hosts, pairing)).rejects.toThrow(
        new RegExp("On the " + id + " host, enable plugins"),
      );
    }
    for (const host of Object.values(clients)) {
      expect(host.config.patch).not.toHaveBeenCalled();
      expect(host.hosts.add).not.toHaveBeenCalled();
      expect(host.hosts.remove).not.toHaveBeenCalled();
    }
  },
);

test("preflight errors stay private and do not trigger a new pairing", async () => {
  clients.target.config.get.mockRejectedValue(new Error(pairing.password));
  await expect(prepareCodexPaseoLink(input, hosts, pairing)).rejects.toEqual(
    new Error(
      "Could not verify Provider Accounts on the target host. Check the connection and permissions.",
    ),
  );
  expect(clients.target.hosts.add).not.toHaveBeenCalled();
});

test("does not require a target plugin for the independent legacy SSH path", async () => {
  clients.target.config.get.mockResolvedValue({ config: { pluginsEnabled: false, plugins: {} } });
  await expect(prepareCodexPaseoLink(input, hosts)).resolves.toBeNull();
  expect(clients.target.config.get).not.toHaveBeenCalled();
});

test("a missing target plugin leaves a ready sibling deployable", async () => {
  clients.target.config.get.mockResolvedValue({ config: { plugins: {} } });
  clients.mac.hosts.add.mockResolvedValue(peer("source", { registrationId: "confirmed" }));
  const results = await Promise.allSettled(
    ["target", "mac"].map((targetId) =>
      prepareCodexPaseoLink({ ...input, targetId }, hosts, pairing),
    ),
  );
  expect(results.map((item) => item.status)).toEqual(["rejected", "fulfilled"]);
  expect(clients.target.hosts.add).not.toHaveBeenCalled();
  expect(clients.mac.hosts.add).toHaveBeenCalledOnce();
});

test("does not register another connection when the target is already connected", async () => {
  clients.target = fixture("target", [peer("source")]);
  await expect(
    prepareCodexPaseoLink(input, hosts, { link: "", password: "" }),
  ).resolves.toMatchObject({
    coordinatorId: "target",
  });
  expect(clients.source.hosts.pairingInfo).not.toHaveBeenCalled();
  expect(clients.target.hosts.add).not.toHaveBeenCalled();
});

test.each([
  ["/home/paseo/plugins/accounts", "node"],
  ["D:\\Paseo\\plugins\\accounts", "node.exe"],
])(
  "runs bridge setup with the local Node command on %s despite copied provider paths",
  async (path, node) => {
    const target = (clients.target = fixture("target", [peer("source")]));
    const config = {
      plugins: { "provider-accounts": { path } },
      providers: { stale: { enabled: false, env: { CODEX_HOME: "D:\\users\\old\\.codex" } } },
    };
    target.config.get.mockResolvedValue({ config });
    await prepareCodexPaseoLink(input, hosts);
    const [probe] = Object.values(target.config.patch.mock.calls[0][0].providers!);
    expect(probe.command[0]).toBe(node);
    expect(target.workspaces.list).not.toHaveBeenCalled();
  },
);

test("waits for a retrying new registration to come online", async () => {
  const target = clients.target.hosts;
  target.add.mockImplementation(async () => {
    target.list.mockResolvedValue({
      self: online("target"),
      hosts: [peer("source", { registrationId: "new" })],
    });
    return peer("source", {
      registrationId: "new",
      status: "offline",
      nextRetryAt: new Date().toISOString(),
    });
  });
  await expect(prepareCodexPaseoLink(input, hosts, pairing)).resolves.toMatchObject({
    coordinatorId: "target",
  });
  expect(target.remove).not.toHaveBeenCalled();
});

test("uses a user-supplied HTTPS origin over TLS when relay is disabled", async () => {
  const target = clients.target.hosts;
  target.add.mockResolvedValue(peer("source", { registrationId: "new" }));
  Reflect.deleteProperty(clients.source.hosts, "pairingInfo");
  await prepareCodexPaseoLink(input, hosts, {
    link: "https://source.example/",
    password: pairing.password,
  });
  expect(clients.source.config.patch).not.toHaveBeenCalled();
  expect(target.add).toHaveBeenCalledWith({
    connection: "tcp://source.example:443?ssl=true&password=private%26value",
  });
});

test("pairs independent hosts and waits for the target to confirm the source before setup", async () => {
  const { hosts: directory, config } = clients.target;
  directory.add.mockImplementation(async () => {
    directory.list.mockResolvedValue({
      self: online("target"),
      hosts: [peer("source", { registrationId: "new", permissions: ["daemon.manage"] })],
    });
    return peer("source", { serverId: null, status: "connecting", registrationId: "new" });
  });
  await expect(prepareCodexPaseoLink(input, hosts, pairing)).resolves.toEqual({
    coordinatorId: "target",
    label: "Target",
  });
  expect(directory.add).toHaveBeenCalledOnce();
  const uri = new URL(directory.add.mock.calls[0][0].connection);
  expect(uri.host).toBe("relay.example:443");
  expect(uri.pathname).toBe("/source");
  expect(uri.searchParams.get("password")).toBe(pairing.password);
  expect(uri.searchParams.get("security")).toBe("protected");
  expect(uri.searchParams.get("ssl")).toBe("true");
  expect(directory.remove).not.toHaveBeenCalled();
  expect(JSON.stringify(config.patch.mock.calls)).not.toContain("private");
  expect(clients.source.hosts.add).not.toHaveBeenCalled();
});

function probeReply(client: ReturnType<typeof fixture>, reply: object) {
  const patch = client.config.patch.mock.calls.findLast(([entry]) => entry.providers)?.[0];
  const [provider, probe] = Object.entries(patch!.providers!)[0];
  const nonce = probe.env.PASEO_LINK_NONCE;
  const body = Buffer.from(JSON.stringify(reply)).toString("base64");
  return { entries: [{ provider, error: `PASEO_LINK_B:${nonce}:${body}:PASEO_LINK_E:${nonce}` }] };
}

test("recovers just the interrupted target of a simultaneous deployment without pairing twice", async () => {
  vi.useFakeTimers();
  for (const id of ["target", "mac"]) {
    const client = clients[id];
    const saved = peer("source", { registrationId: "saved-" + id });
    client.hosts.add.mockImplementation(async () => {
      client.hosts.list.mockResolvedValue({ self: online(id), hosts: [saved] });
      return saved;
    });
    client.providers.snapshot.mockImplementation(async () => probeReply(client, { ok: true }));
    if (id === "target")
      client.providers.snapshot.mockImplementationOnce(async () => {
        client.hosts.list.mockResolvedValueOnce({
          self: online(id),
          hosts: [
            peer("source", {
              registrationId: "saved-target",
              status: "offline",
              nextRetryAt: "soon",
            }),
          ],
        });
        return probeReply(client, { ok: false, stage: "route" });
      });
  }
  const done = Promise.all(
    ["target", "mac"].map((targetId) =>
      prepareCodexPaseoLink({ ...input, targetId }, hosts, pairing),
    ),
  );
  const checked = expect(done).resolves.toMatchObject([
    { coordinatorId: "target" },
    { coordinatorId: "mac" },
  ]);
  await vi.advanceTimersByTimeAsync(20_000);
  await checked;
  for (const id of ["target", "mac"]) {
    expect(clients[id].hosts.add).toHaveBeenCalledOnce();
    expect(clients[id].hosts.remove).not.toHaveBeenCalled();
    expect(clients[id].providers.snapshot).toHaveBeenCalledTimes(id === "target" ? 2 : 1);
  }
});

test("does not retry through a replaced registration after a disconnect", async () => {
  vi.useFakeTimers();
  const target = clients.target;
  target.hosts.add.mockImplementation(async () => {
    target.hosts.list.mockResolvedValue({
      self: online("target"),
      hosts: [peer("source", { registrationId: "replacement" })],
    });
    return peer("source", { registrationId: "original" });
  });
  target.providers.snapshot.mockImplementation(async () =>
    probeReply(target, { ok: false, stage: "route" }),
  );
  const checked = expect(prepareCodexPaseoLink(input, hosts, pairing)).rejects.toThrow(
    /interrupted/,
  );
  await vi.advanceTimersByTimeAsync(20_000);
  await checked;
  expect(target.hosts.add).toHaveBeenCalledOnce();
  expect(target.providers.snapshot).toHaveBeenCalledOnce();
  expect(target.hosts.remove).toHaveBeenCalledExactlyOnceWith("original");
});

test("allows a saved connection to recover during setup without registering a replacement", async () => {
  vi.useFakeTimers();
  const mac = (clients.mac = fixture("mac", [peer("source"), peer("target")]));
  mac.providers.snapshot
    .mockImplementationOnce(async () => {
      mac.hosts.list.mockResolvedValueOnce({
        self: online("mac"),
        hosts: [peer("target"), peer("source", { status: "offline", nextRetryAt: "soon" })],
      });
      return probeReply(mac, { ok: false, stage: "source" });
    })
    .mockImplementation(async () => probeReply(mac, { ok: true }));
  const checked = expect(prepareCodexPaseoLink(input, hosts, pairing)).resolves.toEqual({
    coordinatorId: "mac",
    label: "MacBook",
  });
  await vi.advanceTimersByTimeAsync(2_000);
  await checked;
  expect(mac.providers.snapshot).toHaveBeenCalledTimes(2);
  expect(clients.target.hosts.add).not.toHaveBeenCalled();
});

test("stops before a retry if management permission has been revoked", async () => {
  vi.useFakeTimers();
  const target = (clients.target = fixture("target", [peer("source")]));
  target.providers.snapshot.mockImplementationOnce(async () => {
    target.hosts.list.mockResolvedValue({
      self: online("target"),
      hosts: [peer("source", { permissions: ["daemon.read"] })],
    });
    return probeReply(target, { ok: false, stage: "route" });
  });
  const checked = expect(prepareCodexPaseoLink(input, hosts, pairing)).rejects.toThrow(
    /interrupted/,
  );
  await vi.advanceTimersByTimeAsync(2_000);
  await checked;
  expect(target.providers.snapshot).toHaveBeenCalledOnce();
  expect(target.hosts.add).not.toHaveBeenCalled();
  expect(target.hosts.remove).not.toHaveBeenCalled();
});

test("cleans up a disconnected probe before retrying it with a fresh client", async () => {
  vi.useFakeTimers();
  const first = (clients.target = fixture("target", [peer("source")]));
  const fresh = fixture("target", [peer("source")]);
  first.providers.snapshot.mockImplementationOnce(async () => {
    clients.target = fresh;
    throw new Error("Paseo host is disconnected");
  });
  fresh.config.patch
    .mockRejectedValueOnce(new Error("transport closed"))
    .mockRejectedValueOnce(new Error("transport closed"));
  fresh.hosts.list.mockRejectedValueOnce(new Error("Paseo host is disconnected"));
  fresh.providers.snapshot.mockImplementation(async () => probeReply(fresh, { ok: true }));
  const checked = expect(prepareCodexPaseoLink(input, hosts)).resolves.toMatchObject({
    coordinatorId: "target",
  });
  await vi.advanceTimersByTimeAsync(2_000);
  await checked;
  const [probe] = Object.keys(first.config.patch.mock.calls[0][0].providers!);
  expect(fresh.config.patch).toHaveBeenNthCalledWith(3, { removeProviders: [probe] });
  expect(fresh.config.patch.mock.calls[3][0].providers).toBeDefined();
  expect(fresh.hosts.list).toHaveBeenCalledTimes(2);
  expect(fresh.providers.snapshot).toHaveBeenCalledOnce();
  expect(fresh.hosts.add).not.toHaveBeenCalled();
});

test("bounds failed attempts and preserves a pre-existing connection", async () => {
  vi.useFakeTimers();
  const target = (clients.target = fixture("target", [peer("source")]));
  target.providers.snapshot.mockImplementation(async () =>
    probeReply(target, {
      ok: false,
      stage: "target",
      error: "private details",
    }),
  );
  const checked = expect(prepareCodexPaseoLink(input, hosts, pairing)).rejects.toThrow(
    /target could not open/,
  );
  await vi.advanceTimersByTimeAsync(20_000);
  await checked;
  expect(target.providers.snapshot).toHaveBeenCalledTimes(2);
  expect(target.hosts.add).not.toHaveBeenCalled();
  expect(target.hosts.remove).not.toHaveBeenCalled();
});

test("uses another verified coordinator if a shared route lacks the plugin", async () => {
  clients.mac = fixture("mac", [peer("source"), peer("target")]);
  clients.mac.config.get.mockResolvedValue({ config: { plugins: {} } });
  clients.other = fixture("other", [peer("source"), peer("target")]);
  await expect(
    prepareCodexPaseoLink(input, [...hosts, online("other")], pairing),
  ).resolves.toMatchObject({ coordinatorId: "other" });
  expect(clients.target.hosts.add).not.toHaveBeenCalled();
});

test("keeps a rejected version probe distinct from transport errors and rolls back only its own registration", async () => {
  const target = clients.target;
  target.hosts.add.mockResolvedValue(peer("source", { registrationId: "created" }));
  target.providers.snapshot.mockImplementation(async () =>
    probeReply(target, {
      ok: false,
      stage: "version",
      error: "private stderr",
    }),
  );
  await expect(prepareCodexPaseoLink(input, hosts, pairing)).rejects.toThrow(
    "The source Codex version check failed. Check the selected account and Codex executable on the source.",
  );
  expect(target.hosts.remove).toHaveBeenCalledExactlyOnceWith("created");
  expect(target.providers.snapshot).toHaveBeenCalledOnce();
});

test("waits for a slow saved host link instead of falling back to SSH or pairing again", async () => {
  vi.useFakeTimers();
  const target = (clients.target = fixture("target", [peer("source")]));
  const readyAt = Date.now() + 4_000;
  target.hosts.list.mockImplementation(async () => ({
    self: online("target"),
    hosts: [peer("source", { status: Date.now() < readyAt ? "connecting" : "online" })],
  }));
  const checked = expect(prepareCodexPaseoLink(input, hosts)).resolves.toMatchObject({
    coordinatorId: "target",
  });
  await vi.advanceTimersByTimeAsync(10_000);
  await checked;
  expect(target.hosts.add).not.toHaveBeenCalled();
});

test("recognizes a reconnecting shared host without asking the user to pair again", async () => {
  clients.mac = fixture("mac", [peer("source"), peer("target")]);
  clients.mac.hosts.list.mockResolvedValueOnce({
    self: online("mac"),
    hosts: [peer("source"), peer("target", { status: "connecting" })],
  });
  await expect(prepareCodexPaseoLink(input, hosts)).resolves.toEqual({
    coordinatorId: "mac",
    label: "MacBook",
  });
  expect(clients.target.hosts.add).not.toHaveBeenCalled();
});

test.each([
  "ssh://untrusted",
  "http://source.example",
  "https://user:secret@source.example",
  "https://source.example/path",
  "https://source.example/?password=x",
  "relay://relay.example:443/other?key=fixture&password=private",
  "#offer=invalid",
])("rejects an invalid or wrong-source pairing link before registration (%#)", async (link) => {
  await expect(prepareCodexPaseoLink(input, hosts, { link, password: "" })).rejects.toEqual(
    new Error("Use a pairing link from the selected Codex source host."),
  );
  expect(clients.target.hosts.add).not.toHaveBeenCalled();
});

test("preserves a disabled registration and never adds a duplicate", async () => {
  clients.target = fixture("target", [peer("source", { enabled: false })]);
  await expect(prepareCodexPaseoLink(input, hosts, pairing)).rejects.toThrow(
    /already has a connection/,
  );
  expect(clients.target.hosts.add).not.toHaveBeenCalled();
  expect(clients.target.hosts.remove).not.toHaveBeenCalled();
});

test.each([{ permissions: ["daemon.read"] }, { status: "error" }, { serverId: "wrong" }])(
  "removes only the rejected new registration before account changes (%j)",
  async (invalid) => {
    const { hosts: directory, config } = clients.target;
    directory.add.mockResolvedValue(peer("source", { registrationId: "new", ...invalid }));
    await expect(prepareCodexPaseoLink(input, hosts, pairing)).rejects.toThrow(/Could not pair/);
    expect(directory.remove).toHaveBeenCalledExactlyOnceWith("new");
    expect(config.patch).not.toHaveBeenCalled();
  },
);

test("rolls back a new pairing after bridge failure and keeps secrets out of diagnostics", async () => {
  const { hosts: directory, config } = clients.target;
  directory.add.mockResolvedValue(peer("source", { registrationId: "new" }));
  config.get
    .mockResolvedValueOnce({ config: { plugins: { "provider-accounts": { path: "/fixture" } } } })
    .mockRejectedValue(new Error("private"));
  const uri = "relay://relay.example:443/source?key=fixture&password=private&security=protected";
  const link = "#connect=" + encodeURIComponent(uri);
  await expect(prepareCodexPaseoLink(input, hosts, { link, password: "" })).rejects.toMatchObject({
    message: probeError,
    stage: "probe",
  });
  const saved = new URL(directory.add.mock.calls[0][0].connection);
  expect(saved.searchParams.get("password")).toBe("private");
  expect(saved.searchParams.get("security")).toBe("protected");
  expect(directory.remove).toHaveBeenCalledExactlyOnceWith("new");
});

test("does not guess a registration ID if pairing acknowledgement is lost", async () => {
  const { hosts: directory } = clients.target;
  directory.add.mockRejectedValue(new Error(pairing.password));
  await expect(prepareCodexPaseoLink(input, hosts, pairing)).rejects.toEqual(
    new Error(
      "Pairing failed. Check the saved connections on the target and remove the new entry if present.",
    ),
  );
  expect(directory.remove).not.toHaveBeenCalled();
  expect(directory.add).toHaveBeenCalledOnce();
});

test("prefers direct endpoints over a shared host, querying online hosts in parallel only once", async () => {
  clients.mac = fixture("mac", [peer("target"), peer("source")]);
  clients.target = fixture("target", [peer("source", { permissions: ["daemon.manage"] })]);
  clients.source = fixture("source", [peer("target")]);
  const pending = prepareCodexPaseoLink(input, [
    ...hosts,
    online("mac"),
    { ...online("sleeping"), status: "offline" },
  ]);
  for (const client of Object.values(clients)) expect(client.hosts.list).toHaveBeenCalledOnce();
  expect(getClient).not.toHaveBeenCalledWith("sleeping");
  await expect(pending).resolves.toEqual({ coordinatorId: "target", label: "Target" });
  expect(clients.mac.config.patch).not.toHaveBeenCalled();
  expect(clients.source.config.patch).not.toHaveBeenCalled();
  clients.target = fixture("target");
  await expect(prepareCodexPaseoLink(input, hosts)).resolves.toEqual({
    coordinatorId: "source",
    label: "Source",
  });
});

test.each([
  { enabled: false },
  { status: "offline" },
  { permissions: ["workspace.manage", "daemon.read"] },
  { permissions: [] },
  { targetDescription: "SSH://source" },
])("requires two direct, online, manageable, non-SSH legs (%j)", async (invalid) => {
  clients.mac = fixture("mac", [peer("source"), peer("target", invalid)]);
  clients.target = fixture("target", [peer("source", invalid)]);
  await expect(prepareCodexPaseoLink(input, hosts)).resolves.toBeNull();
  for (const client of Object.values(clients)) expect(client.config.patch).not.toHaveBeenCalled();
});

test("times out stalled directory queries without silently choosing SSH", async () => {
  vi.useFakeTimers();
  clients.source.hosts.list.mockImplementation(() => new Promise(() => {}));
  const checked = expect(prepareCodexPaseoLink(input, hosts)).rejects.toThrow(CODEX_BRIDGE_ERROR);
  await vi.advanceTimersByTimeAsync(4_000);
  await checked;
});

test("rejects mismatched host identities and an unavailable coordinator plugin", async () => {
  clients.mac = fixture("wrong", [peer("source"), peer("target")]);
  await expect(prepareCodexPaseoLink(input, hosts)).rejects.toThrow(CODEX_BRIDGE_ERROR);
  clients.mac = fixture("mac", [peer("source"), peer("target")]);
  clients.mac.config.get.mockResolvedValue({
    config: { plugins: { "provider-accounts": { path: "" } } },
  });
  await expect(prepareCodexPaseoLink(input, hosts)).rejects.toThrow(/coordinator could not start/);
  expect(clients.mac.config.patch).not.toHaveBeenCalled();
});

test("removes the exact temporary provider when the installation reply is lost", async () => {
  const mac = (clients.mac = fixture("mac", [peer("source"), peer("target")]));
  mac.config.patch.mockRejectedValueOnce(new Error("lost patch acknowledgement"));
  await expect(prepareCodexPaseoLink(input, hosts)).rejects.toMatchObject({
    message: probeError,
    stage: "probe",
  });
  const tempId = Object.keys(mac.config.patch.mock.calls[0][0].providers!)[0];
  expect(mac.config.patch).toHaveBeenCalledTimes(2);
  expect(mac.config.patch).toHaveBeenLastCalledWith({ removeProviders: [tempId] });
  expect(mac.providers.snapshot).not.toHaveBeenCalled();
});

test("cleans up a stalled installation at the setup deadline", async () => {
  vi.useFakeTimers();
  const mac = (clients.mac = fixture("mac", [peer("source"), peer("target")]));
  mac.config.patch.mockImplementationOnce(() => new Promise(() => {}));
  const checked = expect(prepareCodexPaseoLink(input, hosts)).rejects.toMatchObject({
    message: probeError,
    stage: "probe",
  });
  await vi.advanceTimersByTimeAsync(45_000);
  await checked;
  const tempId = Object.keys(mac.config.patch.mock.calls[0][0].providers!)[0];
  expect(mac.config.patch).toHaveBeenLastCalledWith({ removeProviders: [tempId] });
});

test("retries cleanup after a disconnect and suppresses unframed probe diagnostics", async () => {
  const mac = (clients.mac = fixture("mac", [peer("source"), peer("target")]));
  mac.providers.snapshot.mockResolvedValue({ entries: [] });
  mac.config.patch
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("private data"));
  await expect(prepareCodexPaseoLink(input, hosts)).rejects.toMatchObject({
    message: probeError,
    stage: "probe",
  });
  const tempId = Object.keys(mac.config.patch.mock.calls[0][0].providers!)[0];
  expect(mac.config.patch).toHaveBeenNthCalledWith(2, { removeProviders: [tempId] });
  expect(mac.config.patch).toHaveBeenNthCalledWith(3, { removeProviders: [tempId] });
});

test.each(["success", "missing", "throw", "negative"])(
  "runs the single-line setup probe in an isolated home and cleans up (%s)",
  async (mode) => {
    const home = await mkdtemp(join(tmpdir(), "paseo-link-test-"));
    try {
      const plugin = join(home, "plugin with spaces");
      await mkdir(join(plugin, "server"), { recursive: true });
      await writeFile(
        join(home, "config.json"),
        JSON.stringify({
          plugins: { "provider-accounts": { path: plugin, enabled: true } },
        }),
      );
      if (mode !== "missing") {
        const body =
          mode === "throw"
            ? 'throw new Error("private data")'
            : `return { ok: ${mode === "success"} }`;
        await writeFile(
          join(plugin, "server", "codex-paseo-setup.mjs"),
          `
          import assert from 'node:assert/strict';
          export async function preparePaseoLink(ids) {
            assert.deepEqual(ids, ${JSON.stringify({ ...input, coordinatorId: "mac" })});
            ${body};
          }
        `,
        );
      }
      const mac = (clients.mac = fixture("mac", [peer("source"), peer("target")]));
      let stderr = "";
      mac.providers.snapshot.mockImplementation(async () => {
        const recent = mac.config.patch.mock.calls.at(-1)![0];
        const [provider, probe] = Object.entries(recent.providers!)[0];
        const result = spawnSync(process.execPath, probe.command.slice(1), {
          cwd: home,
          env: { HOME: home, PASEO_HOME: home, ...probe.env },
          encoding: "utf8",
          timeout: 5_000,
        });
        stderr = result.stderr;
        return { entries: [{ provider, error: stderr }] };
      });
      const pending = prepareCodexPaseoLink(input, hosts);
      if (mode === "success") {
        await expect(pending).resolves.toEqual({ coordinatorId: "mac", label: "MacBook" });
      } else {
        await expect(pending).rejects.toThrow(/coordinator could not start/);
      }
      const [provider, probe] = Object.entries(
        mac.config.patch.mock.calls.at(-2)![0].providers!,
      )[0];
      expect(probe.command[3]).not.toMatch(/["\r\n]/);
      expect(Object.keys(probe.env).sort()).toEqual(["PASEO_LINK_IDS", "PASEO_LINK_NONCE"]);
      const body = stderr.split(":")[2];
      expect(JSON.parse(Buffer.from(body, "base64").toString())).toEqual(
        mode === "success"
          ? { ok: true }
          : { ok: false, error: CODEX_BRIDGE_ERROR, stage: "coordinator" },
      );
      expect(stderr).not.toContain("private data");
      expect(mac.config.patch).toHaveBeenLastCalledWith({ removeProviders: [provider] });
      expect(mac.providers.refresh).not.toHaveBeenCalled();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
