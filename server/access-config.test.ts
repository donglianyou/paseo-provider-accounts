import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defaultProfile, defaultTuning, fieldRange, localGateway } from "../shared/access-config";
import { gatewaySettings } from "../shared/gateway";
import { catalogDefaults, readAccessConfig, resolveAccessConfig } from "./access-config";
import { accountTimer } from "./operations";
import operations from "../shared/operations.json";
import { Gateway } from "./gateway";
import { gatewayCatalog } from "./gateway-catalog";
import type { GatewayRoute } from "./gateway-routes";

const cleanup: Array<() => Promise<void>> = [];
beforeEach(() => {
  for (const key of ["PORT", "PROXY", "PUBLIC_URL", "CONFIG"])
    vi.stubEnv("PASEO_ACCOUNTS_" + key, undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of cleanup.splice(0).toReversed()) await close();
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "access-policy-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "access-config.json");
  const file = join(dir, "gateway.json");
  const policy = (v: unknown) => writeFile(path, JSON.stringify(v));
  const catalog = vi.fn(
    async (): Promise<GatewayRoute[]> => [
      { kind: "agent", id: "demo/text", run: async () => "OK" },
    ],
  );
  const peers = vi.fn(async (): Promise<GatewayRoute[]> => []);
  async function start() {
    const gateway = new Gateway(file, catalog, peers);
    cleanup.push(() => gateway.dispose());
    await gateway.start();
    return gateway;
  }
  return { path, file, policy, catalog, peers, start };
}

async function unusedPort() {
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const address = socket.address();
  if (!address || typeof address === "string") throw Error();
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return address.port;
}

const status = { action: "status" } as const;
const issue = { action: "issue", name: "app", agents: false } as const;
const defaults = resolveAccessConfig({}, {}).initial;

test("the example validates and new installations start disabled with the shared defaults", async () => {
  const { file } = await fixture();
  const sample = new URL("../connect/deploy/access-config.example.json", import.meta.url);
  const config = resolveAccessConfig(JSON.parse(await readFile(sample, "utf8")), {});
  expect(config.initial).toEqual(defaults);
  expect(config.profile).toEqual(defaultProfile);
  expect(await readAccessConfig(file, {})).toMatchObject({
    profile: defaultProfile,
    initial: { enabled: false, port: localGateway.port, tuning: defaultTuning },
    deployment: { proxyMode: false },
    providers: {},
  });
});

test("environment wins over an absolute host policy, including a deliberate proxy opt-out", async () => {
  const { file, path } = await fixture();
  const custom = path + ".local";
  await writeFile(
    custom,
    "\uFEFF" +
      JSON.stringify({
        version: 1,
        publicUrl: "https://host.example.org/base",
        proxyMode: true,
        port: 9901,
        keyDays: [3, 3, 14],
        workspace: "研发-助手",
        limits: { rpm: 5 },
        service: { concurrency: 7 },
        tuning: { bodyMiB: 2 },
      }),
  );
  const cfg = await readAccessConfig(file, {
    PASEO_ACCOUNTS_CONFIG: custom,
    PASEO_ACCOUNTS_PUBLIC_URL: "https://new.example.org/ai/",
    PASEO_ACCOUNTS_PROXY: "0",
    PASEO_ACCOUNTS_PORT: "9902",
  });
  expect(cfg).toMatchObject({
    deployment: { proxyMode: false, publicUrl: "https://new.example.org/ai" },
    profile: { pinnedPort: 9902, keyDays: [3, 14], defaultDays: 3, workspace: "研发-助手" },
    initial: { port: 9902, rpm: 5, concurrency: 7, tuning: { bodyMiB: 2 } },
  });
  expect(fieldRange("rpm", cfg.profile).max).toBe(5);
  await expect(
    readAccessConfig(file, { PASEO_ACCOUNTS_CONFIG: "relative.json" }),
  ).rejects.toThrow();
  await expect(readAccessConfig(file, { PASEO_ACCOUNTS_CONFIG: path })).rejects.toThrow();
});

test.each([
  { version: 2 },
  { port: 80 },
  { service: { enabled: true } },
  { service: { rpm: 100 }, limits: { rpm: 50 } },
  { proxyMode: true },
  { publicUrl: "http://example.org" },
  { workspace: "../workspace" },
  { clientSource: "https://example.org/path?key=private" },
  { keyDays: [] },
  { keyDays: [1, 7], defaultDays: 0 },
  { keyDays: [-1] },
  { limits: { keys: 0 } },
  { limits: { hosts: 5000 } },
  { tuning: { bodyMiB: 1000 } },
  { tuning: { modelCache: -1 } },
  { http: { headersMs: 5000, uploadMs: 2000 } },
  { providers: { demo: { protocol: "openai", auth: "bearer", url: "https://other.example.org" } } },
  { providers: { demo: { protocol: "unknown", auth: "bearer" } } },
  { unknownOption: true },
])("invalid host policy is rejected %j", (config) => {
  expect(() => resolveAccessConfig(config, {})).toThrow();
});

test("a malformed owner file cannot start, disclose the catalog, or overwrite existing state", async () => {
  const { start, file, path, catalog } = await fixture();
  const state = JSON.stringify({ settings: { ...defaults, enabled: true }, keys: [] });
  await writeFile(file, state);
  await writeFile(path, "{");
  const gateway = await start();
  expect(await gateway.manage(status)).toMatchObject({
    running: false,
    configIssue: "file",
    routes: [],
  });
  expect(catalog).not.toHaveBeenCalled();
  await expect(gateway.manage(issue)).rejects.toThrow();
  await expect(gateway.manage({ action: "save", settings: defaults })).rejects.toThrow();
  expect(await readFile(file, "utf8")).toBe(state);
});

test("old settings upgrade without pinning the host policy into the user's saved overrides", async () => {
  const { file, start, policy } = await fixture();
  const old = { ...defaults, port: 9021, tuning: undefined, hosts: ["test-host"] };
  await writeFile(file, JSON.stringify({ settings: old, keys: [] }));
  await policy({ port: 9022, tuning: { modelCache: 20, bodyMiB: 3 } });
  const first = await start();
  const { settings } = await first.manage(status);
  expect(settings).toMatchObject({ port: 9022, tuning: { modelCache: 20, bodyMiB: 3 } });
  await first.manage({
    action: "save",
    settings: { ...settings, port: 9023, tuning: { bodyMiB: 5 } },
  });
  const legacy = gatewaySettings.parse(old);
  await first.manage({ action: "save", settings: { ...legacy, hosts: undefined } });
  await first.dispose();
  const saved = JSON.parse(await readFile(file, "utf8"));
  expect(saved.settings.port).toBe(old.port);
  expect(saved.settings.tuning).toEqual({ bodyMiB: 5 });
  await policy({ tuning: { modelCache: 25, bodyMiB: 1 } });
  const second = await start();
  expect(await second.manage(status)).toMatchObject({
    settings: { port: old.port, tuning: { modelCache: 25, bodyMiB: 5 }, hosts: old.hosts },
  });
  await second.manage({ ...issue, days: 11 });
});

test("a tighter deployment cap stops a legacy listener until a valid save, retaining its keys", async () => {
  const { file, start, policy } = await fixture();
  const first = await start();
  const key = await first.manage(issue);
  await first.dispose();
  const saved = JSON.parse(await readFile(file, "utf8"));
  saved.settings.enabled = true;
  saved.settings.concurrency = 2;
  await writeFile(file, JSON.stringify(saved));
  await policy({ limits: { concurrency: 1, models: 1, keys: 2 }, keyDays: [2] });
  const gateway = await start();
  expect(await gateway.manage(status)).toMatchObject({
    running: false,
    configIssue: "limits",
    keys: key.keys,
  });
  await expect(
    gateway.manage({ action: "save", settings: { ...defaults, models: ["a", "b"] } }),
  ).rejects.toThrow();
  await expect(gateway.manage(issue)).rejects.toThrow();
  const state = await gateway.manage({ action: "save", settings: { ...defaults, concurrency: 1 } });
  expect(state.configIssue).toBeUndefined();
  expect(state.keys[0].id).toBe(key.keys[0].id);
  await expect(gateway.manage(issue)).rejects.toThrow();
  await expect(gateway.manage({ ...issue, days: 7 })).rejects.toThrow();
  const issued = await gateway.manage({ ...issue, days: 2 });
  expect(issued.keys[1].expiresAt).toBe(issued.keys[1].created + 2 * 86400000);
  await expect(gateway.manage({ ...issue, days: 2 })).rejects.toThrow();
});

test("editing at the key cap honors lifetime policy without extending existing grants by default", async () => {
  const { start, policy } = await fixture();
  await policy({ limits: { keys: 1 }, keyDays: [2] });
  const gateway = await start();
  const created = await gateway.manage({ ...issue, days: 2 });
  const [{ id, revision, expiresAt }] = created.keys;
  const edit = {
    action: "edit" as const,
    id,
    revision,
    name: "updated",
    agents: false,
    models: null,
    channels: ["api" as const],
  };
  for (const days of [0, 7]) {
    expect((await gateway.manage({ ...edit, days })).keyError).toBe("policy");
  }
  const saved = await gateway.manage(edit);
  expect(saved.keys[0]).toMatchObject({ id, name: "updated", expiresAt });
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3 * 86400000);
  try {
    const renew = await gateway.manage({ ...edit, revision: saved.keys[0].revision, days: 2 });
    expect(renew.keys[0].expiresAt).toBe(Date.now() + 2 * 86400000);
    expect(renew.keys[0].id).toBe(id);
  } finally {
    now.mockRestore();
  }
});

test("server honors custom body, preflight, discovery and cache controls on live requests", async () => {
  const { start, policy, catalog, peers } = await fixture();
  const port = await unusedPort();
  await policy({
    port,
    workspace: "team-b",
    http: { preflightSeconds: 42 },
    limits: { timeout: 180 },
    tuning: { peerDeadline: 2000, peerCache: 30, modelCache: 0, bodyMiB: 1 },
  });
  const gateway = await start();
  const key = await gateway.manage(issue);
  const origin = "https://app.example.org";
  const state = await gateway.manage({
    action: "save",
    settings: {
      ...key.settings,
      enabled: true,
      hosts: ["peer"],
      models: ["demo/text"],
      origins: [origin],
    },
  });
  expect(state.running).toBe(true);
  expect(peers).toHaveBeenCalledWith(
    ["peer"],
    expect.objectContaining({ workspace: "team-b", peerDeadline: 2000, agentTimeoutMs: 180000 }),
  );
  const url = "http://127.0.0.1:" + port + "/v1";
  const headers = {
    authorization: "Bearer " + key.secret,
    "content-type": "application/json",
    origin,
  };
  const preflight = await fetch(url + "/models", { method: "OPTIONS", headers: { origin } });
  expect(preflight.headers.get("Access-Control-Max-Age")).toBe("42");
  catalog.mockClear();
  for (let i = 0; i < 2; i++) expect((await fetch(url + "/models", { headers })).status).toBe(200);
  expect(catalog).toHaveBeenCalledTimes(2);
  const tooLarge = await fetch(url + "/chat/completions", {
    method: "POST",
    headers,
    body: " ".repeat(1024 * 1024 + 1),
  });
  expect(tooLarge.status).toBe(413);
  expect(peers).toHaveBeenCalledOnce();
});

test("a direct adapter requires explicit opt-in and a paired key owned by that account", async () => {
  const options = {
    ...catalogDefaults,
    providers: resolveAccessConfig(
      {
        providers: { demo: { protocol: "openai", auth: "bearer" } },
      },
      {},
    ).providers,
  };
  const host = (env: Record<string, string>) =>
    ({
      config: {
        get: async () => ({
          config: {
            providers: {
              demo: {
                extends: "acp",
                command: ["another-agent"],
                env,
                models: [{ id: "demo-model" }],
              },
            },
          },
        }),
      },
      providers: { snapshot: async () => ({ entries: [] }) },
    }) as unknown as Parameters<typeof gatewayCatalog>[0];
  const url = "https://api.example.org";
  const valid = host({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "fixture" });
  expect(await gatewayCatalog(valid)).toEqual([]);
  const routes = await gatewayCatalog(valid, undefined, options);
  expect(routes).toMatchObject([
    { kind: "openai", base: url + "/v1", id: "demo/demo-model", bearer: true },
  ]);
  const invalid: Record<string, string>[] = [
    { OPENAI_BASE_URL: url, ANTHROPIC_API_KEY: "fixture" },
    { OPENAI_BASE_URL: "http://api.example.org", OPENAI_API_KEY: "fixture" },
    { OPENAI_BASE_URL: url, OPENAI_API_KEY: "fixture", HTTPS_PROXY: "http://localhost:8000" },
  ];
  for (const env of invalid)
    expect(await gatewayCatalog(host(env), undefined, options)).toEqual([]);
});

test("background timers accept host overrides within the declared bounds and do not log invalid values", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const key of Object.keys(operations.timers) as Array<keyof typeof operations.timers>) {
      const { initial, env, min, max } = operations.timers[key];
      expect(accountTimer(key, {})).toBe(initial);
      expect(accountTimer(key, { [env]: String(min) })).toBe(min);
      expect(accountTimer(key, { [env]: String(max) })).toBe(max);
      expect(accountTimer(key, { [env]: "invalid-input" })).toBe(initial);
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain("invalid-input");
  } finally {
    warn.mockRestore();
  }
});

test("the gateway does not send relay credentials over cleartext outside loopback", async () => {
  const host = (baseUrl: string) =>
    ({
      config: {
        get: async () => ({
          config: {
            providers: {
              demo: {
                extends: "codex",
                env: { OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: "fixture" },
                models: [{ id: "chat" }],
              },
            },
          },
        }),
      },
      providers: { snapshot: async () => ({ entries: [] }) },
    }) as unknown as Parameters<typeof gatewayCatalog>[0];
  expect(await gatewayCatalog(host("http://relay.example.org"))).toEqual([]);
  expect(await gatewayCatalog(host("http://127.0.0.1:8888"))).toHaveLength(1);
});
