import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QODER_AUTH_HYDRATE_SCRIPT } from "../client/remote-host-adapter";
import {
  exportQoderAuth,
  importQoderAuth,
  readLocalQoderBrowserAuth,
  writeLocalQoderBrowserAuth,
} from "./qoder-auth-sync";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function makePaseoStub(providers: Record<string, unknown>, remoteConfigs?: Record<string, Record<string, unknown>>) {
  return {
    config: {
      get: vi.fn(async () => ({ config: { providers } })),
    },
    hosts: {
      client: vi.fn(async (serverId: string) => {
        if (!remoteConfigs || !(serverId in remoteConfigs)) {
          throw new Error("host not registered");
        }
        return {
          config: {
            get: vi.fn(async () => ({ config: { providers: remoteConfigs[serverId] } })),
          },
          dispose: vi.fn(async () => undefined),
        };
      }),
    },
  } as unknown as Parameters<typeof exportQoderAuth>[0];
}

describe("qoder-auth-sync", () => {
  it("exports local Qoder and Qoder CN browser auth from default and custom config dirs", async () => {
    const home = await makeTempDir("paseo-qoder-home-");
    const paseoHome = path.join(home, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    await writeFile(path.join(paseoHome, "server-id"), "srv_local\n", "utf8");

    await writeLocalQoderBrowserAuth(path.join(home, ".qoder"), {
      user: "enc-intl-payload",
      machineId: "11111111-1111-1111-1111-111111111111",
    });
    const customCnDir = path.join(home, ".qoder-cn-work");
    await writeLocalQoderBrowserAuth(customCnDir, {
      user: "enc-cn-payload",
      machineId: "22222222-2222-2222-2222-222222222222",
    });

    const paseo = makePaseoStub({
      qoder: { extends: "acp", command: ["qoder", "--acp"], env: {} },
      "qoder-cn": {
        extends: "acp",
        command: ["qodercn", "--acp"],
        env: { PASEO_ACP_PRESET: "qoder-cn", QODERCN_CONFIG_DIR: customCnDir },
      },
    });

    const intl = await exportQoderAuth(
      paseo,
      { id: "qoder", sourceServerId: "srv_local" },
      { homedir: () => home, paseoHome: () => paseoHome },
    );
    expect(intl).toEqual({
      kind: "browser-auth",
      preset: "qoder",
      user: "enc-intl-payload",
      machineId: "11111111-1111-1111-1111-111111111111",
    });

    const cn = await exportQoderAuth(
      paseo,
      { id: "qoder-cn" },
      { homedir: () => home, paseoHome: () => paseoHome },
    );
    expect(cn).toEqual({
      kind: "browser-auth",
      preset: "qoder-cn",
      user: "enc-cn-payload",
      machineId: "22222222-2222-2222-2222-222222222222",
    });
  });

  it("prefers PAT over local browser auth when configured on the source", async () => {
    const home = await makeTempDir("paseo-qoder-pat-");
    const paseo = makePaseoStub({
      "qoder-cn": {
        extends: "acp",
        command: ["qodercn", "--acp"],
        env: { PASEO_ACP_PRESET: "qoder-cn", QODERCN_PERSONAL_ACCESS_TOKEN: "qdr_cn_pat_123" },
      },
    });
    const res = await exportQoderAuth(
      paseo,
      { id: "qoder-cn" },
      { homedir: () => home, paseoHome: () => path.join(home, ".paseo") },
    );
    expect(res).toEqual({
      kind: "pat",
      preset: "qoder-cn",
      tokenEnv: "QODERCN_PERSONAL_ACCESS_TOKEN",
      token: "qdr_cn_pat_123",
    });
  });

  it("exports remote source host browser auth via SSH route (including Docker container) when active host differs from plugin host", async () => {
    const home = await makeTempDir("paseo-qoder-ssh-");
    const paseoHome = path.join(home, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    await writeFile(path.join(paseoHome, "server-id"), "srv_macmini", "utf8");

    const execMock = vi.fn(async () => ({
      stdout: JSON.stringify({
        machineId: "4ddaf83a-ae18-468b-9b77-d77ca94492a2",
        user: "example-encrypted-session",
      }),
      stderr: "",
    }));

    const paseo = makePaseoStub({});
    const res = await exportQoderAuth(
      paseo,
      { id: "qoder-cn", sourceServerId: "srv_example_source" },
      {
        homedir: () => home,
        paseoHome: () => paseoHome,
        exec: execMock as unknown as typeof import("@getpaseo/plugin/server").execCommand,
        platform: "darwin",
        listRoutes: async () => ({
          filePath: "/tmp/routes.json",
          routes: [
            {
              serverId: "srv_example_source",
              sshHost: "coolify-us",
              container: "paseo-agents",
              containerUser: "paseo",
              containerHome: "/home/paseo",
            },
          ],
        }),
      },
    );

    expect(res).toEqual({
      kind: "browser-auth",
      preset: "qoder-cn",
      user: "example-encrypted-session",
      machineId: "4ddaf83a-ae18-468b-9b77-d77ca94492a2",
    });
    expect(execMock).toHaveBeenCalledOnce();
    const [bin, args] = execMock.mock.calls[0] as unknown as [string, string[]];
    expect(bin).toBe("/usr/bin/ssh");
    expect(args).toContain("coolify-us");
    const remoteCmd = args[args.length - 1] ?? "";
    expect(remoteCmd).toContain("'docker' 'exec' '-u' 'paseo'");
    expect(remoteCmd).toContain("'paseo-agents'");
    expect(remoteCmd).toContain("'.qoder-cn'");
  });

  it("imports Qoder browser auth atomically with restrictive permissions and overwrites stale machine_id", async () => {
    const home = await makeTempDir("paseo-qoder-import-");
    const targetDir = path.join(home, ".qoder-cn");
    await mkdir(path.join(targetDir, ".auth"), { recursive: true });
    await writeFile(path.join(targetDir, ".auth", "machine_id"), "old-stale-id", "utf8");

    const paseo = makePaseoStub({
      "qoder-cn": {
        extends: "acp",
        command: ["qodercn", "--acp"],
        env: { QODERCN_CONFIG_DIR: targetDir },
      },
    });
    await importQoderAuth(
      paseo,
      {
        id: "qoder-cn",
        preset: "qoder-cn",
        user: "fresh-user-blob",
        machineId: "new-machine-id",
      },
      { homedir: () => home },
    );

    const readBack = await readLocalQoderBrowserAuth(targetDir);
    expect(readBack).toEqual({ user: "fresh-user-blob", machineId: "new-machine-id" });
    if (process.platform !== "win32") {
      const userStat = await stat(path.join(targetDir, ".auth", "user"));
      expect(userStat.mode & 0o777).toBe(0o600);
    }
  });

  it("executes QODER_AUTH_HYDRATE_SCRIPT end-to-end via node --input-type=module -e", async () => {
    expect(QODER_AUTH_HYDRATE_SCRIPT).not.toContain('"');
    expect(QODER_AUTH_HYDRATE_SCRIPT).not.toContain("\n");

    const tmpDir = await makeTempDir("paseo-qoder-hydrate-");
    const customTarget = path.join(tmpDir, "custom-qoder-cn");
    await execFileAsync(process.execPath, ["--input-type=module", "-e", QODER_AUTH_HYDRATE_SCRIPT], {
      env: {
        ...process.env,
        QODERCN_CONFIG_DIR: customTarget,
        PASEO_QODER_SYNC_DIR_ENV: "QODERCN_CONFIG_DIR",
        PASEO_QODER_SYNC_DIR_NAME: ".qoder-cn",
        PASEO_QODER_SYNC_USER: "hydrated-user-blob",
        PASEO_QODER_SYNC_MACHINE_ID: "hydrated-machine-uuid",
      },
    });

    expect(await readFile(path.join(customTarget, ".auth", "user"), "utf8")).toBe(
      "hydrated-user-blob",
    );
    expect(await readFile(path.join(customTarget, ".auth", "machine_id"), "utf8")).toBe(
      "hydrated-machine-uuid",
    );
  });
});
