import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKBUDDY_AUTH_HYDRATE_SCRIPT } from "../client/remote-host-adapter";
import {
  WORKBUDDY_AUTH_SNAPSHOT_FILENAME,
  domesticLaunchCommand,
  normalizePortableAcpCommand,
} from "../shared/contracts";
import {
  exportWorkBuddyAuth,
  importWorkBuddyAuth,
  readLocalWorkBuddyAuth,
  writeLocalWorkBuddyAuthSnapshot,
} from "./workbuddy-auth-sync";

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

function makePaseoStub(
  providers: Record<string, unknown>,
  remoteConfigs?: Record<string, Record<string, unknown>>,
) {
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
  } as unknown as Parameters<typeof exportWorkBuddyAuth>[0];
}

const SAMPLE_SESSION = {
  account: { uid: "uid-123", nickname: "tester", type: "personal" },
  auth: {
    accessToken: "jwt-access-token-sample",
    refreshToken: "jwt-refresh-token-sample",
    tokenType: "Bearer",
    domain: "www.codebuddy.cn",
  },
  accounts: [{ uid: "uid-123", nickname: "tester", type: "personal" }],
};

describe("workbuddy-auth-sync", () => {
  it("exports plaintext session from CodeBuddyExtension shared auth directory", async () => {
    const home = await makeTempDir("paseo-wb-home-");
    const paseoHome = path.join(home, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    await writeFile(path.join(paseoHome, "server-id"), "srv_local\n", "utf8");

    const authDir = path.join(
      home,
      "Library",
      "Application Support",
      "CodeBuddyExtension",
      "Data",
      "Public",
      "auth",
    );
    await mkdir(authDir, { recursive: true });
    await writeFile(
      path.join(authDir, "Tencent-Cloud.coding-copilot.info"),
      JSON.stringify(SAMPLE_SESSION),
      "utf8",
    );

    const paseo = makePaseoStub({
      workbuddy: {
        extends: "acp",
        command: domesticLaunchCommand(["codebuddy", "--acp"], "workbuddy"),
        env: { PASEO_ACP_PRESET: "workbuddy", CODEBUDDY_CONFIG_DIR: path.join(home, ".workbuddy") },
      },
    });

    const exported = await exportWorkBuddyAuth(
      paseo,
      { id: "workbuddy", sourceServerId: "srv_local" },
      { homedir: () => home, paseoHome: () => paseoHome, platform: "darwin" },
    );
    expect(exported).toEqual({
      kind: "session",
      sessionJson: JSON.stringify(SAMPLE_SESSION),
    });
  });

  it("exports from existing synced snapshot for chained A -> B -> C deployment", async () => {
    const home = await makeTempDir("paseo-wb-chain-");
    const wbDir = path.join(home, ".workbuddy");
    const snapPath = await writeLocalWorkBuddyAuthSnapshot(wbDir, {
      kind: "session",
      sessionJson: JSON.stringify(SAMPLE_SESSION),
    });

    const paseo = makePaseoStub({
      workbuddy: {
        extends: "acp",
        command: ["codebuddy", "--acp"],
        env: {
          PASEO_ACP_PRESET: "workbuddy",
          CODEBUDDY_CONFIG_DIR: wbDir,
          CODEBUDDY_AUTH_SNAPSHOT_PATH: snapPath,
          CODEBUDDY_CREDENTIALS_IN_MEMORY: "1",
        },
      },
    });

    const exported = await exportWorkBuddyAuth(
      paseo,
      { id: "workbuddy" },
      { homedir: () => home, paseoHome: () => path.join(home, ".paseo"), platform: "linux" },
    );
    expect(exported).toEqual({
      kind: "session",
      sessionJson: JSON.stringify(SAMPLE_SESSION),
    });
  });

  it("prefers CODEBUDDY_API_KEY over disk sessions when configured", async () => {
    const home = await makeTempDir("paseo-wb-key-");
    const paseo = makePaseoStub({
      workbuddy: {
        extends: "acp",
        command: ["codebuddy", "--acp"],
        env: { PASEO_ACP_PRESET: "workbuddy", CODEBUDDY_API_KEY: "cb-api-key-123" },
      },
    });
    const exported = await exportWorkBuddyAuth(
      paseo,
      { id: "workbuddy" },
      { homedir: () => home, paseoHome: () => path.join(home, ".paseo") },
    );
    expect(exported).toEqual({
      kind: "api-key",
      tokenEnv: "CODEBUDDY_API_KEY",
      token: "cb-api-key-123",
    });
  });

  it("explains clearly when only encrypted workbuddy-desktop.info exists", async () => {
    const home = await makeTempDir("paseo-wb-enc-");
    const authDir = path.join(home, ".local", "share", "CodeBuddyExtension", "Data", "Public", "auth");
    await mkdir(authDir, { recursive: true });
    await writeFile(
      path.join(authDir, "workbuddy-desktop.info"),
      JSON.stringify({
        auth: { accessToken: { $wbEncrypted: 1, envelope: "opaque" } },
        account: { uid: "u1" },
      }),
      "utf8",
    );

    await expect(
      readLocalWorkBuddyAuth(path.join(home, ".workbuddy"), { homedir: home, platform: "linux" }),
    ).rejects.toThrow("encrypted");
  });

  it("exports remote source host WorkBuddy session via SSH route", async () => {
    const home = await makeTempDir("paseo-wb-ssh-");
    const paseoHome = path.join(home, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    await writeFile(path.join(paseoHome, "server-id"), "srv_local", "utf8");

    const execMock = vi.fn(async () => ({
      stdout: JSON.stringify({ kind: "session", sessionJson: JSON.stringify(SAMPLE_SESSION) }),
      stderr: "",
    }));

    const paseo = makePaseoStub({});
    const res = await exportWorkBuddyAuth(
      paseo,
      { id: "workbuddy", sourceServerId: "srv_remote" },
      {
        homedir: () => home,
        paseoHome: () => paseoHome,
        exec: execMock as unknown as typeof import("@getpaseo/plugin/server").execCommand,
        platform: "darwin",
        listRoutes: async () => ({
          filePath: "/tmp/routes.json",
          routes: [{ serverId: "srv_remote", sshHost: "remote-box" }],
        }),
      },
    );
    expect(res).toEqual({ kind: "session", sessionJson: JSON.stringify(SAMPLE_SESSION) });
    expect(execMock).toHaveBeenCalledOnce();
  });

  it("imports WorkBuddy auth snapshot atomically with restrictive permissions", async () => {
    const home = await makeTempDir("paseo-wb-import-");
    const targetDir = path.join(home, ".workbuddy");
    const paseo = makePaseoStub({
      workbuddy: { extends: "acp", command: ["codebuddy", "--acp"], env: { CODEBUDDY_CONFIG_DIR: targetDir } },
    });

    const result = await importWorkBuddyAuth(
      paseo,
      {
        id: "workbuddy",
        auth: { kind: "session", sessionJson: JSON.stringify(SAMPLE_SESSION) },
      },
      { homedir: () => home },
    );

    expect(result.ok).toBe(true);
    expect(result.snapshotPath).toBe(path.join(targetDir, WORKBUDDY_AUTH_SNAPSHOT_FILENAME));
    const written = JSON.parse(await readFile(result.snapshotPath, "utf8"));
    expect(written).toEqual({ session: SAMPLE_SESSION });
    if (process.platform !== "win32") {
      const info = await stat(result.snapshotPath);
      expect(info.mode & 0o777).toBe(0o600);
    }
  });

  it("executes WORKBUDDY_AUTH_HYDRATE_SCRIPT end-to-end via node --input-type=module -e", async () => {
    expect(WORKBUDDY_AUTH_HYDRATE_SCRIPT).not.toContain('"');
    expect(WORKBUDDY_AUTH_HYDRATE_SCRIPT).not.toContain("\n");

    const tmpDir = await makeTempDir("paseo-wb-hydrate-");
    const customTarget = path.join(tmpDir, "custom-workbuddy");
    const payloadB64 = Buffer.from(JSON.stringify({ session: SAMPLE_SESSION }), "utf8").toString("base64");

    const { stderr } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", WORKBUDDY_AUTH_HYDRATE_SCRIPT],
      {
        env: {
          ...process.env,
          CODEBUDDY_CONFIG_DIR: customTarget,
          PASEO_WORKBUDDY_SYNC_PAYLOAD_B64: payloadB64,
          PASEO_WORKBUDDY_SYNC_NONCE: "nonce123",
        },
      },
    );

    expect(stderr).toContain("PASEO_WORKBUDDY_SYNC_OK:nonce123");
    const saved = JSON.parse(
      await readFile(path.join(customTarget, WORKBUDDY_AUTH_SNAPSHOT_FILENAME), "utf8"),
    );
    expect(saved).toEqual({ session: SAMPLE_SESSION });
  });

  it("runs WorkBuddy bootstrap inline fallback even when Provider Accounts is missing on the target", async () => {
    const cmd = domesticLaunchCommand(["codebuddy", "--acp"], "workbuddy");
    expect(cmd[3]).not.toContain('"');
    expect(cmd[3]).not.toContain("\n");
    expect(normalizePortableAcpCommand(cmd, "workbuddy")).toEqual(["codebuddy", "--acp"]);

    const winCmd = domesticLaunchCommand(["codebuddy", "--acp"], "workbuddy", { isWindows: true });
    expect(winCmd[0]).toBe("node.exe");
    expect(normalizePortableAcpCommand(winCmd, "workbuddy")).toEqual(["codebuddy", "--acp"]);

    if (process.platform === "win32") return;
    const tmpDir = await makeTempDir("paseo-wb-fallback-");
    const fakeBinDir = path.join(tmpDir, "bin");
    const fakeWbDir = path.join(tmpDir, ".workbuddy");
    const fakePaseoHome = path.join(tmpDir, ".paseo");
    await mkdir(fakeBinDir, { recursive: true });
    await mkdir(fakeWbDir, { recursive: true });
    await mkdir(fakePaseoHome, { recursive: true });
    await writeFile(path.join(fakePaseoHome, "config.json"), JSON.stringify({ pluginsEnabled: false }), "utf8");
    await writeLocalWorkBuddyAuthSnapshot(fakeWbDir, {
      kind: "session",
      sessionJson: JSON.stringify(SAMPLE_SESSION),
    });

    const fakeCodebuddy = path.join(fakeBinDir, "codebuddy");
    await writeFile(
      fakeCodebuddy,
      `#!/bin/sh\nprintf '%s|%s|%s|%s' "$*" "$CODEBUDDY_CONFIG_DIR" "$CODEBUDDY_CREDENTIALS_IN_MEMORY" "$CODEBUDDY_AUTH_SNAPSHOT_PATH"\n`,
      "utf8",
    );
    await chmod(fakeCodebuddy, 0o755);

    const { stdout } = await execFileAsync(process.execPath, cmd.slice(1), {
      env: {
        ...process.env,
        PASEO_HOME: fakePaseoHome,
        CODEBUDDY_CONFIG_DIR: fakeWbDir,
        CODEBUDDY_API_KEY: "",
        CODEBUDDY_AUTH_TOKEN: "",
        CODEBUDDY_AUTH_SNAPSHOT_PATH: "",
        CODEBUDDY_CREDENTIALS_IN_MEMORY: "",
        PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
      },
    });
    expect(stdout).toBe(
      `--acp|${fakeWbDir}|1|${path.join(fakeWbDir, WORKBUDDY_AUTH_SNAPSHOT_FILENAME)}`,
    );
  });
});
