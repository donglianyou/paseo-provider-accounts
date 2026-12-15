import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CODEX_BRIDGE_ERROR, prepareCodexPaseoLink } from "./codex-paseo-link";

const { getClient } = vi.hoisted(() => ({ getClient: vi.fn() }));
vi.mock("@getpaseo/plugin/client", () => ({ getPaseoClient: getClient }));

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
  const get = vi.fn(async () => ({
    config: { plugins: { "provider-accounts": { path: "/fixture" } } },
  }));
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
    hosts: { list },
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
  await expect(prepareCodexPaseoLink(input, hosts)).rejects.toThrow(CODEX_BRIDGE_ERROR);
  expect(clients.mac.config.patch).not.toHaveBeenCalled();
});

test("removes the exact temporary provider when the installation reply is lost", async () => {
  const mac = (clients.mac = fixture("mac", [peer("source"), peer("target")]));
  mac.config.patch.mockRejectedValueOnce(new Error("lost patch acknowledgement"));
  await expect(prepareCodexPaseoLink(input, hosts)).rejects.toEqual(new Error(CODEX_BRIDGE_ERROR));
  const tempId = Object.keys(mac.config.patch.mock.calls[0][0].providers!)[0];
  expect(mac.config.patch).toHaveBeenCalledTimes(2);
  expect(mac.config.patch).toHaveBeenLastCalledWith({ removeProviders: [tempId] });
  expect(mac.providers.snapshot).not.toHaveBeenCalled();
});

test("cleans up a stalled installation at the setup deadline", async () => {
  vi.useFakeTimers();
  const mac = (clients.mac = fixture("mac", [peer("source"), peer("target")]));
  mac.config.patch.mockImplementationOnce(() => new Promise(() => {}));
  const checked = expect(prepareCodexPaseoLink(input, hosts)).rejects.toEqual(
    new Error(CODEX_BRIDGE_ERROR),
  );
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
  await expect(prepareCodexPaseoLink(input, hosts)).rejects.toEqual(new Error(CODEX_BRIDGE_ERROR));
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
        const [provider, probe] = Object.entries(mac.config.patch.mock.calls[0][0].providers!)[0];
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
        await expect(pending).rejects.toEqual(new Error(CODEX_BRIDGE_ERROR));
      }
      const [provider, probe] = Object.entries(mac.config.patch.mock.calls[0][0].providers!)[0];
      expect(probe.command[3]).not.toMatch(/["\r\n]/);
      expect(Object.keys(probe.env).sort()).toEqual(["PASEO_LINK_IDS", "PASEO_LINK_NONCE"]);
      const body = stderr.split(":")[2];
      expect(JSON.parse(Buffer.from(body, "base64").toString())).toEqual(
        mode === "success" ? { ok: true } : { ok: false, error: CODEX_BRIDGE_ERROR },
      );
      expect(stderr).not.toContain("private data");
      expect(mac.config.patch).toHaveBeenLastCalledWith({ removeProviders: [provider] });
      expect(mac.providers.refresh).not.toHaveBeenCalled();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
