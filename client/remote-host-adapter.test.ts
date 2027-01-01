import { beforeEach, expect, test, vi } from "vitest";
import {
  classifyProviderMeta,
  DOMESTIC_ACP_PRESETS,
  domesticLaunchCommand,
  formatCommandString,
  MINIMAX_AUTH_SOURCE_DIR_ENV,
  MINIMAX_AUTH_SOURCE_SERVER_ENV,
  normalizePortableAcpCommand,
  RELAY_CHECKIN_PATH_ENV,
  RELAY_CHECKIN_TOKEN_ENV,
  RELAY_CHECKIN_USER_ENV,
  tokenizeCommandString,
} from "../shared/contracts";
import { utf8ToBase64 } from "../shared/encoding";
import {
  exportQoderAuthViaPaseoClient,
  listAccountsViaPaseoClient,
  refreshAccountModels,
  saveAccountViaPaseoClient,
  saveCodexSourceViaPaseoClient,
  syncCodexSourceDependentsViaPaseoClient,
} from "./remote-host-adapter";

const host = vi.hoisted(() => ({
  config: { get: vi.fn(), patch: vi.fn() },
  providers: { refresh: vi.fn(), snapshot: vi.fn() },
  projects: { list: vi.fn() },
  workspaces: { list: vi.fn() },
  terminals: { create: vi.fn() },
}));
vi.mock("@getpaseo/plugin/client", () => ({ getPaseoClient: () => host }));

const id = "example-agent";
const input = {
  mode: "edit" as const,
  kind: "domestic-acp" as const,
  domesticPreset: "custom-acp" as const,
  id,
  label: "Example",
  reuseDesktopDir: true,
  customCommand: '"/home/server/Example Agent/bin/example" --profile "ACP Profile"',
};
const deploy = { crossHostDeploy: true, allowUpsert: true };
beforeEach(() => {
  vi.resetAllMocks();
  host.config.get.mockResolvedValue({ config: { providers: {} } });
  host.providers.refresh.mockResolvedValue({ acknowledged: true });
  host.providers.snapshot.mockResolvedValue({ entries: [{ provider: id, status: "ready" }] });
});

const codexSource = { serverId: "source", providerId: "codex", hostLabel: "Source" };
const linkedCodex = {
  extends: "codex",
  env: {
    PASEO_CODEX_SOURCE_SERVER: codexSource.serverId,
    PASEO_CODEX_SOURCE_PROVIDER: codexSource.providerId,
    PASEO_CODEX_SOURCE_LABEL: codexSource.hostLabel,
  },
};

test("opening a MacBook account list is read-only and uses the local plugin path for home", async () => {
  host.config.get.mockResolvedValue({
    config: {
      plugins: { "provider-accounts": { path: "/Users/test/.paseo/plugins/provider-accounts" } },
      providers: {
        antigravity: { env: { PASEO_ANTIGRAVITY_PROVIDER_ID: "antigravity" } },
        zcode: { extends: "acp", command: ["zcode-acp-server", "server"] },
        codex: { enabled: true },
      },
    },
  });
  host.providers.snapshot.mockResolvedValue({ entries: [{ provider: "codex", status: "ready" }] });
  const ensureRuntime = vi.fn().mockRejectedValue(new Error("No workspace"));
  const result = await listAccountsViaPaseoClient("macbook", { ensureRuntime });

  expect(result.hostHome).toBe("/Users/test");
  expect(result.accounts.find((account) => account.id === "codex")).toMatchObject({
    isolatedDir: "/Users/test/.codex",
    providerStatus: "ready",
  });
  expect(ensureRuntime).not.toHaveBeenCalled();
  expect(host.workspaces.list).not.toHaveBeenCalled();
  expect(host.projects.list).not.toHaveBeenCalled();
  expect(host.terminals.create).not.toHaveBeenCalled();
  expect(host.config.patch).not.toHaveBeenCalled();
  expect(host.providers.refresh).not.toHaveBeenCalled();
});

test("remote configuration retries a liveness timeout after an upgrade without repeating writes", async () => {
  vi.useFakeTimers();
  try {
    host.config.get
      .mockRejectedValueOnce(new Error("Host liveness check timed out"))
      .mockResolvedValueOnce({ config: { providers: { codex: { label: "Recovered" } } } });
    const pending = expect(listAccountsViaPaseoClient("target")).resolves.toMatchObject({
      accounts: expect.arrayContaining([expect.objectContaining({ id: "codex", label: "Recovered" })]),
    });
    await vi.advanceTimersByTimeAsync(600);
    await pending;
    expect(host.config.get).toHaveBeenCalledTimes(2);
    expect(host.config.patch).not.toHaveBeenCalled();
    expect(host.providers.refresh).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("slow provider and workspace requests leave the configured accounts usable", async () => {
  vi.useFakeTimers();
  try {
    host.config.get.mockResolvedValue({
      config: {
        providers: {
          "antigravity-work": { extends: "acp", env: { PASEO_ACCOUNT_KIND: "antigravity-oauth" } },
          claude: { enabled: false },
        },
      },
    });
    host.providers.snapshot.mockReturnValue(new Promise(() => {}));
    host.workspaces.list.mockReturnValue(new Promise(() => {}));
    host.projects.list.mockResolvedValue({ entries: [{ rootPath: "/Users/test/project" }] });
    const pending = listAccountsViaPaseoClient("macbook");
    await vi.advanceTimersByTimeAsync(2_500);
    const result = await pending;
    expect(result.remoteCapability).toBe("config-only");
    expect(result.hostHome).toBe("/Users/test");
    expect(result.accounts.find((account) => account.id === "antigravity-work")).toMatchObject({
      authState: "unknown",
      authSummary: "Select this host to view sign-in status and account email.",
    });
    expect(result.accounts.find((account) => account.id === "claude")?.providerStatus).toBe(
      "disabled",
    );
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("a missing provider snapshot does not hide config errors or relabel configured keys", async () => {
  host.config.get.mockResolvedValue({
    config: { providers: { claude: { env: { ANTHROPIC_API_KEY: "example" } } } },
  });
  host.providers.snapshot.mockRejectedValue(new Error("No snapshot"));
  const result = await listAccountsViaPaseoClient("target");
  expect(result.remoteCapability).toBe("config-only");
  expect(result.accounts[0]).toMatchObject({ id: "claude", authState: "api_key" });
  host.config.get.mockRejectedValue(new Error("Missing daemon.read permission"));
  await expect(listAccountsViaPaseoClient("target")).rejects.toThrow(
    "Missing daemon.read permission",
  );
});

test("failed manual repair reports a safe error and never refreshes a rejected patch", async () => {
  host.config.get.mockResolvedValue({
    config: { providers: { zcode: { extends: "acp", command: ["zcode-acp-server", "server"] } } },
  });
  host.config.patch.mockRejectedValue(new Error("Sensitive remote tool output"));
  const ensureRuntime = vi.fn().mockResolvedValue(undefined);
  await expect(
    listAccountsViaPaseoClient("macbook", { repair: true, ensureRuntime }),
  ).rejects.toThrow(
    new Error(
      "Could not repair the remote account setup. Check permissions and the plugin runtime on that host.",
    ),
  );
  expect(ensureRuntime).toHaveBeenCalledTimes(1);
  expect(host.config.patch).toHaveBeenCalledTimes(1);
  expect(host.providers.refresh).not.toHaveBeenCalled();
});

test("refreshing loaded accounts sends only enabled IDs without reading settings a second time", async () => {
  host.config.get.mockResolvedValue({
    config: { providers: { codex: { enabled: true }, claude: { enabled: false } } },
  });
  host.providers.snapshot.mockResolvedValue({ entries: [] });
  const { accounts } = await listAccountsViaPaseoClient("target");
  await refreshAccountModels("target", accounts);
  await refreshAccountModels("target", []);
  expect(host.providers.refresh).toHaveBeenCalledExactlyOnceWith({ providers: ["codex"] });
  expect(host.config.get).toHaveBeenCalledTimes(1);
  expect(host.providers.snapshot).toHaveBeenCalledTimes(1);
});

test("a remote Codex source binding does not prove sign-in when its route fails", async () => {
  host.config.get.mockResolvedValue({
    config: { providers: { linked: linkedCodex, off: { ...linkedCodex, enabled: false } } },
  });
  host.providers.snapshot.mockResolvedValue({
    entries: [
      { provider: "linked", status: "error", error: "Missing SSH route" },
      { provider: "off", status: "ready" },
    ],
  });
  const { accounts } = await listAccountsViaPaseoClient("target");
  expect(accounts.find((a) => a.id === "linked")).toMatchObject({
    providerError: "Missing SSH route",
    authState: "unknown",
    codexSource,
  });
  expect(accounts.find((a) => a.id === "off")).toMatchObject({
    providerStatus: "disabled",
    authState: "unknown",
  });
});

test("saving a Codex source distinguishes pending snapshots from successful and disabled saves", async () => {
  host.config.get.mockResolvedValue({ config: { providers: { codex: { enabled: true } } } });
  host.providers.snapshot.mockResolvedValue({ entries: [{ provider: "codex", status: "ready" }] });
  const source = (await listAccountsViaPaseoClient("source")).accounts[0]!;
  host.config.get.mockResolvedValue({ config: { providers: {} } });
  const save = (enabled = true, skipRefresh = false) =>
    saveCodexSourceViaPaseoClient(
      "target",
      codexSource,
      source,
      { mode: "create", kind: "codex-official", label: "Source", enabled, codexCapacityFallback: true },
      {
        skipRefresh,
        ensureRoute: async () => ({
          status: "existing",
          route: {
            serverId: "source",
            sshHost: "source",
            container: "paseo",
            containerUser: "paseo",
            containerHome: "/home/paseo",
            volumeHome: "/vol/paseo",
            owner: "1000:1000",
          },
        }),
      },
    );
  await save(false);
  await save(true, true);
  expect(host.providers.refresh).not.toHaveBeenCalled();
  const missing = await save();
  expect(missing.warning).toMatch(/not verified/i);
  expect(host.config.patch.mock.lastCall?.[0].providers[missing.id].env).toMatchObject({
    PASEO_CODEX_CAPACITY_FALLBACK: "1",
    PASEO_CODEX_SOURCE_PROVIDER: "codex",
    PASEO_CODEX_SOURCE_SERVER: "source",
  });
  host.providers.snapshot.mockResolvedValue({
    entries: [{ provider: missing.id, status: "loading" }],
  });
  expect((await save()).warning).toMatch(/loading/i);
  host.providers.snapshot.mockResolvedValue({
    entries: [{ provider: missing.id, status: "ready" }],
  });
  expect((await save()).warning).toBeUndefined();
});

test("refreshing Codex dependents checks every enabled provider after acknowledgment", async () => {
  host.config.get.mockResolvedValue({
    config: {
      providers: {
        linked: linkedCodex,
        second: linkedCodex,
        off: { ...linkedCodex, enabled: false },
      },
    },
  });
  const refresh = () => syncCodexSourceDependentsViaPaseoClient("source", "codex", ["target"]);
  const ready = { provider: "linked", status: "ready" };
  host.providers.snapshot.mockResolvedValue({
    entries: [ready, { provider: "second", status: "error" }],
  });
  expect(await refresh()).toMatchObject({ refreshedHosts: [], failedHosts: ["target"] });
  expect(host.providers.refresh).toHaveBeenCalledWith({ providers: ["linked", "second"] });
  host.providers.snapshot.mockResolvedValue({
    entries: [ready, { provider: "second", status: "loading" }],
  });
  expect(await refresh()).toMatchObject({
    refreshedHosts: [],
    failedHosts: [],
    pendingHosts: ["target"],
  });
  host.providers.snapshot.mockResolvedValue({
    entries: [ready, { provider: "second", status: "ready" }],
  });
  expect(await refresh()).toMatchObject({ refreshedHosts: ["target"], failedHosts: [] });
});

test("saves a PATH command with intact arguments and checks the target provider", async () => {
  await saveAccountViaPaseoClient("target", input, deploy);
  expect(host.config.patch).toHaveBeenCalledWith({
    providers: { [id]: expect.objectContaining({ command: ["example", "--profile", "ACP Profile"] }) },
  });
  expect(host.providers.refresh).toHaveBeenCalledWith({ providers: [id] });
  expect(host.providers.snapshot).toHaveBeenCalled();
});

test("repairs a previously distributed source path and keeps a target-local launcher", async () => {
  for (const [previous, expected] of [
    ["/home/server/Example Agent/bin/example", "example"],
    ["C:\\Tools\\Example Agent\\example.exe", "C:\\Tools\\Example Agent\\example.exe"],
  ]) {
    host.config.get.mockResolvedValue({ config: { providers: { [id]: { extends: "acp", command: [previous] } } } });
    await saveAccountViaPaseoClient("target", input, deploy);
    expect(host.config.patch).toHaveBeenLastCalledWith({
      providers: { [id]: expect.objectContaining({ command: [expected, "--profile", "ACP Profile"] }) },
    });
  }
});

test("keeps absolute executables for edits on the same host", async () => {
  await saveAccountViaPaseoClient("target", input);
  expect(host.config.patch).toHaveBeenCalledWith({
    providers: { [id]: expect.objectContaining({ command: ["/home/server/Example Agent/bin/example", "--profile", "ACP Profile"] }) },
  });
});

test("a remote edit keeps the target host's local Codex launcher and catalog together", async () => {
  const command = ["node.exe", "D:\\runtime\\codex-local.mjs", "D:\\bin\\codex.js"];
  const env = {
    OPENAI_BASE_URL: "http://127.0.0.1:21439/v1",
    OPENAI_API_KEY: "local-key",
    CODEX_HOME: "D:\\accounts\\example-agent\\home",
  };
  const models = [{ id: "neutrino-2", label: "Neutrino-2", isDefault: true }];
  host.config.get.mockResolvedValue({
    config: { providers: { [id]: { extends: "codex", command, env, models } } },
  });
  await saveAccountViaPaseoClient("target", {
    mode: "edit", id, label: "Fermion", kind: "codex-relay", baseUrl: env.OPENAI_BASE_URL, models,
  });
  expect(host.config.patch).toHaveBeenCalledTimes(1);
  expect(host.config.patch).toHaveBeenCalledWith({
    providers: { [id]: expect.objectContaining({ command, env: expect.objectContaining(env) }) },
  });
});

test("reports an unavailable deployment and refresh failures", async () => {
  host.providers.snapshot.mockResolvedValue({ entries: [{ provider: id, status: "unavailable", error: "example was not found" }] });
  await expect(saveAccountViaPaseoClient("target", input, deploy)).rejects.toThrow("example was not found");
  host.providers.refresh.mockRejectedValue(new Error("connection lost"));
  await expect(saveAccountViaPaseoClient("target", input, deploy)).rejects.toThrow("connection lost");
});

test("preserves spaces, Windows paths, quotes and empty arguments from saved argv", () => {
  const argv = ["C:\\Program Files\\agent.exe", "--prompt", `both ' and " quotes`, "", "C:\\end\\"];
  expect(tokenizeCommandString(formatCommandString(argv))).toEqual(argv);
});

test("writes only the selected credential and target-specific directory for another ACP", async () => {
  const env = { VENDOR_HOME: "/target/custom", KEEP_SETTING: "true" };
  host.config.get.mockResolvedValue({ config: { providers: { [id]: { extends: "acp", env } } } });
  await saveAccountViaPaseoClient("target", {
    ...input, customTokenEnv: "VENDOR_API_KEY", customDirEnv: "VENDOR_HOME",
    apiKey: "test-key", reuseDesktopDir: false,
  }, deploy);
  expect(host.config.patch.mock.lastCall?.[0].providers[id].env).toMatchObject({
    VENDOR_API_KEY: "test-key", VENDOR_HOME: "/target/custom",
    PASEO_ACP_TOKEN_ENV: "VENDOR_API_KEY", PASEO_ACP_DIR_ENV: "VENDOR_HOME",
    KEEP_SETTING: "true",
  });
});

test("legacy DeepSeek uses its own environment and an unknown ACP does not get a Qwen directory", async () => {
  for (const [command, key] of [["/source/bin/dsh --profile acp", "DEEPSEEK_API_KEY"], ["example --acp", "API_KEY"]]) {
    await saveAccountViaPaseoClient("target", {
      ...input, customCommand: command, apiKey: "test-key",
    }, deploy);
    const env = host.config.patch.mock.lastCall?.[0].providers[id].env;
    expect(env[key]).toBe("test-key");
    expect(env.QWEN_DIR).toBeUndefined();
    expect(env.DSH_HOME).toBeUndefined();
  }
});

test("rejects runtime configuration names before patching a target", async () => {
  for (const field of [
    {customTokenEnv: "NODE_OPTIONS"}, {customDirEnv: "PATH"},
    {customDirEnv: "JAVA_HOME"}, {customTokenEnv: "PASEO_SERVER_TOKEN"},
  ]) {
    await expect(saveAccountViaPaseoClient("target", { ...input, ...field }, deploy)).rejects.toThrow();
  }
  expect(host.config.patch).not.toHaveBeenCalled();
});

test("uses a configured target script path and refuses to copy host-specific path arguments", async () => {
  const args = { ...input, customCommand: 'node /opt/cli/main.js --config=/source/accounts.json' };
  await expect(saveAccountViaPaseoClient("target", args, deploy)).rejects.toThrow("source-host path");
  expect(host.config.patch).not.toHaveBeenCalled();
  const command = ["C:\\tools\\node.exe", "C:\\Example\\main.js", "--config=C:\\Example\\accounts.json"];
  host.config.get.mockResolvedValue({ config: { providers: { [id]: { extends: "acp", command } } } });
  await saveAccountViaPaseoClient("target", args, deploy);
  expect(host.config.patch.mock.lastCall?.[0].providers[id].command).toEqual(command);
});

test("deploying the source default account keeps an existing target login directory", async () => {
  host.config.get.mockResolvedValue({ config: { providers: { [id]: {
    extends: "acp", command: ["/target/bin/dsh"], env: { DSH_HOME: "/target/account" },
  } } } });
  await saveAccountViaPaseoClient("target", { ...input, customCommand: "dsh --profile acp" }, deploy);
  expect(host.config.patch.mock.lastCall?.[0].providers[id].env.DSH_HOME).toBe("/target/account");
});

test("deploys Qoder with portable CLI command, preserves Windows launcher, does not freeze dynamic models, and rejects 0-model targets", async () => {
  host.config.get.mockResolvedValue({
    config: {
      providers: {
        qoder: {
          extends: "acp",
          command: ["C:\\Users\\developer\\AppData\\Local\\ExampleVendor\\Paseo\\providers\\qoder\\qoder.cmd", "--acp"],
          env: { PASEO_ACP_PRESET: "qoder" },
        },
      },
    },
  });
  host.providers.snapshot.mockResolvedValue({
    entries: [{ provider: "qoder", status: "ready", models: [{ id: "auto", label: "Auto" }] }],
  });

  await saveAccountViaPaseoClient(
    "windows",
    {
      mode: "edit",
      kind: "domestic-acp",
      domesticPreset: "qoder",
      id: "qoder",
      label: "Qoder CLI",
      reuseDesktopDir: true,
      customCommand: "npx -y @qoder-ai/qodercli@1.1.78 --acp",
      models: [],
    },
    deploy,
  );
  expect(host.config.patch).toHaveBeenLastCalledWith({
    providers: {
      qoder: expect.objectContaining({
        command: [
          "C:\\Users\\developer\\AppData\\Local\\ExampleVendor\\Paseo\\providers\\qoder\\qoder.cmd",
          "--acp",
        ],
      }),
    },
  });
  expect(host.config.patch.mock.lastCall?.[0].providers.qoder.models).toBeUndefined();

  host.providers.snapshot.mockResolvedValue({
    entries: [{ provider: "qoder", status: "ready", models: [] }],
  });
  await expect(
    saveAccountViaPaseoClient(
      "example-source",
      {
        mode: "edit",
        kind: "domestic-acp",
        domesticPreset: "qoder",
        id: "qoder",
        label: "Qoder CLI",
        reuseDesktopDir: true,
        customCommand: "qoder --acp",
        models: [],
      },
      deploy,
    ),
  ).rejects.toThrow("0 available models");

  host.projects.list.mockResolvedValue({ entries: [] });
  host.workspaces.list.mockResolvedValue({ entries: [] });
  const listed = await listAccountsViaPaseoClient("example-source");
  const qoderAccount = listed.accounts.find((a) => a.id === "qoder");
  expect(qoderAccount?.hasConfiguredModels).toBe(false);
  expect(qoderAccount?.providerStatus).toBe("error");
  expect(qoderAccount?.providerError).toContain("0 available models");
});

test("syncs explicit static models across hosts for custom ACP and clears them back to dynamic discovery when empty", async () => {
  await saveAccountViaPaseoClient(
    "target",
    {
      ...input,
      models: [{ id: "deepseek-reasoner", label: "DeepSeek Reasoner", isDefault: true }],
    },
    deploy,
  );
  expect(host.config.patch.mock.lastCall?.[0].providers[id].models).toEqual([
    { id: "deepseek-reasoner", label: "DeepSeek Reasoner", isDefault: true },
  ]);

  host.config.get.mockResolvedValue({
    config: {
      providers: {
        [id]: {
          extends: "acp",
          command: ["example", "--profile", "ACP Profile"],
          models: [{ id: "deepseek-reasoner", label: "DeepSeek Reasoner", isDefault: true }],
        },
      },
    },
  });
  await saveAccountViaPaseoClient("target", { ...input, models: [] }, deploy);
  expect(host.config.patch).toHaveBeenCalledWith({ removeProviders: [id] });
  expect(host.config.patch.mock.lastCall?.[0].providers[id].models).toBeUndefined();
});

test("deploys qoder-cn with qodercn launcher preservation and surfaces 0-model error with QODERCN PAT hint", async () => {
  host.config.get.mockResolvedValue({
    config: {
      providers: {
        "qoder-cn": {
          extends: "acp",
          command: [
            "C:\\Users\\developer\\AppData\\Local\\ExampleVendor\\Paseo\\providers\\qoder-cn\\qoderclicn.cmd",
            "--acp",
          ],
          env: { PASEO_ACP_PRESET: "qoder-cn" },
        },
      },
    },
  });
  host.providers.snapshot.mockResolvedValue({
    entries: [{ provider: "qoder-cn", status: "ready", models: [{ id: "auto", label: "Auto" }] }],
  });

  await saveAccountViaPaseoClient(
    "win",
    {
      mode: "edit",
      kind: "domestic-acp",
      domesticPreset: "qoder-cn",
      id: "qoder-cn",
      label: "Qoder CLI CN",
      reuseDesktopDir: true,
      customCommand: "qodercn --acp",
      models: [],
    },
    deploy,
  );
  expect(host.config.patch).toHaveBeenLastCalledWith({
    providers: {
      "qoder-cn": expect.objectContaining({
        command: [
          "C:\\Users\\developer\\AppData\\Local\\ExampleVendor\\Paseo\\providers\\qoder-cn\\qoderclicn.cmd",
          "--acp",
        ],
        installLink: "https://docs.qoder.cn/cli/what-is-qoder-cli-cn",
      }),
    },
  });

  host.providers.snapshot.mockResolvedValue({
    entries: [{ provider: "qoder-cn", status: "ready", models: [] }],
  });
  await expect(
    saveAccountViaPaseoClient(
      "example-source",
      {
        mode: "edit",
        kind: "domestic-acp",
        domesticPreset: "qoder-cn",
        id: "qoder-cn",
        label: "Qoder CLI CN",
        reuseDesktopDir: true,
        customCommand: "qodercn --acp",
        models: [],
      },
      deploy,
    ),
  ).rejects.toThrow("QODERCN_PERSONAL_ACCESS_TOKEN");

  // Deploying browser-logged-in qoder-cn without a PAT to an unauthenticated target succeeds with a warning.
  host.providers.snapshot.mockResolvedValue({
    entries: [
      {
        provider: "qoder-cn",
        status: "error",
        error: "Authentication required: Authentication is required.",
        models: [],
      },
    ],
  });
  const pendingResult = await saveAccountViaPaseoClient(
    "macmini",
    {
      mode: "edit",
      kind: "domestic-acp",
      domesticPreset: "qoder-cn",
      id: "qoder-cn",
      label: "Qoder CLI CN",
      reuseDesktopDir: true,
      customCommand: "qodercn --acp",
      models: [],
    },
    deploy,
  );
  expect(pendingResult.id).toBe("qoder-cn");
  expect(pendingResult.warning).toContain("Sign in on the target host");

  // If a PAT WAS supplied and the target still returns Authentication required, fail loudly.
  await expect(
    saveAccountViaPaseoClient(
      "macmini",
      {
        mode: "edit",
        kind: "domestic-acp",
        domesticPreset: "qoder-cn",
        id: "qoder-cn",
        label: "Qoder CLI CN",
        reuseDesktopDir: true,
        customCommand: "qodercn --acp",
        apiKey: "bad-pat-token",
        models: [],
      },
      deploy,
    ),
  ).rejects.toThrow("Authentication required");
});

test("hydrates remote Qoder CN browser auth before patching clean config and cleans up temporary sync provider", async () => {
  host.config.get.mockResolvedValue({
    config: {
      plugins: {
        "provider-accounts": {
          path: "C:\\Users\\developer\\.paseo\\plugin-distribution\\replicas\\provider-accounts\\rev1",
          enabled: true,
        },
      },
      providers: {
        "qoder-cn": {
          extends: "acp",
          command: [
            "C:\\Users\\developer\\AppData\\Local\\ExampleVendor\\Paseo\\providers\\qoder-cn\\qodercn.cmd",
            "--acp",
          ],
          env: {
            PASEO_ACP_PRESET: "qoder-cn",
            QODERCN_CONFIG_DIR: "C:\\Users\\developer\\.qoder-cn",
            QODERCN_PERSONAL_ACCESS_TOKEN: "stale-old-pat",
          },
        },
      },
    },
  });
  host.providers.snapshot.mockResolvedValue({
    entries: [{ provider: "qoder-cn", status: "ready", models: [{ id: "auto", label: "Auto" }] }],
  });

  const result = await saveAccountViaPaseoClient(
    "windows",
    {
      mode: "edit",
      kind: "domestic-acp",
      domesticPreset: "qoder-cn",
      id: "qoder-cn",
      label: "Qoder CLI CN",
      reuseDesktopDir: true,
      customCommand: "qodercn --acp",
      models: [],
    },
    {
      ...deploy,
      qoderBrowserAuth: {
        preset: "qoder-cn",
        user: "synced-browser-user-blob",
        machineId: "4ddaf83a-ae18-468b-9b77-d77ca94492a2",
      },
    },
  );

  expect(result.warning).toBeUndefined();
  const patches = host.config.patch.mock.calls.map(([arg]) => arg);
  const syncAdd = patches.find((p) =>
    Object.keys(p.providers ?? {}).some((k) => k.startsWith("qoder-auth-sync-cn-")),
  );
  expect(syncAdd).toBeDefined();
  const syncId = Object.keys(syncAdd.providers)[0]!;
  expect(syncAdd.providers[syncId].command[0]).toBe("node.exe");
  expect(syncAdd.providers[syncId].env).toMatchObject({
    QODERCN_CONFIG_DIR: "C:\\Users\\developer\\.qoder-cn",
    PASEO_QODER_SYNC_DIR_ENV: "QODERCN_CONFIG_DIR",
    PASEO_QODER_SYNC_DIR_NAME: ".qoder-cn",
    PASEO_QODER_SYNC_USER: "synced-browser-user-blob",
    PASEO_QODER_SYNC_MACHINE_ID: "4ddaf83a-ae18-468b-9b77-d77ca94492a2",
  });
  expect(patches).toContainEqual({ removeProviders: [syncId] });

  const finalPatch = patches[patches.length - 1];
  expect(finalPatch.providers["qoder-cn"].command).toEqual([
    "C:\\Users\\developer\\AppData\\Local\\ExampleVendor\\Paseo\\providers\\qoder-cn\\qodercn.cmd",
    "--acp",
  ]);
  expect(finalPatch.providers["qoder-cn"].env.QODERCN_PERSONAL_ACCESS_TOKEN).toBeUndefined();
  expect(finalPatch.providers["qoder-cn"].env.PASEO_QODER_SYNC_USER).toBeUndefined();

  // If browser auth was synced and the target still returns Authentication required, fail loudly.
  host.providers.snapshot.mockResolvedValue({
    entries: [{ provider: "qoder-cn", status: "error", error: "Authentication required", models: [] }],
  });
  await expect(
    saveAccountViaPaseoClient(
      "windows",
      {
        mode: "edit",
        kind: "domestic-acp",
        domesticPreset: "qoder-cn",
        id: "qoder-cn",
        label: "Qoder CLI CN",
        reuseDesktopDir: true,
        customCommand: "qodercn --acp",
        models: [],
      },
      {
        ...deploy,
        qoderBrowserAuth: {
          preset: "qoder-cn",
          user: "synced-browser-user-blob",
          machineId: "4ddaf83a-ae18-468b-9b77-d77ca94492a2",
        },
      },
    ),
  ).rejects.toThrow("Authentication required");
});

test("exportQoderAuthViaPaseoClient returns PAT from remote config without creating a terminal", async () => {
  host.config.get.mockResolvedValue({
    config: {
      providers: {
        "qoder-cn": {
          extends: "acp",
          command: ["qodercn", "--acp"],
          env: {
            PASEO_ACP_PRESET: "qoder-cn",
            QODERCN_PERSONAL_ACCESS_TOKEN: "qcn-pat-secret",
          },
        },
      },
    },
  });

  const exported = await exportQoderAuthViaPaseoClient("remote-src", "qoder-cn", "qoder-cn");
  expect(exported).toEqual({
    kind: "pat",
    preset: "qoder-cn",
    tokenEnv: "QODERCN_PERSONAL_ACCESS_TOKEN",
    token: "qcn-pat-secret",
  });
  expect(host.terminals.create).not.toHaveBeenCalled();
});

test("exportQoderAuthViaPaseoClient reads browser auth via remote terminal and cleans up", async () => {
  host.config.get.mockResolvedValue({
    config: {
      providers: {
        qoder: {
          extends: "acp",
          command: ["qoder", "--acp"],
          env: { PASEO_ACP_PRESET: "qoder", QODER_CONFIG_DIR: "/home/paseo/.qoder" },
        },
      },
    },
  });
  host.workspaces.list.mockResolvedValue({ entries: [{ id: "ws-1", directory: "/home/paseo/repo" }] });

  let nonce = "";
  const written: string[] = [];
  const kill = vi.fn().mockResolvedValue(undefined);
  host.terminals.create.mockResolvedValue({
    id: "term-1",
    write: (data: string) => {
      written.push(data);
      const match = data.match(/n='([a-z0-9]+)'/);
      if (match?.[1]) nonce = match[1];
      return data.length;
    },
    capture: vi.fn().mockImplementation(async () => {
      const b64 = utf8ToBase64(
        JSON.stringify({ machineId: "mid-1234", user: "encrypted-user-blob" }),
      );
      return {
        lines: [
          `$ ${written[0] ?? ""}`,
          `__QEXP_OK_${nonce}__`,
          b64.slice(0, 12),
          b64.slice(12),
          `__QEXP_OKE_${nonce}__`,
        ],
      };
    }),
    kill,
  });

  const exported = await exportQoderAuthViaPaseoClient("idc", "qoder", "qoder");
  expect(exported).toEqual({
    kind: "browser-auth",
    preset: "qoder",
    machineId: "mid-1234",
    user: "encrypted-user-blob",
  });
  expect(written[0]).not.toContain("!");
  expect(kill).toHaveBeenCalledTimes(1);
});

test("hydrateRemoteQoderBrowserAuth falls back to terminal when temp ACP hydrator is unavailable, and fails if no terminal is available", async () => {
  host.config.get.mockResolvedValue({
    config: {
      providers: {
        qoder: {
          extends: "acp",
          command: ["qoder", "--acp"],
          env: { PASEO_ACP_PRESET: "qoder" },
        },
      },
    },
  });
  host.workspaces.list.mockResolvedValue({ entries: [] });
  host.providers.snapshot.mockImplementation(async () => {
    const syncPatch = host.config.patch.mock.calls
      .map(([arg]) => arg)
      .find((p) => Object.keys(p.providers ?? {}).some((k) => k.startsWith("qoder-auth-sync-intl-")));
    const syncId = syncPatch ? Object.keys(syncPatch.providers)[0]! : "none";
    return {
      entries: [
        { provider: syncId, status: "unavailable", error: "command 'node' not found" },
        { provider: "qoder", status: "ready", models: [{ id: "auto", label: "Auto" }] },
      ],
    };
  });

  await expect(
    saveAccountViaPaseoClient(
      "macbook",
      {
        mode: "edit",
        kind: "domestic-acp",
        domesticPreset: "qoder",
        id: "qoder",
        label: "Qoder CLI",
        reuseDesktopDir: true,
        customCommand: "qoder --acp",
        models: [],
      },
      {
        ...deploy,
        qoderBrowserAuth: {
          preset: "qoder",
          user: "synced-user",
          machineId: "synced-mid",
        },
      },
    ),
  ).rejects.toThrow("command 'node' not found");

  // Now provide a workspace + terminal fallback and verify hydration succeeds.
  host.config.patch.mockClear();
  host.workspaces.list.mockResolvedValue({ entries: [{ id: "ws-mbp", directory: "/Users/developer/proj" }] });
  let nonce = "";
  let sentPayload = false;
  const kill = vi.fn().mockResolvedValue(undefined);
  host.terminals.create.mockResolvedValue({
    id: "term-hyd",
    write: (data: string) => {
      const match = data.match(/n='([a-z0-9]+)'/);
      if (match?.[1]) nonce = match[1];
      if (nonce && data.includes(`END_${nonce}`)) sentPayload = true;
      return data.length;
    },
    capture: vi.fn().mockImplementation(async () => ({
      lines: sentPayload ? [`QH_R_${nonce}`, `QH_O_${nonce}`] : [`QH_R_${nonce}`],
    })),
    kill,
  });

  const ok = await saveAccountViaPaseoClient(
    "macbook",
    {
      mode: "edit",
      kind: "domestic-acp",
      domesticPreset: "qoder",
      id: "qoder",
      label: "Qoder CLI",
      reuseDesktopDir: true,
      customCommand: "qoder --acp",
      models: [],
    },
    {
      ...deploy,
      qoderBrowserAuth: {
        preset: "qoder",
        user: "synced-user",
        machineId: "synced-mid",
      },
    },
  );
  expect(ok.id).toBe("qoder");
  expect(sentPayload).toBe(true);
  expect(kill).toHaveBeenCalledTimes(1);
});

test("saveAccountViaPaseoClient ignores stale cross-OS QODER_CONFIG_DIR during cross-host deploy", async () => {
  host.config.get.mockResolvedValue({
    config: {
      plugins: {
        "provider-accounts": {
          path: "C:\\Users\\developer\\.paseo\\plugin-distribution\\replicas\\provider-accounts\\rev1",
          enabled: true,
        },
      },
      providers: {
        qoder: {
          extends: "acp",
          command: ["C:\\Users\\developer\\AppData\\Local\\ExampleVendor\\Paseo\\providers\\qoder\\qoder.cmd", "--acp"],
          env: {
            PASEO_ACP_PRESET: "qoder",
            QODER_CONFIG_DIR: "/Users/developer/.qoder",
          },
        },
      },
    },
  });
  host.providers.snapshot.mockResolvedValue({
    entries: [{ provider: "qoder", status: "ready", models: [{ id: "auto", label: "Auto" }] }],
  });

  await saveAccountViaPaseoClient(
    "windows",
    {
      mode: "edit",
      kind: "domestic-acp",
      domesticPreset: "qoder",
      id: "qoder",
      label: "Qoder CLI",
      reuseDesktopDir: true,
      customCommand: "qoder --acp",
      models: [],
    },
    deploy,
  );

  const finalPatch = host.config.patch.mock.lastCall?.[0];
  expect(finalPatch.providers.qoder.env.QODER_CONFIG_DIR).toBeUndefined();
});

test.each(["trae", "workbuddy"] as const)("deploys %s using the destination plugin and verifies its catalog", async preset => {
  const standard = [...DOMESTIC_ACP_PRESETS[preset].defaultCommand];
  const command = domesticLaunchCommand(standard, preset);
  expect(normalizePortableAcpCommand(command, preset)).toEqual(standard);
  await expect(saveAccountViaPaseoClient("target", {
    ...input, domesticPreset: preset, customCommand: formatCommandString(standard),
  }, deploy)).rejects.toThrow("0 available models");
  expect(host.config.patch.mock.lastCall?.[0].providers[id].command).toEqual(command);
});

test("recognizes MiniMax accounts created before the preset existed", () => {
  const command = ["npx", "-y", "-p", "@minimax-ai/code@0.6.13", "mcode", "acp"];
  expect(classifyProviderMeta("main", {extends: "acp", command}).domesticPreset).toBe("minimax-code");
  expect(domesticLaunchCommand(command, "minimax-code")).toEqual(domesticLaunchCommand(["mcode", "acp"], "minimax-code"));
});

test("deploys zcode with the target's login even without Provider Accounts installed", async () => {
  const standard = [...DOMESTIC_ACP_PRESETS.zcode.defaultCommand];
  const source = domesticLaunchCommand(standard, "zcode");
  host.providers.snapshot.mockResolvedValue({ entries: [{ provider: id, status: "ready", models: [{ id: "test-model" }] }] });
  await saveAccountViaPaseoClient("target", {
    ...input, domesticPreset: "zcode", customCommand: formatCommandString(source),
  }, deploy);
  expect(host.config.patch.mock.lastCall?.[0].providers[id].command).toEqual(["npx", "-y", "zcode-acp-server@0.88.1", "server"]);
  expect(host.providers.refresh).toHaveBeenCalledWith({ providers: [id] });
});

test("deploys minimax-code using the concurrency-safe domestic bootstrap across POSIX and Windows hosts", async () => {
  const source = domesticLaunchCommand(["mcode", "acp"], "minimax-code");
  host.providers.snapshot.mockResolvedValue({ entries: [{ provider: id, status: "ready", models: [{ id: "m4" }] }] });
  await saveAccountViaPaseoClient("target", {
    ...input, domesticPreset: "minimax-code", customCommand: formatCommandString(source),
  }, deploy);
  expect(host.config.patch.mock.lastCall?.[0].providers[id].command).toEqual(source);
  expect(host.providers.refresh).toHaveBeenCalledWith({ providers: [id] });

  // Upgrades legacy npx package command on Windows to node.exe domestic bootstrap to avoid npx tar races.
  const previous = ["npx", "-y", "-p", "@minimax-ai/code@0.6.13", "mcode", "acp"];
  host.config.get.mockResolvedValue({
    config: {
      plugins: { "provider-accounts": { path: "C:\\Users\\dev\\.paseo\\plugins\\provider-accounts", enabled: true } },
      providers: { [id]: { extends: "acp", command: previous } },
    },
  });
  await saveAccountViaPaseoClient("windows", {
    ...input, domesticPreset: "minimax-code", customCommand: "mcode acp",
  }, deploy);
  expect(host.config.patch.mock.lastCall?.[0].providers[id].command).toEqual(
    domesticLaunchCommand(["mcode", "acp"], "minimax-code", { isWindows: true }),
  );
});

test("adding minimax-code-2 across hosts warns instead of failing when target needs host sign-in, but still fails if API key is invalid", async () => {
  host.config.get.mockResolvedValue({
    config: {
      plugins: { "provider-accounts": { path: "/home/dev/.paseo/plugins/provider-accounts", enabled: true } },
      providers: {},
    },
  });
  host.providers.snapshot.mockResolvedValue({
    entries: [
      {
        provider: "minimax-code-2",
        status: "error",
        error: "Authentication required: Run `mcode login` and try again.",
      },
    ],
  });

  const saved = await saveAccountViaPaseoClient(
    "remote-host",
    {
      mode: "create",
      kind: "domestic-acp",
      domesticPreset: "minimax-code",
      id: "minimax-code-2",
      label: "MiniMax Code (2号)",
      reuseDesktopDir: false,
      models: [],
    },
    deploy,
  );
  expect(saved.id).toBe("minimax-code-2");
  expect(saved.warning).toContain("MiniMax API key");
  const patched = host.config.patch.mock.lastCall?.[0].providers["minimax-code-2"];
  expect(patched.command).toEqual(domesticLaunchCommand(["mcode", "acp"], "minimax-code"));
  expect(patched.env.MINIMAX_DATA_DIR).toBe("/home/dev/.minimax-code-2");

  // With an API key supplied, Authentication required still fails loudly.
  await expect(
    saveAccountViaPaseoClient(
      "remote-host",
      {
        mode: "create",
        kind: "domestic-acp",
        domesticPreset: "minimax-code",
        id: "minimax-code-2",
        label: "MiniMax Code (2号)",
        reuseDesktopDir: false,
        apiKey: "sk-bad-minimax-key",
        models: [],
      },
      deploy,
    ),
  ).rejects.toThrow("Authentication required");
});

test.each(["minimax-code", "zcode"] as const)("deploys a %s model key even without Provider Accounts installed on the target", async preset => {
  const { defaultCommand, tokenEnv } = DOMESTIC_ACP_PRESETS[preset];
  const args = { ...input, domesticPreset: preset, customCommand: formatCommandString(defaultCommand) };
  const deployModelKey = vi.fn(async () => {
    expect(host.config.patch).toHaveBeenCalled();
    expect(host.providers.refresh).not.toHaveBeenCalled();
  });
  host.providers.snapshot.mockResolvedValue({ entries: [{ provider: id, status: "ready", models: [{ id: "test-model" }] }] });
  await saveAccountViaPaseoClient("target", args, { ...deploy, deployModelKey });
  expect(host.config.patch.mock.lastCall?.[0].providers[id].command).toEqual(domesticLaunchCommand([...defaultCommand], preset));
  expect(host.config.patch.mock.lastCall?.[0].providers[id].env[tokenEnv!]).toBeUndefined();
  expect(deployModelKey).toHaveBeenCalledExactlyOnceWith(id);
});

test.each([
  ["node", "--input-type=module", "-e", "old domestic-launcher.mjs", "workbuddy"],
  ["node", "--import=data:text/javascript;base64,bGVnYWN5", "-e", "0", "workbuddy"],
].map(command => ({ command })))("deploys workbuddy to Windows and replaces a stale launcher ($command)", async ({ command }) => {
  host.config.get.mockResolvedValue({
    config: {
      pluginsEnabled: true,
      plugins: {
        "provider-accounts": {
          path: "C:\\Users\\developer\\.paseo\\plugin-distribution\\replicas\\provider-accounts\\old-rev",
          enabled: true,
        },
      },
      providers: {
        workbuddy: {
          extends: "acp",
          command,
          env: {
            PASEO_ACP_PRESET: "workbuddy",
            CODEBUDDY_CONFIG_DIR: "C:\\Users\\developer\\.workbuddy",
            CODEBUDDY_API_KEY: "stale-key",
            PASEO_ACCOUNT_LOGIN: "old-session",
          },
        },
      },
    },
  });

  let syncProviderId = "";
  let syncNonce = "";
  host.config.patch.mockImplementation(async (patch: Record<string, unknown>) => {
    const providers = patch.providers as Record<string, { command?: string[]; env?: Record<string, string> }> | undefined;
    const syncKey = providers ? Object.keys(providers).find((k) => k.startsWith("workbuddy-auth-sync-")) : undefined;
    if (syncKey) {
      syncProviderId = syncKey;
      syncNonce = providers?.[syncKey]?.env?.PASEO_WORKBUDDY_SYNC_NONCE ?? "";
      expect(providers?.[syncKey]?.command?.[0]).toBe("node.exe");
    }
    return { config: { providers: {} } };
  });
  host.providers.snapshot.mockImplementation(async () => ({
    entries: [
      ...(syncProviderId
        ? [{ provider: syncProviderId, status: "error", error: `exit code 0\nPASEO_WORKBUDDY_SYNC_OK:${syncNonce}` }]
        : []),
      { provider: "workbuddy", status: "ready", models: [{ id: "hy4std", label: "Auto" }] },
    ],
  }));

  const sessionJson = JSON.stringify({
    account: { uid: "u-mac", nickname: "mac-user" },
    auth: { accessToken: "jwt-from-mac", domain: "www.codebuddy.cn" },
  });

  const saved = await saveAccountViaPaseoClient(
    "windows-dev",
    {
      mode: "edit",
      kind: "domestic-acp",
      domesticPreset: "workbuddy",
      id: "workbuddy",
      label: "WorkBuddy",
      reuseDesktopDir: true,
      customCommand: "codebuddy --acp",
      codebuddyRegion: "internal",
      models: [],
    },
    {
      ...deploy,
      workbuddyAuth: { kind: "session", sessionJson },
    },
  );

  expect(saved.id).toBe("workbuddy");
  const patchCalls = host.config.patch.mock.calls.map((c) => c[0] as Record<string, unknown>);
  const finalSave = patchCalls.find(
    (p) => p.providers && typeof p.providers === "object" && "workbuddy" in (p.providers as Record<string, unknown>),
  ) as { providers: { workbuddy: { command: string[]; env: Record<string, string> } } };
  expect(finalSave.providers.workbuddy.command[0]).toBe("node.exe");
  expect(finalSave.providers.workbuddy.command).toEqual(
    domesticLaunchCommand(["codebuddy", "--acp"], "workbuddy", { isWindows: true }),
  );
  expect(finalSave.providers.workbuddy.env.CODEBUDDY_CONFIG_DIR).toBe("C:\\Users\\developer\\.workbuddy");
  expect(finalSave.providers.workbuddy.env.CODEBUDDY_AUTH_SNAPSHOT_PATH).toBe(
    "C:\\Users\\developer\\.workbuddy\\paseo-auth-snapshot.json",
  );
  expect(finalSave.providers.workbuddy.env.CODEBUDDY_CREDENTIALS_IN_MEMORY).toBe("1");
  expect(finalSave.providers.workbuddy.env.CODEBUDDY_API_KEY).toBeUndefined();
  expect(finalSave.providers.workbuddy.env.PASEO_ACCOUNT_LOGIN).toBeUndefined();
});

test("falls back to terminal hydration when WorkBuddy one-shot ACP sync fails", async () => {
  host.config.get.mockResolvedValue({ config: { providers: {} } });
  host.workspaces.list.mockResolvedValue({ entries: [{ id: "ws-win", directory: "E:\\work\\proj" }] });
  let syncId = "";
  let termNonce = "";
  let sentEnd = false;
  const kill = vi.fn().mockResolvedValue(undefined);
  host.config.patch.mockImplementation(async (patch: Record<string, unknown>) => {
    const providers = patch.providers as Record<string, unknown> | undefined;
    const key = providers ? Object.keys(providers).find((k) => k.startsWith("workbuddy-auth-sync-")) : undefined;
    if (key) syncId = key;
    return { config: { providers: {} } };
  });
  host.providers.snapshot.mockImplementation(async () => ({
    entries: [
      ...(syncId ? [{ provider: syncId, status: "error", error: "spawn node ENOENT" }] : []),
      { provider: "workbuddy", status: "ready", models: [{ id: "hy4std", label: "Auto" }] },
    ],
  }));
  host.terminals.create.mockResolvedValue({
    id: "term-wb",
    write: (data: string) => {
      const m = data.match(/n='([a-z0-9]+)'/);
      if (m?.[1]) termNonce = m[1];
      if (termNonce && data.includes(`END_${termNonce}`)) sentEnd = true;
      return data.length;
    },
    capture: vi.fn().mockImplementation(async () => ({
      lines: sentEnd ? [`WH_R_${termNonce}`, `WH_O_${termNonce}`] : [`WH_R_${termNonce}`],
    })),
    kill,
  });

  const saved = await saveAccountViaPaseoClient(
    "linux-host",
    {
      mode: "edit",
      kind: "domestic-acp",
      domesticPreset: "workbuddy",
      id: "workbuddy",
      label: "WorkBuddy",
      reuseDesktopDir: true,
      customCommand: "codebuddy --acp",
      models: [],
    },
    {
      ...deploy,
      workbuddyAuth: { kind: "auth-token", token: "tok-123" },
    },
  );
  expect(saved.id).toBe("workbuddy");
  expect(sentEnd).toBe(true);
  expect(kill).toHaveBeenCalledTimes(1);
});

test.each([
  { command: ["node", "--input-type=module", "-e", "process.env.PASEO_ACCOUNT_LOGIN", "minimax-code"] },
  { command: ["node", "--import=data:text/javascript;base64,bGVnYWN5", "-e", "0", "minimax-code"] },
])("replaces a copied MiniMax login on save ($command)", async ({ command }) => {
  const miniMaxId = "minimax-code";
  host.config.get.mockResolvedValue({
    config: {
      providers: {
        [miniMaxId]: {
          extends: "acp",
          command,
          env: {
            PASEO_ACP_PRESET: miniMaxId,
            PASEO_ACCOUNT_LOGIN: "expired-test-login",
            KEEP_SETTING: "true",
          },
        },
      },
    },
  });
  host.providers.snapshot.mockResolvedValue({
    entries: [{ provider: miniMaxId, status: "ready" }],
  });

  await saveAccountViaPaseoClient("target", {
    ...input,
    id: miniMaxId,
    domesticPreset: "minimax-code",
    customCommand: formatCommandString(command),
  });

  const provider = host.config.patch.mock.lastCall?.[0].providers[miniMaxId];
  expect(provider.command).toEqual(domesticLaunchCommand(["mcode", "acp"], "minimax-code"));
  expect(provider.env).toMatchObject({ PASEO_ACP_PRESET: miniMaxId, KEEP_SETTING: "true" });
  expect(provider.env).not.toHaveProperty("PASEO_ACCOUNT_LOGIN");
});

test("saves, lists/masks, preserves, clears, and cleans up relay check-in config, and rejects invalid paths", async () => {
  // 1. Save a new Claude relay with check-in token, user ID, and relative path (missing leading slash gets normalized).
  host.config.get.mockResolvedValue({ config: { providers: {} } });
  host.providers.snapshot.mockResolvedValue({
    entries: [{ provider: "my-relay", status: "ready" }],
  });

  await saveAccountViaPaseoClient("remote", {
    mode: "create",
    id: "my-relay",
    kind: "claude-relay",
    label: "My NewAPI Relay",
    baseUrl: "https://relay.example.com",
    apiKey: "sk-relay-main-key",
    relayCheckinToken: "sys-access-token-987654321",
    relayCheckinUser: "42",
    relayCheckinPath: "api/user/checkin",
    models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true }],
  });

  const savedRelayEnv = host.config.patch.mock.lastCall?.[0].providers["my-relay"].env;
  expect(savedRelayEnv).toMatchObject({
    [RELAY_CHECKIN_TOKEN_ENV]: "sys-access-token-987654321",
    [RELAY_CHECKIN_USER_ENV]: "42",
    [RELAY_CHECKIN_PATH_ENV]: "/api/user/checkin",
  });

  // 2. listAccountsViaPaseoClient masks the token and exposes relay check-in metadata (and false/null on non-relay).
  host.config.get.mockResolvedValue({
    config: {
      providers: {
        "my-relay": {
          extends: "claude",
          label: "My NewAPI Relay",
          env: savedRelayEnv,
        },
        codex: {
          env: {
            [RELAY_CHECKIN_TOKEN_ENV]: "ignored-on-official",
          },
        },
      },
    },
  });
  host.projects.list.mockResolvedValue({ entries: [] });
  host.workspaces.list.mockResolvedValue({ entries: [] });
  const listed = await listAccountsViaPaseoClient("remote");
  const relayAccount = listed.accounts.find((a) => a.id === "my-relay");
  expect(relayAccount?.hasRelayCheckinConfig).toBe(true);
  expect(relayAccount?.maskedRelayCheckinToken).toBe("sys-ac•••4321");
  expect(relayAccount?.relayCheckinUser).toBe("42");
  expect(relayAccount?.relayCheckinPath).toBe("/api/user/checkin");
  const officialCodex = listed.accounts.find((a) => a.id === "codex");
  expect(officialCodex?.hasRelayCheckinConfig).toBe(false);
  expect(officialCodex?.maskedRelayCheckinToken).toBeNull();

  // 3. Edit without passing relayCheckinToken preserves existing token and updates user/path.
  host.config.patch.mockClear();
  await saveAccountViaPaseoClient("remote", {
    mode: "edit",
    id: "my-relay",
    kind: "claude-relay",
    label: "My NewAPI Relay",
    baseUrl: "https://relay.example.com",
    relayCheckinUser: "99",
    relayCheckinPath: "/api/user/sign_in",
    models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true }],
  });
  const preservedEnv = host.config.patch.mock.lastCall?.[0].providers["my-relay"].env;
  expect(preservedEnv[RELAY_CHECKIN_TOKEN_ENV]).toBe("sys-access-token-987654321");
  expect(preservedEnv[RELAY_CHECKIN_USER_ENV]).toBe("99");
  expect(preservedEnv[RELAY_CHECKIN_PATH_ENV]).toBe("/api/user/sign_in");

  // 4. clearRelayCheckinToken removes the token and triggers clean replace.
  host.config.patch.mockClear();
  await saveAccountViaPaseoClient("remote", {
    mode: "edit",
    id: "my-relay",
    kind: "claude-relay",
    label: "My NewAPI Relay",
    baseUrl: "https://relay.example.com",
    clearRelayCheckinToken: true,
    relayCheckinUser: "",
    relayCheckinPath: "",
    models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true }],
  });
  expect(host.config.patch).toHaveBeenCalledWith({ removeProviders: ["my-relay"] });
  const clearedEnv = host.config.patch.mock.lastCall?.[0].providers["my-relay"].env;
  expect(clearedEnv[RELAY_CHECKIN_TOKEN_ENV]).toBeUndefined();
  expect(clearedEnv[RELAY_CHECKIN_USER_ENV]).toBeUndefined();
  expect(clearedEnv[RELAY_CHECKIN_PATH_ENV]).toBeUndefined();

  // 5. Invalid relayCheckinPath is rejected before patching.
  host.config.patch.mockClear();
  for (const badPath of ["https://evil.example/checkin", "//evil.example/checkin", "/api/../secret"]) {
    await expect(
      saveAccountViaPaseoClient("remote", {
        mode: "edit",
        id: "my-relay",
        kind: "claude-relay",
        label: "My NewAPI Relay",
        baseUrl: "https://relay.example.com",
        relayCheckinPath: badPath,
        models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true }],
      }),
    ).rejects.toThrow(/Check-in path/);
  }
  expect(host.config.patch).not.toHaveBeenCalled();

  // 6. Switching built-in claude from relay back to official cleans up relay check-in env keys.
  host.config.get.mockResolvedValue({
    config: {
      providers: {
        claude: {
          env: {
            ANTHROPIC_BASE_URL: "https://relay.example.com",
            ANTHROPIC_AUTH_TOKEN: "sk-old",
            [RELAY_CHECKIN_TOKEN_ENV]: "old-token",
            [RELAY_CHECKIN_USER_ENV]: "42",
            [RELAY_CHECKIN_PATH_ENV]: "/api/user/checkin",
          },
        },
      },
    },
  });
  host.config.patch.mockClear();
  await saveAccountViaPaseoClient("remote", {
    mode: "edit",
    id: "claude",
    isBuiltinEdit: true,
    kind: "claude-official",
    label: "Claude (built-in)",
  });
  const builtinOfficialEnv = host.config.patch.mock.lastCall?.[0].providers?.claude?.env ?? {};
  expect(builtinOfficialEnv[RELAY_CHECKIN_TOKEN_ENV]).toBeUndefined();
  expect(builtinOfficialEnv[RELAY_CHECKIN_USER_ENV]).toBeUndefined();
  expect(builtinOfficialEnv[RELAY_CHECKIN_PATH_ENV]).toBeUndefined();
});

test("deploys IDC minimax-code and minimax-code-2 with synced OAuth, portable bootstrap, and source env tracking", async () => {
  const sampleRecord = {
    schemaVersion: 1,
    accessToken: "mm-token-idc",
    refreshToken: "mm-refresh-idc",
    tokenType: "Bearer",
    clientId: "mcode-public",
    scopes: ["agent.default"],
    audience: "agent-backend",
    expiresAtMs: 1_900_000_000_000,
    generation: 3,
  };
  const minimaxAuth = {
    kind: "oauth" as const,
    region: "cn" as const,
    recordJson: JSON.stringify(sampleRecord),
    sourceDataDir: "/home/paseo/.minimax",
  };

  // 1. Primary minimax-code from IDC hardcoded binary path -> portable bootstrap + default ~/.minimax hydration
  host.config.get.mockResolvedValue({
    config: {
      plugins: { "provider-accounts": { path: "/Users/dong/.paseo/plugins/provider-accounts", enabled: true } },
      providers: {
        "minimax-code": {
          extends: "acp",
          env: { PASEO_ACP_PRESET: "minimax-code", MINIMAX_API_KEY: "sk-stale" },
        },
      },
    },
  });
  host.providers.snapshot.mockResolvedValue({
    entries: [{ provider: "minimax-code", status: "ready", models: [{ id: "MiniMax-M3.1" }] }],
  });
  const hydrateMiniMaxAuth = vi.fn(async () => undefined);

  const savedPrimary = await saveAccountViaPaseoClient(
    "mac-mini",
    {
      mode: "edit",
      kind: "domestic-acp",
      domesticPreset: "minimax-code",
      id: "minimax-code",
      label: "MiniMax Code",
      reuseDesktopDir: true,
      customCommand: "/home/paseo/.local/share/paseo-tools/idc-acp-20261201/node_modules/.bin/mcode acp",
      models: [],
    },
    {
      ...deploy,
      minimaxAuth,
      minimaxAuthSource: { serverId: "srv_hFu7C5xAUcwT", dataDir: "/home/paseo/.minimax" },
      hydrateMiniMaxAuth,
    },
  );
  expect(savedPrimary.id).toBe("minimax-code");
  expect(savedPrimary.warning).toBeUndefined();
  expect(hydrateMiniMaxAuth).toHaveBeenCalledWith(undefined);
  const patchedPrimary = host.config.patch.mock.lastCall?.[0].providers["minimax-code"];
  expect(patchedPrimary.command).toEqual(domesticLaunchCommand(["mcode", "acp"], "minimax-code"));
  expect(patchedPrimary.env.MINIMAX_DATA_DIR).toBeUndefined();
  expect(patchedPrimary.env.MINIMAX_API_KEY).toBeUndefined();
  expect(patchedPrimary.env[MINIMAX_AUTH_SOURCE_SERVER_ENV]).toBe("srv_hFu7C5xAUcwT");
  expect(patchedPrimary.env[MINIMAX_AUTH_SOURCE_DIR_ENV]).toBe("/home/paseo/.minimax");

  // 2. Secondary minimax-code-2 to Windows -> node.exe bootstrap + isolated dir hydration + strict auth check
  host.config.patch.mockClear();
  hydrateMiniMaxAuth.mockClear();
  host.config.get.mockResolvedValue({
    config: {
      plugins: { "provider-accounts": { path: "C:\\Users\\dev\\.paseo\\plugins\\provider-accounts", enabled: true } },
      providers: {},
    },
  });
  host.providers.snapshot.mockResolvedValue({
    entries: [{ provider: "minimax-code-2", status: "ready", models: [{ id: "MiniMax-M3.1" }] }],
  });

  await saveAccountViaPaseoClient(
    "windows",
    {
      mode: "edit",
      kind: "domestic-acp",
      domesticPreset: "minimax-code",
      id: "minimax-code-2",
      label: "MiniMax Code (2号)",
      reuseDesktopDir: false,
      customCommand: formatCommandString(domesticLaunchCommand(["mcode", "acp"], "minimax-code")),
      models: [],
    },
    {
      ...deploy,
      minimaxAuth: { ...minimaxAuth, sourceDataDir: "/home/paseo/.minimax-code-2" },
      minimaxAuthSource: { serverId: "srv_hFu7C5xAUcwT", dataDir: "/home/paseo/.minimax-code-2" },
      hydrateMiniMaxAuth,
    },
  );
  expect(hydrateMiniMaxAuth).toHaveBeenCalledWith("C:\\Users\\dev\\.minimax-code-2");
  const patchedWin = host.config.patch.mock.lastCall?.[0].providers["minimax-code-2"];
  expect(patchedWin.command).toEqual(
    domesticLaunchCommand(["mcode", "acp"], "minimax-code", { isWindows: true }),
  );
  expect(patchedWin.env.MINIMAX_DATA_DIR).toBe("C:\\Users\\dev\\.minimax-code-2");
  expect(patchedWin.env[MINIMAX_AUTH_SOURCE_SERVER_ENV]).toBe("srv_hFu7C5xAUcwT");
  expect(patchedWin.env[MINIMAX_AUTH_SOURCE_DIR_ENV]).toBe("/home/paseo/.minimax-code-2");

  // 3. When minimaxAuth was synced and target still reports Authentication required, fail loudly instead of warning.
  host.providers.snapshot.mockResolvedValue({
    entries: [
      {
        provider: "minimax-code-2",
        status: "error",
        error: "Authentication required: Run `mcode login` and try again.",
      },
    ],
  });
  await expect(
    saveAccountViaPaseoClient(
      "windows",
      {
        mode: "edit",
        kind: "domestic-acp",
        domesticPreset: "minimax-code",
        id: "minimax-code-2",
        label: "MiniMax Code (2号)",
        reuseDesktopDir: false,
        models: [],
      },
      {
        ...deploy,
        minimaxAuth,
        minimaxAuthSource: { serverId: "srv_hFu7C5xAUcwT" },
        hydrateMiniMaxAuth,
      },
    ),
  ).rejects.toThrow("Authentication required");
});

test("deploys bare Qoder / Qoder CN with domestic bootstrap, filters cross-host isolatedDir, and repairs unavailable targets on request", async () => {
  const ensureRuntime = vi.fn(async () => undefined);
  host.config.get.mockResolvedValue({
    config: {
      providers: {
        qoder: {
          extends: "acp",
          command: ["/home/paseo/.qoder/entry/qoder", "--acp"],
          env: { PASEO_ACP_PRESET: "qoder" },
        },
        "qoder-cn": {
          extends: "acp",
          command: ["qodercn", "--acp"],
          env: { PASEO_ACP_PRESET: "qoder-cn" },
        },
      },
    },
  });
  host.projects.list.mockResolvedValue({ entries: [{ rootPath: "/home/paseo/workspace" }] });
  host.workspaces.list.mockResolvedValue({ entries: [] });
  host.providers.snapshot.mockResolvedValue({
    entries: [
      { provider: "qoder", status: "ready", models: [{ id: "auto", label: "Auto" }] },
      { provider: "qoder-cn", status: "ready", models: [{ id: "auto", label: "Auto" }] },
      { provider: "qoder-2", status: "ready", models: [{ id: "auto", label: "Auto" }] },
    ],
  });

  // 1. Deploying Qoder over a broken ~/.qoder/entry/qoder stub upgrades to domesticBootstrap
  await saveAccountViaPaseoClient(
    "linux-host",
    {
      mode: "edit",
      kind: "domestic-acp",
      domesticPreset: "qoder",
      id: "qoder",
      label: "Qoder CLI",
      reuseDesktopDir: true,
      customCommand: "qoder --acp",
      models: [],
    },
    { ...deploy, ensureRuntime },
  );
  expect(ensureRuntime).toHaveBeenCalled();
  expect(host.config.patch.mock.lastCall?.[0].providers.qoder.command).toEqual(
    domesticLaunchCommand(["qoder", "--acp"], "qoder"),
  );

  // 2. Deploying an isolated Qoder account with a macOS isolatedDir onto a Linux host rewrites QODER_CONFIG_DIR to Linux home
  await saveAccountViaPaseoClient(
    "linux-host",
    {
      mode: "create",
      kind: "domestic-acp",
      domesticPreset: "qoder",
      id: "qoder-2",
      label: "Qoder CLI 2",
      reuseDesktopDir: false,
      isolatedDir: "/Users/dong/.qoder-2",
      customCommand: "qoder --acp",
      models: [],
    },
    { ...deploy, ensureRuntime },
  );
  const patchedIsolated = host.config.patch.mock.lastCall?.[0].providers["qoder-2"];
  expect(patchedIsolated.command).toEqual(domesticLaunchCommand(["qoder", "--acp"], "qoder"));
  expect(patchedIsolated.env.QODER_CONFIG_DIR).toBe("/home/paseo/.qoder-2");

  // 3. Explicit repair upgrades both unavailable Qoder commands to domesticBootstrap
  host.config.patch.mockClear();
  host.config.patch.mockResolvedValue({ config: { providers: {} } });
  host.providers.refresh.mockClear();
  host.providers.snapshot.mockResolvedValue({
    entries: [
      { provider: "qoder", status: "unavailable", models: [] },
      { provider: "qoder-cn", status: "unavailable", models: [] },
    ],
  });
  await listAccountsViaPaseoClient("linux-host", { ensureRuntime, repair: true });
  const healPatch = host.config.patch.mock.calls[0]?.[0]?.providers;
  expect(healPatch?.qoder?.command).toEqual(domesticLaunchCommand(["qoder", "--acp"], "qoder"));
  expect(healPatch?.["qoder-cn"]?.command).toEqual(
    domesticLaunchCommand(["qodercn", "--acp"], "qoder-cn"),
  );
  expect(host.providers.refresh).toHaveBeenCalledWith({ providers: ["qoder", "qoder-cn"] });
});

test("restores the target provider if a clean replacement is rejected", async () => {
  const previous = { extends: "acp", models: [{ id: "old" }], enabled: false };
  const providers = { [id]: previous };
  host.config.get.mockResolvedValueOnce({ config: { providers } });
  host.config.patch.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("invalid config"));
  await expect(
    saveAccountViaPaseoClient("target", { ...input, models: [] }, deploy),
  ).rejects.toThrow("invalid config");
  expect(host.config.patch).toHaveBeenLastCalledWith({ providers });
});

test("refuses to replace an unrelated provider when IDs collide", async () => {
  host.config.get.mockResolvedValue({ config: { providers: { [id]: { extends: "claude" } } } });
  await expect(saveAccountViaPaseoClient("target", input, deploy)).rejects.toThrow(
    /already in use/,
  );
  expect(host.config.patch).not.toHaveBeenCalled();
});

test("redeploys Antigravity relay without retaining the previous account's check-in token", async () => {
  const id = "antigravity-relay";
  const prev = {
    extends: "claude",
    env: {
      PASEO_ACCOUNT_KIND: "antigravity-relay",
      ANTHROPIC_BASE_URL: "https://old.example",
      [RELAY_CHECKIN_TOKEN_ENV]: "old",
      PASEO_ACCOUNT_PLAN_EXPIRES_AT: "2030-01-01 00:00",
    },
  };
  host.config.get.mockResolvedValue({ config: { providers: { [id]: prev } } });
  await saveAccountViaPaseoClient(
    "target",
    {
      mode: "edit",
      id,
      label: "Relay",
      kind: "antigravity",
      antigravityMode: "relay",
      baseUrl: "https://new.example",
      apiKey: "new",
    },
    deploy,
  );
  const env = host.config.patch.mock.lastCall?.[0].providers[id].env;
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe("new");
  expect(env[RELAY_CHECKIN_TOKEN_ENV]).toBeUndefined();
  expect(env.PASEO_ACCOUNT_PLAN_EXPIRES_AT).toBeUndefined();
});

test.each([
  ["/root/project", "/root/.claude-extra"],
  ["C:/Users/dev/project", "C:\\Users\\dev\\.claude-extra"],
])("resolves an isolated target home from %s", async (workspaceDirectory, dir) => {
  host.workspaces.list.mockResolvedValue({ entries: [{ id: "active", workspaceDirectory }] });
  await saveAccountViaPaseoClient(
    "target",
    { mode: "edit", id: "claude-extra", kind: "claude-official", label: "Claude" },
    deploy,
  );
  expect(host.config.patch.mock.lastCall?.[0].providers["claude-extra"].env.CLAUDE_CONFIG_DIR).toBe(
    dir,
  );
});

test.each(["loading", "missing", "disabled"])("Claude deploy reports %s status instead of claiming readiness", async (status) => {
  host.providers.snapshot.mockResolvedValue({
    entries: status === "missing" ? [] : [{ provider: "claude", status }],
  });
  const saved = await saveAccountViaPaseoClient("target", {
    id: "claude", mode: "edit", label: "Claude", kind: "claude-official",
    apiKey: "test-key", enabled: true, isBuiltinEdit: true,
  }, deploy);
  expect(saved.warning).toMatch(/not verified/i);
});

test("a new WorkBuddy key replaces the copied session launcher instead of being ignored", async () => {
  const command = ["node", "--import=data:text/javascript;base64,bGVnYWN5", "-e", "0", "workbuddy"];
  host.config.get.mockResolvedValue({ config: {providers:{workbuddy:{
    extends: "acp", command, env: {
      PASEO_ACP_PRESET: "workbuddy", KEEP_SETTING: "yes",
      PASEO_ACCOUNT_LOGIN: JSON.stringify({session: {auth: {accessToken: "expired", expiresAt: 1700000000}}}),
    },
  }}}});
  host.providers.snapshot.mockResolvedValue({entries:[{provider:"workbuddy",status:"ready"}]});
  const list = await listAccountsViaPaseoClient("target");
  expect(list.accounts.find(a => a.id === "workbuddy")).toMatchObject({
    authState: "logged_out", providerStatus: "error",
  });
  await saveAccountViaPaseoClient("target", {
    ...input, id:"workbuddy", domesticPreset:"workbuddy", apiKey:"new-key",
    customCommand:formatCommandString(command),
  });
  const saved = host.config.patch.mock.lastCall?.[0].providers.workbuddy;
  expect(saved.env).toMatchObject({CODEBUDDY_API_KEY:"new-key",KEEP_SETTING:"yes"});
  expect(saved.env).not.toHaveProperty("PASEO_ACCOUNT_LOGIN");
  expect(saved.command).toEqual(domesticLaunchCommand(["codebuddy","--acp"],"workbuddy"));
});
