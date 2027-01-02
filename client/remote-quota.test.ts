import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const { mockClient, getPaseoClientMock } = vi.hoisted(() => {
  const mockClient = {
    config: {
      get: vi.fn(),
      patch: vi.fn(),
    },
    providers: {
      refresh: vi.fn(),
      snapshot: vi.fn(),
    },
    workspaces: {
      list: vi.fn(),
    },
    projects: {
      list: vi.fn(),
    },
    terminals: {
      create: vi.fn(),
    },
  };
  return {
    mockClient,
    getPaseoClientMock: vi.fn(() => mockClient),
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  getPaseoClient: getPaseoClientMock,
}));

import { RELAY_CHECKIN_TOKEN_ENV, RELAY_CHECKIN_USER_ENV, type ManagedAccount } from "../shared/contracts";
import { utf8ToBase64 } from "../shared/encoding";
import { readRemoteAccountQuotaViaPaseoClient } from "./remote-quota";

describe("remote account quota lookup across all agents", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.config.get.mockResolvedValue({ config: { providers: {} } });
    mockClient.config.patch.mockResolvedValue({ config: { providers: {} } });
    mockClient.providers.refresh.mockResolvedValue(undefined);
    mockClient.providers.snapshot.mockResolvedValue({ entries: [] });
    mockClient.workspaces.list.mockResolvedValue({ entries: [] });
    mockClient.projects.list.mockResolvedValue({ entries: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("extracts Antigravity relay API key (ANTHROPIC/OPENAI) and relay check-in credentials", async () => {
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          "antigravity-sub2api": {
            env: {
              ANTHROPIC_BASE_URL: "https://sub2api.example.com",
              ANTHROPIC_AUTH_TOKEN: "sk-antigravity-relay",
              [RELAY_CHECKIN_TOKEN_ENV]: "session-cookie",
              [RELAY_CHECKIN_USER_ENV]: "1001",
            },
          },
        },
      },
    });
    const readLocalQuota = vi.fn();
    const readRemoteRelayQuota = vi.fn(async () => ({
      status: "available" as const,
      remainingPct: 80,
      resetsAt: null,
      balances: [{ currency: "USD", amount: 25 }],
    }));

    const res = await readRemoteAccountQuotaViaPaseoClient({
      serverId: "srv_win",
      pluginHostId: "srv_idc",
      account: {
        id: "antigravity-sub2api",
        kind: "antigravity",
        antigravityMode: "relay",
        isBuiltin: false,
        authState: "api_key",
        providerStatus: "ready",
        baseUrl: "https://sub2api.example.com",
      } as unknown as ManagedAccount,
      readLocalQuota,
      readRemoteRelayQuota,
    });

    expect(readRemoteRelayQuota).toHaveBeenCalledWith({
      kind: "antigravity",
      antigravityMode: "relay",
      baseUrl: "https://sub2api.example.com",
      apiKey: "sk-antigravity-relay",
      proxyUrl: null,
      relayCheckinToken: "session-cookie",
      relayCheckinUser: "1001",
    });
    expect(res.balances?.[0]?.amount).toBe(25);
  });

  test("probes host-local official and domestic accounts via one-shot remote probe when no workspace exists", async () => {
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          "qoder-cn": {
            extends: "acp",
            env: { PASEO_ACP_PRESET: "qoder-cn" },
          },
        },
      },
    });
    let tempId = "";
    let beginMarker = "";
    let endMarker = "";
    mockClient.config.patch.mockImplementation(async (patch: Record<string, unknown>) => {
      const providers = patch.providers as Record<string, { env?: Record<string, string> }> | undefined;
      if (providers) {
        tempId = Object.keys(providers)[0] ?? "";
        beginMarker = providers[tempId]?.env?.PASEO_QP_B ?? "";
        endMarker = providers[tempId]?.env?.PASEO_QP_E ?? "";
      }
      return { config: {} };
    });
    const probeOutput = {
      status: "available",
      remainingPct: 92,
      resetsAt: null,
      windows: [{ label: "Add-on", remaining: 920, limit: 1000, remainingPct: 92, unit: "credits" }],
    };
    mockClient.providers.snapshot.mockImplementation(async () => ({
      entries: [
        {
          provider: tempId,
          status: "error",
          error: `${beginMarker}${utf8ToBase64(JSON.stringify(probeOutput))}${endMarker}`,
        },
      ],
    }));

    const ensureRuntime = vi.fn(async () => undefined);
    const readLocalQuota = vi.fn();
    const readRemoteRelayQuota = vi.fn();

    const res = await readRemoteAccountQuotaViaPaseoClient({
      serverId: "srv_win",
      pluginHostId: "srv_idc",
      account: {
        id: "qoder-cn",
        kind: "domestic-acp",
        domesticPreset: "qoder-cn",
        isBuiltin: false,
        authState: "logged_in",
        providerStatus: "ready",
      } as unknown as ManagedAccount,
      readLocalQuota,
      readRemoteRelayQuota,
      ensureRuntime,
    });

    expect(ensureRuntime).toHaveBeenCalledTimes(1);
    expect(readRemoteRelayQuota).not.toHaveBeenCalled();
    expect(res).toEqual(probeOutput);
    expect(mockClient.config.patch).toHaveBeenCalledWith({ removeProviders: [tempId] });
  });

  test("probes remote accounts via terminal runner when a workspace exists and never returns false unsupported", async () => {
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          "antigravity-official-2": {
            extends: "acp",
            env: {
              PASEO_ACCOUNT_KIND: "antigravity-oauth",
              ANTIGRAVITY_HOME: "/Users/test/.antigravity-official-2",
            },
          },
        },
      },
    });
    mockClient.workspaces.list.mockResolvedValue({
      entries: [{ id: "wks_mac", workspaceDirectory: "/Users/test/repo" }],
    });

    const probeResult = {
      status: "available",
      remainingPct: null,
      resetsAt: null,
      windows: [{ label: "Gemini Models · 5h", remainingPct: 88 }],
    };
    let nonce = "";
    const term = {
      write: vi.fn((chunk: string) => {
        const m = chunk.match(/const n='([a-z0-9]+)'/i);
        if (m?.[1]) nonce = m[1];
      }),
      capture: vi.fn(async () => ({
        lines: [
          `RN_R_${nonce}`,
          `RN_O_${nonce}`,
          utf8ToBase64(JSON.stringify(probeResult)),
          `RN_OE_${nonce}`,
        ],
      })),
      kill: vi.fn(async () => undefined),
    };
    mockClient.terminals.create.mockResolvedValue(term);

    const ensureRuntime = vi.fn(async () => undefined);
    const res = await readRemoteAccountQuotaViaPaseoClient({
      serverId: "srv_mac",
      pluginHostId: "srv_idc",
      account: {
        id: "antigravity-official-2",
        kind: "antigravity",
        antigravityMode: "google-oauth",
        isBuiltin: false,
        authState: "logged_in",
        providerStatus: "ready",
        isolatedDir: "/Users/test/.antigravity-official-2",
      } as unknown as ManagedAccount,
      readLocalQuota: vi.fn(),
      readRemoteRelayQuota: vi.fn(),
      ensureRuntime,
    });

    expect(ensureRuntime).toHaveBeenCalledTimes(1);
    expect(mockClient.terminals.create).toHaveBeenCalledWith({
      workspaceId: "wks_mac",
      name: "provider-accounts-quota",
      size: { rows: 32, cols: 240 },
    });
    expect(res).toEqual(probeResult);
    expect(term.kill).toHaveBeenCalledTimes(1);
  });

  test("reconnects to the selected host when the Codex quota terminal drops", async () => {
    mockClient.workspaces.list.mockResolvedValue({ entries: [{ id: "wks" }] });
    const result = { status: "available", remainingPct: 73, resetsAt: null };
    let nonce = "";
    const terminal = {
      write(chunk: string) {
        nonce = chunk.match(/const n='([a-z0-9]+)'/i)?.[1] ?? nonce;
      },
      capture: async () => ({
        lines: [
          `RN_R_${nonce}`,
          `RN_O_${nonce}`,
          utf8ToBase64(JSON.stringify(result)),
          `RN_OE_${nonce}`,
        ],
      }),
      kill: vi.fn(async () => undefined),
    };
    mockClient.terminals.create
      .mockRejectedValueOnce(new Error("Paseo connection changed"))
      .mockResolvedValueOnce(terminal);
    const readLocalQuota = vi.fn();
    const res = await readRemoteAccountQuotaViaPaseoClient({
      serverId: "selected",
      pluginHostId: "manager",
      account: {
        id: "codex",
        kind: "codex-official",
        isBuiltin: true,
        authState: "logged_in",
      } as ManagedAccount,
      readLocalQuota,
      readRemoteRelayQuota: vi.fn(),
    });
    expect(res).toEqual(result);
    expect(mockClient.terminals.create).toHaveBeenCalledTimes(2);
    expect(getPaseoClientMock).toHaveBeenLastCalledWith("selected");
    expect(readLocalQuota).not.toHaveBeenCalled();
    expect(mockClient.config.patch).not.toHaveBeenCalled();
  });

  test("routes loopback-proxied remote relays through target host probe instead of plugin host", async () => {
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          "claude-relay-local-proxy": {
            env: {
              ANTHROPIC_BASE_URL: "https://sub2api.example.com",
              ANTHROPIC_AUTH_TOKEN: "sk-loopback",
              HTTPS_PROXY: "http://127.0.0.1:7890",
            },
          },
        },
      },
    });
    const readRemoteRelayQuota = vi.fn();
    const ensureRuntime = vi.fn(async () => undefined);
    // Neither terminal nor one-shot mock returns data -> safely degrades to unknown (never plugin host loopback or false unsupported).
    mockClient.providers.snapshot.mockResolvedValue({ entries: [] });

    const res = await readRemoteAccountQuotaViaPaseoClient({
      serverId: "srv_mac",
      pluginHostId: "srv_idc",
      account: {
        id: "claude-relay-local-proxy",
        kind: "claude-relay",
        isBuiltin: false,
        authState: "api_key",
        providerStatus: "ready",
        baseUrl: "https://sub2api.example.com",
        proxyUrl: "http://127.0.0.1:7890",
      } as unknown as ManagedAccount,
      readLocalQuota: vi.fn(),
      readRemoteRelayQuota,
      ensureRuntime,
    });

    expect(readRemoteRelayQuota).not.toHaveBeenCalled();
    expect(ensureRuntime).toHaveBeenCalledTimes(1);
    expect(res.status).toBe("unknown");
  });

  test("remote-quota-probe.mjs probes CodeBuddy CN, Sub2API relay, GLM Agent, and DeepSeek Harness directly", async () => {
    const mod = await import("../server/remote-quota-probe.mjs");
    const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-remote-probe-"));
    try {
      await writeFile(
        path.join(dir, "paseo-auth-snapshot.json"),
        JSON.stringify({
          session: {
            account: { type: "personal" },
            auth: { domain: "www.codebuddy.cn", accessToken: "cb-tok" },
          },
        }),
      );
      await mkdir(path.join(dir, "glm-acp-agent"), { recursive: true });
      await writeFile(
        path.join(dir, "glm-acp-agent", "credentials.json"),
        JSON.stringify({ z_ai_api_key: "zai-remote-key" }),
      );
      await writeFile(path.join(dir, ".env"), "DEEPSEEK_API_KEY=sk-dsh-remote\n");

      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url === "https://www.codebuddy.cn/billing/meter/get-user-resource-summary") {
            return Response.json({
              code: 0,
              data: { Packages: [{ CycleTotalCapacity: 1000, CycleRemainCapacity: 400 }] },
            });
          }
          if (url === "https://sub2.example.com/v1/usage") {
            return Response.json({
              remaining: 19.5,
              subscription: {
                daily_usage_usd: 2,
                daily_limit_usd: 10,
                expires_at: "2027-01-20T08:00:00Z",
              },
            });
          }
          if (url === "https://api.z.ai/api/monitor/usage/quota/limit") {
            return Response.json({
              success: true,
              data: { limits: [{ type: "TOKENS_LIMIT", number: 5, percentage: 15 }] },
            });
          }
          if (url === "https://api.z.ai/api/biz/subscription/list") {
            return Response.json({
              data: [
                { status: "EXPIRED", endTime: "2026-12-01T00:00:00Z" },
                { status: "ACTIVE", endTime: "2027-01-25T10:30:00Z" },
              ],
            });
          }
          if (url === "https://api.deepseek.com/user/balance") {
            return Response.json({
              is_available: true,
              balance_infos: [{ currency: "CNY", total_balance: "55.2" }],
            });
          }
          return new Response(null, { status: 404 });
        }),
      );

      expect(
        await mod.probeAccountQuota({
          providerId: "codebuddy-code",
          account: {
            id: "codebuddy-code",
            kind: "domestic-acp",
            domesticPreset: "codebuddy",
            codebuddyRegion: "overseas",
            isolatedDir: dir,
          },
          config: { env: {} },
        }),
      ).toMatchObject({
        status: "available",
        remainingPct: 40,
        usageUrl: "https://www.codebuddy.cn/profile/plan",
      });

      expect(
        await mod.probeAccountQuota({
          providerId: "antigravity-sub2",
          account: {
            id: "antigravity-sub2",
            kind: "antigravity",
            antigravityMode: "relay",
            baseUrl: "https://sub2.example.com",
          },
          config: { env: { ANTHROPIC_AUTH_TOKEN: "sk-sub2" } },
        }),
      ).toMatchObject({
        status: "available",
        remainingPct: 80,
        balances: [{ currency: "USD", amount: 19.5 }],
        planExpiresAt: "2027-01-20T08:00:00.000Z",
      });

      expect(
        await mod.probeAccountQuota({
          providerId: "glm-acp-agent",
          account: {
            id: "glm-acp-agent",
            kind: "domestic-acp",
            domesticPreset: "custom-acp",
          },
          config: { command: ["npx", "-y", "glm-acp-agent@1.15.0"], env: { XDG_CONFIG_HOME: dir } },
        }),
      ).toMatchObject({
        status: "available",
        remainingPct: 85,
        planExpiresAt: "2027-01-25T10:30:00.000Z",
      });

      expect(
        await mod.probeAccountQuota({
          providerId: "deepseek-harness",
          account: {
            id: "deepseek-harness",
            kind: "domestic-acp",
            domesticPreset: "custom-acp",
          },
          config: { command: ["dsh", "--profile", "acp"], env: { DSH_HOME: dir } },
        }),
      ).toMatchObject({
        status: "available",
        balances: [{ currency: "CNY", amount: 55.2 }],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

  describe("remote Codex quota recovery", () => {
  const account = {
    id: "codex-official",
    kind: "codex-official",
    authState: "logged_in",
    isolatedDir: "~/.codex-official",
  } as ManagedAccount;
  const result = {
    status: "available",
    remainingPct: 24,
    resetsAt: null,
    windows: [{ label: "7d", remainingPct: 24 }],
  };
  const read = (ensureRuntime = vi.fn(async () => {})) =>
    readRemoteAccountQuotaViaPaseoClient({
      serverId: "selected",
      pluginHostId: "manager",
      account,
      ensureRuntime,
      readLocalQuota: vi.fn(),
      readRemoteRelayQuota: vi.fn(),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.workspaces.list.mockResolvedValue({ entries: [{ id: "wks" }] });
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          [account.id]: {
            env: { CODEX_HOME: "/home/user/.codex-official", PRIVATE: "should-stay-on-host" },
          },
        },
      },
    });
    let id = "";
    let frame = "";
    mockClient.config.patch.mockImplementation(async ({ providers }) => {
      if (!providers) return;
      id = Object.keys(providers)[0]!;
      const env = providers[id].env;
      frame = env.PASEO_QP_B + utf8ToBase64(JSON.stringify(result)) + env.PASEO_QP_E;
    });
    mockClient.providers.snapshot.mockImplementation(async () => ({
      entries: [{ provider: id, error: frame }],
    }));
  });

  test("uses the same host's one-shot probe after a terminal failure and cleans it up", async () => {
    mockClient.terminals.create.mockRejectedValueOnce(new Error("workspace unavailable"));
    expect(await read()).toEqual(result);
    const providers = mockClient.config.patch.mock.calls[0]![0].providers;
    const id = Object.keys(providers)[0]!;
    const data = Buffer.from(providers[id].env.PASEO_QP_DATA, "base64").toString();
    expect(JSON.parse(data).providerId).toBe(account.id);
    expect(data).not.toContain("should-stay-on-host");
    expect(mockClient.config.patch).toHaveBeenCalledWith({ removeProviders: [id] });
  });

  test("can use a previously deployed probe when runtime synchronization fails", async () => {
    mockClient.workspaces.list.mockResolvedValue({ entries: [] });
    expect(
      await read(
        vi.fn(async () => {
          throw Error("sync failed");
        }),
      ),
    ).toEqual(result);
  });

  test("skips redundant staging when the selected host has the plugin", async () => {
    mockClient.config.get.mockResolvedValue({
      config: { plugins: { "provider-accounts": { path: "/opt/plugin" } } },
    });
    mockClient.workspaces.list.mockResolvedValue({ entries: [] });
    const ensure = vi.fn(async () => {});
    expect(await read(ensure)).toEqual(result);
    expect(ensure).not.toHaveBeenCalled();
  });

  test("does not display arbitrary errors from either transport", async () => {
    mockClient.terminals.create.mockRejectedValueOnce(new Error("private terminal detail"));
    mockClient.providers.snapshot.mockResolvedValue({ entries: [] });
    const quota = await read();
    expect(quota).toMatchObject({ status: "unknown", failure: "execution" });
    expect(JSON.stringify(quota)).not.toContain("private");
  });

  test("repairs a missing installed reader once and repeats the same query", async () => {
    mockClient.workspaces.list.mockResolvedValue({ entries: [] });
    mockClient.config.get.mockResolvedValue({
      config: { plugins: { "provider-accounts": { path: "/opt/plugin" } } },
    });
    const missing = { status: "unknown", remainingPct: null, resetsAt: null, failure: "runtime" };
    mockClient.providers.snapshot.mockImplementationOnce(async () => {
      const providers = mockClient.config.patch.mock.calls[0]![0].providers;
      const provider = Object.keys(providers)[0]!;
      const { env } = providers[provider];
      const error = env.PASEO_QP_B + utf8ToBase64(JSON.stringify(missing)) + env.PASEO_QP_E;
      return { entries: [{ provider, error }] };
    });
    const ensure = vi.fn(async () => {});
    expect(await read(ensure)).toEqual(result);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(mockClient.providers.snapshot).toHaveBeenCalledTimes(2);
  });

  test("runs the actual one-shot loader and never substitutes the default Codex login", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "quota-host-"));
    const runtime = path.join(home, "plugin-data", "provider-accounts", "runtime");
    try {
      mockClient.workspaces.list.mockResolvedValue({ entries: [] });
      await mkdir(runtime, { recursive: true });
      await writeFile(path.join(runtime, "codex-quota-read.mjs"), "");
      await writeFile(
        path.join(runtime, "remote-quota-probe.mjs"),
        `
          export function probeAccountQuota(input) {
            if (input.config.env?.CODEX_HOME !== "/selected") throw Error("wrong login");
            return ${JSON.stringify(result)};
          }
        `,
      );
      let entry: { provider: string; error: string };
      mockClient.config.patch.mockImplementation(async ({ providers }) => {
        if (!providers) return;
        const id = Object.keys(providers)[0]!;
        const { command, env } = providers[id];
        const child = spawnSync(process.execPath, command.slice(1), {
          encoding: "utf8",
          env: { ...process.env, ...env, PASEO_HOME: home },
        });
        entry = { provider: id, error: child.stderr };
      });
      mockClient.providers.snapshot.mockImplementation(async () => ({ entries: [entry] }));
      await writeFile(
        path.join(home, "config.json"),
        JSON.stringify({
          agents: {
            providers: {
              codex: { env: { CODEX_HOME: "/default" } },
              [account.id]: { env: {} },
            },
          },
        }),
      );
      expect(await read()).toMatchObject({ status: "unknown", failure: "config" });
      await writeFile(
        path.join(home, "config.json"),
        JSON.stringify({
          agents: {
            providers: {
              [account.id]: { env: { CODEX_HOME: "/selected" } },
            },
          },
        }),
      );
      expect(await read()).toEqual(result);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("does not probe a second time when Codex rate limits a valid query", async () => {
    let nonce = "";
    const limited = {
      status: "unknown",
      remainingPct: null,
      resetsAt: null,
      failure: "rateLimited",
    };
    mockClient.terminals.create.mockResolvedValueOnce({
      write(chunk: string) {
        nonce = chunk.match(/const n='([a-z0-9]+)'/i)?.[1] ?? nonce;
      },
      capture: async () => ({
        lines: [
          `RN_R_${nonce}`,
          `RN_O_${nonce}`,
          utf8ToBase64(JSON.stringify(limited)),
          `RN_OE_${nonce}`,
        ],
      }),
      kill: vi.fn(async () => undefined),
    });
    expect(await read()).toEqual(limited);
    expect(mockClient.config.patch).not.toHaveBeenCalled();
  });
});
