import { beforeEach, expect, test, vi } from "vitest";
import { formatCommandString, tokenizeCommandString } from "../shared/contracts";
import { listAccountsViaPaseoClient, saveAccountViaPaseoClient } from "./remote-host-adapter";

const host = vi.hoisted(() => ({
  config: { get: vi.fn(), patch: vi.fn() },
  providers: { refresh: vi.fn(), snapshot: vi.fn() },
  projects: { list: vi.fn() },
  workspaces: { list: vi.fn() },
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
