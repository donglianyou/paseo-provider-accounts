import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverOnHost, fetchAccountModels, REMOTE_MODELS, saveAccountModels } from "./model-management";
import { modelEndpoint } from "../shared/model-catalog";
import { beforeEach, describe, expect, test, vi } from "vitest";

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
    terminals: {
      create: vi.fn(),
    },
  };
  return {
    mockClient,
    getPaseoClientMock: vi.fn((_serverId?: string) => mockClient),
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  getPaseoClient: getPaseoClientMock,
}));

import {
  isDomesticBootstrapCommand,
  LOAD_CODEX_SOURCE,
  LOAD_SSH_PROXY_LAUNCHER,
  upgradeStaleWrapperCommand,
  type ManagedAccount,
} from "../shared/contracts";
import {
  clearStagedRuntimeCache,
  extractProviderSnapshotEntries,
  isWindowsRemoteConfig,
  listRemoteWorkspaces,
  stageRuntimeBundleViaPaseoClient,
} from "./remote-exec";
import {
  listAccountsViaPaseoClient,
  readSourceAccountSecretsViaPaseoClient,
  refreshAccountModels,
  withNewRemoteModels,
  saveAccountViaPaseoClient,
  saveCodexSourceViaPaseoClient,
  saveProxySourceViaPaseoClient,
  syncCodexSourceDependentsViaPaseoClient,
} from "./remote-host-adapter";
import { resolveRemoteBinary } from "./remote-login";
import { readRemoteAccountQuotaViaPaseoClient } from "./remote-quota";
import {
  ENSURE_ROUTE_ONESHOT_SCRIPT,
  ENSURE_ROUTE_TERMINAL_SCRIPT,
  ensureRemoteSshRouteViaPaseoClient,
  listSshRoutesViaPaseoClient,
  saveSshRouteViaPaseoClient,
  deleteSshRouteViaPaseoClient,
  validateRemoteSshRoute,
} from "./remote-routes";

const baseCodexAccount = {
  id: "codex-official-1",
  label: "Codex Official 1",
  kind: "codex-official",
  isBuiltin: false,
  enabled: true,
  providerStatus: "ready",
  authState: "logged_in",
  models: [],
  isolatedDir: "/home/paseo/.codex-1",
  supportsDeviceLogin: true,
} as unknown as ManagedAccount;

const configuredCodexRoute = (serverId: string) => ({
  status: "existing" as const,
  route: {
    serverId, sshHost: "source", container: "paseo", containerUser: "paseo",
    containerHome: "/home/paseo", volumeHome: "/vol/paseo", owner: "1000:1000",
  },
});

describe("single-host remote pluginless operations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearStagedRuntimeCache();
    getPaseoClientMock.mockImplementation(() => mockClient);
    mockClient.config.get.mockResolvedValue({ config: { pluginsEnabled: false, providers: {} } });
    mockClient.config.patch.mockResolvedValue({ config: { providers: {} } });
    mockClient.providers.refresh.mockResolvedValue(undefined);
    mockClient.providers.snapshot.mockResolvedValue({ entries: [] });
    mockClient.workspaces.list.mockResolvedValue({ entries: [] });
  });

  test("lists selectable models from built-ins and plugins and persists only the chosen host and model fields", async () => {
    const old = { id: "old", label: "Old" };
    const next = { id: "next", label: "Next", thinkingOptions: [{ id: "low", label: "Low" }] };
    mockClient.providers.snapshot.mockResolvedValue({ entries: [
      { provider: "opencode", status: "ready", models: [old, next, { ...old, id: "hidden", isSelectable: false }] },
      { provider: "plugin-provider", status: "ready", models: [old] },
      { provider: "registration.only", status: "ready", models: [old] },
    ] });
    const { accounts } = await listAccountsViaPaseoClient("target");
    expect(accounts.map(a => a.id).sort()).toEqual(["opencode", "plugin-provider"]);
    const account = accounts.find(a => a.id === "opencode")!;
    expect(account.models).toEqual([old, next]);
    const local = vi.fn();
    const result = await fetchAccountModels("target", "home", local, account);
    expect(result.models.map(m => m.id)).toEqual(["old", "next"]);
    expect(local).not.toHaveBeenCalled();
    await saveAccountModels("target", account, [next, next, { id: "custom", label: "Custom" }]);
    expect(mockClient.config.patch).toHaveBeenCalledWith({ providers: { opencode: { models: [
      { ...next, isDefault: true }, { id: "custom", label: "Custom", isDefault: false },
    ] } } });
    await saveAccountModels("target", account, []);
    expect(mockClient.config.patch).toHaveBeenLastCalledWith({ providers: { opencode: { models: [] } } });
    expect(getPaseoClientMock.mock.calls.every(([host]) => host === "target")).toBe(true);
    expect(mockClient.providers.refresh).toHaveBeenLastCalledWith({ providers: ["opencode"] });
  });

  test("reads linked Codex models on the origin but saves on the target", async () => {
    const account = { ...baseCodexAccount, codexSource: { serverId: "origin", providerId: "src", hostLabel: "Origin" } };
    mockClient.providers.snapshot.mockResolvedValue({ entries: [
      { provider: "src", status: "ready", models: [{ id: "gpt-x", label: "X" }] },
    ] });
    const { models } = await fetchAccountModels("target", "home", vi.fn(), account);
    expect(getPaseoClientMock).toHaveBeenCalledWith("origin");
    expect(mockClient.providers.refresh).toHaveBeenCalledWith({ providers: ["src"] });
    await saveAccountModels("target", account, models);
    expect(getPaseoClientMock).toHaveBeenLastCalledWith("target");
    expect(mockClient.providers.refresh).toHaveBeenLastCalledWith({ providers: [account.id] });
    await expect(saveAccountModels("target", { ...account, kind: "codex-relay" }, [])).rejects.toThrow("at least one");
    expect(mockClient.config.patch).toHaveBeenCalledTimes(1);
  });

  test("remote discovery uses the target credential, rejects changed endpoints and strips unrelated fields", async () => {
    const env = { KIMI_BASE_URL: "https://example.test/v1", KIMI_API_KEY: "target-key" };
    const config = { providers: { kimi: { env } } };
    mockClient.config.get.mockResolvedValue({ config });
    const local = vi.fn();
    await expect(discoverOnHost("remote", "plugin", local, {
      baseUrl: "https://different.test", existingProviderId: "kimi", kind: "codex-relay",
    })).rejects.toThrow("new Base URL");
    expect(local).not.toHaveBeenCalled();
    const home = await mkdtemp(join(tmpdir(), "model-remote-"));
    try {
      await writeFile(join(home, "config.json"), JSON.stringify({ agents: config }));
      const fetch = vi.fn(async () => Response.json({ data: [{ id: "new", private: "ignored" }] }));
      const probe = new Function("require", "process", "fetch", "payload", "return (async () => {" + REMOTE_MODELS + "})()");
      const url = env.KIMI_BASE_URL + "/models";
      const response = await probe(createRequire(import.meta.url), { env: { PASEO_HOME: home } }, fetch,
        { endpoint: modelEndpoint(env), id: "kimi", urls: [url] });
      expect(response).toEqual({ url, models: [{ id: "new" }] });
      expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer target-key" }), redirect: "error",
      }));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("reads built-in relay settings on the remote host without returning its API key", async () => {
    const home = await mkdtemp(join(tmpdir(), "model-builtin-"));
    try {
      const probe = new Function("require", "process", "fetch", "payload", "return (async () => {" + REMOTE_MODELS + "})()");
      const fetch = vi.fn(async () => Response.json({ models: ["model-1"] }));
      await writeFile(join(home, "config.toml"), 'model_provider = "relay"\n[model_providers.relay]\nbase_url = "https://relay.example/v1"');
      await writeFile(join(home, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "on-host" }));
      await writeFile(join(home, "settings.json"), JSON.stringify({ env: {
        ANTHROPIC_BASE_URL: "https://relay.example", ANTHROPIC_AUTH_TOKEN: "on-host",
      } }));
      for (const builtin of ["codex", "claude"]) {
        const result = await probe(createRequire(import.meta.url), {}, fetch, { builtin, dir: home });
        expect(result).toEqual({ models: ["model-1"], url: "https://relay.example/v1/models" });
        expect(fetch).toHaveBeenLastCalledWith(result.url, expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "Bearer on-host" }),
        }));
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("detects Windows remote hosts from workspaces or provider config without plugin path", () => {
    expect(isWindowsRemoteConfig({}, ["E:\\www\\project"])).toBe(true);
    expect(isWindowsRemoteConfig({ providers: { x: { command: ["node.exe", "-v"] } } })).toBe(true);
    expect(isWindowsRemoteConfig({ providers: { x: { command: ["node", "-v"] } } }, ["/home/paseo/app"])).toBe(false);
  });

  test("refreshes the selected host's enabled model catalogs before reading its accounts", async () => {
    const models = [{ id: "gpt-new-model", label: "New GPT model" }];
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          "codex-linked": { extends: "codex" },
          "codex-disabled": { extends: "codex", enabled: false },
          claude: { enabled: true },
        },
      },
    });
    mockClient.providers.refresh.mockImplementationOnce(async () => {
      mockClient.providers.snapshot.mockResolvedValue({
        entries: [
          { provider: "codex", status: "ready", models },
          { provider: "codex-linked", status: "ready", models },
        ],
      });
    });

    mockClient.providers.snapshot.mockResolvedValue({
      entries: [{ provider: "codex", status: "ready", models: [{ id: "gpt-old", label: "Old" }] }],
    });
    const before = await listAccountsViaPaseoClient("srv_remote");
    await refreshAccountModels("srv_remote");
    const result = withNewRemoteModels(before, await listAccountsViaPaseoClient("srv_remote"));
    expect(result.accounts.find((account) => account.id === "codex")?.newModelIds).toEqual([
      "gpt-new-model",
    ]);
    expect(
      result.accounts.find((account) => account.id === "codex-linked")?.newModelIds,
    ).toBeUndefined();

    expect(getPaseoClientMock).toHaveBeenCalledWith("srv_remote");
    expect(mockClient.providers.refresh).toHaveBeenCalledExactlyOnceWith({
      providers: ["codex-linked", "claude", "codex"],
    });
    expect(result.accounts.find((account) => account.id === "codex")?.models).toEqual(models);
    expect(result.accounts.find((account) => account.id === "codex-linked")?.models).toEqual(
      models,
    );
  });

  test.each([
    { status: "missing" as const },
    configuredCodexRoute("different-source"),
    { status: "discovered" as const, route: { serverId: "source", sshHost: "source" } },
  ])("keeps the target built-in when Codex route discovery returns $status without container metadata", async (result) => {
    mockClient.config.get.mockResolvedValue({ config: { providers: { codex: { enabled: true } } } });
    const ensureRuntime = vi.fn();
    await expect(saveCodexSourceViaPaseoClient(
      "target", { serverId: "source", providerId: baseCodexAccount.id, hostLabel: "Source" },
      baseCodexAccount,
      { mode: "edit", kind: "codex-official", label: "Codex", overwriteTargetBuiltin: true },
      { ensureRoute: async () => result, ensureRuntime },
    )).rejects.toThrow(/complete Codex SSH route/);
    expect(mockClient.config.patch).not.toHaveBeenCalled();
    expect(ensureRuntime).not.toHaveBeenCalled();
  });

  describe("Paseo link deployment", () => {
    const source = { serverId: "source", providerId: baseCodexAccount.id, hostLabel: "Source" };
    const input = { mode: "edit", kind: "codex-official", label: "Codex" } as const;
    const link = { coordinatorId: "mac", label: "MacBook" };
    const suffixId = `${source.providerId}-from-source`;
    const env = {
      PASEO_CODEX_SOURCE_SERVER: source.serverId,
      PASEO_CODEX_SOURCE_PROVIDER: source.providerId,
      PASEO_CODEX_SOURCE_LABEL: source.hostLabel,
      PASEO_CODEX_CAPACITY_FALLBACK: "1",
    };
    const patched = () => mockClient.config.patch.mock.calls.at(-1)?.[0].providers;

    test("uses a paired host before SSH for a new binding and reports it with readiness warnings", async () => {
      const ensureRoute = vi.fn();
      const preparePaseoLink = vi.fn().mockResolvedValue(link);
      const result = await saveCodexSourceViaPaseoClient(
        "target",
        source,
        baseCodexAccount,
        input,
        {
          preparePaseoLink,
          ensureRoute,
        },
      );
      expect(preparePaseoLink).toHaveBeenCalledExactlyOnceWith({
        sourceId: "source",
        targetId: "target",
        providerId: source.providerId,
      });
      expect(ensureRoute).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        id: suffixId,
        paseoVia: "MacBook",
        warning: expect.any(String),
      });
      expect(patched()[suffixId].env).toEqual({
        ...env,
        PASEO_CODEX_SOURCE_FOR_BUILTIN: "0",
        PASEO_CODEX_SOURCE_TRANSPORT: "paseo",
        PASEO_CODEX_SOURCE_COORDINATOR: link.coordinatorId,
      });
    });

    test("keeps the Linux launcher when another account has a copied Windows command", async () => {
      mockClient.config.get.mockResolvedValue({
        config: {
          plugins: { "provider-accounts": { path: "/home/paseo/plugins/provider-accounts" } },
          providers: { stale: { enabled: false, command: ["node.exe"] } },
        },
      });
      await saveCodexSourceViaPaseoClient("target", source, baseCodexAccount, input, {
        preparePaseoLink: async () => link,
        skipRefresh: true,
      });
      expect(patched()[suffixId].command[0]).toBe("node");
    });

    test("uses the target's configured Codex executor for a separate Paseo account", async () => {
      const executable = "/opt/agents/paseo-codex";
      mockClient.config.get.mockResolvedValue({
        config: {
          providers: {
            codex: { enabled: true, command: [executable, "--config", "local-only"] },
          },
        },
      });
      await saveCodexSourceViaPaseoClient("target", source, baseCodexAccount, input, {
        preparePaseoLink: async () => link,
        skipRefresh: true,
      });
      expect(patched()[suffixId].env.PASEO_ORIGINAL_COMMAND).toBe(JSON.stringify([executable]));
      expect(patched().codex).toBeUndefined();
    });

    test("marks both built-in and repaired local entries without copying secrets or SSH settings", async () => {
      mockClient.config.get.mockResolvedValue({
        config: {
          providers: {
            codex: { enabled: true, env: { OPENAI_API_KEY: "old" } },
            [source.providerId]: { extends: "codex", env: { CODEX_HOME: "/stub" } },
          },
        },
      });
      const ensureRoute = vi.fn();
      const saved = await saveCodexSourceViaPaseoClient(
        "target",
        source,
        baseCodexAccount,
        { ...input, overwriteTargetBuiltin: true },
        {
          preparePaseoLink: async () => link,
          ensureRoute,
          skipRefresh: true,
          inspectLocalCodexAuth: async () => ({ hasAuth: false, email: null }),
        },
      );
      expect(saved).toMatchObject({ id: "codex", paseoVia: "MacBook" });
      expect(ensureRoute).not.toHaveBeenCalled();
      for (const [id, builtin] of [
        ["codex", "1"],
        [source.providerId, "0"],
      ]) {
        expect(patched()[id].env).toEqual({
          ...env,
          PASEO_CODEX_SOURCE_FOR_BUILTIN: builtin,
          PASEO_CODEX_SOURCE_TRANSPORT: "paseo",
          PASEO_CODEX_SOURCE_COORDINATOR: link.coordinatorId,
        });
      }
    });

    test("does not overwrite a target or attempt SSH after a failed bridge setup", async () => {
      mockClient.config.get.mockResolvedValue({
        config: { providers: { codex: { enabled: true } } },
      });
      const ensureRuntime = vi.fn();
      const ensureRoute = vi.fn();
      await expect(
        saveCodexSourceViaPaseoClient(
          "target",
          source,
          baseCodexAccount,
          { ...input, overwriteTargetBuiltin: true },
          {
            preparePaseoLink: vi.fn().mockRejectedValue(new Error("Setup failed")),
            ensureRoute,
            ensureRuntime,
          },
        ),
      ).rejects.toThrow("Setup failed");
      expect(ensureRoute).not.toHaveBeenCalled();
      expect(ensureRuntime).not.toHaveBeenCalled();
      expect(mockClient.config.patch).not.toHaveBeenCalled();
    });

    test("preserves an existing usable SSH deployment on update", async () => {
      mockClient.config.get.mockResolvedValue({ config: { providers: { [suffixId]: { env } } } });
      const preparePaseoLink = vi.fn().mockResolvedValue(link);
      const saved = await saveCodexSourceViaPaseoClient("target", source, baseCodexAccount, input, {
        preparePaseoLink,
        ensureRoute: async () => configuredCodexRoute("source"),
        skipRefresh: true,
      });
      expect(preparePaseoLink).not.toHaveBeenCalled();
      expect(saved.paseoVia).toBeUndefined();
      expect(patched()[suffixId].env.PASEO_CODEX_SOURCE_TRANSPORT).toBeUndefined();
      expect(patched()[suffixId].env.PASEO_CODEX_SOURCE_COORDINATOR).toBeUndefined();
    });

    test("keeps the existing SSH route when consolidating a duplicate into a local stub", async () => {
      mockClient.config.get.mockResolvedValue({
        config: {
          providers: {
            [source.providerId]: { extends: "codex", env: { CODEX_HOME: "/stub" } },
            [suffixId]: { env },
          },
        },
      });
      const preparePaseoLink = vi.fn().mockResolvedValue(link);
      await saveCodexSourceViaPaseoClient("target", source, baseCodexAccount, input, {
        preparePaseoLink,
        ensureRoute: async () => configuredCodexRoute("source"),
        skipRefresh: true,
        inspectLocalCodexAuth: async () => ({ hasAuth: false, email: null }),
      });
      expect(preparePaseoLink).not.toHaveBeenCalled();
      expect(patched()[source.providerId].env.PASEO_CODEX_SOURCE_TRANSPORT).toBeUndefined();
    });

    test("repairs an existing broken SSH route when a paired host is available", async () => {
      mockClient.config.get.mockResolvedValue({ config: { providers: { [suffixId]: { env } } } });
      const saved = await saveCodexSourceViaPaseoClient("target", source, baseCodexAccount, input, {
        preparePaseoLink: async () => link,
        ensureRoute: async () => ({ status: "missing", reason: "no-alias" }),
        skipRefresh: true,
      });
      expect(saved.paseoVia).toBe("MacBook");
      expect(patched()[suffixId].env.PASEO_CODEX_SOURCE_TRANSPORT).toBe("paseo");
    });

    test("offers pairing for an existing SSH binding that lost its alias", async () => {
      mockClient.config.get.mockResolvedValue({ config: { providers: { [suffixId]: { env } } } });
      await expect(saveCodexSourceViaPaseoClient("target", source, baseCodexAccount, input, {
        preparePaseoLink: async () => null,
        ensureRoute: async () => ({ status: "missing", reason: "no-alias" }),
      })).rejects.toThrow(/Confirm pairing/);
      expect(mockClient.config.patch).not.toHaveBeenCalled();
    });

    test("uses an existing SSH route when no paired route exists for a new binding", async () => {
      const ensureRoute = vi.fn().mockResolvedValue(configuredCodexRoute("source"));
      await saveCodexSourceViaPaseoClient("target", source, baseCodexAccount, input, {
        preparePaseoLink: async () => null,
        ensureRoute,
        skipRefresh: true,
      });
      expect(ensureRoute).toHaveBeenCalledOnce();
      expect(patched()[suffixId].env.PASEO_CODEX_SOURCE_TRANSPORT).toBeUndefined();
      expect(patched()[suffixId].env.PASEO_CODEX_SOURCE_COORDINATOR).toBeUndefined();
    });

    test("explains the SSH-free route when no direct or common host is online", async () => {
      await expect(
        saveCodexSourceViaPaseoClient("target", source, baseCodexAccount, input, {
          preparePaseoLink: async () => null,
          ensureRoute: async () => ({ status: "missing", reason: "no-alias" }),
        }),
      ).rejects.toThrow(/Confirm pairing below or connect the hosts directly/);
      expect(mockClient.config.patch).not.toHaveBeenCalled();
    });

    test("never silently downgrades an existing Paseo deployment to SSH", async () => {
      mockClient.config.get.mockResolvedValue({
        config: {
          providers: {
            [suffixId]: { env: { ...env, PASEO_CODEX_SOURCE_TRANSPORT: "paseo" } },
          },
        },
      });
      const ensureRoute = vi.fn();
      await expect(
        saveCodexSourceViaPaseoClient("target", source, baseCodexAccount, input, {
          preparePaseoLink: async () => null,
          ensureRoute,
        }),
      ).rejects.toThrow(/Codex bridge/);
      expect(ensureRoute).not.toHaveBeenCalled();
      expect(mockClient.config.patch).not.toHaveBeenCalled();
    });

    test("checks provider ID conflicts before preparing the route", async () => {
      mockClient.config.get.mockResolvedValue({
        config: { providers: { [suffixId]: { enabled: true } } },
      });
      const preparePaseoLink = vi.fn();
      await expect(
        saveCodexSourceViaPaseoClient("target", source, baseCodexAccount, input, {
          preparePaseoLink,
        }),
      ).rejects.toThrow(/already in use/);
      expect(preparePaseoLink).not.toHaveBeenCalled();
      expect(mockClient.config.patch).not.toHaveBeenCalled();
    });

    test("clears the transport marker when reverting to the built-in local account", async () => {
      mockClient.config.get.mockResolvedValue({
        config: {
          providers: {
            codex: {
              env: {
                ...env,
                PASEO_CODEX_SOURCE_TRANSPORT: "paseo",
                PASEO_CODEX_SOURCE_COORDINATOR: "mac",
                OTHER: "keep",
              },
            },
          },
        },
      });
      await saveAccountViaPaseoClient("target", {
        ...input,
        id: "codex",
        clearSourceBinding: true,
      });
      expect(patched().codex.env).toMatchObject({ OTHER: "keep" });
      expect(patched().codex.env.PASEO_CODEX_SOURCE_TRANSPORT).toBeUndefined();
      expect(patched().codex.env.PASEO_CODEX_SOURCE_COORDINATOR).toBeUndefined();
      expect(patched().codex.env.PASEO_CODEX_SOURCE_SERVER).toBeUndefined();
    });
  });

  test("saveCodexSourceViaPaseoClient works without provider-accounts installed on target and invokes ensureRuntime", async () => {
    mockClient.workspaces.list.mockResolvedValue({ entries: [{ id: "wks_1", cwd: "C:\\work\\repo" }] });
    const ensureRuntime = vi.fn(async () => undefined);

    const res = await saveCodexSourceViaPaseoClient(
      "srv_win",
      { serverId: "srv_idc", providerId: "codex-official-1", hostLabel: "IDC US" },
      baseCodexAccount,
      { mode: "create", kind: "codex-official", label: "Codex Official 1", enabled: true },
      { ensureRuntime, ensureRoute: async () => configuredCodexRoute("srv_idc") },
    );

    expect(ensureRuntime).toHaveBeenCalledTimes(1);
    expect(res.id).toBe("codex-official-1-from-srv-idc");
    const patchCall = mockClient.config.patch.mock.calls.find(
      (call) => Boolean((call[0] as { providers?: Record<string, unknown> })?.providers?.[res.id]),
    );
    const patched = patchCall?.[0] as {
      providers: Record<string, { command: string[]; models?: unknown[] }>;
    };
    expect(patched.providers[res.id]?.command[0]).toBe("node.exe");
    expect(patched.providers[res.id]?.command[3]).toBe(LOAD_CODEX_SOURCE);
    expect(patched.providers[res.id]?.models).toBeUndefined();
  });

  test("saveProxySourceViaPaseoClient works without provider-accounts installed on target and invokes ensureRuntime", async () => {
    const ensureRuntime = vi.fn(async () => undefined);

    const res = await saveProxySourceViaPaseoClient(
      "srv_mac",
      "antigravity",
      { serverId: "srv_idc", hostLabel: "IDC US" },
      { enabled: true, ensureRuntime },
    );

    expect(ensureRuntime).toHaveBeenCalledTimes(1);
    expect(res.id).toBe("antigravity");
    const patched = mockClient.config.patch.mock.calls.at(-1)?.[0] as {
      providers: { antigravity: { command: string[] } };
    };
    expect(patched.providers.antigravity.command[0]).toBe("node");
    expect(patched.providers.antigravity.command[3]).toBe(LOAD_SSH_PROXY_LAUNCHER);
  });

  test("stageRuntimeBundleViaPaseoClient skips staging when plugin is enabled on target, and falls back to one-shot provider when no workspace exists", async () => {
    mockClient.config.get.mockResolvedValueOnce({
      config: {
        pluginsEnabled: true,
        plugins: { "provider-accounts": { enabled: true, path: "/opt/plugins/provider-accounts" } },
      },
    });
    await stageRuntimeBundleViaPaseoClient("srv_with_plugin", { version: "v1", gzipBase64: "abc" });
    expect(mockClient.config.patch).not.toHaveBeenCalled();

    let tempId = "";
    let nonce = "";
    mockClient.config.patch.mockImplementation(async (patch: Record<string, unknown>) => {
      const providers = patch.providers as Record<string, { env?: Record<string, string> }> | undefined;
      if (providers) {
        tempId = Object.keys(providers)[0] ?? "";
        nonce = providers[tempId]?.env?.PASEO_RT_NONCE ?? "";
      }
      return { config: {} };
    });
    mockClient.providers.snapshot.mockImplementation(async () => ({
      entries: [{ provider: tempId, status: "error", error: `PASEO_RT_OK:${nonce}` }],
    }));

    await stageRuntimeBundleViaPaseoClient("srv_no_plugin", { version: "v2", gzipBase64: "H4sIAAAAAAAA/w==" });
    expect(tempId).toMatch(/^paseo-rt-stage-/);
    expect(mockClient.config.patch).toHaveBeenCalledWith({ removeProviders: [tempId] });

    // forceWhenPluginEnabled still stages runtime when a remote host has an enabled (possibly older) plugin
    tempId = "";
    nonce = "";
    mockClient.config.get.mockResolvedValueOnce({
      config: {
        pluginsEnabled: true,
        plugins: { "provider-accounts": { enabled: true, path: "/opt/plugins/provider-accounts" } },
      },
    });
    await stageRuntimeBundleViaPaseoClient(
      "srv_with_plugin",
      { version: "v1", gzipBase64: "H4sIAAAAAAAA/w==" },
      { forceWhenPluginEnabled: true },
    );
    expect(tempId).toMatch(/^paseo-rt-stage-/);
    expect(mockClient.config.patch).toHaveBeenCalledWith({ removeProviders: [tempId] });
  });

  test("readRemoteAccountQuotaViaPaseoClient queries plugin host directly for bound Codex source and relays via remoteRelayQuotaRpc", async () => {
    const readLocalQuota = vi.fn(async () => ({
      status: "available" as const,
      remainingPct: 88,
      resetsAt: null,
    }));
    const readRemoteRelayQuota = vi.fn(async () => ({
      status: "available" as const,
      remainingPct: null,
      resetsAt: null,
      balances: [{ currency: "USD", amount: 12.5 }],
    }));

    const codexBound: ManagedAccount = {
      ...baseCodexAccount,
      id: "codex-from-idc",
      codexSource: { serverId: "srv_idc", providerId: "codex-official-1", hostLabel: "IDC US" },
    };
    const codexRes = await readRemoteAccountQuotaViaPaseoClient({
      serverId: "srv_mac",
      pluginHostId: "srv_idc",
      account: codexBound,
      readLocalQuota,
      readRemoteRelayQuota,
    });
    expect(readLocalQuota).toHaveBeenCalledWith({ provider: "codex-official-1" });
    expect(codexRes.remainingPct).toBe(88);

    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          "claude-relay-1": {
            env: {
              ANTHROPIC_BASE_URL: "https://relay.example.com",
              ANTHROPIC_AUTH_TOKEN: "sk-test-token",
            },
          },
        },
      },
    });
    const relayAccount = {
      id: "claude-relay-1",
      label: "Claude Relay",
      kind: "claude-relay",
      isBuiltin: false,
      enabled: true,
      providerStatus: "ready",
      authState: "api_key",
      baseUrl: "https://relay.example.com",
      models: [],
    } as unknown as ManagedAccount;
    const relayRes = await readRemoteAccountQuotaViaPaseoClient({
      serverId: "srv_mac",
      pluginHostId: "srv_idc",
      account: relayAccount,
      readLocalQuota,
      readRemoteRelayQuota,
    });
    expect(readRemoteRelayQuota).toHaveBeenCalledWith({
      kind: "claude-relay",
      antigravityMode: null,
      baseUrl: "https://relay.example.com",
      apiKey: "sk-test-token",
      proxyUrl: null,
    });
    expect(relayRes.balances?.[0]?.amount).toBe(12.5);
  });

  test("validateRemoteSshRoute validates clean inputs and rejects traversal paths", () => {
    expect(
      validateRemoteSshRoute({
        serverId: "srv_idc",
        sshHost: "idc-us",
        container: "paseo-daemon",
        containerUser: "paseo",
        containerHome: "/home/paseo",
        owner: "1000:1000",
      }),
    ).toMatchObject({ serverId: "srv_idc", sshHost: "idc-us", containerHome: "/home/paseo" });

    expect(() =>
      validateRemoteSshRoute({
        serverId: "srv_idc",
        sshHost: "idc-us",
        containerHome: "/home/../root",
      }),
    ).toThrow(/clean absolute path/);
  });

  test("listRemoteWorkspaces reads workspaceDirectory and projectRootPath and detects Windows forward slashes", async () => {
    mockClient.workspaces.list.mockResolvedValueOnce({
      entries: [{ id: "wks_win", workspaceDirectory: "D:/Projects/demo" }],
    });
    const list = await listRemoteWorkspaces(mockClient as never);
    expect(list).toEqual([{ id: "wks_win", cwd: "D:/Projects/demo" }]);
    expect(isWindowsRemoteConfig({}, list.map((w) => w.cwd))).toBe(true);
  });

  test("preparing an installed host does not cache a missing runtime across removal, and concurrent requests share one staging job", async () => {
    clearStagedRuntimeCache();
    const server = "standalone-migration";
    const bundle = { version: "release", gzipBase64: "H4sIAAAAAAAA/w==" };
    mockClient.config.get.mockResolvedValueOnce({
      config: {
        pluginsEnabled: true,
        plugins: { "provider-accounts": { enabled: true, path: "/fixture" } },
      },
    });
    await stageRuntimeBundleViaPaseoClient(server, bundle);
    expect(mockClient.config.patch).not.toHaveBeenCalled();
    let provider = "";
    let nonce = "";
    mockClient.config.patch.mockImplementation(async (patch: Record<string, unknown>) => {
      const providers = patch.providers as
        | Record<string, { env?: Record<string, string> }>
        | undefined;
      if (providers) {
        provider = Object.keys(providers)[0] ?? "";
        nonce = providers[provider]?.env?.PASEO_RT_NONCE ?? "";
      }
      return { config: {} };
    });
    mockClient.providers.snapshot.mockImplementation(async () => ({
      entries: [{ provider, status: "error", error: `PASEO_RT_OK:${nonce}` }],
    }));
    await Promise.all([
      stageRuntimeBundleViaPaseoClient(server, bundle),
      stageRuntimeBundleViaPaseoClient(server, bundle, { forceWhenPluginEnabled: true }),
      stageRuntimeBundleViaPaseoClient(server, bundle),
    ]);
    expect(mockClient.providers.snapshot).toHaveBeenCalledOnce();
    expect(mockClient.config.patch).toHaveBeenCalledWith({ removeProviders: [provider] });
  });

  test("overlapping checks respect a forced transfer and a failure never prevents retry", async () => {
    const server = "runtime-retry";
    const bundle = { version: "test", gzipBase64: "H4sIAAAAAAAA/w==" };
    const installed = {
      config: { pluginsEnabled: true, plugins: { "provider-accounts": { path: "/fixture" } } },
    };
    mockClient.config.get
      .mockResolvedValueOnce(installed)
      .mockRejectedValueOnce(new Error("transfer blocked"));
    const optOut = stageRuntimeBundleViaPaseoClient(server, bundle);
    const forced = stageRuntimeBundleViaPaseoClient(server, bundle, {
      forceWhenPluginEnabled: true,
    });
    await expect(optOut).resolves.toBeUndefined();
    await expect(forced).rejects.toThrow("transfer blocked");
    mockClient.config.get.mockResolvedValueOnce(installed);
    await expect(stageRuntimeBundleViaPaseoClient(server, bundle)).resolves.toBeUndefined();
    expect(mockClient.config.get).toHaveBeenCalledTimes(3);
    expect(mockClient.config.patch).not.toHaveBeenCalled();
  });

  test("different runtime versions serialize per host and other hosts proceed independently", async () => {
    const prepare = (server: string, version: string) =>
      stageRuntimeBundleViaPaseoClient(server, { version, gzipBase64: "H4sIAAAAAAAA/w==" });
    const installed = {
      config: { pluginsEnabled: true, plugins: { "provider-accounts": { path: "/fixture" } } },
    };
    let unblock!: () => void;
    const paused = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    mockClient.config.get
      .mockImplementationOnce(async () => {
        await paused;
        return installed;
      })
      .mockResolvedValueOnce(installed)
      .mockResolvedValueOnce(installed);
    const first = prepare("target-a", "old");
    const second = prepare("target-a", "new");
    await prepare("target-b", "new");
    expect(mockClient.config.get).toHaveBeenCalledTimes(2);
    unblock();
    await Promise.all([first, second]);
    expect(mockClient.config.get).toHaveBeenCalledTimes(3);
  });

  test("stageRuntimeBundleViaPaseoClient prefers one-shot provider even when workspaces exist", async () => {
    mockClient.workspaces.list.mockResolvedValue({
      entries: [{ id: "wks_mac", workspaceDirectory: "/Users/dong/app" }],
    });
    let tempId = "";
    let nonce = "";
    mockClient.config.patch.mockImplementation(async (patch: Record<string, unknown>) => {
      const providers = patch.providers as Record<string, { env?: Record<string, string> }> | undefined;
      if (providers) {
        tempId = Object.keys(providers)[0] ?? "";
        nonce = providers[tempId]?.env?.PASEO_RT_NONCE ?? "";
      }
      return { config: {} };
    });
    mockClient.providers.snapshot.mockImplementation(async () => ({
      entries: [{ provider: tempId, status: "error", error: `PASEO_RT_OK:${nonce}` }],
    }));

    await stageRuntimeBundleViaPaseoClient("srv_mac_ws", { version: "v3", gzipBase64: "H4sIAAAAAAAA/w==" });
    expect(mockClient.terminals.create).not.toHaveBeenCalled();
    expect(tempId).toMatch(/^paseo-rt-stage-/);
  });

  test("saveProxySourceViaPaseoClient hydrates Antigravity OAuth token, sets token-file flag, and reports missing route warning", async () => {
    const ensureRuntime = vi.fn(async () => undefined);
    const hydrateAntigravityAuth = vi.fn(async () => undefined);
    const ensureRoute = vi.fn(async () => ({ status: "missing" as const }));
    mockClient.providers.snapshot.mockResolvedValue({
      entries: [{ provider: "antigravity", status: "unavailable" }],
    });

    const res = await saveProxySourceViaPaseoClient(
      "srv_mac",
      "antigravity",
      { serverId: "srv_idc", hostLabel: "IDC US" },
      {
        enabled: true,
        ensureRuntime,
        ensureRoute,
        antigravityAuth: {
          tokenJson: JSON.stringify({ token: { refresh_token: "1//demo" } }),
          email: "demo@example.com",
        },
        hydrateAntigravityAuth,
      },
    );

    expect(ensureRuntime).toHaveBeenCalledTimes(1);
    expect(ensureRoute).toHaveBeenCalledTimes(1);
    expect(hydrateAntigravityAuth).toHaveBeenCalledTimes(1);
    expect(res.warning).toMatch(/no SSH route configured/i);
    const patched = mockClient.config.patch.mock.calls.at(-1)?.[0] as {
      providers: { antigravity: { env: Record<string, string> } };
    };
    expect(patched.providers.antigravity.env.PASEO_ANTIGRAVITY_USE_TOKEN_FILE).toBe("1");
    expect(JSON.stringify(patched)).not.toContain("1//demo");
  });

  test("listAccountsViaPaseoClient enables remote login/logout, heals stale wrappers, and stages runtime", async () => {
    const legacyCommand = [
      "node",
      "--input-type=module",
      "-e",
      "throw new Error('Enable the Provider Accounts plugin on the target host first.'); // ssh-proxy-launcher.mjs",
      "--",
      "--paseo-agent=antigravity",
      "acp",
      "--disable-telemetry",
    ];
    mockClient.config.get.mockResolvedValue({
      config: {
        pluginsEnabled: false,
        providers: {
          antigravity: {
            enabled: true,
            command: legacyCommand,
            env: {
              PASEO_PROXY_SOURCE_SERVER: "srv_idc",
              PASEO_PROXY_SOURCE_LABEL: "IDC US",
              PASEO_PROXY_SOURCE_AGENT: "antigravity",
            },
          },
        },
      },
    });
    mockClient.providers.snapshot.mockResolvedValue({
      entries: [{ provider: "antigravity", status: "ready", models: [] }],
    });

    const ensureRuntime = vi.fn(async () => undefined);
    const res = await listAccountsViaPaseoClient("srv_mac", { ensureRuntime, repair: true });

    expect(ensureRuntime).toHaveBeenCalledTimes(1);
    const agy = res.accounts.find((a) => a.id === "antigravity");
    expect(agy?.canLogin).toBe(true);
    expect(agy?.canLogout).toBe(true);

    const upgraded = upgradeStaleWrapperCommand(legacyCommand);
    expect(upgraded?.[3]).toBe(LOAD_SSH_PROXY_LAUNCHER);
    expect(upgraded?.slice(4)).toEqual(["--", "--paseo-agent=antigravity", "acp", "--disable-telemetry"]);
  });

  test("resolveRemoteBinary resolves built-in antigravity and stale antigravity command to agy", () => {
    expect(resolveRemoteBinary("antigravity", {})).toBe("agy");
    expect(
      resolveRemoteBinary("antigravity", {
        env: { PASEO_ORIGINAL_COMMAND: JSON.stringify(["antigravity", "acp"]) },
      }),
    ).toBe("agy");
  });

  test("ensureRemoteSshRouteViaPaseoClient probes SSH without failing on non-zero docker exec exit status", async () => {
    let tempId = "";
    let nonce = "";
    let script = "";
    mockClient.config.patch.mockImplementation(async (patch: Record<string, unknown>) => {
      const providers = patch.providers as
        | Record<string, { command?: string[]; env?: Record<string, string> }>
        | undefined;
      if (providers) {
        tempId = Object.keys(providers)[0] ?? "";
        nonce = providers[tempId]?.env?.PASEO_ROUTE_NONCE ?? "";
        script = providers[tempId]?.command?.[3] ?? "";
      }
      return { config: {} };
    });
    mockClient.providers.snapshot.mockImplementation(async () => {
      const payload = Buffer.from(
        JSON.stringify({
          status: "discovered",
          route: {
            serverId: "srv_idc",
            sshHost: "coolify-us",
            socksProxy: "socks5://127.0.0.1:17891",
          },
        }),
        "utf8",
      ).toString("base64");
      return {
        entries: [
          {
            provider: tempId,
            status: "error",
            error: `PASEO_ER_B:${nonce}:${payload}:PASEO_ER_E:${nonce}`,
          },
        ],
      };
    });

    const result = await ensureRemoteSshRouteViaPaseoClient("srv_mac", "srv_idc");
    expect(result).toEqual({
      status: "discovered",
      route: {
        serverId: "srv_idc",
        sshHost: "coolify-us",
        socksProxy: "socks5://127.0.0.1:17891",
      },
    });
    expect(script).toContain("|| true");
    expect(script).toContain(";; esac; done; true");
    expect(script).toContain("PASEO_CONT:");
    expect(script).toContain("lines.indexOf('PASEO_SSH_OK')");
    expect(script).toContain("response.includes(sourceServerId)");
    expect(script).not.toContain("working.length === 1");
    expect(script).not.toContain("res.status === 0 && out.includes('PASEO_SSH_OK')");
  });

  test("saveProxySourceViaPaseoClient falls back to direct mode on overseas hosts without SSH route", async () => {
    const ensureRuntime = vi.fn(async () => undefined);
    const hydrateAntigravityAuth = vi.fn(async () => undefined);
    const ensureRoute = vi.fn(async () => ({ status: "direct" as const }));
    mockClient.providers.snapshot.mockResolvedValue({
      entries: [{ provider: "antigravity", status: "ready", models: [] }],
    });

    const res = await saveProxySourceViaPaseoClient(
      "srv_overseas",
      "antigravity",
      { serverId: "srv_idc", hostLabel: "IDC US" },
      {
        enabled: true,
        ensureRuntime,
        ensureRoute,
        antigravityAuth: {
          tokenJson: JSON.stringify({ token: { refresh_token: "1//direct" } }),
          email: "demo@example.com",
        },
        hydrateAntigravityAuth,
      },
    );

    expect(ensureRoute).toHaveBeenCalledTimes(1);
    expect(hydrateAntigravityAuth).toHaveBeenCalledTimes(1);
    expect(res.warning).toBeUndefined();
    expect(res.label).toContain("Direct");
    const patched = mockClient.config.patch.mock.calls.at(-1)?.[0] as {
      providers: { antigravity: { command?: string[]; env: Record<string, string> } };
    };
    expect(patched.providers.antigravity.command?.[3]).toBe(LOAD_SSH_PROXY_LAUNCHER);
    expect(patched.providers.antigravity.env.PASEO_PROXY_SOURCE_SERVER).toBeUndefined();
    expect(patched.providers.antigravity.env.PASEO_ANTIGRAVITY_USE_TOKEN_FILE).toBe("1");
    expect(patched.providers.antigravity.env.SSH_CONNECTION).toBe("127.0.0.1 1 127.0.0.1 22");
  });

  test("upgrades bare zcode command and bootstraps WorkBuddy with domestic-launcher runtime", async () => {
    mockClient.config.get.mockResolvedValueOnce({
      config: {
        pluginsEnabled: false,
        providers: {
          zcode: {
            extends: "acp",
            enabled: true,
            command: ["zcode-acp-server", "server"],
            env: { PASEO_ACP_PRESET: "zcode" },
          },
        },
      },
    });
    mockClient.providers.snapshot.mockResolvedValue({
      entries: [{ provider: "zcode", status: "ready", models: [] }],
    });

    const ensureRuntime = vi.fn(async () => undefined);
    await listAccountsViaPaseoClient("srv_mac", { ensureRuntime, repair: true });

    expect(ensureRuntime).toHaveBeenCalledTimes(1);
    const upgradedPatch = mockClient.config.patch.mock.calls[0]?.[0] as {
      providers: { zcode: { command: string[] } };
    };
    expect(upgradedPatch.providers.zcode.command[0]).toBe("node");
    expect(isDomesticBootstrapCommand(upgradedPatch.providers.zcode.command, "zcode")).toBe(true);
    expect(upgradedPatch.providers.zcode.command[4]).toBe("zcode");

    vi.clearAllMocks();
    mockClient.config.get.mockResolvedValue({
      config: { pluginsEnabled: false, providers: {} },
    });
    mockClient.config.patch.mockResolvedValue({ config: { providers: {} } });
    mockClient.providers.refresh.mockResolvedValue(undefined);
    mockClient.providers.snapshot.mockResolvedValue({
      entries: [{ provider: "workbuddy", status: "ready", models: [{ id: "auto", label: "Auto" }] }],
    });
    mockClient.workspaces.list.mockResolvedValue({
      entries: [{ id: "wks_1", workspaceDirectory: "/home/paseo/app" }],
    });

    const ensureWorkBuddyRuntime = vi.fn(async () => undefined);
    await saveAccountViaPaseoClient(
      "srv_linux",
      {
        mode: "create",
        id: "workbuddy",
        kind: "domestic-acp",
        domesticPreset: "workbuddy",
        label: "WorkBuddy",
        enabled: true,
        reuseDesktopDir: true,
      },
      { allowUpsert: true, crossHostDeploy: true, ensureRuntime: ensureWorkBuddyRuntime },
    );

    expect(ensureWorkBuddyRuntime).toHaveBeenCalledTimes(1);
    const wbPatch = mockClient.config.patch.mock.calls.at(-1)?.[0] as {
      providers: { workbuddy: { command: string[] } };
    };
    expect(isDomesticBootstrapCommand(wbPatch.providers.workbuddy.command, "workbuddy")).toBe(true);
    expect(wbPatch.providers.workbuddy.command[4]).toBe("workbuddy");
  });

  test("readSourceAccountSecretsViaPaseoClient extracts credentials across relay, official, antigravity, and domestic-acp accounts", async () => {
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          "codex-relay-1": {
            env: {
              OPENAI_API_KEY: "sk-codex",
              PASEO_RELAY_CHECKIN_TOKEN: "chk-codex",
            },
          },
          "claude-relay-1": {
            env: {
              ANTHROPIC_AUTH_TOKEN: "sk-claude-relay",
              PASEO_RELAY_CHECKIN_TOKEN: "chk-claude",
            },
          },
          "claude-off": {
            env: {
              CLAUDE_CODE_OAUTH_TOKEN: "oauth-claude",
            },
          },
          "agy-key": {
            env: {
              GEMINI_API_KEY: "AIza-test",
            },
          },
          "agy-pool": {
            env: {
              ANTHROPIC_API_KEY: "sk-agy-pool",
              PASEO_RELAY_CHECKIN_TOKEN: "chk-agy",
            },
          },
          "custom-acp-1": {
            command: ["custom-cli", "acp"],
            env: {
              PASEO_ACP_TOKEN_ENV: "MY_CUSTOM_TOKEN",
              MY_CUSTOM_TOKEN: "tok-custom",
            },
          },
        },
      },
    });

    expect(
      await readSourceAccountSecretsViaPaseoClient("srv_src", "codex-relay-1", { kind: "codex-relay" }),
    ).toEqual({ apiKey: "sk-codex", relayCheckinToken: "chk-codex" });

    expect(
      await readSourceAccountSecretsViaPaseoClient("srv_src", "claude-relay-1", { kind: "claude-relay" }),
    ).toEqual({ apiKey: "sk-claude-relay", relayCheckinToken: "chk-claude" });

    expect(
      await readSourceAccountSecretsViaPaseoClient("srv_src", "claude-off", { kind: "claude-official" }),
    ).toEqual({ claudeOauthToken: "oauth-claude" });

    expect(
      await readSourceAccountSecretsViaPaseoClient("srv_src", "agy-key", {
        kind: "antigravity",
        antigravityMode: "api-key",
      }),
    ).toEqual({ apiKey: "AIza-test" });

    expect(
      await readSourceAccountSecretsViaPaseoClient("srv_src", "agy-pool", {
        kind: "antigravity",
        antigravityMode: "relay",
      }),
    ).toEqual({ apiKey: "sk-agy-pool", relayCheckinToken: "chk-agy" });

    expect(
      await readSourceAccountSecretsViaPaseoClient("srv_src", "custom-acp-1", {
        kind: "domestic-acp",
        domesticPreset: "custom-acp",
      }),
    ).toEqual({ apiKey: "tok-custom" });
  });

  test("creates an isolated official Antigravity Google OAuth account on a remote host without touching built-in", async () => {
    mockClient.config.get.mockResolvedValueOnce({
      config: {
        providers: {
          antigravity: { enabled: true },
        },
      },
    });
    const ensureRuntime = vi.fn().mockResolvedValue(undefined);
    const saved = await saveAccountViaPaseoClient(
      "srv_remote",
      {
        mode: "create",
        id: "antigravity-official-2",
        kind: "antigravity",
        antigravityMode: "google-oauth",
        label: "Antigravity (2号)",
        enabled: true,
      },
      { ensureRuntime },
    );

    expect(saved.id).toBe("antigravity-official-2");
    expect(ensureRuntime).toHaveBeenCalledTimes(1);
    const patched = mockClient.config.patch.mock.calls.at(-1)?.[0] as {
      providers: Record<
        string,
        { extends?: string; command?: string[]; env?: Record<string, string> }
      >;
    };
    expect(patched.providers.antigravity).toBeUndefined();
    const entry = patched.providers["antigravity-official-2"];
    expect(entry?.extends).toBe("acp");
    expect(entry?.env?.PASEO_ACCOUNT_KIND).toBe("antigravity-oauth");
    expect(entry?.env?.ANTIGRAVITY_HOME).toBe("~/.antigravity-official-2");
    expect(entry?.env?.PASEO_ANTIGRAVITY_USE_TOKEN_FILE).toBe("1");
    expect(entry?.env?.HOME).toBeUndefined();
    expect(entry?.command?.slice(-3)).toEqual(["--paseo-agent=antigravity", "acp", "--disable-telemetry"]);
  });

  test("deploys isolated antigravity-official cross-host to Windows with proxySource without overwriting built-in antigravity or leaking macOS path", async () => {
    mockClient.config.get.mockResolvedValueOnce({
      config: {
        providers: {
          antigravity: { enabled: true },
          "minimax-code-2": {
            extends: "acp",
            env: { MINIMAX_DATA_DIR: "C:\\Users\\11586\\.minimax-code-2" },
          },
        },
      },
    });
    mockClient.providers.snapshot.mockResolvedValueOnce({
      entries: [{ provider: "antigravity-official", status: "ready", enabled: true, models: [] }],
    });

    const ensureRuntime = vi.fn().mockResolvedValue(undefined);
    const hydrateAntigravityAuth = vi.fn().mockResolvedValue(undefined);
    const ensureRoute = vi.fn().mockResolvedValue({ status: "configured" as const });

    const saved = await saveAccountViaPaseoClient(
      "srv_win",
      {
        mode: "edit",
        id: "antigravity-official",
        kind: "antigravity",
        antigravityMode: "google-oauth",
        label: "Antigravity (官方独立号)",
        isolatedDir: "/Users/dong/.antigravity-official",
        proxySource: { serverId: "srv_mac", hostLabel: "Mac的Mac Mini" },
        enabled: true,
      },
      {
        allowUpsert: true,
        crossHostDeploy: true,
        ensureRuntime,
        ensureRoute,
        antigravityAuth: {
          tokenJson: JSON.stringify({ token: { refresh_token: "1//iso-tok" } }),
          email: "iso@example.com",
          authMethod: "consumer",
        },
        hydrateAntigravityAuth,
      },
    );

    expect(saved.id).toBe("antigravity-official");
    expect(saved.warning).toBeUndefined();
    expect(ensureRuntime).toHaveBeenCalledTimes(1);
    expect(ensureRoute).toHaveBeenCalledTimes(1);
    expect(hydrateAntigravityAuth).toHaveBeenCalledWith("C:\\Users\\11586\\.antigravity-official");

    const patched = mockClient.config.patch.mock.calls.at(-1)?.[0] as {
      providers: Record<
        string,
        { extends?: string; label?: string; command?: string[]; env?: Record<string, string> }
      >;
    };
    expect(patched.providers.antigravity).toBeUndefined();
    const entry = patched.providers["antigravity-official"];
    expect(entry?.extends).toBe("acp");
    expect(entry?.label).toBe("Antigravity (官方独立号)");
    expect(entry?.command?.[0]).toBe("node.exe");
    expect(entry?.env?.ANTIGRAVITY_HOME).toBe("C:\\Users\\11586\\.antigravity-official");
    expect(entry?.env?.PASEO_ACCOUNT_KIND).toBe("antigravity-oauth");
    expect(entry?.env?.PASEO_ACCOUNT_EMAIL).toBe("iso@example.com");
    expect(entry?.env?.PASEO_ACCOUNT_PLAN).toBe("Google personal");
    expect(entry?.env?.PASEO_PROXY_SOURCE_SERVER).toBe("srv_mac");
    expect(entry?.env?.PASEO_PROXY_SOURCE_LABEL).toBe("Mac的Mac Mini");
    expect(entry?.env?.PASEO_PROXY_SOURCE_AGENT).toBe("antigravity");

    // Verify listAccountsViaPaseoClient surfaces synced email and planType on the remote host.
    mockClient.config.get.mockResolvedValueOnce({
      config: {
        providers: {
          "antigravity-official": entry,
        },
      },
    });
    mockClient.providers.snapshot.mockResolvedValueOnce({
      entries: [{ provider: "antigravity-official", status: "ready", enabled: true, models: [] }],
    });
    mockClient.providers.snapshot.mockImplementationOnce(async () => {
      const patch = mockClient.config.patch.mock.calls.at(-1)?.[0] as {
        providers: Record<string, { env: { PASEO_AUTH_SYNC_NONCE: string } }>;
      };
      const [provider, { env }] = Object.entries(patch.providers)[0]!;
      expect(provider).toMatch(/^agy-auth-verify-/);
      return { entries: [{ provider, status: "error", error: `PASEO_AUTH_SYNC_OK:${env.PASEO_AUTH_SYNC_NONCE}` }] };
    });
    const listed = await listAccountsViaPaseoClient("srv_win", { repair: true });
    const remoteAgy = listed.accounts.find((a) => a.id === "antigravity-official");
    expect(remoteAgy?.accountEmail).toBe("iso@example.com");
    expect(remoteAgy?.planType).toBe("Google personal");
    expect(remoteAgy?.authSummary).toContain("iso@example.com");
  });

  test("deploys isolated antigravity-official in direct mode when target can reach upstream directly, and warns when SSH route is missing", async () => {
    mockClient.config.get.mockResolvedValueOnce({
      config: { providers: { antigravity: { enabled: true } } },
    });
    mockClient.providers.snapshot.mockResolvedValueOnce({
      entries: [{ provider: "antigravity-official", status: "ready", enabled: true, models: [] }],
    });

    const directSaved = await saveAccountViaPaseoClient(
      "srv_us",
      {
        mode: "edit",
        id: "antigravity-official",
        kind: "antigravity",
        antigravityMode: "google-oauth",
        label: "Antigravity (官方独立号)",
        proxySource: { serverId: "srv_mac", hostLabel: "Mac的Mac Mini" },
        enabled: true,
      },
      {
        allowUpsert: true,
        crossHostDeploy: true,
        ensureRuntime: vi.fn().mockResolvedValue(undefined),
        ensureRoute: vi.fn().mockResolvedValue({ status: "direct" as const }),
      },
    );
    expect(directSaved.id).toBe("antigravity-official");
    expect(directSaved.warning).toBeUndefined();
    const directPatch = mockClient.config.patch.mock.calls.at(-1)?.[0] as {
      providers: Record<string, { env?: Record<string, string> }>;
    };
    expect(directPatch.providers["antigravity-official"]?.env?.PASEO_PROXY_SOURCE_SERVER).toBeUndefined();

    mockClient.config.get.mockResolvedValueOnce({
      config: { providers: { antigravity: { enabled: true } } },
    });
    const missingSaved = await saveAccountViaPaseoClient(
      "srv_cn",
      {
        mode: "edit",
        id: "antigravity-official",
        kind: "antigravity",
        antigravityMode: "google-oauth",
        label: "Antigravity (官方独立号)",
        proxySource: { serverId: "srv_mac", hostLabel: "Mac的Mac Mini" },
        enabled: true,
      },
      {
        allowUpsert: true,
        crossHostDeploy: true,
        ensureRuntime: vi.fn().mockResolvedValue(undefined),
        ensureRoute: vi.fn().mockResolvedValue({ status: "missing" as const }),
      },
    );
    expect(missingSaved.id).toBe("antigravity-official");
    expect(missingSaved.warning).toContain("no SSH route configured");
    const missingPatch = mockClient.config.patch.mock.calls.at(-1)?.[0] as {
      providers: Record<string, { env?: Record<string, string> }>;
    };
    expect(missingPatch.providers["antigravity-official"]?.env?.PASEO_PROXY_SOURCE_SERVER).toBe("srv_mac");
  });

  test("never collides with reserved built-in IDs when allowUpsert deploys Chinese-labeled relays or isolated accounts", async () => {
    mockClient.config.get.mockResolvedValueOnce({
      config: { providers: { codex: { enabled: true } } },
    });
    const saved = await saveAccountViaPaseoClient(
      "srv_remote",
      {
        mode: "create",
        kind: "codex-relay",
        label: "Codex 中转（公司主机）",
        baseUrl: "https://relay.example.com/v1",
        apiKey: "sk-relay-123",
        models: [{ id: "gpt-5.4", label: "GPT-5.4", isDefault: true }],
      },
      { allowUpsert: true, crossHostDeploy: true },
    );
    expect(saved.id).toBe("codex-relay");
    const patched = mockClient.config.patch.mock.calls.at(-1)?.[0] as {
      providers: Record<string, { extends?: string; env?: Record<string, string> }>;
    };
    expect(patched.providers.codex).toBeUndefined();
    expect(patched.providers["codex-relay"]?.extends).toBe("codex");
  });

  test("readSourceAccountSecretsViaPaseoClient preserves relayCheckinUser and relayCheckinPath on deploy", async () => {
    mockClient.config.get.mockResolvedValueOnce({
      config: {
        providers: {
          "claude-relay-2": {
            extends: "claude",
            env: {
              ANTHROPIC_BASE_URL: "https://relay.example.com",
              ANTHROPIC_AUTH_TOKEN: "sk-claude-2",
              PASEO_RELAY_CHECKIN_TOKEN: "chk-tok-2",
              PASEO_RELAY_CHECKIN_USER: "10086",
              PASEO_RELAY_CHECKIN_PATH: "/api/user/checkin",
            },
          },
        },
      },
    });
    expect(
      await readSourceAccountSecretsViaPaseoClient("srv_src", "claude-relay-2", {
        kind: "claude-relay",
      }),
    ).toEqual({
      apiKey: "sk-claude-2",
      relayCheckinToken: "chk-tok-2",
      relayCheckinUser: "10086",
      relayCheckinPath: "/api/user/checkin",
    });
  });

  test("guards cross-OS CLAUDE_CONFIG_DIR and syncs account metadata for isolated claude-official and multi-account Codex sources", async () => {
    mockClient.config.get.mockResolvedValueOnce({
      config: {
        providers: {
          "claude-official-2": {
            extends: "claude",
            env: { CLAUDE_CONFIG_DIR: "/Users/dong/.claude-official-2" },
          },
          "minimax-code-2": {
            extends: "acp",
            env: { MINIMAX_DATA_DIR: "C:\\Users\\11586\\.minimax-code-2" },
          },
        },
      },
    });
    const claudeSaved = await saveAccountViaPaseoClient(
      "srv_win",
      {
        mode: "edit",
        id: "claude-official-2",
        kind: "claude-official",
        label: "Claude (2号)",
        isolatedDir: "/Users/dong/.claude-official-2",
        claudeOauthToken: "sk-ant-oat01-test",
      },
      {
        allowUpsert: true,
        crossHostDeploy: true,
        syncedAccountMeta: { email: "claude2@example.com", planType: "Max" },
      },
    );
    expect(claudeSaved.id).toBe("claude-official-2");
    const claudePatch = mockClient.config.patch.mock.calls.at(-1)?.[0] as {
      providers: Record<string, { env?: Record<string, string> }>;
    };
    expect(claudePatch.providers["claude-official-2"]?.env?.CLAUDE_CONFIG_DIR).toBe(
      "C:\\Users\\11586\\.claude-official-2",
    );
    expect(claudePatch.providers["claude-official-2"]?.env?.PASEO_ACCOUNT_EMAIL).toBe(
      "claude2@example.com",
    );
    expect(claudePatch.providers["claude-official-2"]?.env?.PASEO_ACCOUNT_PLAN).toBe("Max");

    mockClient.config.get.mockResolvedValueOnce({ config: { providers: {} } });
    const codex2Saved = await saveCodexSourceViaPaseoClient(
      "srv_win",
      { serverId: "srv_mac", providerId: "codex-official-2", hostLabel: "Mac Mini" },
      {
        id: "codex-official-2",
        label: "Codex (2号)",
        description: "",
        kind: "codex-official",
        extendsProvider: "codex",
        enabled: true,
        isBuiltin: false,
        canDelete: true,
        canLogin: true,
        supportsDeviceLogin: true,
        canLogout: true,
        authState: "logged_in",
        authSummary: "codex2@example.com · Pro",
        accountEmail: "codex2@example.com",
        planType: "Pro",
        isolatedDir: "/Users/dong/.codex-official-2",
        baseUrl: null,
        hasApiKey: false,
        maskedApiKey: null,
        proxyUrl: null,
        noProxy: null,
        disableWebSearch: false,
        models: [{ id: "gpt-5.4", label: "GPT-5.4", isDefault: true }],
        providerStatus: "ready",
        providerError: null,
      },
      { mode: "edit", id: "codex-official-2", kind: "codex-official", label: "Codex (2号)" },
      {
        ensureRuntime: vi.fn().mockResolvedValue(undefined),
        ensureRoute: async () => configuredCodexRoute("srv_mac"),
      },
    );
    expect(codex2Saved.id).toBe("codex-official-2-from-srv-mac");
    const codexPatch = mockClient.config.patch.mock.calls.at(-1)?.[0] as {
      providers: Record<string, { env?: Record<string, string> }>;
    };
    expect(codexPatch.providers[codex2Saved.id]?.env?.PASEO_ACCOUNT_EMAIL).toBe("codex2@example.com");
    expect(codexPatch.providers[codex2Saved.id]?.env?.PASEO_ACCOUNT_PLAN).toBe("Pro");
    expect((codexPatch.providers[codex2Saved.id] as { models?: unknown }).models).toBeUndefined();
  });

  test("saveCodexSourceViaPaseoClient ensures SSH route before patching, clears stale frozen models, and honors skipRefresh", async () => {
    const order: string[] = [];
    mockClient.config.get.mockResolvedValueOnce({
      config: {
        providers: {
          "codex-official-2-from-srv-idc": {
            extends: "codex",
            env: {
              PASEO_CODEX_SOURCE_SERVER: "srv_idc",
              PASEO_CODEX_SOURCE_PROVIDER: "codex-official-2",
              PASEO_CODEX_SOURCE_LABEL: "IDC US",
            },
            models: [{ id: "gpt-6.1-sol", label: "GPT-6.1-Sol" }],
          },
        },
      },
    });
    mockClient.config.patch.mockImplementation(async (patch: Record<string, unknown>) => {
      if ("removeProviders" in patch) order.push("removeProviders");
      if ("providers" in patch) order.push("patchProvider");
      return { config: {} };
    });
    const ensureRoute = vi.fn(async () => {
      order.push("ensureRoute");
      return {
        status: "discovered" as const,
        route: {
          serverId: "srv_idc",
          sshHost: "coolify-us",
          container: "paseo-agents",
          containerUser: "paseo",
          containerHome: "/home/paseo",
          volumeHome: "/var/lib/docker/volumes/paseo-agents_paseo-home/_data",
          owner: "1000:1000",
        },
      };
    });

    const saved = await saveCodexSourceViaPaseoClient(
      "srv_mac",
      { serverId: "srv_idc", providerId: "codex-official-2", hostLabel: "IDC US" },
      {
        ...baseCodexAccount,
        id: "codex-official-2",
        label: "Codex zhangjian",
        models: [{ id: "gpt-6.1-sol", label: "GPT-6.1-Sol" }],
      },
      { mode: "create", id: "codex-official-2", kind: "codex-official", label: "Codex zhangjian" },
      {
        ensureRuntime: vi.fn().mockResolvedValue(undefined),
        ensureRoute,
        skipRefresh: true,
      },
    );

    expect(saved.id).toBe("codex-official-2-from-srv-idc");
    expect(saved.label).toBe("Codex zhangjian · IDC US");
    expect(saved.warning).toBeUndefined();
    expect(order).toEqual(["ensureRoute", "removeProviders", "patchProvider"]);
    expect(mockClient.providers.refresh).not.toHaveBeenCalled();
    const providerPatch = mockClient.config.patch.mock.calls.at(-1)?.[0] as {
      providers: Record<string, { models?: unknown[] }>;
    };
    expect(providerPatch.providers[saved.id]?.models).toBeUndefined();
  });

  test("syncCodexSourceDependentsViaPaseoClient syncs metadata and refreshes only matching codex-source targets after login", async () => {
    const macClient = {
      config: {
        get: vi.fn().mockResolvedValue({
          config: {
            providers: {
              "codex-official-2-from-srv-idc": {
                extends: "codex",
                label: "Codex zhangjian · IDC US",
                env: {
                  PASEO_CODEX_SOURCE_SERVER: "srv_idc",
                  PASEO_CODEX_SOURCE_PROVIDER: "codex-official-2",
                  PASEO_CODEX_SOURCE_LABEL: "IDC US",
                },
              },
              "codex-other": {
                extends: "codex",
                env: {
                  PASEO_CODEX_SOURCE_SERVER: "srv_idc",
                  PASEO_CODEX_SOURCE_PROVIDER: "codex-official-1",
                  PASEO_CODEX_SOURCE_LABEL: "IDC US",
                },
              },
            },
          },
        }),
        patch: vi.fn().mockResolvedValue({ config: {} }),
      },
      providers: {
        snapshot: vi.fn().mockResolvedValue({
          entries: [{ provider: "codex-official-2-from-srv-idc", status: "ready" }],
        }),
        refresh: vi.fn().mockResolvedValue({}),
      },
    };
    const winClient = {
      config: {
        get: vi.fn().mockResolvedValue({
          config: {
            providers: {
              codex: {
                enabled: true,
                env: { CODEX_HOME: "C:\\Users\\demo\\.codex" },
              },
            },
          },
        }),
        patch: vi.fn().mockResolvedValue({ config: {} }),
      },
      providers: {
        refresh: vi.fn().mockResolvedValue({}),
      },
    };
    getPaseoClientMock.mockImplementation((serverId?: string) => {
      if (serverId === "srv_mac") return macClient as unknown as typeof mockClient;
      if (serverId === "srv_win") return winClient as unknown as typeof mockClient;
      return mockClient;
    });

    const result = await syncCodexSourceDependentsViaPaseoClient(
      "srv_idc",
      "codex-official-2",
      ["srv_idc", "srv_mac", "srv_win"],
      { meta: { email: "zhangjian@example.com", planType: "Business" } },
    );

    expect(result).toEqual({ refreshedHosts: ["srv_mac"], failedHosts: [] });
    expect(macClient.config.patch).toHaveBeenCalledWith({
      providers: {
        "codex-official-2-from-srv-idc": {
          extends: "codex",
          label: "Codex zhangjian · IDC US",
          env: {
            PASEO_CODEX_SOURCE_SERVER: "srv_idc",
            PASEO_CODEX_SOURCE_PROVIDER: "codex-official-2",
            PASEO_CODEX_SOURCE_LABEL: "IDC US",
            PASEO_ACCOUNT_EMAIL: "zhangjian@example.com",
            PASEO_ACCOUNT_PLAN: "Business",
          },
        },
      },
    });
    expect(macClient.providers.refresh).toHaveBeenCalledWith({
      providers: ["codex-official-2-from-srv-idc"],
    });
    expect(winClient.config.patch).not.toHaveBeenCalled();
    expect(winClient.providers.refresh).not.toHaveBeenCalled();
  });

  test("saves, lists and removes only the requested SSH route using a headless provider", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-route-ops-"));
    try {
      let entry: { provider: string; status: string; error: string };
      mockClient.config.patch.mockImplementation(
        async (patch: {
          providers?: Record<string, { command: string[]; env: Record<string, string> }>;
        }) => {
          if (patch.providers) {
            const [provider, spec] = Object.entries(patch.providers)[0];
            const script = spawnSync(process.execPath, spec.command.slice(1), {
              cwd: home,
              env: { ...spec.env, HOME: home, USERPROFILE: home, PASEO_HOME: home },
              timeout: 3000,
              encoding: "utf8",
            });
            entry = { provider, status: "error", error: script.stderr };
          }
          return { config: {} };
        },
      );
      mockClient.providers.snapshot.mockImplementation(async () => ({ entries: [entry] }));
      const retained = configuredCodexRoute("srv_retained").route;
      await saveSshRouteViaPaseoClient("target", retained);
      await saveSshRouteViaPaseoClient("target", configuredCodexRoute("srv_remove").route);
      await deleteSshRouteViaPaseoClient("target", "srv_remove");
      expect((await listSshRoutesViaPaseoClient("target")).routes).toEqual([retained]);
      const file = join(home, "plugin-data", "provider-accounts", "codex-source-routes.json");
      await writeFile(file, "[]");
      await expect(saveSshRouteViaPaseoClient("target", retained)).rejects.toThrow(
        "Invalid codex-source-routes.json",
      );
      expect(await readFile(file, "utf8")).toBe("[]");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("reports a missing SSH alias from a headless target without changing its Codex account", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-no-ssh-"));
    try {
      const script = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", ENSURE_ROUTE_ONESHOT_SCRIPT],
        {
          cwd: home,
          env: {
            HOME: home,
            USERPROFILE: home,
            PASEO_HOME: home,
            PASEO_ROUTE_SRC: "srv_source",
            PASEO_ROUTE_NONCE: "test",
            PASEO_ROUTE_CODEX: "1",
          },
          timeout: 3000,
          encoding: "utf8",
        },
      );
      const match = script.stderr.match(/PASEO_ER_B:test:([a-zA-Z0-9+/=]+):PASEO_ER_E:test/);
      expect(match, script.stderr).toBeTruthy();
      const result = JSON.parse(Buffer.from(match![1], "base64").toString("utf8"));
      expect(result).toEqual({ status: "missing", reason: "no-alias" });
      await expect(
        saveCodexSourceViaPaseoClient(
          "srv_target",
          { serverId: "srv_source", hostLabel: "IDC", providerId: baseCodexAccount.id },
          baseCodexAccount,
          { mode: "edit", kind: "codex-official", label: "Codex", overwriteTargetBuiltin: true },
          { targetLabel: "Aliyun", ensureRoute: async () => result },
        ),
      ).rejects.toThrow("Aliyun has no SSH alias for IDC");
      expect(mockClient.config.patch).not.toHaveBeenCalled();
      await expect(
        readFile(join(home, "plugin-data", "provider-accounts", "codex-source-routes.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test.each(["{", "[]", "null"])(
    "keeps invalid SSH route data %s untouched during discovery",
    async (raw) => {
      const home = await mkdtemp(join(tmpdir(), "paseo-bad-routes-"));
      try {
        const dir = join(home, "plugin-data", "provider-accounts");
        await mkdir(dir, { recursive: true });
        const file = join(dir, "codex-source-routes.json");
        await writeFile(file, raw);
        const run = new Function(
          "require",
          "process",
          "payload",
          "return (async () => {" + ENSURE_ROUTE_TERMINAL_SCRIPT + "})()",
        );
        await expect(
          run(
            createRequire(import.meta.url),
            { env: { PASEO_HOME: home } },
            {
              sourceServerId: "srv_source",
              requireCodexContainer: true,
            },
          ),
        ).rejects.toThrow();
        expect(await readFile(file, "utf8")).toBe(raw);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  test.each([
    ["srv_other", false, "missing"],
    ["srv_source_extra", false, "missing"],
    ["srv_source", true, "missing"],
    ["srv_other", true, "missing"],
    ["", true, "missing"],
    ["srv_source", false, "discovered"],
    [
      "srv_source\r\nPASEO_CONT:app:srv_source:paseo:/home/paseo:1000:1000:/home/paseo=/data,",
      true,
      "discovered",
    ],
  ] as const)(
    "validates the source identity and required metadata before saving %s (container %s)",
    async (identity, requireCodexContainer, status) => {
      const home = await mkdtemp(join(tmpdir(), "paseo-route-identity-"));
      try {
        await mkdir(join(home, ".ssh"));
        await writeFile(join(home, ".ssh", "config"), "Host candidate\n");
        const routeDir = join(home, "plugin-data", "provider-accounts");
        await mkdir(routeDir, { recursive: true });
        const file = join(routeDir, "codex-source-routes.json");
        const original = { srv_saved: { sshHost: "saved" } };
        await writeFile(file, JSON.stringify(original));
        const load = createRequire(import.meta.url);
        const fakeRequire = (id: string) => {
          if (id === "os") return { homedir: () => home };
          if (id === "child_process") return { execFile: vi.fn() };
          if (id === "util")
            return {
              promisify: () => async () => ({
                stdout: identity ? "PASEO_SSH_OK\r\n" + identity + "\r\n" : "",
              }),
            };
          if (id === "net")
            return {
              createConnection: () => ({
                setTimeout() {},
                removeAllListeners() {},
                destroy() {},
                on() {},
                once(event: string, cb: () => void) {
                  if (event === "error") cb();
                },
              }),
            };
          if (id === "https") return {};
          return load(id);
        };
        const run = new Function(
          "require",
          "process",
          "payload",
          "return (async () => {" + ENSURE_ROUTE_TERMINAL_SCRIPT + "})()",
        );
        const result = await run(
          fakeRequire,
          { env: { PASEO_HOME: home } },
          {
            sourceServerId: "srv_source",
            requireCodexContainer,
          },
        );
        expect(result.status).toBe(status);
        if (status === "missing" && requireCodexContainer) {
          const reason = {
            srv_source: "incomplete",
            srv_other: "source-mismatch",
            "": "ssh-failed",
          };
          expect(result.reason).toBe(reason[identity as keyof typeof reason]);
        }
        const routes = JSON.parse(await readFile(file, "utf8"));
        expect(routes.srv_saved).toEqual(original.srv_saved);
        if (status === "missing") expect(routes).toEqual(original);
        else expect(routes.srv_source.sshHost).toBe("candidate");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  test("Docker route discovery scripts inspect server-id owner via stat and self-heal mismatched root containerUser", () => {
    for (const script of [ENSURE_ROUTE_TERMINAL_SCRIPT, ENSURE_ROUTE_ONESHOT_SCRIPT]) {
      expect(script).toContain("stat -c %U:%u:%g");
      expect(script).toContain("!(r.containerUser === 'root' && r.containerHome !== '/root')");
      expect(script).toContain("ch=${sf%/.paseo/server-id}");
    }
  });

  test("saveCodexSourceViaPaseoClient upgrades an unauthenticated same-ID local Codex stub in-place and removes duplicate suffixed entry", async () => {
    mockClient.config.get.mockResolvedValueOnce({
      config: {
        providers: {
          "codex-official-2": {
            extends: "codex",
            label: "Codex zhangjian",
            description: "Isolated official Codex account (/Users/dong/.codex-official-2)",
            env: {
              CODEX_HOME: "/Users/dong/.codex-official-2",
              NO_PROXY: "localhost,127.0.0.1",
            },
            enabled: true,
          },
          "codex-official-2-from-srv-idc": {
            extends: "codex",
            label: "Codex zhangjian · Source",
            env: {
              PASEO_CODEX_SOURCE_SERVER: "srv_idc",
              PASEO_CODEX_SOURCE_PROVIDER: "codex-official-2",
              PASEO_CODEX_SOURCE_LABEL: "Source",
            },
            enabled: true,
          },
        },
      },
    });
    const inspectLocalCodexAuth = vi.fn().mockResolvedValue({ hasAuth: false, email: null });

    const saved = await saveCodexSourceViaPaseoClient(
      "srv_mac",
      { serverId: "srv_idc", providerId: "codex-official-2", hostLabel: "Source" },
      {
        ...baseCodexAccount,
        id: "codex-official-2",
        label: "Codex zhangjian",
        accountEmail: "zhangjian@wisdomisp.com",
        planType: "self_serve_business_prolite",
      },
      { mode: "edit", id: "codex-official-2", kind: "codex-official", label: "Codex zhangjian" },
      {
        ensureRuntime: vi.fn().mockResolvedValue(undefined),
        ensureRoute: vi.fn().mockResolvedValue({
          status: "existing" as const,
          route: {
            serverId: "srv_idc",
            sshHost: "coolify-us",
            container: "paseo-agents",
            containerUser: "paseo",
            containerHome: "/home/paseo",
            volumeHome: "/var/lib/docker/volumes/paseo-agents_paseo-home/_data",
            owner: "1000:1000",
          },
        }),
        inspectLocalCodexAuth,
      },
    );

    expect(inspectLocalCodexAuth).toHaveBeenCalledWith("/Users/dong/.codex-official-2");
    expect(saved.id).toBe("codex-official-2");
    expect(saved.label).toBe("Codex zhangjian · Source");
    expect(mockClient.config.patch).toHaveBeenNthCalledWith(1, {
      removeProviders: ["codex-official-2", "codex-official-2-from-srv-idc"],
    });
    const providerPatch = mockClient.config.patch.mock.calls[1]?.[0] as {
      providers: Record<string, { command: string[]; env: Record<string, string> }>;
    };
    expect(providerPatch.providers["codex-official-2"]?.command[3]).toBe(LOAD_CODEX_SOURCE);
    expect(providerPatch.providers["codex-official-2"]?.env).toEqual({
      PASEO_CODEX_SOURCE_SERVER: "srv_idc",
      PASEO_CODEX_SOURCE_PROVIDER: "codex-official-2",
      PASEO_CODEX_SOURCE_LABEL: "Source",
      PASEO_CODEX_SOURCE_FOR_BUILTIN: "0",
      PASEO_CODEX_CAPACITY_FALLBACK: "1",
      PASEO_ACCOUNT_EMAIL: "zhangjian@wisdomisp.com",
      PASEO_ACCOUNT_PLAN: "self_serve_business_prolite",
    });
    expect(providerPatch.providers["codex-official-2"]?.env?.CODEX_HOME).toBeUndefined();
    expect(mockClient.providers.refresh).toHaveBeenCalledWith({
      providers: ["codex-official-2"],
    });
  });

  test("saveCodexSourceViaPaseoClient preserves a different signed-in local same-ID Codex account and uses the suffixed ID", async () => {
    mockClient.config.get.mockResolvedValueOnce({
      config: {
        providers: {
          "codex-official-2": {
            extends: "codex",
            label: "Other Local Codex",
            env: {
              CODEX_HOME: "/Users/dong/.codex-official-2",
            },
            enabled: true,
          },
        },
      },
    });
    const inspectLocalCodexAuth = vi.fn().mockResolvedValue({
      hasAuth: true,
      email: "someone-else@example.com",
    });

    const saved = await saveCodexSourceViaPaseoClient(
      "srv_mac",
      { serverId: "srv_idc", providerId: "codex-official-2", hostLabel: "Source" },
      {
        ...baseCodexAccount,
        id: "codex-official-2",
        label: "Codex zhangjian",
        accountEmail: "zhangjian@wisdomisp.com",
      },
      { mode: "edit", id: "codex-official-2", kind: "codex-official", label: "Codex zhangjian" },
      {
        ensureRuntime: vi.fn().mockResolvedValue(undefined),
        ensureRoute: async () => configuredCodexRoute("srv_idc"),
        inspectLocalCodexAuth,
      },
    );

    expect(saved.id).toBe("codex-official-2-from-srv-idc");
    expect(mockClient.config.patch).toHaveBeenCalledTimes(1);
    const providerPatch = mockClient.config.patch.mock.calls[0]?.[0] as {
      providers: Record<string, { env: Record<string, string> }>;
    };
    expect(providerPatch.providers["codex-official-2-from-srv-idc"]?.env.PASEO_CODEX_SOURCE_FOR_BUILTIN).toBe("0");
    expect(providerPatch.providers["codex-official-2"]).toBeUndefined();
  });

  test("saveCodexSourceViaPaseoClient with overwriteTargetBuiltin also repairs an unauthenticated same-ID local Codex stub", async () => {
    mockClient.config.get.mockResolvedValueOnce({
      config: {
        providers: {
          codex: {
            enabled: true,
          },
          "codex-official-2": {
            extends: "codex",
            label: "Codex zhangjian",
            env: {
              CODEX_HOME: "C:\\Users\\11586\\.codex-official-2",
            },
            enabled: true,
          },
          "codex-official-2-from-srv-idc": {
            extends: "codex",
            label: "Codex zhangjian · Source",
            env: {
              PASEO_CODEX_SOURCE_SERVER: "srv_idc",
              PASEO_CODEX_SOURCE_PROVIDER: "codex-official-2",
              PASEO_CODEX_SOURCE_LABEL: "Source",
            },
            enabled: true,
          },
        },
      },
    });
    const inspectLocalCodexAuth = vi.fn().mockResolvedValue({ hasAuth: false, email: null });

    const saved = await saveCodexSourceViaPaseoClient(
      "srv_win",
      { serverId: "srv_idc", providerId: "codex-official-2", hostLabel: "Source" },
      {
        ...baseCodexAccount,
        id: "codex-official-2",
        label: "Codex zhangjian",
        accountEmail: "zhangjian@wisdomisp.com",
      },
      {
        mode: "edit",
        id: "codex-official-2",
        kind: "codex-official",
        label: "Codex zhangjian",
        overwriteTargetBuiltin: true,
      },
      {
        ensureRuntime: vi.fn().mockResolvedValue(undefined),
        ensureRoute: async () => configuredCodexRoute("srv_idc"),
        inspectLocalCodexAuth,
      },
    );

    expect(saved.id).toBe("codex");
    expect(mockClient.config.patch).toHaveBeenNthCalledWith(1, {
      removeProviders: ["codex", "codex-official-2", "codex-official-2-from-srv-idc"],
    });
    const providerPatch = mockClient.config.patch.mock.calls[1]?.[0] as {
      providers: Record<string, { env: Record<string, string> }>;
    };
    expect(providerPatch.providers.codex?.env.PASEO_CODEX_SOURCE_FOR_BUILTIN).toBe("1");
    expect(providerPatch.providers["codex-official-2"]?.env.PASEO_CODEX_SOURCE_FOR_BUILTIN).toBe("0");
    expect(providerPatch.providers["codex-official-2"]?.env.CODEX_HOME).toBeUndefined();
    expect(mockClient.providers.refresh).toHaveBeenCalledWith({
      providers: ["codex", "codex-official-2"],
    });
  });

  test("persists, reads, and syncs PASEO_ACCOUNT_PLAN_EXPIRES_AT across remote hosts and codex-source deploys", async () => {
    const expiryIso = "2027-01-04T03:30:00.000Z";
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          "claude-relay-1": {
            extends: "claude",
            label: "Relay Pro",
            enabled: true,
            env: {
              ANTHROPIC_BASE_URL: "https://relay.example.com",
              ANTHROPIC_AUTH_TOKEN: "sk-relay-secret",
              PASEO_ACCOUNT_PLAN_EXPIRES_AT: expiryIso,
            },
          },
        },
      },
    });
    mockClient.providers.snapshot.mockResolvedValue({
      entries: [{ provider: "claude-relay-1", status: "ready", models: [] }],
    });

    const listed = await listAccountsViaPaseoClient("srv_remote");
    const relayAccount = listed.accounts.find((a) => a.id === "claude-relay-1");
    expect(relayAccount?.planExpiresAt).toBe(expiryIso);
    expect(relayAccount?.planExpiresAtSource).toBe("manual");

    await saveAccountViaPaseoClient("srv_remote", {
      mode: "edit",
      id: "claude-relay-1",
      kind: "claude-relay",
      label: "Relay Pro",
      baseUrl: "https://relay.example.com",
      planExpiresAt: "2027-02-10T08:45:00.000Z",
    });
    const savedPatch = mockClient.config.patch.mock.calls.at(-1)?.[0] as {
      providers: Record<string, { env: Record<string, string> }>;
    };
    expect(savedPatch.providers["claude-relay-1"]?.env.PASEO_ACCOUNT_PLAN_EXPIRES_AT).toBe(
      "2027-02-10T08:45:00.000Z",
    );
  });
});

test("ignores archived workspaces and stale source paths for deployment", async () => {
  const { detectRemoteIsWindows } = await import("./remote-exec");
  mockClient.workspaces.list.mockResolvedValue({
    entries: [
      { id: "old", workspaceDirectory: "C:/removed", archivedAt: "2025-01-01" },
      { id: "active", workspaceDirectory: "/home/dev" },
    ],
  });
  expect(await listRemoteWorkspaces(mockClient as never)).toEqual([
    { id: "active", cwd: "/home/dev" },
  ]);
  expect(
    await detectRemoteIsWindows(mockClient as never, {
      providers: { old: { command: ["node.exe"] } },
    }),
  ).toBe(false);
});

describe("compact wire snapshots and transient host disconnects", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getPaseoClientMock.mockImplementation(() => mockClient);
    mockClient.config.get.mockResolvedValue({ config: { providers: {} } });
    mockClient.config.patch.mockResolvedValue({ config: { providers: {} } });
    mockClient.providers.refresh.mockResolvedValue({});
    mockClient.providers.snapshot.mockResolvedValue({ entries: [] });
    mockClient.workspaces.list.mockResolvedValue({ entries: [] });
  });

  test("extractProviderSnapshotEntries expands Paseo App wire compactSnapshot payloads", () => {
    const entries = extractProviderSnapshotEntries({
      entries: [],
      fetchedAt: { codex: "2026-12-15T01:59:40.000Z" },
      compactSnapshot: {
        entries: [
          {
            provider: "codex",
            status: "ready",
            enabled: true,
            models: [{ id: "gpt-5.4", label: "GPT-5.4", thinkingSet: 0 }],
          },
          {
            provider: "paseo-route-ensure-abc",
            status: "error",
            error: "PASEO_ER_B:nonce:eyJzdGF0dXMiOiJleGlzdGluZyJ9:PASEO_ER_E:nonce",
          },
        ],
        thinkingSets: [
          {
            options: [{ id: "high", label: "High", isDefault: true }],
            defaultOptionId: "high",
          },
        ],
      },
    });

    expect(entries).toEqual([
      {
        provider: "codex",
        status: "ready",
        enabled: true,
        fetchedAt: "2026-12-15T01:59:40.000Z",
        models: [
          {
            provider: "codex",
            id: "gpt-5.4",
            label: "GPT-5.4",
            thinkingOptions: [{ id: "high", label: "High", isDefault: true }],
            defaultThinkingOptionId: "high",
          },
        ],
      },
      {
        provider: "paseo-route-ensure-abc",
        status: "error",
        error: "PASEO_ER_B:nonce:eyJzdGF0dXMiOiJleGlzdGluZyJ9:PASEO_ER_E:nonce",
      },
    ]);
  });

  test("ensureRemoteSshRouteViaPaseoClient succeeds on a headless host with compactSnapshot wire payloads", async () => {
    mockClient.config.get.mockResolvedValue({ config: { providers: {} } });
    mockClient.workspaces.list.mockResolvedValue({ entries: [] });

    let lastTempId = "";
    let lastNonce = "";
    mockClient.config.patch.mockImplementation(
      async (patch: { providers?: Record<string, { env?: Record<string, string> }> }) => {
        if (patch.providers) {
          const [id, cfg] = Object.entries(patch.providers)[0] ?? [];
          if (id) {
            lastTempId = id;
            lastNonce = cfg?.env?.PASEO_ROUTE_NONCE ?? "";
          }
        }
        return { config: { providers: {} } };
      },
    );
    mockClient.providers.refresh.mockResolvedValue({});
    mockClient.providers.snapshot.mockImplementation(async () => {
      const payloadB64 = Buffer.from(
        JSON.stringify({
          status: "existing",
          route: {
            serverId: "srv_source",
            sshHost: "coolify-us",
            container: "paseo-agents",
            containerUser: "paseo",
            containerHome: "/home/paseo",
            volumeHome: "/var/lib/docker/volumes/paseo/_data",
            owner: "1000:1000",
          },
        }),
        "utf8",
      ).toString("base64");
      return {
        entries: [],
        compactSnapshot: {
          entries: [
            {
              provider: lastTempId,
              status: "error",
              error: `PASEO_ER_B:${lastNonce}:${payloadB64}:PASEO_ER_E:${lastNonce}`,
            },
          ],
          thinkingSets: [],
        },
      };
    });

    const res = await ensureRemoteSshRouteViaPaseoClient("srv_headless", "srv_source", {
      requireCodexContainer: true,
      retryDelaysMs: [0],
    });

    expect(res.status).toBe("existing");
    expect(res.route?.sshHost).toBe("coolify-us");
    expect(res.route?.container).toBe("paseo-agents");
    expect(mockClient.terminals.create).not.toHaveBeenCalled();
  });

  test("ensureRemoteSshRouteViaPaseoClient retries transient disconnects and does not mask persistent disconnect as missing", async () => {
    mockClient.config.get.mockResolvedValue({ config: { providers: {} } });
    mockClient.workspaces.list.mockResolvedValue({ entries: [] });

    let attempts = 0;
    getPaseoClientMock.mockImplementation(() => {
      attempts += 1;
      if (attempts <= 2) {
        throw new Error("Paseo host is disconnected: srv_desktop");
      }
      return mockClient;
    });

    let lastTempId = "";
    let lastNonce = "";
    mockClient.config.patch.mockImplementation(
      async (patch: { providers?: Record<string, { env?: Record<string, string> }> }) => {
        if (patch.providers) {
          const [id, cfg] = Object.entries(patch.providers)[0] ?? [];
          if (id) {
            lastTempId = id;
            lastNonce = cfg?.env?.PASEO_ROUTE_NONCE ?? "";
          }
        }
        return { config: { providers: {} } };
      },
    );
    mockClient.providers.snapshot.mockImplementation(async () => {
      const payloadB64 = Buffer.from(
        JSON.stringify(configuredCodexRoute("srv_source")),
        "utf8",
      ).toString("base64");
      return {
        entries: [],
        compactSnapshot: {
          entries: [
            {
              provider: lastTempId,
              status: "error",
              error: `PASEO_ER_B:${lastNonce}:${payloadB64}:PASEO_ER_E:${lastNonce}`,
            },
          ],
          thinkingSets: [],
        },
      };
    });

    const recovered = await ensureRemoteSshRouteViaPaseoClient("srv_desktop", "srv_source", {
      requireCodexContainer: true,
      retryDelaysMs: [0, 0, 0],
    });
    expect(recovered.status).toBe("existing");
    expect(attempts).toBeGreaterThanOrEqual(3);

    getPaseoClientMock.mockImplementation(() => {
      throw new Error("Paseo host is disconnected: srv_desktop");
    });
    await expect(
      ensureRemoteSshRouteViaPaseoClient("srv_desktop", "srv_source", {
        requireCodexContainer: true,
        retryDelaysMs: [0],
      }),
    ).rejects.toThrow("Paseo host is disconnected: srv_desktop");
  });

  test("listSshRoutesViaPaseoClient falls back to one-shot provider on headless hosts with compactSnapshot", async () => {
    mockClient.config.get.mockResolvedValue({ config: { providers: {} } });
    mockClient.workspaces.list.mockResolvedValue({ entries: [] });

    let lastTempId = "";
    let lastNonce = "";
    mockClient.config.patch.mockImplementation(
      async (patch: { providers?: Record<string, { env?: Record<string, string> }> }) => {
        if (patch.providers) {
          const [id, cfg] = Object.entries(patch.providers)[0] ?? [];
          if (id) {
            lastTempId = id;
            lastNonce = cfg?.env?.PASEO_LR_NONCE ?? "";
          }
        }
        return { config: { providers: {} } };
      },
    );
    mockClient.providers.snapshot.mockImplementation(async () => {
      const payloadB64 = Buffer.from(
        JSON.stringify({
          filePath: "/home/paseo/.paseo/plugin-data/provider-accounts/codex-source-routes.json",
          routes: [configuredCodexRoute("srv_source").route],
        }),
        "utf8",
      ).toString("base64");
      return {
        entries: [],
        compactSnapshot: {
          entries: [
            {
              provider: lastTempId,
              status: "error",
              error: `PASEO_LR_B:${lastNonce}:${payloadB64}:PASEO_LR_E:${lastNonce}`,
            },
          ],
          thinkingSets: [],
        },
      };
    });

    const listed = await listSshRoutesViaPaseoClient("srv_headless");
    expect(listed.routes).toHaveLength(1);
    expect(listed.routes[0]?.serverId).toBe("srv_source");
    expect(mockClient.terminals.create).not.toHaveBeenCalled();
  });

  test("stageRuntimeBundleViaPaseoClient reads compactSnapshot and recovers from mid-chunk transient disconnect", async () => {
    clearStagedRuntimeCache();
    mockClient.config.get.mockResolvedValue({ config: { providers: {} } });
    mockClient.workspaces.list.mockResolvedValue({ entries: [] });

    const removedBatches: string[][] = [];
    let currentTempId = "";
    let currentEnv: Record<string, string> = {};
    let failChunkOnce = true;

    mockClient.config.patch.mockImplementation(
      async (patch: {
        providers?: Record<string, { env?: Record<string, string> }>;
        removeProviders?: string[];
      }) => {
        if (patch.removeProviders) {
          removedBatches.push(patch.removeProviders);
        }
        if (patch.providers) {
          const [id, cfg] = Object.entries(patch.providers)[0] ?? [];
          if (id) {
            currentTempId = id;
            currentEnv = cfg?.env ?? {};
          }
        }
        return { config: { providers: {} } };
      },
    );

    mockClient.providers.snapshot.mockImplementation(async () => {
      if (currentTempId.startsWith("paseo-rt-check-")) {
        return {
          entries: [],
          compactSnapshot: {
            entries: [
              {
                provider: currentTempId,
                status: "error",
                error: `PASEO_RT_NEED:${currentEnv.PASEO_RT_NONCE}`,
              },
            ],
            thinkingSets: [],
          },
        };
      }
      if (currentEnv.PASEO_RT_IDX === "0" && failChunkOnce) {
        failChunkOnce = false;
        throw new Error("Paseo connection changed; call getPaseoClient again");
      }
      const isFinal = currentEnv.PASEO_RT_FINAL === "1";
      const marker = isFinal
        ? `PASEO_RT_OK:${currentEnv.PASEO_RT_NONCE}`
        : `PASEO_RT_PART_OK:${currentEnv.PASEO_RT_NONCE}:${currentEnv.PASEO_RT_IDX}`;
      return {
        entries: [],
        compactSnapshot: {
          entries: [{ provider: currentTempId, status: "error", error: marker }],
          thinkingSets: [],
        },
      };
    });

    await stageRuntimeBundleViaPaseoClient(
      "srv_desktop",
      { version: "1.3.6-test", gzipBase64: "A".repeat(45_000) },
      { forceWhenPluginEnabled: true, retryDelaysMs: [0, 0] },
    );

    expect(failChunkOnce).toBe(false);
    expect(mockClient.terminals.create).not.toHaveBeenCalled();
    expect(removedBatches.length).toBeGreaterThanOrEqual(2);
  });

  test("saveCodexSourceViaPaseoClient recovers from initial and mid-flight disconnects while preserving PASEO_ORIGINAL_COMMAND", async () => {
    const initialConfig = {
      providers: {
        codex: {
          enabled: true,
          command: ["/usr/local/bin/codex", "app-server"],
          env: { NO_PROXY: "localhost" },
        },
      },
    };
    mockClient.config.get.mockResolvedValue({ config: initialConfig });
    mockClient.workspaces.list.mockResolvedValue({ entries: [] });

    let getClientCalls = 0;
    let failOnPatch = true;
    getPaseoClientMock.mockImplementation(() => {
      getClientCalls += 1;
      if (getClientCalls === 1) {
        throw new Error("Paseo host is disconnected: srv_desktop");
      }
      return mockClient;
    });

    mockClient.config.patch.mockImplementation(
      async (patch: { providers?: Record<string, unknown> }) => {
        if (patch.providers && failOnPatch) {
          failOnPatch = false;
          throw new Error("Paseo client is released");
        }
        return { config: initialConfig };
      },
    );
    mockClient.providers.refresh.mockResolvedValue({});
    mockClient.providers.snapshot.mockResolvedValue({
      entries: [],
      compactSnapshot: {
        entries: [
          { provider: "codex", status: "ready", models: [{ id: "gpt-5.4", label: "GPT-5.4" }] },
        ],
        thinkingSets: [],
      },
    });

    const saved = await saveCodexSourceViaPaseoClient(
      "srv_desktop",
      { serverId: "srv_source", providerId: "codex-official-1", hostLabel: "Source" },
      baseCodexAccount,
      {
        mode: "edit",
        id: "codex-official-1",
        kind: "codex-official",
        label: "Codex Official 1",
        overwriteTargetBuiltin: true,
      },
      {
        ensureRuntime: vi.fn().mockResolvedValue(undefined),
        ensureRoute: async () => configuredCodexRoute("srv_source"),
        retryDelaysMs: [0, 0, 0],
      },
    );

    expect(saved.id).toBe("codex");
    expect(saved.warning).toBeUndefined();
    expect(failOnPatch).toBe(false);
    const providerWriteCall = mockClient.config.patch.mock.calls.find((call) =>
      Boolean((call[0] as { providers?: unknown })?.providers),
    );
    const codexPatch = (
      providerWriteCall?.[0] as { providers?: { codex?: { env?: Record<string, string> } } }
    )?.providers?.codex;
    expect(codexPatch?.env?.PASEO_ORIGINAL_COMMAND).toBe(
      JSON.stringify(["/usr/local/bin/codex", "app-server"]),
    );
  });

  test("listAccountsViaPaseoClient parses models and status from compactSnapshot wire payloads", async () => {
    mockClient.config.get.mockResolvedValue({
      config: {
        providers: {
          codex: { enabled: true },
        },
      },
    });
    mockClient.providers.snapshot.mockResolvedValue({
      entries: [],
      fetchedAt: { codex: "2026-12-15T02:00:00.000Z" },
      compactSnapshot: {
        entries: [
          {
            provider: "codex",
            status: "ready",
            enabled: true,
            models: [{ id: "gpt-5.4", label: "GPT-5.4", thinkingSet: 0 }],
          },
        ],
        thinkingSets: [
          {
            options: [{ id: "medium", label: "Medium", isDefault: true }],
            defaultOptionId: "medium",
          },
        ],
      },
    });

    const listed = await listAccountsViaPaseoClient("srv_remote");
    const codex = listed.accounts.find((a) => a.id === "codex");
    expect(codex?.providerStatus).toBe("ready");
    expect(codex?.models).toEqual([
      expect.objectContaining({
        id: "gpt-5.4",
        label: "GPT-5.4",
        thinkingOptions: [{ id: "medium", label: "Medium", isDefault: true }],
      }),
    ]);
  });
});
