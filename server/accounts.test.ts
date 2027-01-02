import { probeAccountQuota } from "./remote-quota-probe.mjs";
import {
  codexPoolMembers,
  readCodexAccountQuota,
  readCodexQuota,
  summarizeCodexQuota,
} from "./codex-quota";
import {
  fetchCodexLiveSubscription,
  parseCodexAccountsCheckPayload,
  parseCodexSubscriptionPayload,
} from "./codex-subscription";
import { resetPlanExpiryCacheForTest } from "./plan-expiry-cache";
import { readAccountQuota } from "./account-quota";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, test, vi } from "vitest";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  ANTIGRAVITY_BUILTIN_MODEL_OVERRIDES,
  canonicalAcpProgram,
  classifyProviderMeta,
  deploymentCommand,
  DOMESTIC_ACP_PRESETS,
  domesticActionCommand,
  domesticLaunchCommand,
  formatModelsText,
  inferModelThinkingOptions,
  isLegacyNpxQoderCommand,
  isSocksProxyUrl,
  LOAD_SSH_PROXY_LAUNCHER,
  maskSecret,
  mergeNoProxyValues,
  normalizePortableAcpCommand,
  normalizeProxyAddress,
  parseModelsText,
  readProxySourceBinding,
  slugifyProviderId,
  summarizeThinkingOptions,
  toLoopbackProxyUrl,
  tokenizeCommandString,
} from "../shared/contracts";
import {
  antigravityCommandNeedsAcpHeal,
  applyProxyEnv,
  classifyProvider,
  discoverRelayModels,
  detectLanIps,
  ensureAntigravityCommandHealed,
  ensureProviderIsolatedDirsOnDisk,
  extractCodexAuthSummary,
  extractCodexTomlBaseUrl,
  findInstalledQoderExecutable,
  resolvePaseoExecutable,
  healMissingAccountDirs,
  listAccounts,
  readAccountProviders,
  logoutAccount,
  normalizeAntigravityDirectCommand,
  parseDiscoveredModelsPayload,
  parseQoderStatusOutput,
  refreshLocalUsageCache,
  sanitizeAgentCreateConfigForThinking,
  sanitizeCodexCreateConfigForFlex,
  saveAccount,
  suggestNextProviderId,
  testProxyConnectivity,
  updateCodexTomlBaseUrl,
  type RawProviderConfig,
} from "./accounts";
import {
  detectAwaitingAuthCode,
  extractAuthUrl,
  extractDeviceCode,
  LoginManager,
  normalizeSubmittedAuthCode,
  prepareLoginChildEnv,
  stripAnsi,
} from "./login-manager";
import { deleteSshRoute, listSshRoutes, saveSshRoute } from "./ssh-routes";
import { CodexModelMonitor } from "./codex-model-monitor";

const execFileAsync = promisify(execFile);

describe("account model catalogs", () => {
  test("only preserves the local Codex launcher and home while editing the same endpoint", async ({ onTestFinished }) => {
    const id = "local-model";
    const home = await mkdtemp(path.join(os.tmpdir(), "paseo-local-home-"));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    const command = ["node", "/runtime/codex-local.mjs", "/bin/codex.js"];
    const env = {
      OPENAI_BASE_URL: "http://127.0.0.1:21438/v1",
      OPENAI_API_KEY: "local-key",
      CODEX_HOME: home,
    };
    const models = [{ id: "qwen4-35b-a3b-compact", label: "Qwen4", isDefault: true }];
    const providers: Record<string, RawProviderConfig> = { [id]: { extends: "codex", command, env, models, label: "Strata" } };
    const patch = vi.fn(async (update: { providers?: Record<string, RawProviderConfig>; removeProviders?: string[] }) => {
      for (const key of update.removeProviders ?? []) delete providers[key];
      Object.assign(providers, update.providers);
    });
    const paseo = {
      config: { get: async () => ({ config: { providers } }), patch },
      providers: { refresh: async () => ({}), snapshot: async () => ({ entries: [] }) },
    } as unknown as PluginHandlerContext["paseo"];
    const input = { id, mode: "edit" as const, kind: "codex-relay" as const, label: "Local Strata", models };
    await saveAccount(paseo, { ...input, baseUrl: env.OPENAI_BASE_URL });
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch).toHaveBeenCalledWith({
      providers: { [id]: expect.objectContaining({ command, env: expect.objectContaining(env) }) },
    });
    await saveAccount(paseo, { ...input, baseUrl: "https://relay.example/v1", apiKey: "remote-key" });
    const relay = providers[id];
    expect(relay.command).toBeUndefined();
    expect(relay.env?.CODEX_HOME).toBeUndefined();
  });

  test("quick listing reads relay settings and auth files without repairs, CLI checks, LAN or subscription probes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-quick-list-"));
    const missingDir = path.join(root, "uninitialized");
    const connect = vi.spyOn(net, "createConnection");
    try {
      await writeFile(
        path.join(root, "settings.json"),
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: "https://relay.example",
            ANTHROPIC_API_KEY: "secret-relay-key",
          },
        }),
      );
      await writeFile(
        path.join(root, "config.toml"),
        'openai_base_url = "https://codex.example/v1"\n',
      );
      await writeFile(
        path.join(root, "auth.json"),
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: { access_token: "secret-access-token" },
        }),
      );
      const providers = {
        claude: { env: { CLAUDE_CONFIG_DIR: root } },
        codex: { env: { CODEX_HOME: root } },
        personal: { extends: "codex", env: { CODEX_HOME: root } },
        pending: { extends: "claude", env: { CLAUDE_CONFIG_DIR: missingDir } },
        unsynced: {
          extends: "acp",
          env: {
            PASEO_ACCOUNT_KIND: "antigravity-oauth",
            PASEO_ANTIGRAVITY_PROVIDER_ID: "invalid/id",
            ANTIGRAVITY_HOME: missingDir,
          },
        },
      };
      const get = vi.fn(async () => ({ config: { providers } }));
      const snapshot = vi.fn(async () => ({ entries: [] }));
      const refresh = vi.fn(async () => ({}));
      const fetchCodexSubscription = vi.fn(async () => ({ subscription: null }));
      const paseo = {
        config: { get },
        providers: { snapshot, refresh },
      } as unknown as PluginHandlerContext["paseo"];
      const result = await listAccounts(paseo, {
        quick: true,
        refreshExpiry: true,
        fetchCodexSubscription,
      });
      const byId = Object.fromEntries(result.accounts.map((account) => [account.id, account]));
      expect(byId.claude).toMatchObject({
        kind: "claude-relay",
        builtinRelaySource: "config-file",
        hasApiKey: true,
      });
      expect(byId.codex).toMatchObject({ kind: "codex-relay", builtinRelaySource: "config-file" });
      expect(byId.personal).toMatchObject({ kind: "codex-official", authState: "logged_in" });
      expect(byId.pending).toMatchObject({ authState: "unknown" });
      expect(byId.unsynced).toMatchObject({ kind: "antigravity", providerError: null });
      expect(JSON.stringify(result)).not.toContain("secret-");
      expect(result.network).toBeUndefined();
      expect(existsSync(missingDir)).toBe(false);
      expect(get).toHaveBeenCalledTimes(1);
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(refresh).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      expect(fetchCodexSubscription).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("full account reads bound optional discovery and recover compact snapshots after reload", async () => {
    const snapshot = vi.fn()
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({
        entries: [],
        compactSnapshot: {
          entries: [{ provider: "custom", status: "ready", models: [{ id: "sample" }] }],
        },
      });
    const providers = { custom: { extends: "acp" } };
    const paseo = {
      config: { get: async () => ({ config: { providers } }) },
      providers: { snapshot },
    } as unknown as PluginHandlerContext["paseo"];
    vi.useFakeTimers();
    try {
      const pending = readAccountProviders(paseo);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await Promise.race([pending, Promise.resolve("stalled")])).toMatchObject({
        rawProviders: providers,
        hasSnapshot: false,
      });
      const result = await readAccountProviders(paseo);
      expect(result.snapshotMap.get("custom")).toMatchObject({
        status: "ready",
        models: [{ id: "sample", provider: "custom" }],
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("quick listing shows configuration after 2.5s without a provider snapshot and recovers on a later read", async () => {
    const providers = {
      healthy: { extends: "claude", env: { ANTHROPIC_BASE_URL: "https://relay.example" } },
    };
    const snapshot = vi
      .fn()
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockRejectedValueOnce(new Error("provider snapshot failed"))
      .mockResolvedValueOnce({ entries: [{ provider: "healthy", status: "ready" }] });
    const paseo = {
      config: { get: async () => ({ config: { providers } }) },
      providers: { snapshot },
    } as unknown as PluginHandlerContext["paseo"];
    vi.useFakeTimers();
    try {
      const pending = listAccounts(paseo, { quick: true });
      await vi.advanceTimersByTimeAsync(2_500);
      expect(await pending).toMatchObject({
        remoteCapability: "config-only",
        accounts: [{ id: "healthy", providerStatus: "unavailable" }],
      });
      const failed = await listAccounts(paseo, { quick: true });
      expect(failed.remoteCapability).toBe("config-only");
      const recovered = await listAccounts(paseo, { quick: true });
      expect(recovered.remoteCapability).toBeUndefined();
      expect(recovered.accounts[0]?.providerStatus).toBe("ready");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("directory and OAuth repair failures stay on their cards and do not repeat a stable host snapshot", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-account-isolation-"));
    try {
      const file = path.join(root, "private-path");
      await writeFile(file, "not a directory");
      const providers = {
        blocked: {
          extends: "codex",
          env: { CODEX_HOME: path.join(file, "profile"), OPENAI_BASE_URL: "https://relay.example" },
        },
        unsynced: {
          extends: "acp",
          env: {
            PASEO_ACCOUNT_KIND: "antigravity-oauth",
            PASEO_ANTIGRAVITY_PROVIDER_ID: "invalid/id",
            ANTIGRAVITY_HOME: root,
          },
        },
        healthy: {
          extends: "claude",
          env: { ANTHROPIC_BASE_URL: "https://relay.example", ANTHROPIC_API_KEY: "test-only" },
        },
      };
      const get = vi.fn(async () => ({ config: { providers } }));
      const snapshot = vi.fn(async () => ({ entries: [{ provider: "healthy", status: "ready" }] }));
      const paseo = {
        config: { get },
        providers: { snapshot },
      } as unknown as PluginHandlerContext["paseo"];
      const { accounts } = await listAccounts(paseo);
      const byId = Object.fromEntries(accounts.map((account) => [account.id, account]));
      expect(byId.healthy).toMatchObject({ providerStatus: "ready", authState: "api_key" });
      expect(byId.blocked).toMatchObject({
        kind: "codex-relay",
        baseUrl: "https://relay.example",
        providerStatus: "error",
        providerError: "Could not prepare the account directory. Check the path and permissions.",
      });
      expect(byId.unsynced).toMatchObject({
        kind: "antigravity",
        isolatedDir: root,
        providerStatus: "error",
        authState: "unknown",
        providerError: "Could not verify this account. Check its configuration and refresh.",
      });
      expect(get).toHaveBeenCalledTimes(1);
      expect(snapshot).toHaveBeenCalledTimes(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a Codex source binding only confirms sign-in when the provider is ready", async () => {
    const linked = {
      extends: "codex",
      env: {
        PASEO_CODEX_SOURCE_SERVER: "source",
        PASEO_CODEX_SOURCE_PROVIDER: "codex",
        PASEO_CODEX_SOURCE_LABEL: "Source",
      },
    };
    const providers = {
      linked,
      failed: linked,
      pending: linked,
      absent: linked,
      off: { ...linked, enabled: false },
    };
    const paseo = {
      config: { get: async () => ({ config: { providers } }) },
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "linked", status: "ready" },
            { provider: "failed", status: "error", error: "Missing SSH route" },
            { provider: "pending", status: "loading" },
            { provider: "off", status: "ready" },
          ],
        }),
      },
    } as unknown as PluginHandlerContext["paseo"];
    const { accounts } = await listAccounts(paseo);
    expect(Object.fromEntries(accounts.map((a) => [a.id, a.authState]))).toEqual({
      linked: "logged_in",
      failed: "unknown",
      pending: "unknown",
      absent: "unknown",
      off: "unknown",
    });
    expect(accounts.find((a) => a.id === "failed")?.providerError).toBe("Missing SSH route");
  });

  test("uses the matching local API credential and never forwards it to a new endpoint", async () => {
    const env = { OPENAI_BASE_URL: "https://relay.example/v1", OPENAI_API_KEY: "saved-key" };
    const config = { providers: { custom: { env } } };
    const paseo = { config: { get: async () => ({ config }) } } as unknown as PluginHandlerContext["paseo"];
    const fetch = vi.fn(async () => Response.json({ data: [{ id: "alpha" }, { id: "alpha" }, "beta"] }));
    vi.stubGlobal("fetch", fetch);
    const input = { existingProviderId: "custom", kind: "codex-relay" as const, baseUrl: env.OPENAI_BASE_URL };
    try {
      await expect(discoverRelayModels(paseo, { ...input, baseUrl: "https://wrong.example" })).rejects.toThrow("new Base URL");
      const result = await discoverRelayModels(paseo, input);
      expect(result.models.map(m => m.id)).toEqual(["alpha", "beta"]);
      expect(fetch).toHaveBeenCalledExactlyOnceWith("https://relay.example/v1/models", expect.objectContaining({
        redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer saved-key" }),
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("scheduled Codex model checks", () => {
  test("compares successful catalogs every five hours, retains the baseline on failure and stops on unload", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "paseo-models-"));
    const config = {
      providers: {
        codex: { enabled: false },
        isolated: { extends: "codex" },
        disabled: { extends: "codex", enabled: false },
        claude: {},
      },
    };
    const refresh = vi.fn().mockResolvedValue({ acknowledged: true });
    const snapshot = vi.fn().mockResolvedValue({
      entries: [{ provider: "isolated", status: "ready", models: [{ id: "gpt-existing" }] }],
    });
    const patch = vi.fn();
    const paseo = {
      config: { get: async () => ({ config }), patch },
      providers: { refresh, snapshot },
    } as unknown as PluginHandlerContext["paseo"];
    const fiveHours = 5 * 60 * 60 * 1000;
    const monitor = new CodexModelMonitor(home);
    vi.useFakeTimers();
    try {
      monitor.attachPaseo(paseo);
      await monitor.start();
      await vi.advanceTimersToNextTimerAsync();
      await monitor.check();
      expect(monitor.newModels("isolated")).toEqual([]);
      expect(refresh).toHaveBeenCalledExactlyOnceWith({ providers: ["isolated"] });

      await vi.advanceTimersByTimeAsync(fiveHours - 1);
      expect(refresh).toHaveBeenCalledTimes(1);
      snapshot.mockResolvedValueOnce({ entries: [{ provider: "isolated", status: "error" }] });
      await vi.advanceTimersByTimeAsync(1);
      await monitor.check();
      expect(refresh).toHaveBeenCalledTimes(2);

      snapshot.mockResolvedValue({
        entries: [
          {
            provider: "isolated",
            status: "ready",
            models: [{ id: "gpt-new" }, { id: "gpt-existing" }],
          },
        ],
      });
      await vi.advanceTimersByTimeAsync(fiveHours);
      await monitor.check();
      expect(monitor.newModels("isolated")).toEqual(["gpt-new"]);
      expect(patch).not.toHaveBeenCalled();
      monitor.dispose();
      await vi.advanceTimersByTimeAsync(fiveHours);
      expect(refresh).toHaveBeenCalledTimes(3);
    } finally {
      monitor.dispose();
      vi.useRealTimers();
      await rm(home, { recursive: true, force: true });
    }
  });

  test("resumes the five-hour schedule without an open UI and reports new relay models separately from pinned models", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "paseo-models-"));
    const config = {
      agents: {
        providers: {
          codex: { enabled: false },
          relay: {
            extends: "codex",
            env: { OPENAI_BASE_URL: "https://relay.example/v1", OPENAI_API_KEY: "test-only" },
            models: [{ id: "gpt-old", label: "Old", isDefault: true }],
          },
        },
      },
    };
    const file = path.join(home, "config.json");
    await writeFile(file, JSON.stringify(config));
    let models = ["gpt-old"];
    const fetchModels = vi.fn(async () => Response.json({ data: models.map((id) => ({ id })) }));
    vi.stubGlobal("fetch", fetchModels);
    vi.useFakeTimers();
    const first = new CodexModelMonitor(home);
    const restarted = new CodexModelMonitor(home);
    try {
      await first.start();
      await vi.advanceTimersToNextTimerAsync();
      await first.check();
      first.dispose();
      expect(fetchModels).toHaveBeenCalledExactlyOnceWith(
        "https://relay.example/v1/models",
        expect.anything(),
      );

      const hour = 60 * 60 * 1000;
      await vi.advanceTimersByTimeAsync(2 * hour);
      await restarted.start();
      models = ["gpt-old", "gpt-next", "claude-other"];
      await vi.advanceTimersByTimeAsync(3 * hour - 1);
      expect(fetchModels).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await restarted.check();
      expect(fetchModels).toHaveBeenCalledTimes(2);
      expect(restarted.newModels("relay")).toEqual(["gpt-next"]);
      const stored = await readFile(
        path.join(home, "plugin-data", "provider-accounts", "codex-models.json"),
        "utf8",
      );
      expect(stored).not.toContain("test-only");
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual(config);

      await vi.advanceTimersByTimeAsync(5 * hour);
      await restarted.check();
      expect(restarted.newModels("relay")).toEqual([]);
    } finally {
      first.dispose();
      restarted.dispose();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      await rm(home, { recursive: true, force: true });
    }
  });
});

test("discovers Windows launchers from the app directory, a sibling of PASEO_HOME, and vendor directories", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-win-discovery-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const local = path.join(root, "local");
  const home = path.join(root, "managed", "profiles");
  const direct = path.join(local, "Paseo", "npm-global", "paseo.cmd");
  const sibling = path.join(root, "managed", "Paseo", "npm-global", "paseo.cmd");
  const vendorQoder = path.join(local, "ExampleVendor", "Paseo", "providers", "qoder", "qoder.cmd");
  const vendorPaseo = path.join(local, "ExampleVendor", "Paseo", "npm-global", "paseo.cmd");
  try {
    for (const file of [direct, sibling, vendorQoder, vendorPaseo]) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "");
    }
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    vi.stubEnv("LOCALAPPDATA", local);
    vi.stubEnv("APPDATA", path.join(root, "roaming"));
    vi.stubEnv("PATH", "");
    vi.stubEnv("PASEO_HOME", home);
    vi.stubEnv("PASEO_BIN", undefined);
    vi.stubEnv("PASEO_INSTALL_DIR", path.join(local, "ExampleVendor", "Paseo"));
    expect(resolvePaseoExecutable()).toBe(vendorPaseo);
    vi.stubEnv("PASEO_INSTALL_DIR", "relative");
    expect(resolvePaseoExecutable()).toBe(direct);
    await rm(direct);
    expect(resolvePaseoExecutable()).toBe(sibling);
    await rm(sibling);
    expect(resolvePaseoExecutable()).toBe(vendorPaseo);
    expect(findInstalledQoderExecutable()).toBe(vendorQoder);
    vi.stubEnv("LOCALAPPDATA", path.join(root, "missing"));
    expect(resolvePaseoExecutable()).toBe("paseo");
  } finally {
    Object.defineProperty(process, "platform", platform);
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

describe("ACP account deployment", () => {
  test("copies a ZCode model key from a registered source to the plugin's own host", async () => {
    const { deployAcpKey } = await import("./deploy-acp-key");
    const command = ["npx", "-y", "zcode-acp-server@0.88.1", "server"];
    const provider = { extends: "acp", command };
    const source = {
      config: { get: async () => ({ config: { providers: {
        zcode: { ...provider, env: { ZCODE_CODING_PLAN_API_KEY: "test-model-key", OTHER_TOKEN: "unrelated" } },
      } } }) },
      dispose: vi.fn(),
    };
    const target = {
      config: {
        get: async () => ({ config: { providers: { zcode: provider } } }),
        patch: vi.fn(async () => undefined),
      },
      hosts: { client: vi.fn(async () => source) },
    };
    await deployAcpKey(target as unknown as PluginHandlerContext["paseo"], "zcode", null, "source");
    expect(target.hosts.client).toHaveBeenCalledExactlyOnceWith("source");
    expect(source.dispose).toHaveBeenCalledOnce();
    expect(target.config.patch).toHaveBeenCalledExactlyOnceWith({
      providers: { zcode: { env: { ZCODE_CODING_PLAN_API_KEY: "test-model-key" } } },
    });
  });

  test("sends only the selected model key through the registered target", async () => {
    const { deployAcpKey } = await import("./deploy-acp-key");
    const home = await mkdtemp(path.join(os.tmpdir(), "paseo-dsh-test-"));
    const patches: unknown[] = [];
    let released = false;
    const target = {
      config: {
        get: async () => ({ config: { providers: { harness: { extends: "acp", command: ["dsh"] } } } }),
        patch: async (patch: unknown) => patches.push(patch),
      },
      dispose: async () => { released = true; },
    };
    const source = {
      config: { get: async () => ({ config: { providers: { harness: {
        extends: "acp", command: ["/test/bin/dsh"], env: { DSH_HOME: home },
      } } } }) },
      hosts: { client: async (id: string) => { expect(id).toBe("target"); return target; } },
    };
    try {
      await writeFile(path.join(home, ".env"), "DEEPSEEK_API_KEY=test-model-key\nOTHER_TOKEN=unrelated");
      await deployAcpKey(source as unknown as PluginHandlerContext["paseo"], "harness", "target");
      expect(patches).toEqual([{ providers: { harness: { env: { DEEPSEEK_API_KEY: "test-model-key" } } } }]);
      expect(released).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

test("custom ACP keeps the source account directory and reads back only masked keys", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-account-"));
  const providers: Record<string, RawProviderConfig> = {
    harness: { extends: "acp", command: ["/somewhere/dsh", "--profile", "acp"], env: { DSH_HOME: dir } },
    sample: { extends: "acp", command: ["another-agent"] },
  };
  const paseo = {
    config: {
      get: async () => ({ config: { providers } }),
      patch: async (patch: { providers: Record<string, RawProviderConfig> }) => Object.assign(providers, patch.providers),
    },
    providers: { snapshot: async () => ({ entries: [{provider: "sample", status: "ready", enabled: true}] }), refresh: async () => {} },
  } as unknown as PluginHandlerContext["paseo"];
  try {
    for (const [id, tokenName] of [["harness", "DEEPSEEK_API_KEY"], ["sample", "SAMPLE_API_KEY"]]) {
      const input = {
        mode: "edit" as const, kind: "domestic-acp" as const, domesticPreset: "custom-acp" as const,
        label: id, id, apiKey: "unit-test-credential-value",
        ...(id === "sample" && { customTokenEnv: tokenName }),
      };
      const { account } = await saveAccount(paseo, input);
      expect(account.customTokenEnv).toBe(tokenName);
      expect(account.hasApiKey).toBe(true);
      expect(JSON.stringify(account)).not.toContain(input.apiKey);
      expect(providers[id].env?.[tokenName]).toBe(input.apiKey);
      expect(account.isolatedDir).toBe(id === "harness" ? dir : null);
      expect(providers[id].env?.QWEN_DIR).toBeUndefined();
    }
    delete providers.sample.env!.SAMPLE_API_KEY;
    const withoutKey = await saveAccount(paseo, {
      mode: "edit", kind: "domestic-acp", domesticPreset: "custom-acp", id: "sample", label: "sample",
    });
    expect(withoutKey.account.providerStatus).toBe("ready");
    expect(withoutKey.account.authState).toBe("unknown");
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

describe("shared helpers", () => {
  test("masks secrets safely without leaking middle bytes", () => {
    expect(maskSecret("fixture-secret-12345")).toBe("fixtur•••2345");
    expect(maskSecret("short")).toBe("sh***");
    expect(maskSecret("")).toBeNull();
    expect(maskSecret(undefined)).toBeNull();
  });

  test("slugifies labels into valid Paseo provider IDs", () => {
    expect(slugifyProviderId("Codex Official 2", "codex-official")).toBe("codex-official-2");
    expect(slugifyProviderId("官方2号", "codex-official")).toBe("codex-official-2");
    expect(slugifyProviderId("中文名称", "claude-relay")).toBe("claude-relay");
  });

  test("tokenizes command strings with quotes cleanly", () => {
    expect(tokenizeCommandString('"/Applications/WorkBuddy.app/cli/codebuddy" --acp')).toEqual([
      "/Applications/WorkBuddy.app/cli/codebuddy",
      "--acp",
    ]);
  });

  test("parses and formats multiline model specs", () => {
    const models = parseModelsText("gpt-6-astra | GPT 6 Astra\ngpt-6.1-sol\n");
    expect(models).toEqual([
      { id: "gpt-6-astra", label: "GPT 6 Astra", isDefault: true },
      { id: "gpt-6.1-sol", label: "gpt-6.1-sol" },
    ]);
    expect(formatModelsText(models)).toBe("gpt-6-astra | GPT 6 Astra\ngpt-6.1-sol");
  });
});

describe.each(["local", "remote"])("official Codex account quotas with a %s login", (mode) => {
  async function probe(script: string, fetchMock: typeof fetch) {
    const home = await mkdtemp(path.join(os.tmpdir(), "codex-read-"));
    try {
      await writeFile(
        path.join(home, "auth.json"),
        JSON.stringify({ tokens: { access_token: "test-token", account_id: "team-1" } }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const codex = {
        command: [process.execPath, "-e", script, "--"],
        env: { CODEX_HOME: home },
      };
      return mode === "local"
        ? await readCodexAccountQuota("codex", { codex })
        : await probeAccountQuota({
            providerId: "codex",
            account: { kind: "codex-official", authState: "logged_in" },
            config: codex,
          });
    } finally {
      vi.unstubAllGlobals();
      await rm(home, { recursive: true, force: true });
    }
  }

  const cli = (initial: number | null) => String.raw`
    let refresh = false;
    require("node:readline").createInterface({input:process.stdin}).on("line", line => {
      const {id, method, params} = JSON.parse(line);
      if (!id) return;
      if (method === "account/read") refresh = params.refreshToken;
      const result = id === 1 ? {} : id === 2 ? {account:{type:"chatgpt"}}
        : {rateLimits:{primary:{usedPercent:refresh ? 100 : ${initial}}}};
      console.log(JSON.stringify({id, result}));
    });
  `;

  test("a subscription 401 cannot replace a successful quota read", async () => {
    const result = await probe(cli(23), async () => new Response(null, { status: 401 }));
    expect(result).toMatchObject({ status: "available", remainingPct: 77 });
  });

  test("refreshes once when usage itself rejects the token", async () => {
    let attempts = 0;
    const result = await probe(cli(null), async (url) => {
      if (String(url).endsWith("/wham/usage")) attempts++;
      return new Response(null, { status: 401 });
    });
    expect(result).toMatchObject({ status: "exhausted", remainingPct: 0 });
    expect(attempts).toBe(1);
  });

  test.each([403, 429])("does not repeat a usage %i or invent a balance", async (status) => {
    let attempts = 0;
    const result = await probe("process.exit(1)", async (url) => {
      if (String(url).endsWith("/wham/usage")) attempts++;
      return new Response(null, { status });
    });
    expect(result).toEqual({
      status: status === 403 ? "unavailable" : "unknown",
      ...(status === 429 ? { failure: "rateLimited" } : {}),
      remainingPct: null,
      resetsAt: null,
    });
    expect(attempts).toBe(1);
  });

  test("returns quota while optional subscription endpoints are still waiting", async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const request = probe(cli(23), async () => pending);
    try {
      await expect(request).resolves.toMatchObject({ status: "available", remainingPct: 77 });
    } finally {
      finish(Response.json({ is_active: false }));
    }
  }, 3500);

  test("recovers from a stalled CLI and transient usage failure in one read", async () => {
    let calls = 0;
    const result = await probe("process.stdin.resume()", async (url, options) => {
      if (!String(url).endsWith("/wham/usage")) {
        return Response.json({ active_until: "2030-01-01T00:00:00Z" });
      }
      const headers = new Headers(options?.headers);
      if (headers.get("ChatGPT-Account-Id") !== "team-1")
        return new Response(null, { status: 403 });
      if (++calls === 1) return new Response(null, { status: 503 });
      return Response.json({
        rate_limit: {
          primary_window: { used_percent: "17", limit_window_seconds: 18000 },
          secondary_window: { used_percent: 100, limit_window_seconds: 604800 },
        },
      });
    });
    expect(calls).toBe(2);
    expect(result).toMatchObject({
      status: "exhausted",
      remainingPct: 0,
      windows: [
        { label: "5h", remainingPct: 83 },
        { label: "7d", remainingPct: 0 },
      ],
      planExpiresAt: "2030-01-01T00:00:00.000Z",
    });
  }, 6000);
});

describe("official Codex account quotas", () => {
  test("uses the Codex bucket and the latest reset of every blocking window", () => {
    const primary = { usedPercent: 100, resetsAt: 200 };
    const secondary = { usedPercent: 100, resetsAt: 500 };
    const rateLimitsByLimitId = { codex: { primary, secondary }, images: { secondary: { usedPercent: 5 } } };
    expect(summarizeCodexQuota({ rateLimits: { primary: { usedPercent: 10 } }, rateLimitsByLimitId })).toEqual({
      status: "exhausted", remainingPct: 0, resetsAt: new Date(500000).toISOString(),
    });
    expect(summarizeCodexQuota({ rateLimits: { primary, secondary: { usedPercent: 100 } } }).resetsAt).toBeNull();
    expect(summarizeCodexQuota({ rateLimits: { primary: { usedPercent: 23 } } })).toEqual({
      status: "available", remainingPct: 77, resetsAt: null,
    });
    expect(summarizeCodexQuota({ rateLimits: { primary, credits: { hasCredits: true, unlimited: false } } }).status).toBe("available");
    expect(summarizeCodexQuota({ rateLimits: { primary, rateLimitReachedType: "workspaceOwnerCreditsDepleted" } }).status).toBe("exhausted");
    expect(summarizeCodexQuota({ rateLimits: { limitId: "images", primary } }).status).toBe("unknown");
    expect(summarizeCodexQuota({}).status).toBe("unknown");
  });

  test("only offers enabled official routes and probes a bound source with its configured command", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codex-quota-"));
    try {
      const relay = path.join(root, "relay");
      await mkdir(relay);
      await writeFile(path.join(relay, "config.toml"), 'openai_base_url = "https://relay.invalid"');
      const script = String.raw`
        const line = require("node:readline").createInterface({ input: process.stdin });
        line.on("line", (raw) => {
          const { id, method } = JSON.parse(raw);
          if (method === "initialized") return;
          const source = process.env.PASEO_CODEX_SOURCE_PROVIDER === "source-account";
          const result = method === "initialize" ? {}
            : method === "account/read" ? { account: { type: "chatgpt" } }
            : method === "account/rateLimits/read" && source && !process.env.CODEX_HOME
              ? { rateLimits: { primary: { usedPercent: 3 } } } : {};
          process.stdout.write(JSON.stringify({ id, result }) + "\n");
        });
      `;
      const remote = {
        extends: "codex", command: [process.execPath, "-e", script, "--"],
        env: { PASEO_CODEX_SOURCE_SERVER: "source", PASEO_CODEX_SOURCE_LABEL: "Source", PASEO_CODEX_SOURCE_PROVIDER: "source-account" },
      };
      vi.stubEnv("CODEX_HOME", relay);
      const providers = {
        codex: { env: { CODEX_HOME: root } }, remote, disabled: { ...remote, enabled: false },
        relay: { extends: "codex", env: { CODEX_HOME: relay } },
        key: { extends: "codex", env: { OPENAI_API_KEY: "test" } },
        unrelated: { extends: "claude" },
      };
      expect(await codexPoolMembers(providers)).toEqual(["codex", "remote"]);
      expect(await readCodexQuota("remote", providers)).toEqual({ status: "available", remainingPct: 97, resetsAt: null });
      expect((await readCodexQuota("relay", providers)).status).toBe("unavailable");
      expect((await readCodexQuota("missing", providers)).status).toBe("unavailable");
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("account classification and built-in/antigravity/domestic presets", () => {
  test("classifies built-in codex, claude, antigravity across official, relay, api-key and proxy-source", () => {
    expect(classifyProvider("codex", {})).toBe("codex-official");
    expect(
      classifyProvider("codex", { env: { OPENAI_BASE_URL: "https://sub2api.example.com/v1" } }),
    ).toBe("codex-relay");
    expect(
      classifyProvider("codex", {
        env: {
          PASEO_CODEX_SOURCE_SERVER: "srv_idc",
          PASEO_CODEX_SOURCE_PROVIDER: "codex",
          PASEO_CODEX_SOURCE_LABEL: "Example source host",
        },
      }),
    ).toBe("codex-official");

    expect(classifyProvider("claude", {})).toBe("claude-official");
    expect(
      classifyProvider("claude", { env: { ANTHROPIC_BASE_URL: "http://relay.example.com" } }),
    ).toBe("claude-relay");

    expect(classifyProviderMeta("antigravity", {})).toMatchObject({
      kind: "antigravity",
      antigravityMode: "google-oauth",
    });
    expect(
      classifyProviderMeta("antigravity", { env: { GEMINI_API_KEY: "AIza-builtin" } }),
    ).toMatchObject({
      kind: "antigravity",
      antigravityMode: "api-key",
    });

    expect(
      readProxySourceBinding({
        PASEO_PROXY_SOURCE_SERVER: "srv_example_source",
        PASEO_PROXY_SOURCE_LABEL: "Example source host",
        PASEO_PROXY_SOURCE_FIXED_URL: "socks5://127.0.0.1:17891",
      }),
    ).toEqual({
      serverId: "srv_example_source",
      hostLabel: "Example source host",
      fixedProxyUrl: "socks5://127.0.0.1:17891",
    });
  });

  test("classifies derived official, relay, antigravity submodes, and domestic ACP providers accurately", () => {
    expect(
      classifyProviderMeta("antigravity-key", {
        extends: "acp",
        command: ["agy", "acp", "--gemini-dir", ".gemini-antigravity-key"],
        env: { GEMINI_API_KEY: "AIza-test" },
      }),
    ).toMatchObject({
      kind: "antigravity",
      antigravityMode: "api-key",
    });
    expect(
      classifyProviderMeta("antigravity-official", {
        extends: "acp",
        command: ["node", "--input-type=module", "-e", LOAD_SSH_PROXY_LAUNCHER, "--", "--paseo-agent=antigravity", "acp"],
        env: { PASEO_ANTIGRAVITY_USE_TOKEN_FILE: "1" },
      }),
    ).toMatchObject({
      kind: "antigravity",
      antigravityMode: "google-oauth",
    });
    expect(
      classifyProviderMeta("antigravity-sub2api", {
        extends: "claude",
        env: {
          PASEO_ACCOUNT_KIND: "antigravity-relay",
          ANTHROPIC_BASE_URL: "https://sub2api.example.com",
        },
      }),
    ).toMatchObject({
      kind: "antigravity",
      antigravityMode: "relay",
    });

    expect(
      classifyProviderMeta("traecli", {
        extends: "acp",
        command: ["/Users/developer/.local/bin/traecli", "acp", "serve"],
      }),
    ).toMatchObject({
      kind: "domestic-acp",
      domesticPreset: "trae",
    });

    expect(
      classifyProviderMeta("qoder-2", {
        extends: "acp",
        command: ["npx", "-y", "@qoder-ai/qodercli@1.1.78", "--acp"],
      }),
    ).toMatchObject({
      kind: "domestic-acp",
      domesticPreset: "qoder",
    });

    expect(
      classifyProviderMeta("workbuddy", {
        extends: "acp",
        command: [
          "/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy",
          "--acp",
        ],
        env: { CODEBUDDY_INTERNET_ENVIRONMENT: "internal" },
      }),
    ).toMatchObject({
      kind: "domestic-acp",
      domesticPreset: "workbuddy",
      codebuddyRegion: "internal",
    });

    expect(
      classifyProviderMeta("zcode", {
        extends: "acp",
        command: ["npx", "-y", "zcode-acp-server@0.88.1", "server"],
      }),
    ).toMatchObject({
      kind: "domestic-acp",
      domesticPreset: "zcode",
    });

    expect(classifyProvider("codex-official", { extends: "codex", env: { CODEX_HOME: "/x" } })).toBe(
      "codex-official",
    );
    expect(
      classifyProvider("codex-example-relay", {
        extends: "codex",
        env: { OPENAI_BASE_URL: "http://relay.example.com" },
      }),
    ).toBe("codex-relay");
    expect(
      classifyProvider("claude-example-relay", {
        extends: "claude",
        env: { ANTHROPIC_BASE_URL: "http://relay.example.com" },
      }),
    ).toBe("claude-relay");
  });

  test("distinguishes Codex ChatGPT OAuth vs API Key relay accurately", () => {
    const payload = Buffer.from(
      JSON.stringify({
        email: "dev@example.com",
        "https://api.openai.com/auth": { chatgpt_plan_type: "pro" },
      }),
    ).toString("base64url");
    const fakeJwt = `eyJhbGciOiJSUzI1NiJ9.${payload}.sig`;
    expect(
      extractCodexAuthSummary({
        auth_mode: "chatgpt",
        tokens: { access_token: "tok", id_token: fakeJwt },
      }),
    ).toEqual({
      loggedIn: true,
      authMode: "chatgpt",
      email: "dev@example.com",
      planType: "pro",
      planExpiresAt: null,
      apiKey: null,
      configBaseUrl: null,
    });

    expect(
      extractCodexAuthSummary({
        auth_mode: "apikey",
        OPENAI_API_KEY: "sk-relay-1234567890",
      }),
    ).toEqual({
      loggedIn: false,
      authMode: "apikey",
      email: null,
      planType: null,
      planExpiresAt: null,
      apiKey: "sk-relay-1234567890",
      configBaseUrl: null,
    });

    expect(extractCodexAuthSummary({})).toEqual({
      loggedIn: false,
      authMode: null,
      email: null,
      planType: null,
      planExpiresAt: null,
      apiKey: null,
      configBaseUrl: null,
    });
  });

  test("reads and updates openai_base_url in ~/.codex/config.toml cleanly without breaking [tui]", () => {
    const baseToml = '[tui]\nscreen_reader_detection_done = true\n';
    const withRelay = updateCodexTomlBaseUrl(baseToml, "https://sub2api.example.com/v1");
    expect(extractCodexTomlBaseUrl(withRelay)).toBe("https://sub2api.example.com/v1");
    expect(withRelay.indexOf("openai_base_url")).toBeLessThan(withRelay.indexOf("[tui]"));

    const cleaned = updateCodexTomlBaseUrl(withRelay, null);
    expect(extractCodexTomlBaseUrl(cleaned)).toBeNull();
    expect(cleaned).toContain("screen_reader_detection_done = true");
  });

  test("detects and clears custom model_provider relay blocks (e.g. cc-switch / Sub2API) in config.toml", () => {
    const customToml = [
      'model_provider = "custom"',
      'model = "gpt-6.2-sol"',
      "model_catalog_json = 'C:\\Users\\demo\\.codex\\cc-switch-model-catalog.json'",
      "[model_providers.custom]",
      'name = "Sub2API"',
      'base_url = "https://sub2api.example.com"',
      "requires_openai_auth = false",
    ].join("\n");

    expect(extractCodexTomlBaseUrl(customToml)).toBe("https://sub2api.example.com");

    const cleaned = updateCodexTomlBaseUrl(customToml, null);
    expect(extractCodexTomlBaseUrl(cleaned)).toBeNull();
    expect(cleaned).not.toMatch(/^\s*model_provider\s*=/m);
    expect(cleaned).not.toContain("cc-switch-model-catalog.json");
    expect(cleaned).toContain('model = "gpt-6.2-sol"');
  });

  test("suggests next unused numeric ID", () => {
    const existing = new Set(["codex-official", "codex-official-2"]);
    expect(suggestNextProviderId(existing, "codex-official")).toBe("codex-official-3");
    expect(suggestNextProviderId(existing, "trae")).toBe("trae");
  });
});

describe("isolated directory creation and login env preparation", () => {
  test("creates missing CODEX_HOME and TRAE_HOME before spawning CLI login", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "provider-accounts-test-"));
    try {
      const missingCodexHome = path.join(root, ".codex-official");
      const missingTraeHome = path.join(root, ".trae-2");
      expect(existsSync(missingCodexHome)).toBe(false);
      expect(existsSync(missingTraeHome)).toBe(false);

      const env = await prepareLoginChildEnv("codex-official", {
        extends: "codex",
        env: { CODEX_HOME: missingCodexHome },
      });
      expect(env.CODEX_HOME).toBe(missingCodexHome);
      expect(existsSync(missingCodexHome)).toBe(true);

      const healResult = await ensureProviderIsolatedDirsOnDisk("trae-2", {
        extends: "acp",
        command: ["traecli", "acp", "serve"],
        env: { TRAE_HOME: missingTraeHome },
      });
      expect(healResult.createdAny).toBe(true);
      expect(existsSync(missingTraeHome)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("authorization code input", () => {
  test("detects manual callbacks and prompts while excluding device login", () => {
    for (const redirect of [
      "https://antigravity.google/oauth-callback",
      "https://platform.claude.com/oauth/code/callback",
      "https://console.anthropic.com/oauth/code/callback",
      "urn:ietf:wg:oauth:2.0:oob",
    ]) {
      const url = "https://example.test/login?redirect_uri=" + encodeURIComponent(redirect);
      expect(detectAwaitingAuthCode("", url, null)).toBe(true);
      expect(detectAwaitingAuthCode("Paste code here", url, "ABCD-12345")).toBe(false);
    }
    expect(detectAwaitingAuthCode("Paste authorization code", null, null)).toBe(true);
    expect(normalizeSubmittedAuthCode(" 4/0A\r\nxyz ")).toBe("4/0Axyz");
  });

  test.skipIf(process.platform === "win32")(
    "submits stdin and hides CLI echoes on rejection or proxy failure",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "paseo-auth-code-"));
      const binary = path.join(root, "claude");
      const proxyBinary = path.join(root, "claude-proxy");
      const manager = new LoginManager();
      try {
        await writeFile(
          binary,
          [
            "#!/bin/sh",
            "echo 'Paste authorization code'",
            "IFS= read -r code",
            'echo "$code" >&2',
            '[ "$code" = "4/0Axyz" ] && echo invalid_grant >&2',
            "exit 1",
          ].join("\n"),
          { mode: 0o700 },
        );
        await writeFile(
          proxyBinary,
          [
            "#!/bin/sh",
            "echo 'Paste authorization code'",
            "IFS= read -r code",
            'echo "$code" >&2',
            'echo "502 Bad Gateway" >&2',
            "exit 1",
          ].join("\n"),
          { mode: 0o700 },
        );
        const paseo = {
          config: {
            get: async () => ({
              config: {
                providers: {
                  "claude-official": { extends: "claude", command: [binary] },
                  "claude-proxy": { extends: "claude", command: [proxyBinary] },
                },
              },
            }),
          },
        } as unknown as PluginHandlerContext["paseo"];
        const job = await manager.startLogin(paseo, "claude-official", "browser");
        expect(job.awaitingAuthCode).toBe(true);
        const result = await manager.submitInput(job.jobId, " 4/0A\r\nxyz ");
        expect(result.status).toBe("failed");
        expect(result.message).toContain("authorization code is invalid");
        expect(result.outputTail).not.toContain("4/0A");

        const proxyJob = await manager.startLogin(paseo, "claude-proxy", "browser");
        const proxyResult = await manager.submitInput(proxyJob.jobId, "4/0Asecret");
        expect(proxyResult.status).toBe("failed");
        expect(proxyResult.message).toContain("network or proxy tunnel failed");
        expect(proxyResult.outputTail).not.toContain("4/0A");
      } finally {
        await manager.disposeAll();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("Codex login persistence", () => {
  test.skipIf(process.platform === "win32")(
    "does not log out first and requires the new CLI process to see saved auth",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "paseo-codex-login-test-"));
      const binary = path.join(root, "codex");
      const codexHome = path.join(root, "home");
      const callLog = path.join(root, "calls");
      const loginManager = new LoginManager();
      try {
        await writeFile(
          binary,
          [
            "#!/bin/sh",
            'printf "%s|%s\\n" "$*" "$CODEX_HOME" >> "$CALL_LOG"',
            'if [ "$*" = "login status" ]; then',
            '  printf "Not logged in\\n" >&2',
            "  exit 1",
            "fi",
          ].join("\n"),
          { mode: 0o700 },
        );
        const paseo = {
          config: {
            get: async () => ({
              config: {
                providers: {
                  "codex-official": {
                    extends: "codex",
                    command: [binary],
                    env: { CODEX_HOME: codexHome, CALL_LOG: callLog },
                  },
                },
              },
            }),
          },
        } as unknown as PluginHandlerContext["paseo"];
        const job = await loginManager.startLogin(paseo, "codex-official", "relogin-device");
        expect(job.status).toBe("failed");
        expect(job.message).toContain("could not read the saved login");
        expect((await readFile(callLog, "utf8")).trim().split("\n")).toEqual([
          `login --device-auth|${codexHome}`,
          `login status|${codexHome}`,
        ]);
      } finally {
        await loginManager.disposeAll();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("login output parsers", () => {
  test("extracts OpenAI and domestic auth URLs and device code from ANSI terminal output", () => {
    const sample =
      "\u001b[36mOpen this link in your browser:\u001b[0m https://auth.openai.com/codex/device\nEnter this one-time code: \u001b[1mABCD-12345\u001b[0m\n";
    expect(stripAnsi(sample)).not.toContain("\u001b");
    expect(extractAuthUrl(sample)).toBe("https://auth.openai.com/codex/device");
    expect(extractDeviceCode(sample)).toBe("ABCD-12345");

    const traeSample =
      "Docs: https://example.org/help\nSign in at https://www.trae.cn/login/sso?code=123\n";
    expect(extractAuthUrl(traeSample)).toBe("https://www.trae.cn/login/sso?code=123");
  });
});

describe("HTTP & SOCKS5 proxy helpers and connectivity test", () => {
  test("merges NO_PROXY values without duplicates", () => {
    expect(
      mergeNoProxyValues("localhost,relay.example.com", "LOCALHOST,127.0.0.1,192.168.0.0/16"),
    ).toBe("localhost,relay.example.com,127.0.0.1,192.168.0.0/16");
  });

  test("normalizes HTTP and SOCKS5 proxy URLs without corrupting socks5:// scheme", () => {
    expect(normalizeProxyAddress("192.168.1.9:7897")).toBe("http://192.168.1.9:7897");
    expect(normalizeProxyAddress("socks5://127.0.0.1:17891")).toBe("socks5://127.0.0.1:17891");
    expect(normalizeProxyAddress("socks5h://127.0.0.1:17891")).toBe("socks5h://127.0.0.1:17891");
    expect(isSocksProxyUrl("socks5://127.0.0.1:17891")).toBe(true);
    expect(isSocksProxyUrl("http://192.168.1.9:7897")).toBe(false);

    expect(toLoopbackProxyUrl("http://192.168.1.9:7897")).toBe("http://127.0.0.1:7897");
    expect(toLoopbackProxyUrl("socks5://192.168.1.9:17891")).toBe("socks5://127.0.0.1:17891");

    const env: Record<string, string> = {};
    applyProxyEnv(env, "socks5://127.0.0.1:17891");
    expect(env.ALL_PROXY).toBe("socks5://127.0.0.1:17891");
    expect(env.HTTPS_PROXY).toBe("socks5://127.0.0.1:17891");
    expect(env.HTTP_PROXY).toBe("socks5://127.0.0.1:17891");
    expect(env.NO_PROXY).toContain("127.0.0.1");

    applyProxyEnv(env, null);
    expect(env.ALL_PROXY).toBeUndefined();
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(env.HTTP_PROXY).toBeUndefined();
  });

  test("detects LAN IPv4 addresses without loopback or fake-ip ranges", () => {
    const ips = detectLanIps();
    for (const ip of ips) {
      expect(ip.startsWith("127.")).toBe(false);
      expect(ip.startsWith("198.18.")).toBe(false);
    }
  });

  test("probes live TCP proxy connectivity accurately for HTTP and SOCKS5", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const okHttp = await testProxyConnectivity(`http://127.0.0.1:${port}`);
      expect(okHttp.ok).toBe(true);
      expect(okHttp.port).toBe(port);

      const okSocks = await testProxyConnectivity(`socks5://127.0.0.1:${port}`);
      expect(okSocks.ok).toBe(true);
      expect(okSocks.port).toBe(port);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const closedResult = await testProxyConnectivity(`socks5://127.0.0.1:${port}`);
    expect(closedResult.ok).toBe(false);
    expect(closedResult.message).toContain("Connection refused");
  });

  test("parses and prioritizes discovered relay models by provider kind", () => {
    const payload = {
      data: [
        { id: "gpt-5.4" },
        { id: "claude-opus-4-6", display_name: "Claude Opus 4.6" },
        { id: "gemini-3.1-pro", display_name: "Gemini 3.1 Pro" },
        { id: "claude-sonnet-4-6" },
        { id: "gpt-5.4" },
      ],
    };
    const claudeSorted = parseDiscoveredModelsPayload(payload, "claude-relay");
    expect(claudeSorted[0]?.id).toBe("claude-opus-4-6");
    expect(claudeSorted[0]?.label).toBe("Claude Opus 4.6");

    const agySorted = parseDiscoveredModelsPayload(payload, "antigravity-relay");
    expect(agySorted[0]?.id).toBe("gemini-3.1-pro");

    const codexSorted = parseDiscoveredModelsPayload(payload, "codex-relay");
    expect(codexSorted[0]?.id).toBe("gpt-5.4");
  });
});

describe("SSH routes persistence and SSH proxy launcher", () => {
  test.each(["[]", "null", "42", "false", '"text"', '{"old":'])(
    "preserves invalid SSH route data when saving over %j",
    async (raw) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "paseo-invalid-routes-"));
      vi.stubEnv("PASEO_HOME", root);
      try {
        const { filePath } = await listSshRoutes();
        await mkdir(path.dirname(filePath), { recursive: true });
        await writeFile(filePath, raw);
        await expect(saveSshRoute({ serverId: "srv_new", sshHost: "new-host" })).rejects.toThrow();
        await expect(listSshRoutes()).rejects.toThrow();
        expect(await readFile(filePath, "utf8")).toBe(raw);
      } finally {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("saves, lists, and deletes SSH source routes cleanly", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-routes-test-"));
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = root;
    try {
      await saveSshRoute({
        serverId: "srv_example_source",
        sshHost: "example-source",
        socksProxy: "socks5://127.0.0.1:17891",
        container: "paseo",
        containerUser: "paseo",
        containerHome: "/home/paseo",
        volumeHome: "/opt/paseo/home",
        owner: "1000:1000",
      });

      const listed = await listSshRoutes();
      expect(listed.routes).toHaveLength(1);
      expect(listed.routes[0]).toMatchObject({
        serverId: "srv_example_source",
        sshHost: "example-source",
        socksProxy: "socks5://127.0.0.1:17891",
      });

      await deleteSshRoute("srv_example_source");
      const after = await listSshRoutes();
      expect(after.routes).toHaveLength(0);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "ssh-proxy-launcher reuses live fixed SOCKS proxy, passes --version cleanly, and bypasses derived relays",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "paseo-ssh-launcher-test-"));
      const fakeBin = path.join(root, "fake-cli");
      const launcherPath = path.resolve(process.cwd(), "server", "ssh-proxy-launcher.mjs");

      const server = net.createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;

      try {
        await writeFile(
          fakeBin,
          [
            "#!/bin/sh",
            'echo "ARGS=$*"',
            'echo "ALL_PROXY=$ALL_PROXY"',
            'echo "HTTPS_PROXY=$HTTPS_PROXY"',
            'echo "INTERNAL=$PASEO_PROXY_SOURCE_SERVER"',
          ].join("\n"),
          { mode: 0o700 },
        );

        const cleanBaseEnv = Object.fromEntries(
          Object.entries(process.env).filter(
            ([k]) => !/^(all_proxy|https_proxy|http_proxy|no_proxy)$/i.test(k),
          ),
        );

        // 1. Version passthrough skips tunnel completely
        const ver = await execFileAsync("node", [launcherPath, "--version"], {
          env: {
            ...cleanBaseEnv,
            PASEO_PROXY_SOURCE_AGENT: "antigravity",
            PASEO_PROXY_SOURCE_TARGET_CMD: JSON.stringify([fakeBin, "acp", "--disable-telemetry"]),
            PASEO_PROXY_SOURCE_SERVER: "srv_nonexistent",
          },
        });
        expect(ver.stdout).toContain("ARGS=--version");
        expect(ver.stdout).toContain("ALL_PROXY=\n");

        // 2. Live fixed SOCKS5 proxy is injected cleanly and internal env vars are stripped
        const run = await execFileAsync("node", [launcherPath], {
          env: {
            ...cleanBaseEnv,
            PASEO_PROXY_SOURCE_AGENT: "antigravity",
            PASEO_PROXY_SOURCE_TARGET_CMD: JSON.stringify([fakeBin, "acp", "--disable-telemetry"]),
            PASEO_PROXY_SOURCE_FIXED_URL: `socks5://127.0.0.1:${port}`,
          },
        });
        expect(run.stdout).toContain("ARGS=acp --disable-telemetry");
        expect(run.stdout).toMatch(/^HTTPS_PROXY=http:\/\/127\.0\.0\.1:\d+$/m);
        expect(run.stdout).toMatch(/^ALL_PROXY=http:\/\/127\.0\.0\.1:\d+$/m);
        expect(run.stdout).toContain("INTERNAL=\n");

        // 3. Derived relay with ANTHROPIC_BASE_URL bypasses proxy wrapper
        const relay = await execFileAsync("node", [launcherPath, "--print"], {
          env: {
            ...cleanBaseEnv,
            PASEO_PROXY_SOURCE_AGENT: "claude",
            PASEO_PROXY_SOURCE_TARGET_CMD: JSON.stringify([fakeBin]),
            PASEO_PROXY_SOURCE_FIXED_URL: `socks5://127.0.0.1:${port}`,
            ANTHROPIC_BASE_URL: "http://relay.example.com",
          },
        });
        expect(relay.stdout).toContain("ARGS=--print");
        expect(relay.stdout).toContain("ALL_PROXY=\n");

        // 4. Antigravity non-ACP invocation (e.g. `-p /usage --output-format json`) strips `acp`
        // while keeping the SSH SOCKS5 proxy tunnel active.
        const usageRun = await execFileAsync(
          "node",
          [launcherPath, "--paseo-agent=antigravity", "-p", "/usage", "--output-format", "json"],
          {
            env: {
              ...cleanBaseEnv,
              PASEO_PROXY_SOURCE_TARGET_CMD: JSON.stringify([fakeBin, "acp"]),
              PASEO_PROXY_SOURCE_FIXED_URL: `socks5://127.0.0.1:${port}`,
            },
          },
        );
        expect(usageRun.stdout).toContain("ARGS=-p /usage --output-format json");
        expect(usageRun.stdout).toMatch(/^ALL_PROXY=http:\/\/127\.0\.0\.1:\d+$/m);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "codex-source-bridge supports built-in codex, inherits codex.command, and rejects relay config.toml",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "paseo-bridge-test-"));
      const paseoHome = path.join(root, ".paseo");
      const codexHome = path.join(root, ".codex");
      const fakeCodex = path.join(root, "paseo-codex");
      const bridgeCode = await readFile(
        path.resolve(process.cwd(), "server", "codex-source-bridge.cjs"),
        "utf8",
      );
      try {
        await mkdir(paseoHome, { recursive: true });
        await mkdir(codexHome, { recursive: true });
        await writeFile(path.join(paseoHome, "server-id"), "srv_test\n");
        await writeFile(
          fakeCodex,
          '#!/bin/sh\necho "CODEX_HOME=$CODEX_HOME ARGS=$*"\nexit 0\n',
          { mode: 0o700 },
        );
        await writeFile(
          path.join(paseoHome, "config.json"),
          JSON.stringify({
            agents: {
              providers: {
                codex: { enabled: true, command: [fakeCodex] },
              },
            },
          }),
        );
        await writeFile(
          path.join(codexHome, "config.toml"),
          'openai_base_url = "https://sub2api.example.com/v1"\n',
        );

        // 1. Relay config.toml on built-in codex must be rejected
        await expect(
          execFileAsync(
            "node",
            ["-e", bridgeCode, "--", "/tmp/unused.sock", paseoHome, "srv_test", "codex"],
            { env: { ...process.env, HOME: root } },
          ),
        ).rejects.toThrow(/relay openai_base_url/);

        // 2. Clean official config.toml on built-in codex launches configured paseo-codex with ~/.codex
        await writeFile(path.join(codexHome, "config.toml"), "[tui]\nscreen_reader_detection_done = true\n");
        const ok = await execFileAsync(
          "node",
          ["-e", bridgeCode, "--", "/tmp/unused.sock", paseoHome, "srv_test", "codex", "app-server"],
          { env: { ...process.env, HOME: root } },
        );
        expect(ok.stdout).toContain("paseo-exec-port:");
        expect(ok.stdout).toContain(`CODEX_HOME=${codexHome}`);
        expect(ok.stdout).toContain("ARGS=app-server");
        const quota = await execFileAsync(
          "node", ["-e", bridgeCode, "--", "quota", paseoHome, "srv_test", "codex", "app-server"],
          { env: { ...process.env, HOME: root } },
        );
        expect(quota.stdout).not.toContain("paseo-exec-port:");
        expect(quota.stdout).toContain(`CODEX_HOME=${codexHome}`);
        await writeFile(path.join(codexHome, "config.toml"), 'model_provider = "relay"');
        await expect(execFileAsync(
          "node", ["-e", bridgeCode, "--", "quota", paseoHome, "srv_test", "codex", "app-server"],
          { env: { ...process.env, HOME: root } },
        )).rejects.toThrow(/different model provider/);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "codex-source-bridge keeps child stdout blocking and flushes large payloads without EAGAIN",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "paseo-bridge-nonblock-test-"));
      const paseoHome = path.join(root, ".paseo");
      const codexHome = path.join(root, ".codex");
      const fakeCodex = path.join(root, "fake-codex.cjs");
      const bridgeCode = await readFile(
        path.resolve(process.cwd(), "server", "codex-source-bridge.cjs"),
        "utf8",
      );
      const payloadBytes = 512 * 1024;
      try {
        await mkdir(paseoHome, { recursive: true });
        await mkdir(codexHome, { recursive: true });
        await writeFile(path.join(paseoHome, "server-id"), "srv_test\n");
        await writeFile(
          fakeCodex,
          `
const fs = require("node:fs");
const payload = Buffer.from(JSON.stringify({ ok: true, blob: "x".repeat(${payloadBytes}) }) + "\\n");
let offset = 0;
while (offset < payload.length) {
  // Throws EAGAIN immediately if FD 1 inherited O_NONBLOCK from the parent Node bridge.
  offset += fs.writeSync(1, payload, offset, payload.length - offset);
}
process.exit(0);
`,
          { mode: 0o700 },
        );
        await writeFile(
          path.join(paseoHome, "config.json"),
          JSON.stringify({
            agents: {
              providers: {
                codex: { enabled: true, command: [process.execPath, fakeCodex] },
              },
            },
          }),
        );

        const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
          (resolve, reject) => {
            const proc = spawn(
              process.execPath,
              ["-e", bridgeCode, "--", "/tmp/unused.sock", paseoHome, "srv_test", "codex", "app-server"],
              { env: { ...process.env, HOME: root }, stdio: ["pipe", "pipe", "pipe"] },
            );
            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];
            // Pause briefly so the child fills the OS pipe buffer before draining,
            // guaranteeing EAGAIN would trigger if child FD 1 had O_NONBLOCK.
            proc.stdout.pause();
            setTimeout(() => proc.stdout.resume(), 80);
            proc.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
            proc.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
            proc.on("error", reject);
            proc.on("close", (code) => {
              resolve({
                code,
                stdout: Buffer.concat(stdoutChunks).toString("utf8"),
                stderr: Buffer.concat(stderrChunks).toString("utf8"),
              });
            });
          },
        );

        expect(result.stderr).toBe("");
        expect(result.code).toBe(0);
        const lines = result.stdout.trim().split("\n");
        expect(lines[0]).toMatch(/^paseo-exec-port:\d+$/);
        const parsed = JSON.parse(lines[1] ?? "{}");
        expect(parsed.ok).toBe(true);
        expect(parsed.blob.length).toBe(payloadBytes);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("built-in codex & claude relay <-> official switching stays completely isolated from extends children", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-builtin-iso-test-"));
    const codexDir = path.join(root, "codex-home");
    const claudeDir = path.join(root, "claude-home");
    try {
      const providers: Record<string, RawProviderConfig> = {
        codex: {
          enabled: true,
          command: ["/opt/bin/paseo-codex"],
          env: { CODEX_HOME: codexDir },
        },
        "codex-official": {
          extends: "codex",
          label: "Codex (official 2)",
          env: { CODEX_HOME: path.join(root, "codex-official") },
        },
        claude: {
          enabled: true,
          env: { CLAUDE_CONFIG_DIR: claudeDir },
        },
        "claude-official": {
          extends: "claude",
          label: "Claude (official 2)",
          env: { CLAUDE_CONFIG_DIR: path.join(root, "claude-official") },
        },
      };

      const fakePaseo = {
        config: {
          get: async () => ({ config: { providers: structuredClone(providers) } }),
          patch: async (patch: {
            removeProviders?: string[];
            providers?: Record<string, RawProviderConfig>;
          }) => {
            for (const id of patch.removeProviders ?? []) {
              delete providers[id];
            }
            for (const [id, cfg] of Object.entries(patch.providers ?? {})) {
              providers[id] = { ...providers[id], ...cfg };
            }
          },
        },
        providers: {
          snapshot: async () => ({
            entries: [
              { provider: "codex", status: "ready", enabled: true },
              { provider: "claude", status: "ready", enabled: true },
            ],
          }),
          refresh: async () => undefined,
        },
      } as unknown as PluginHandlerContext["paseo"];

      // 1. Switch built-in codex to Relay mode: must write config.toml + auth.json, NOT providers.codex.env
      const codexRelay = await saveAccount(fakePaseo, {
        mode: "edit",
        id: "codex",
        isBuiltinEdit: true,
        kind: "codex-relay",
        label: "Codex (built-in)",
        baseUrl: "https://relay.example.com/v1",
        apiKey: "sk-relay-codex-1234",
        models: [{ id: "gpt-5.4", label: "GPT 5.4", isDefault: true }],
      });
      expect(codexRelay.account.kind).toBe("codex-relay");
      expect(codexRelay.account.builtinRelaySource).toBe("config-file");
      expect(providers.codex?.command).toEqual(["/opt/bin/paseo-codex"]);
      expect(providers.codex?.env?.OPENAI_BASE_URL).toBeUndefined();
      expect(providers.codex?.env?.OPENAI_API_KEY).toBeUndefined();
      expect(await readFile(path.join(codexDir, "config.toml"), "utf8")).toContain(
        'openai_base_url = "https://relay.example.com/v1"',
      );

      // 2. Switch built-in codex back to Official mode: clears config.toml base_url & apikey auth.json
      const codexOfficial = await saveAccount(fakePaseo, {
        mode: "edit",
        id: "codex",
        isBuiltinEdit: true,
        kind: "codex-official",
        label: "Codex (built-in)",
      });
      expect(codexOfficial.account.kind).toBe("codex-official");
      expect(providers.codex?.command).toEqual(["/opt/bin/paseo-codex"]);
      expect(extractCodexTomlBaseUrl(await readFile(path.join(codexDir, "config.toml"), "utf8"))).toBeNull();
      expect(existsSync(path.join(codexDir, "auth.json"))).toBe(false);

      // 3. Switch built-in claude to Relay mode: writes ~/.claude/settings.json, zero leakage to providers.claude.env or disallowedTools (since claude-official exists)
      const claudeRelay = await saveAccount(fakePaseo, {
        mode: "edit",
        id: "claude",
        isBuiltinEdit: true,
        kind: "claude-relay",
        label: "Claude (built-in)",
        baseUrl: "https://claude-relay.example.com",
        apiKey: "sk-ant-relay-9999",
        models: [{ id: "claude-sonnet-4-6", label: "Sonnet 4.6", isDefault: true }],
      });
      expect(claudeRelay.account.kind).toBe("claude-relay");
      expect(claudeRelay.account.builtinRelaySource).toBe("config-file");
      expect(providers.claude?.env?.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(providers.claude?.env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(providers.claude?.disallowedTools).toBeUndefined();
      const claudeSettings = JSON.parse(await readFile(path.join(claudeDir, "settings.json"), "utf8")) as {
        env?: Record<string, string>;
      };
      expect(claudeSettings.env?.ANTHROPIC_BASE_URL).toBe("https://claude-relay.example.com");

      // 4. Switch built-in claude back to Official mode with OAuth token: clears relay env and stores token
      const claudeOfficial = await saveAccount(fakePaseo, {
        mode: "edit",
        id: "claude",
        isBuiltinEdit: true,
        kind: "claude-official",
        label: "Claude (built-in)",
        claudeOauthToken: "oauth-sub-token-xyz",
      });
      expect(claudeOfficial.account.kind).toBe("claude-official");
      expect(claudeOfficial.account.oauthTokenConfigured).toBe(true);
      const claudeSettingsAfter = JSON.parse(
        await readFile(path.join(claudeDir, "settings.json"), "utf8"),
      ) as { env?: Record<string, string> };
      expect(claudeSettingsAfter.env?.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(claudeSettingsAfter.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("oauth-sub-token-xyz");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("sanitizeCodexCreateConfigForFlex normalizes unsupported flex for official ChatGPT Codex without affecting relays or API keys", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-codex-flex-test-"));
    const chatgptHome = path.join(root, "chatgpt-home");
    const chatgptFlexHome = path.join(root, "chatgpt-flex-home");
    const relayTomlHome = path.join(root, "relay-toml-home");
    const apiKeyHome = path.join(root, "apikey-home");
    try {
      await mkdir(chatgptHome, { recursive: true });
      await mkdir(chatgptFlexHome, { recursive: true });
      await mkdir(relayTomlHome, { recursive: true });
      await mkdir(apiKeyHome, { recursive: true });

      const chatgptAuth = JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: "tok" },
      });
      await writeFile(path.join(chatgptHome, "auth.json"), chatgptAuth);
      await writeFile(
        path.join(chatgptHome, "models_cache.json"),
        JSON.stringify({
          models: [
            {
              slug: "gpt-6.2-sol",
              service_tiers: [
                { id: "priority", name: "Fast" },
                { id: "ultrafast", name: "Ultrafast" },
              ],
            },
          ],
        }),
      );

      await writeFile(path.join(chatgptFlexHome, "auth.json"), chatgptAuth);
      await writeFile(
        path.join(chatgptFlexHome, "models_cache.json"),
        JSON.stringify({
          models: [
            {
              slug: "gpt-6.2-sol",
              service_tiers: [
                { id: "flex", name: "Flex" },
                { id: "priority", name: "Fast" },
              ],
            },
          ],
        }),
      );

      await writeFile(path.join(relayTomlHome, "auth.json"), chatgptAuth);
      await writeFile(
        path.join(relayTomlHome, "config.toml"),
        'model_provider = "custom"\n[model_providers.custom]\nbase_url = "https://sub2api.example.com"\n',
      );

      await writeFile(
        path.join(apiKeyHome, "auth.json"),
        JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-test" }),
      );

      const providers: Record<string, RawProviderConfig> = {
        codex: {
          enabled: true,
          env: {
            PASEO_CODEX_SOURCE_SERVER: "srv_idc",
            PASEO_CODEX_SOURCE_PROVIDER: "codex",
            PASEO_CODEX_SOURCE_LABEL: "Example source host",
          },
        },
        "codex-local-chatgpt": {
          extends: "codex",
          env: { CODEX_HOME: chatgptHome },
        },
        "codex-local-flex": {
          extends: "codex",
          env: { CODEX_HOME: chatgptFlexHome },
        },
        "codex-relay-toml": {
          extends: "codex",
          env: { CODEX_HOME: relayTomlHome },
        },
        "codex-apikey": {
          extends: "codex",
          env: { CODEX_HOME: apiKeyHome },
        },
        "codex-example-relay": {
          extends: "codex",
          env: { OPENAI_BASE_URL: "http://relay.example.com", OPENAI_API_KEY: "sk-relay" },
        },
      };

      // 1. Cross-host codex-source with flex -> falls back to default in both providerOptions and featureValues
      const remoteSanitized = await sanitizeCodexCreateConfigForFlex(
        {
          provider: "codex",
          model: "gpt-6.2-sol",
          providerOptions: { service_tier: "flex", plan_mode: false },
          featureValues: { service_tier: "flex", plan_mode: false },
        },
        providers,
      );
      expect(remoteSanitized?.providerOptions).toEqual({
        service_tier: "default",
        plan_mode: false,
      });
      expect(remoteSanitized?.featureValues).toEqual({
        service_tier: "default",
        plan_mode: false,
      });

      // 2. Local ChatGPT OAuth without flex in models_cache -> falls back to default
      const localSanitized = await sanitizeCodexCreateConfigForFlex(
        {
          provider: "codex-local-chatgpt",
          model: "gpt-6.2-sol",
          providerOptions: { service_tier: "flex" },
        },
        providers,
      );
      expect(localSanitized?.providerOptions).toEqual({ service_tier: "default" });

      // 3. Local ChatGPT OAuth whose models_cache explicitly advertises flex -> preserved
      expect(
        await sanitizeCodexCreateConfigForFlex(
          {
            provider: "codex-local-flex",
            model: "gpt-6.2-sol",
            providerOptions: { service_tier: "flex" },
          },
          providers,
        ),
      ).toBeNull();

      // 4. Relays, API keys, non-Codex providers, and non-flex tiers -> untouched
      expect(
        await sanitizeCodexCreateConfigForFlex(
          { provider: "codex-example-relay", model: "gpt-6.2-sol", providerOptions: { service_tier: "flex" } },
          providers,
        ),
      ).toBeNull();
      expect(
        await sanitizeCodexCreateConfigForFlex(
          { provider: "codex-relay-toml", model: "gpt-6.2-sol", providerOptions: { service_tier: "flex" } },
          providers,
        ),
      ).toBeNull();
      expect(
        await sanitizeCodexCreateConfigForFlex(
          { provider: "codex-apikey", model: "gpt-6.2-sol", providerOptions: { service_tier: "flex" } },
          providers,
        ),
      ).toBeNull();
      expect(
        await sanitizeCodexCreateConfigForFlex(
          { provider: "codex", model: "gpt-6.2-sol", providerOptions: { service_tier: "priority" } },
          providers,
        ),
      ).toBeNull();
      expect(
        await sanitizeCodexCreateConfigForFlex(
          { provider: "claude", providerOptions: { service_tier: "flex" } },
          providers,
        ),
      ).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("infers, reconciles, and sanitizes per-model thinkingOptions (Gemini 4 Carbon has no Extra)", async () => {
    const carbonOverride = ANTIGRAVITY_BUILTIN_MODEL_OVERRIDES.find(
      (m) => m.id === "gemini-4-carbon",
    );
    const neonOverride = ANTIGRAVITY_BUILTIN_MODEL_OVERRIDES.find((m) => m.id === "gemini-4-neon");
    const flashOverride = ANTIGRAVITY_BUILTIN_MODEL_OVERRIDES.find(
      (m) => m.id === "gemini-3.8-flash",
    );
    const opusAgyOverride = ANTIGRAVITY_BUILTIN_MODEL_OVERRIDES.find(
      (m) => m.id === "claude-opus-5-5",
    );
    const orchOverride = ANTIGRAVITY_BUILTIN_MODEL_OVERRIDES.find(
      (m) => m.id === "gemini-pro-orchestrator",
    );

    expect(carbonOverride?.thinkingOptions?.map((o) => o.id)).toEqual(["low", "medium", "high"]);
    expect(carbonOverride?.thinkingOptions?.find((o) => o.isDefault)?.id).toBe("high");
    expect(summarizeThinkingOptions(carbonOverride?.thinkingOptions)).toBe("Low-High");

    expect(neonOverride?.thinkingOptions?.map((o) => o.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(summarizeThinkingOptions(neonOverride?.thinkingOptions)).toBe("Low-Extra");

    expect(flashOverride?.thinkingOptions?.map((o) => o.id)).toEqual(["low", "medium", "high"]);
    expect(flashOverride?.thinkingOptions?.find((o) => o.isDefault)?.id).toBe("medium");
    expect(opusAgyOverride?.thinkingOptions?.map((o) => o.id)).toEqual(["low", "medium", "high"]);
    expect(orchOverride?.thinkingOptions).toEqual([]);
    expect(summarizeThinkingOptions(orchOverride?.thinkingOptions)).toBe("No thinking");

    // Codex relay models get accurate reasoning efforts (and auto-review gets none)
    expect(inferModelThinkingOptions("gpt-6.2-sol", "codex-relay")?.map((o) => o.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);
    expect(inferModelThinkingOptions("gpt-5.6-luna", "codex-relay")?.map((o) => o.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(inferModelThinkingOptions("codex-auto-review", "codex-relay")).toEqual([]);

    // Reconcile heals existing wrapped antigravity & codex-relay missing thinkingOptions
    const providers: Record<string, RawProviderConfig> = {
      antigravity: {
        enabled: true,
        command: [
          "node",
          "--input-type=module",
          "-e",
          "import './ssh-proxy-launcher.mjs'",
          "--",
          "--paseo-agent=antigravity",
        ],
        env: {
          PASEO_PROXY_SOURCE_SERVER: "srv_idc",
          PASEO_PROXY_SOURCE_LABEL: "Example source host",
          PASEO_PROXY_SOURCE_AGENT: "antigravity",
        },
      },
      "codex-example-relay": {
        extends: "codex",
        label: "GPT (relay)",
        env: { OPENAI_BASE_URL: "http://relay.example.com", OPENAI_API_KEY: "sk-1" },
        models: [
          { id: "gpt-6.2-sol", label: "GPT 6.2 Sol", isDefault: true },
          { id: "codex-auto-review", label: "codex-auto-review" },
        ],
      },
    };
    const refreshedList: string[][] = [];
    const fakePaseo = {
      config: {
        get: async () => ({ config: { providers: structuredClone(providers) } }),
        patch: async (patch: { providers?: Record<string, RawProviderConfig> }) => {
          for (const [id, cfg] of Object.entries(patch.providers ?? {})) {
            providers[id] = { ...providers[id], ...cfg };
          }
        },
      },
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "antigravity", status: "ready", enabled: true },
            { provider: "codex-example-relay", status: "ready", enabled: true },
          ],
        }),
        refresh: async (arg?: { providers?: string[] }) => {
          if (arg?.providers) refreshedList.push(arg.providers);
        },
      },
    } as unknown as PluginHandlerContext["paseo"];

    const healed = await healMissingAccountDirs(fakePaseo);
    expect(healed).toEqual(expect.arrayContaining(["antigravity", "codex-example-relay"]));
    expect(providers.antigravity?.command?.slice(-2)).toEqual(["acp", "--disable-telemetry"]);
    expect(
      providers.antigravity?.additionalModels
        ?.find((m) => m.id === "gemini-4-carbon")
        ?.thinkingOptions?.map((o) => o.id),
    ).toEqual(["low", "medium", "high"]);
    expect(
      providers["codex-example-relay"]?.models
        ?.find((m) => m.id === "gpt-6.2-sol")
        ?.thinkingOptions?.map((o) => o.id),
    ).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(
      providers["codex-example-relay"]?.models?.find((m) => m.id === "codex-auto-review")?.thinkingOptions,
    ).toEqual([]);

    // Second run is idempotent (no redundant config patch/refresh)
    const secondHealed = await healMissingAccountDirs(fakePaseo);
    expect(secondHealed).toEqual([]);

    // Sanitizer clamps unsupported `xhigh` on Carbon -> `high`, clears orchestrator, preserves Neon `xhigh`
    expect(
      sanitizeAgentCreateConfigForThinking(
        { provider: "antigravity", model: "gemini-4-carbon", thinkingOptionId: "xhigh" },
        providers,
      ),
    ).toEqual({
      provider: "antigravity",
      model: "gemini-4-carbon",
      thinkingOptionId: "high",
    });

    expect(
      sanitizeAgentCreateConfigForThinking(
        { provider: "antigravity", model: "gemini-pro-orchestrator", thinkingOptionId: "high" },
        providers,
      ),
    ).toEqual({
      provider: "antigravity",
      model: "gemini-pro-orchestrator",
    });

    expect(
      sanitizeAgentCreateConfigForThinking(
        { provider: "antigravity", model: "gemini-4-neon", thinkingOptionId: "xhigh" },
        providers,
      ),
    ).toBeNull();
  });

  test("heals direct and wrapped antigravity commands missing acp and force-refreshes local usage cache", async () => {
    expect(normalizeAntigravityDirectCommand(["/Users/developer/.local/bin/agy"])).toEqual([
      "/Users/developer/.local/bin/agy",
      "acp",
    ]);
    expect(normalizeAntigravityDirectCommand(["/Users/developer/.local/bin/agy", "acp"])).toEqual([
      "/Users/developer/.local/bin/agy",
      "acp",
    ]);
    expect(normalizeAntigravityDirectCommand(undefined)).toBeUndefined();

    expect(
      antigravityCommandNeedsAcpHeal({
        command: ["node", "--input-type=module", "-e", "import './ssh-proxy-launcher.mjs'", "--", "--paseo-agent=antigravity"],
      }),
    ).toBe(true);
    expect(antigravityCommandNeedsAcpHeal({ command: ["/Users/developer/.local/bin/agy"] })).toBe(true);
    expect(antigravityCommandNeedsAcpHeal({ command: ["/Users/developer/.local/bin/agy", "acp"] })).toBe(false);

    const providers: Record<string, RawProviderConfig> = {
      antigravity: {
        enabled: true,
        command: ["/Users/developer/.local/bin/agy"],
      },
    };
    const refreshed: string[][] = [];
    const fakePaseo = {
      config: {
        get: async () => ({ config: { providers: structuredClone(providers) } }),
        patch: async (patch: { providers?: Record<string, RawProviderConfig> }) => {
          for (const [id, cfg] of Object.entries(patch.providers ?? {})) {
            providers[id] = { ...providers[id], ...cfg };
          }
        },
      },
      providers: {
        snapshot: async () => ({
          entries: [{ provider: "antigravity", status: "ready", enabled: true }],
        }),
        refresh: async (arg?: { providers?: string[] }) => {
          if (arg?.providers) refreshed.push(arg.providers);
        },
      },
    } as unknown as PluginHandlerContext["paseo"];

    expect(await ensureAntigravityCommandHealed(fakePaseo, providers)).toBe(true);
    expect(providers.antigravity?.command).toEqual(["/Users/developer/.local/bin/agy", "acp"]);
    expect(refreshed).toEqual([["antigravity"]]);
    expect(await ensureAntigravityCommandHealed(fakePaseo, providers)).toBe(false);

    const calls: Array<{ cmd: string; args: string[] }> = [];
    const ok = await refreshLocalUsageCache({
      allowInTest: true,
      exec: async (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        return { stdout: "[]", stderr: "", exitCode: 0 };
      },
    });
    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args.slice(0, 3)).toEqual(["usage", "--refresh", "--json"]);
  });

  test("reads the signed-out Qoder status when the CLI decorates the label", () => {
    expect(
      parseQoderStatusOutput("\x1b[1mAccount:\x1b[0m Not logged in\nUsername: stale").loggedIn,
    ).toBe(false);
  });

  test("handles Qoder portable launchers, status parsing, 0-model detection, PAT deploy, and logout", async () => {
    expect(DOMESTIC_ACP_PRESETS.qoder.defaultCommand).toEqual(["qoder", "--acp"]);
    expect(DOMESTIC_ACP_PRESETS.qoder.supportsLogout).toBe(true);
    expect(isLegacyNpxQoderCommand(["npx", "-y", "@qoder-ai/qodercli@1.1.78", "--acp"])).toBe(true);
    expect(isLegacyNpxQoderCommand(["qoder", "--acp"])).toBe(false);
    expect(normalizePortableAcpCommand(["npx", "-y", "@qoder-ai/qodercli@1.1.78", "--acp"], "qoder")).toEqual([
      "qoder",
      "--acp",
    ]);
    expect(canonicalAcpProgram("C:\\Users\\demo\\qoder.cmd")).toBe("qoder");
    expect(canonicalAcpProgram("/usr/local/bin/qodercli")).toBe("qoder");
    expect(
      deploymentCommand(
        ["npx", "-y", "@qoder-ai/qodercli@1.1.78", "--acp"],
        ["C:\\Users\\developer\\AppData\\Local\\ExampleVendor\\Paseo\\providers\\qoder\\qoder.cmd", "--acp"],
        "qoder",
      ),
    ).toEqual([
      "C:\\Users\\developer\\AppData\\Local\\ExampleVendor\\Paseo\\providers\\qoder\\qoder.cmd",
      "--acp",
    ]);
    expect(
      deploymentCommand(
        ["/Users/developer/.npm-global/bin/qoder", "--acp"],
        ["npx", "-y", "@qoder-ai/qodercli@1.1.78", "--acp"],
        "qoder",
      ),
    ).toEqual(["qoder", "--acp"]);

    expect(
      parseQoderStatusOutput(
        "Version: 1.1.101\nUsername: Example Developer\nEmail: developer@example.com\nUser Type: personal_standard\nLogin Method: browser\nAuth Source: local\n",
      ),
    ).toEqual({
      loggedIn: true,
      email: "developer@example.com",
      username: "Example Developer",
      planType: "personal_standard",
      authSource: "local",
    });
    expect(parseQoderStatusOutput("Version: 1.1.78\nAccount: Not logged in\n")).toEqual({
      loggedIn: false,
      email: null,
      username: null,
      planType: null,
      authSource: null,
    });

    const { deployAcpKey } = await import("./deploy-acp-key");
    const patches: unknown[] = [];
    const target = {
      config: {
        get: async () => ({
          config: {
            providers: {
              qoder: { extends: "acp", command: ["/usr/local/bin/qodercli", "--acp"] },
            },
          },
        }),
        patch: async (patch: unknown) => patches.push(patch),
      },
      dispose: async () => {},
    };
    const source = {
      config: {
        get: async () => ({
          config: {
            providers: {
              qoder: {
                extends: "acp",
                command: ["C:\\Users\\developer\\qoder.cmd", "--acp"],
                env: { QODER_PERSONAL_ACCESS_TOKEN: "qoder-pat-test" },
              },
            },
          },
        }),
      },
      hosts: { client: async () => target },
    };
    await deployAcpKey(source as unknown as PluginHandlerContext["paseo"], "qoder", "example-source");
    expect(patches).toEqual([
      { providers: { qoder: { env: { QODER_PERSONAL_ACCESS_TOKEN: "qoder-pat-test" } } } },
    ]);

    const qoderDir = await mkdtemp(path.join(os.tmpdir(), "paseo-qoder-test-"));
    try {
      await mkdir(path.join(qoderDir, ".auth"), { recursive: true });
      await writeFile(path.join(qoderDir, ".auth", "user"), "encrypted-user-blob");
      const providers: Record<string, RawProviderConfig> = {
        qoder: {
          extends: "acp",
          label: "Qoder CLI",
          command: ["qoder", "--acp"],
          env: { PASEO_ACP_PRESET: "qoder", QODER_CONFIG_DIR: qoderDir },
        },
      };
      const fakePaseo = {
        config: {
          get: async () => ({ config: { providers: structuredClone(providers) } }),
          patch: async (patch: { providers?: Record<string, RawProviderConfig>; removeProviders?: string[] }) => {
            for (const removed of patch.removeProviders ?? []) delete providers[removed];
            for (const [id, cfg] of Object.entries(patch.providers ?? {})) {
              providers[id] = { ...providers[id], ...cfg };
            }
          },
        },
        providers: {
          snapshot: async () => ({
            entries: [{ provider: "qoder", status: "ready", enabled: true, models: [] }],
          }),
          refresh: async () => {},
        },
      } as unknown as PluginHandlerContext["paseo"];

      const listed = await listAccounts(fakePaseo);
      const qoderAccount = listed.accounts.find((a) => a.id === "qoder");
      expect(qoderAccount?.providerStatus).toBe("error");
      expect(qoderAccount?.authState).toBe("logged_in");
      expect(qoderAccount?.providerError).toContain("0 available models");
      expect(qoderAccount?.hasConfiguredModels).toBe(false);
      expect(qoderAccount?.canLogout).toBe(true);

      const failedDiscovery = {
        ...fakePaseo,
        providers: {
          ...fakePaseo.providers,
          snapshot: async () => ({
            entries: [{ provider: "qoder", status: "error", enabled: true, error: "No models available for this ACP session" }],
          }),
        },
      } as unknown as PluginHandlerContext["paseo"];
      const unavailable = await listAccounts(failedDiscovery, { quick: true });
      expect(unavailable.accounts.find((a) => a.id === "qoder")).toMatchObject({
        providerStatus: "error",
        authState: "unknown",
      });

      const logoutRes = await logoutAccount(fakePaseo, "qoder");
      expect(logoutRes.ok).toBe(true);
      expect(existsSync(path.join(qoderDir, ".auth", "user"))).toBe(false);
    } finally {
      await rm(qoderDir, { recursive: true, force: true });
    }
  });

  test("classifies, normalizes, deploys PAT for, flags 0-model, and logs out qoder-cn separately from qoder", async () => {
    const { deployAcpKey } = await import("./deploy-acp-key");
    expect(
      classifyProviderMeta("qoder-cn", {
        extends: "acp",
        command: ["qodercn", "--acp"],
      }).domesticPreset,
    ).toBe("qoder-cn");
    expect(
      classifyProviderMeta("qoder-2", {
        extends: "acp",
        command: ["qoder", "--acp"],
        env: { QODERCN_CONFIG_DIR: "/tmp/.qoder-cn-2" },
      }).domesticPreset,
    ).toBe("qoder-cn");
    expect(
      deploymentCommand(["npx", "-y", "@qodercn-ai/qoderclicn@1.1.101", "--acp"], undefined, "qoder-cn"),
    ).toEqual(["qodercn", "--acp"]);
    expect(
      deploymentCommand(
        ["qodercn", "--acp"],
        ["C:\\Users\\dev\\AppData\\Local\\ExampleVendor\\Paseo\\providers\\qoder-cn\\qoderclicn.cmd", "--acp"],
        "qoder-cn",
      ),
    ).toEqual([
      "C:\\Users\\dev\\AppData\\Local\\ExampleVendor\\Paseo\\providers\\qoder-cn\\qoderclicn.cmd",
      "--acp",
    ]);

    const patches: unknown[] = [];
    const target = {
      config: {
        get: async () => ({
          config: {
            providers: {
              "qoder-cn": {
                extends: "acp",
                command: ["C:\\Users\\dev\\AppData\\Roaming\\npm\\qodercn.cmd", "--acp"],
                env: { PASEO_ACP_PRESET: "qoder-cn" },
              },
            },
          },
        }),
        patch: async (patch: unknown) => {
          patches.push(patch);
        },
      },
      dispose: async () => {},
    };
    const deployPaseo = {
      config: {
        get: async () => ({
          config: {
            providers: {
              "qoder-cn": {
                extends: "acp",
                command: ["qodercn", "--acp"],
                env: {
                  PASEO_ACP_PRESET: "qoder-cn",
                  QODERCN_PERSONAL_ACCESS_TOKEN: "qodercn-pat-test",
                },
              },
            },
          },
        }),
      },
      hosts: { client: async () => target },
    } as unknown as PluginHandlerContext["paseo"];
    await deployAcpKey(deployPaseo, "qoder-cn", "srv_win");
    expect(patches).toEqual([
      { providers: { "qoder-cn": { env: { QODERCN_PERSONAL_ACCESS_TOKEN: "qodercn-pat-test" } } } },
    ]);

    const qoderCnDir = await mkdtemp(path.join(os.tmpdir(), "paseo-qodercn-test-"));
    try {
      await mkdir(path.join(qoderCnDir, ".auth"), { recursive: true });
      await writeFile(path.join(qoderCnDir, ".auth", "user"), "encrypted-cn-user");
      const providers: Record<string, RawProviderConfig> = {
        "qoder-cn": {
          extends: "acp",
          label: "Qoder CLI CN",
          command: ["qodercn", "--acp"],
          env: { PASEO_ACP_PRESET: "qoder-cn", QODERCN_CONFIG_DIR: qoderCnDir },
        },
      };
      const fakePaseo = {
        config: {
          get: async () => ({ config: { providers: structuredClone(providers) } }),
          patch: async (patch: { providers?: Record<string, RawProviderConfig>; removeProviders?: string[] }) => {
            for (const removed of patch.removeProviders ?? []) delete providers[removed];
            for (const [id, cfg] of Object.entries(patch.providers ?? {})) {
              providers[id] = { ...providers[id], ...cfg };
            }
          },
        },
        providers: {
          snapshot: async () => ({
            entries: [{ provider: "qoder-cn", status: "ready", enabled: true, models: [] }],
          }),
          refresh: async () => {},
        },
      } as unknown as PluginHandlerContext["paseo"];

      const listed = await listAccounts(fakePaseo);
      const cnAccount = listed.accounts.find((a) => a.id === "qoder-cn");
      expect(cnAccount?.domesticPreset).toBe("qoder-cn");
      expect(cnAccount?.providerStatus).toBe("error");
      expect(cnAccount?.authState).toBe("logged_in");
      expect(cnAccount?.providerError).toContain("QODERCN_PERSONAL_ACCESS_TOKEN");
      expect(cnAccount?.canLogout).toBe(true);
      expect(cnAccount?.terminalLoginCommand).toContain("QODERCN_CONFIG_DIR=");
      expect(cnAccount?.terminalLoginCommand).toContain("login");

      const logoutRes = await logoutAccount(fakePaseo, "qoder-cn");
      expect(logoutRes.ok).toBe(true);
      expect(existsSync(path.join(qoderCnDir, ".auth", "user"))).toBe(false);
    } finally {
      await rm(qoderCnDir, { recursive: true, force: true });
    }
  });

  test("saves, masks, preserves, clears, and validates relay check-in credentials", async () => {
    const providers: Record<string, RawProviderConfig> = {};
    const fakePaseo = {
      config: {
        get: async () => ({ config: { providers: structuredClone(providers) } }),
        patch: async (patch: { providers?: Record<string, RawProviderConfig>; removeProviders?: string[] }) => {
          for (const removed of patch.removeProviders ?? []) delete providers[removed];
          for (const [id, cfg] of Object.entries(patch.providers ?? {})) {
            providers[id] = { ...providers[id], ...cfg };
          }
        },
      },
      providers: {
        snapshot: async () => ({ entries: [] }),
        refresh: async () => {},
      },
    } as unknown as PluginHandlerContext["paseo"];

    const created = await saveAccount(fakePaseo, {
      mode: "create",
      id: "relay-checkin-test",
      kind: "claude-relay",
      label: "Relay Checkin Test",
      baseUrl: "https://relay.example.com",
      apiKey: "sk-relay-api-key-1234",
      relayCheckinToken: "sys-access-token-secret-9876",
      relayCheckinUser: "42",
      relayCheckinPath: "api/user/checkin",
      models: [{ id: "claude-sonnet-4", label: "Claude Sonnet 4" }],
    });

    expect(created.account.hasRelayCheckinConfig).toBe(true);
    expect(created.account.maskedRelayCheckinToken).not.toContain("secret-9876");
    expect(created.account.relayCheckinUser).toBe("42");
    expect(created.account.relayCheckinPath).toBe("/api/user/checkin");

    // Re-saving without relayCheckinToken preserves existing token
    const kept = await saveAccount(fakePaseo, {
      mode: "edit",
      id: "relay-checkin-test",
      kind: "claude-relay",
      label: "Relay Checkin Renamed",
      baseUrl: "https://relay.example.com",
      models: [{ id: "claude-sonnet-4", label: "Claude Sonnet 4" }],
    });
    expect(kept.account.hasRelayCheckinConfig).toBe(true);
    expect(kept.account.relayCheckinUser).toBe("42");
    expect(kept.account.relayCheckinPath).toBe("/api/user/checkin");

    // Clearing removes the saved token
    const cleared = await saveAccount(fakePaseo, {
      mode: "edit",
      id: "relay-checkin-test",
      kind: "claude-relay",
      label: "Relay Checkin Cleared",
      baseUrl: "https://relay.example.com",
      clearRelayCheckinToken: true,
      relayCheckinUser: "",
      relayCheckinPath: "",
      models: [{ id: "claude-sonnet-4", label: "Claude Sonnet 4" }],
    });
    expect(cleared.account.hasRelayCheckinConfig).toBe(false);
    expect(cleared.account.maskedRelayCheckinToken).toBeNull();
    expect(cleared.account.relayCheckinUser).toBeNull();
    expect(cleared.account.relayCheckinPath).toBeNull();

    // Rejects traversal or full URL in check-in path
    await expect(
      saveAccount(fakePaseo, {
        mode: "edit",
        id: "relay-checkin-test",
        kind: "claude-relay",
        label: "Bad Path",
        baseUrl: "https://relay.example.com",
        relayCheckinPath: "https://evil.example/checkin",
        models: [{ id: "claude-sonnet-4", label: "Claude Sonnet 4" }],
      }),
    ).rejects.toThrow(/relative path/i);
  });

  test("MiniMax Code bootstrap stays double-quote-free, resolves acp-releases/runtime, parses OAuth login output, and supports logout", async () => {
    const launchCmd = domesticLaunchCommand(["mcode", "acp"], "minimax-code");
    const loginCmd = domesticActionCommand("minimax-code", "login");
    const bootstrapScript = launchCmd[3]!;
    expect(bootstrapScript).not.toContain('"');
    expect(bootstrapScript).not.toContain("\n");
    expect(loginCmd[4]).toBe("minimax-code");
    expect(loginCmd[5]).toBe("login");

    // Verify MiniMax OAuth device login output parsing.
    const sampleLoginOutput = [
      "Open: https://account.minimax.cn/oauth-authorize?user_code=VV3P-FEEJ&client_surface=tui&download_source=mcode-internal",
      "Code: VV3P-FEEJ",
      "Waiting for authorization…",
    ].join("\n");
    expect(extractAuthUrl(sampleLoginOutput)).toBe(
      "https://account.minimax.cn/oauth-authorize?user_code=VV3P-FEEJ&client_surface=tui&download_source=mcode-internal",
    );
    expect(extractDeviceCode(sampleLoginOutput)).toBe("VV3P-FEEJ");

    // End-to-end execution of inline fallback resolving ABI-matching acp-releases cli.js (skipping wrong ABI!).
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), "paseo-mm-boot-"));
    const execFileAsync = promisify(execFile);
    try {
      const wrongAbiDir = path.join(
        tmpHome,
        ".minimax-code",
        "acp-releases",
        "minimax-ai__code@0.9.9-abi999",
        "node_modules",
        "@minimax-ai",
        "code",
      );
      await mkdir(wrongAbiDir, { recursive: true });
      await writeFile(
        path.join(wrongAbiDir, "cli.js"),
        "throw new Error('WRONG_ABI_SELECTED');\n",
        "utf8",
      );

      const fakeCliDir = path.join(
        tmpHome,
        ".minimax-code",
        "acp-releases",
        `minimax-ai__code@0.8.0-abi${process.versions.modules}`,
        "node_modules",
        "@minimax-ai",
        "code",
      );
      await mkdir(fakeCliDir, { recursive: true });
      await writeFile(
        path.join(fakeCliDir, "cli.js"),
        "console.log(JSON.stringify({ argv: process.argv.slice(2), dir: process.env.MINIMAX_DATA_DIR }));\n",
        "utf8",
      );

      const env = {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        PASEO_HOME: path.join(tmpHome, ".paseo"),
        PATH: path.dirname(process.execPath),
        MINIMAX_DATA_DIR: "~/.minimax-code-2",
      };
      const acpRun = await execFileAsync(process.execPath, launchCmd.slice(1), { env });
      const acpPayload = JSON.parse(acpRun.stdout.trim()) as { argv: string[]; dir: string };
      expect(acpPayload.argv).toEqual(["acp"]);
      expect(acpPayload.dir).toBe(path.join(tmpHome, ".minimax-code-2"));
      expect(existsSync(path.join(tmpHome, ".minimax-code-2"))).toBe(true);

      const loginRun = await execFileAsync(process.execPath, loginCmd.slice(1), { env });
      const loginPayload = JSON.parse(loginRun.stdout.trim()) as { argv: string[]; dir: string };
      expect(loginPayload.argv).toEqual(["login", "--no-browser"]);
      expect(loginPayload.dir).toBe(path.join(tmpHome, ".minimax-code-2"));

      // Verify logoutAccount clears MINIMAX_DATA_DIR/auth and listAccounts exposes canLogin/canLogout.
      const dataDir = path.join(tmpHome, ".minimax-code-2");
      await mkdir(path.join(dataDir, "auth", "prod", "cn", "mcode-public"), { recursive: true });
      await writeFile(
        path.join(dataDir, "auth", "prod", "cn", "mcode-public", "auth.json"),
        '{"schemaVersion":1,"records":{}}',
        "utf8",
      );
      const providers: Record<string, RawProviderConfig> = {
        "minimax-code-2": {
          extends: "acp",
          label: "MiniMax Code (2号)",
          command: launchCmd,
          env: { PASEO_ACP_PRESET: "minimax-code", MINIMAX_DATA_DIR: dataDir },
        },
      };
      const fakePaseo = {
        config: {
          get: async () => ({ config: { providers: structuredClone(providers) } }),
          patch: async () => {},
        },
        providers: {
          snapshot: async () => ({
            entries: [{ provider: "minimax-code-2", status: "ready", enabled: true, models: [{ id: "m4", label: "M4" }] }],
          }),
          refresh: async () => {},
        },
      } as unknown as PluginHandlerContext["paseo"];

      const listed = await listAccounts(fakePaseo);
      const mm = listed.accounts.find((a) => a.id === "minimax-code-2");
      expect(mm?.domesticPreset).toBe("minimax-code");
      expect(mm?.canLogin).toBe(true);
      expect(mm?.canLogout).toBe(true);

      const logoutRes = await logoutAccount(fakePaseo, "minimax-code-2");
      expect(logoutRes.ok).toBe(true);
      expect(existsSync(path.join(dataDir, "auth"))).toBe(false);

      // Verify server/domestic-launcher.mjs works directly when configured as plugin and honors supportsActions.
      const pluginPaseoHome = path.join(tmpHome, ".paseo-plugin");
      await mkdir(pluginPaseoHome, { recursive: true });
      await writeFile(
        path.join(pluginPaseoHome, "config.json"),
        JSON.stringify({
          pluginsEnabled: true,
          plugins: { "provider-accounts": { path: process.cwd(), enabled: true } },
        }),
        "utf8",
      );
      const pluginEnv = { ...env, PASEO_HOME: pluginPaseoHome };
      const pluginAcpRun = await execFileAsync(process.execPath, launchCmd.slice(1), { env: pluginEnv });
      expect(JSON.parse(pluginAcpRun.stdout.trim())).toEqual({
        argv: ["acp"],
        dir: path.join(tmpHome, ".minimax-code-2"),
      });
      const pluginLoginRun = await execFileAsync(process.execPath, loginCmd.slice(1), { env: pluginEnv });
      expect(JSON.parse(pluginLoginRun.stdout.trim())).toEqual({
        argv: ["login", "--no-browser"],
        dir: path.join(tmpHome, ".minimax-code-2"),
      });

      // Verify older plugin without supportsActions falls back to inline login rather than launching ACP.
      const legacyPluginDir = path.join(tmpHome, "legacy-plugin");
      await mkdir(path.join(legacyPluginDir, "server"), { recursive: true });
      await writeFile(
        path.join(legacyPluginDir, "server", "domestic-launcher.mjs"),
        "export async function launch() { console.log('LEGACY_ACP_CALLED'); }\n",
        "utf8",
      );
      const legacyPaseoHome = path.join(tmpHome, ".paseo-legacy");
      await mkdir(legacyPaseoHome, { recursive: true });
      await writeFile(
        path.join(legacyPaseoHome, "config.json"),
        JSON.stringify({
          pluginsEnabled: true,
          plugins: { "provider-accounts": { path: legacyPluginDir, enabled: true } },
        }),
        "utf8",
      );
      const legacyLoginRun = await execFileAsync(process.execPath, loginCmd.slice(1), {
        env: { ...env, PASEO_HOME: legacyPaseoHome },
      });
      expect(legacyLoginRun.stdout).not.toContain("LEGACY_ACP_CALLED");
      expect(JSON.parse(legacyLoginRun.stdout.trim())).toEqual({
        argv: ["login", "--no-browser"],
        dir: path.join(tmpHome, ".minimax-code-2"),
      });
    } finally {
      await rm(tmpHome, { recursive: true, force: true });
    }
  });

  test("creates, inspects, and logs out an isolated official Antigravity Google OAuth account without touching built-in", async () => {
    const isolatedRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-iso-oauth-"));
    try {
      const providers: Record<string, RawProviderConfig> = {
        antigravity: { enabled: true },
      };
      const fakePaseo = {
        config: {
          get: async () => ({ config: { providers: structuredClone(providers) } }),
          patch: async (patch: { providers?: Record<string, RawProviderConfig>; removeProviders?: string[] }) => {
            if (patch.removeProviders) {
              for (const k of patch.removeProviders) delete providers[k];
            }
            if (patch.providers) {
              for (const [k, v] of Object.entries(patch.providers)) {
                providers[k] = v;
              }
            }
          },
        },
        providers: {
          snapshot: async () => ({
            entries: Object.keys(providers).map((provider) => ({
              provider,
              status: provider === "antigravity" ? "ready" : "error",
              enabled: true,
              error: provider === "antigravity" ? undefined : "Authentication required",
            })),
          }),
          refresh: async () => {},
        },
      } as unknown as PluginHandlerContext["paseo"];

      const saved = await saveAccount(fakePaseo, {
        mode: "create",
        id: "antigravity-official-2",
        kind: "antigravity",
        antigravityMode: "google-oauth",
        label: "Antigravity (2号)",
        isolatedDir: isolatedRoot,
        enabled: true,
      });

      expect(saved.created).toBe(true);
      expect(saved.account.id).toBe("antigravity-official-2");
      expect(saved.account.isBuiltin).toBe(false);
      expect(saved.account.kind).toBe("antigravity");
      expect(saved.account.antigravityMode).toBe("google-oauth");
      expect(saved.account.canLogin).toBe(true);
      expect(saved.account.canLogout).toBe(true);
      expect(saved.account.isolatedDir).toBe(isolatedRoot);
      expect(saved.account.authState).toBe("logged_out");

      const entry = providers["antigravity-official-2"];
      expect(entry?.extends).toBe("acp");
      expect(entry?.env?.PASEO_ACCOUNT_KIND).toBe("antigravity-oauth");
      expect(entry?.env?.ANTIGRAVITY_HOME).toBe(isolatedRoot);
      expect(entry?.env?.PASEO_ANTIGRAVITY_USE_TOKEN_FILE).toBe("1");
      expect(entry?.env?.HOME).toBeUndefined();
      expect(entry?.command?.slice(-3)).toEqual(["--paseo-agent=antigravity", "acp", "--disable-telemetry"]);
      expect(classifyProviderMeta("antigravity-official-2", entry ?? {})).toMatchObject({
        kind: "antigravity",
        antigravityMode: "google-oauth",
      });

      // Built-in antigravity was not overwritten with isolated settings
      expect(providers.antigravity?.extends).toBeUndefined();
      expect(providers.antigravity?.env).toBeUndefined();
      expect(providers.antigravity?.enabled).toBe(true);

      // Writing an OAuth token inside isolatedRoot makes ONLY the isolated account report logged_in with its email
      const tokenPath = path.join(isolatedRoot, ".gemini", "antigravity-cli", "antigravity-oauth-token");
      await mkdir(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
      await writeFile(
        tokenPath,
        JSON.stringify({
          id_token_email: "second-account@example.com",
          auth_method: "consumer",
          token: { refresh_token: "1//isolated-token" },
        }),
        { mode: 0o600 },
      );

      const listed = await listAccounts(fakePaseo);
      const isoAcc = listed.accounts.find((a) => a.id === "antigravity-official-2");
      expect(isoAcc?.authState).toBe("logged_in");
      expect(isoAcc?.accountEmail).toBe("second-account@example.com");

      // Logout removes ONLY the isolated token file
      const loggedOut = await logoutAccount(fakePaseo, "antigravity-official-2");
      expect(loggedOut.ok).toBe(true);
      expect(existsSync(tokenPath)).toBe(false);
    } finally {
      await rm(isolatedRoot, { recursive: true, force: true });
    }
  });

  test("LOAD_SSH_PROXY_LAUNCHER falls back to staged runtime when local plugin lacks ANTIGRAVITY_HOME support and refuses silent fallback when both are outdated", async () => {
    const { execFileSync } = await import("node:child_process");
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-loader-"));
    try {
      const paseoHome = path.join(sandbox, "paseo-home");
      const oldPluginDir = path.join(sandbox, "old-plugin");
      const runtimeDir = path.join(paseoHome, "plugin-data", "provider-accounts", "runtime");
      await mkdir(path.join(oldPluginDir, "server"), { recursive: true });
      await mkdir(runtimeDir, { recursive: true });

      await writeFile(
        path.join(paseoHome, "config.json"),
        JSON.stringify({
          pluginsEnabled: true,
          plugins: {
            "provider-accounts": { enabled: true, path: oldPluginDir },
          },
        }),
      );

      // Outdated v1.1.6 plugin launcher: does not mention ANTIGRAVITY_HOME
      await writeFile(
        path.join(oldPluginDir, "server", "ssh-proxy-launcher.mjs"),
        "console.log('USED_OLD_PLUGIN');\n",
      );
      // Staged v1.1.7+ runtime launcher: supports ANTIGRAVITY_HOME
      await writeFile(
        path.join(runtimeDir, "ssh-proxy-launcher.mjs"),
        "console.log('USED_STAGED_RUNTIME:' + process.env.ANTIGRAVITY_HOME);\n",
      );

      const isolatedHome = path.join(sandbox, "iso-home");
      const out = execFileSync(
        process.execPath,
        ["--input-type=module", "-e", LOAD_SSH_PROXY_LAUNCHER, "--", "--paseo-agent=antigravity", "acp"],
        {
          env: {
            ...process.env,
            PASEO_HOME: paseoHome,
            ANTIGRAVITY_HOME: isolatedHome,
          },
          encoding: "utf8",
        },
      );
      expect(out.trim()).toBe(`USED_STAGED_RUNTIME:${isolatedHome}`);

      // Without ANTIGRAVITY_HOME, normal built-in launches still use pluginLauncher as before
      const builtinOut = execFileSync(
        process.execPath,
        ["--input-type=module", "-e", LOAD_SSH_PROXY_LAUNCHER, "--", "--paseo-agent=antigravity", "acp"],
        {
          env: {
            ...process.env,
            PASEO_HOME: paseoHome,
            ANTIGRAVITY_HOME: "",
          },
          encoding: "utf8",
        },
      );
      expect(builtinOut.trim()).toBe("USED_OLD_PLUGIN");

      // When staged runtime is also outdated, refuse to silently run against default ~/.gemini
      await writeFile(
        path.join(runtimeDir, "ssh-proxy-launcher.mjs"),
        "console.log('USED_OLD_RUNTIME');\n",
      );
      let failedMessage = "";
      try {
        execFileSync(
          process.execPath,
          ["--input-type=module", "-e", LOAD_SSH_PROXY_LAUNCHER, "--", "--paseo-agent=antigravity", "acp"],
          {
            env: {
              ...process.env,
              PASEO_HOME: paseoHome,
              ANTIGRAVITY_HOME: isolatedHome,
            },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
      } catch (err) {
        const stderr = (err as { stderr?: string }).stderr ?? "";
        failedMessage = stderr || (err instanceof Error ? err.message : String(err));
      }
      expect(failedMessage).toContain("outdated and does not support isolated ANTIGRAVITY_HOME accounts");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("extractCodexAuthSummary extracts chatgpt_subscription_active_until into planExpiresAt", () => {
    const payload = Buffer.from(
      JSON.stringify({
        email: "pro@example.com",
        "https://api.openai.com/auth": {
          chatgpt_plan_type: "pro",
          chatgpt_subscription_active_until: "2027-01-04T03:30:42+00:00",
        },
      }),
    ).toString("base64url");
    const summary = extractCodexAuthSummary({
      auth_mode: "chatgpt",
      tokens: {
        access_token: "tok_access",
        id_token: `hdr.${payload}.sig`,
      },
    });
    expect(summary.loggedIn).toBe(true);
    expect(summary.email).toBe("pro@example.com");
    expect(summary.planType).toBe("pro");
    expect(summary.planExpiresAt).toBe("2027-01-04T03:30:42.000Z");
  });

  test("parseCodexSubscriptionPayload and fetchCodexLiveSubscription parse renewed ChatGPT subscriptions and fallback", async () => {
    expect(
      parseCodexSubscriptionPayload({
        plan_type: "pro",
        is_active: true,
        active_until: "2027-01-15T06:28:14Z",
        entitlement: {
          has_active_subscription: true,
          renews_at: "2027-01-15T06:28:14+00:00",
          expires_at: "2027-01-15T12:28:14+00:00",
        },
      }),
    ).toEqual({
      isActive: true,
      planType: "pro",
      planExpiresAt: "2027-01-15T06:28:14.000Z",
    });

    expect(
      parseCodexAccountsCheckPayload(
        {
          accounts: {
            "acc-team": {
              account: { plan_type: "self_serve_business_prolite" },
              entitlement: {
                has_active_subscription: true,
                renews_at: "2027-01-10T17:13:42+00:00",
              },
            },
          },
        },
        "acc-team",
      ),
    ).toEqual({
      isActive: true,
      planType: "self_serve_business_prolite",
      planExpiresAt: "2027-01-10T17:13:42.000Z",
    });

    const sandbox = await mkdtemp(path.join(os.tmpdir(), "paseo-codex-sub-"));
    try {
      await writeFile(
        path.join(sandbox, "auth.json"),
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: {
            access_token: "live-access-token",
            account_id: "acc-123",
          },
        }),
      );
      const fetchMock = vi.fn(async (url: string) => {
        if (url === "https://chatgpt.com/backend-api/subscriptions?account_id=acc-123") {
          return Response.json({
            plan_type: "pro",
            is_active: true,
            active_until: "2027-01-15T06:28:14Z",
          });
        }
        return new Response(null, { status: 404 });
      });
      vi.stubGlobal("fetch", fetchMock);
      try {
        const res = await fetchCodexLiveSubscription(sandbox);
        expect(res.subscription).toEqual({
          isActive: true,
          planType: "pro",
          planExpiresAt: "2027-01-15T06:28:14.000Z",
        });
      } finally {
        vi.unstubAllGlobals();
      }
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("listAccounts refreshes stale expired Codex JWT expiry from live subscription and caches across reloads", async () => {
    resetPlanExpiryCacheForTest();
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "paseo-codex-live-list-"));
    try {
      const codexHome = path.join(sandbox, ".codex-renewed");
      await mkdir(codexHome, { recursive: true });
      const staleIdPayload = Buffer.from(
        JSON.stringify({
          email: "renewed@example.com",
          "https://api.openai.com/auth": {
            chatgpt_account_id: "acc-renewed",
            chatgpt_plan_type: "pro",
            chatgpt_subscription_active_until: "2020-01-01T00:00:00+00:00",
          },
        }),
      ).toString("base64url");
      await writeFile(
        path.join(codexHome, "auth.json"),
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: {
            access_token: "tok_access",
            id_token: `hdr.${staleIdPayload}.sig`,
            account_id: "acc-renewed",
          },
        }),
      );

      const futureExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
      const renewedAgainExpiry = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString();
      const fakePaseo = {
        config: {
          get: async () => ({
            config: {
              providers: {
                "codex-renewed": {
                  extends: "codex",
                  label: "Codex Renewed",
                  env: {
                    CODEX_HOME: codexHome,
                    PASEO_ACCOUNT_PLAN_EXPIRES_AT: "2020-01-01T00:00:00.000Z",
                  },
                },
              },
            },
          }),
        },
        providers: {
          snapshot: async () => ({ entries: [{ provider: "codex-renewed", status: "ready" }] }),
        },
      } as unknown as PluginHandlerContext["paseo"];

      let callCount = 0;
      const fetchSub = vi.fn(async () => {
        callCount += 1;
        return {
          subscription: {
            isActive: true,
            planType: "pro",
            planExpiresAt: callCount === 1 ? futureExpiry : renewedAgainExpiry,
          },
        };
      });

      const first = await listAccounts(fakePaseo, { fetchCodexSubscription: fetchSub });
      const acc1 = first.accounts.find((a) => a.id === "codex-renewed");
      expect(acc1?.planExpiresAt).toBe(futureExpiry);
      expect(acc1?.planExpiresAtSource).toBe("auto");
      expect(fetchSub).toHaveBeenCalledTimes(1);

      // Second normal load hits the 5-minute cache for active future expiry without re-querying.
      const second = await listAccounts(fakePaseo, { fetchCodexSubscription: fetchSub });
      const acc2 = second.accounts.find((a) => a.id === "codex-renewed");
      expect(acc2?.planExpiresAt).toBe(futureExpiry);
      expect(fetchSub).toHaveBeenCalledTimes(1);

      // Explicit refresh bypasses the cache and picks up the newer renewal date.
      const third = await listAccounts(fakePaseo, {
        refreshExpiry: true,
        fetchCodexSubscription: fetchSub,
      });
      const acc3 = third.accounts.find((a) => a.id === "codex-renewed");
      expect(acc3?.planExpiresAt).toBe(renewedAgainExpiry);
      expect(fetchSub).toHaveBeenCalledTimes(2);
    } finally {
      resetPlanExpiryCacheForTest();
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("readAccountQuota caches renewed relay planExpiresAt so listAccounts stops showing expired manual expiry", async () => {
    resetPlanExpiryCacheForTest();
    const renewedIso = new Date(Date.now() + 45 * 24 * 60 * 60 * 1000).toISOString();
    const fakePaseo = {
      config: {
        get: async () => ({
          config: {
            providers: {
              "relay-renewed": {
                extends: "claude",
                label: "Sub2API Renewed",
                env: {
                  ANTHROPIC_BASE_URL: "https://sub2-renewed.example.com",
                  ANTHROPIC_AUTH_TOKEN: "sk-renewed",
                  PASEO_ACCOUNT_PLAN_EXPIRES_AT: "2020-01-01T00:00:00.000Z",
                },
              },
            },
          },
        }),
      },
      providers: {
        snapshot: async () => ({ entries: [{ provider: "relay-renewed", status: "ready" }] }),
      },
    } as unknown as PluginHandlerContext["paseo"];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "https://sub2-renewed.example.com/v1/usage") {
          return Response.json({
            remaining: 50,
            subscription: {
              daily_usage_usd: 1,
              daily_limit_usd: 10,
              expires_at: renewedIso,
            },
          });
        }
        return new Response(null, { status: 404 });
      }),
    );
    try {
      const before = await listAccounts(fakePaseo);
      expect(before.accounts.find((a) => a.id === "relay-renewed")?.planExpiresAt).toBe(
        "2020-01-01T00:00:00.000Z",
      );

      const quota = await readAccountQuota(fakePaseo, "relay-renewed");
      expect(quota.planExpiresAt).toBe(renewedIso);

      const after = await listAccounts(fakePaseo);
      const refreshed = after.accounts.find((a) => a.id === "relay-renewed");
      expect(refreshed?.planExpiresAt).toBe(renewedIso);
      expect(refreshed?.planExpiresAtSource).toBe("auto");
    } finally {
      vi.unstubAllGlobals();
      resetPlanExpiryCacheForTest();
    }
  });
});

test("a local WorkBuddy edit preserves the copied login until a replacement key is provided", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wb-key-edit-"));
  const command = ["node", "--import=data:text/javascript;base64,bGVnYWN5", "-e", "0", "workbuddy"];
  const providers: Record<string, RawProviderConfig> = {
    workbuddy: {
      extends: "acp",
      command,
      env: {
        PASEO_ACP_PRESET: "workbuddy",
        PASEO_ACCOUNT_LOGIN: JSON.stringify({
          session: { auth: { accessToken: "stale", expiresAt: 1700000000 } },
        }),
      },
    },
  };
  const paseo = {
    config: {
      get: async () => ({ config: { providers } }),
      patch: async (patch: { removeProviders?: string[]; providers?: Record<string, RawProviderConfig> }) => {
        for (const id of patch.removeProviders ?? []) delete providers[id];
        Object.assign(providers, patch.providers);
      },
    },
    providers: {
      snapshot: async () => ({ entries: [{ provider: "workbuddy", status: "ready" }] }),
      refresh: async () => {},
    },
  } as unknown as PluginHandlerContext["paseo"];
  try {
    const input = {
      mode: "edit" as const, kind: "domestic-acp" as const, domesticPreset: "workbuddy" as const,
      label: "WorkBuddy", id: "workbuddy", isolatedDir: dir,
    };
    const before = await saveAccount(paseo, input);
    expect(before.account).toMatchObject({ authState: "logged_out", terminalLoginCommand: null });
    expect(providers.workbuddy.command).toEqual(command);
    const after = await saveAccount(paseo, { ...input, apiKey: "new-test-key" });
    expect(after.account.authState).toBe("api_key");
    expect(providers.workbuddy.env).not.toHaveProperty("PASEO_ACCOUNT_LOGIN");
    expect(providers.workbuddy.env?.CODEBUDDY_API_KEY).toBe("new-test-key");
    expect(providers.workbuddy.command).toEqual(domesticLaunchCommand(
      ["codebuddy", "--acp"], "workbuddy", { isWindows: process.platform === "win32" },
    ));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
