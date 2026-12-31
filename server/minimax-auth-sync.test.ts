import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MINIMAX_AUTH_EXPORT_SCRIPT,
  MINIMAX_AUTH_HYDRATE_SCRIPT,
  MINIMAX_AUTH_HYDRATE_TERMINAL_SCRIPT,
} from "../client/remote-host-adapter";
import { domesticLaunchCommand } from "../shared/contracts";
import { syncMiniMaxAuthFromSource } from "./domestic-launcher.mjs";
import {
  computeMiniMaxAuthPaths,
  exportMiniMaxAuth,
  importMiniMaxAuth,
  readLocalMiniMaxAuth,
  writeLocalMiniMaxAuth,
  type MiniMaxOAuthRecord,
} from "./minimax-auth-sync";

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
  } as unknown as Parameters<typeof exportMiniMaxAuth>[0];
}

function makeSampleRecord(overrides: Partial<MiniMaxOAuthRecord> = {}): MiniMaxOAuthRecord {
  return {
    schemaVersion: 1,
    accessToken: "mm-access-token-sample",
    refreshToken: "mm-refresh-token-sample",
    tokenType: "Bearer",
    clientId: "mcode-public",
    scopes: ["agent.default"],
    audience: "agent-backend",
    expiresAtMs: Date.now() + 6 * 3600_000,
    generation: 3,
    loginEpoch: "epoch-abc-123",
    ...overrides,
  };
}

describe("minimax-auth-sync", () => {
  it("computes the exact mcode SHA-256 base64url credential key", () => {
    if (process.platform !== "win32") {
      const primary = computeMiniMaxAuthPaths("/home/paseo/.minimax", "cn");
      expect(primary.account).toBe("jZYoLliJ4fk6iHhOjyuVrcC1l6TqTXAjl7_FR7ZdN0E");
      expect(primary.recordKey).toBe(
        "com.minimax.mcode.oauth.prod.cn\0jZYoLliJ4fk6iHhOjyuVrcC1l6TqTXAjl7_FR7ZdN0E",
      );

      const secondary = computeMiniMaxAuthPaths("/home/paseo/.minimax-code-2", "cn");
      expect(secondary.account).toBe("CSrW4_oGQID2alQACEveUyG_fpopwW26WA0ZMpsD2Pk");
      expect(secondary.recordKey).toBe(
        "com.minimax.mcode.oauth.prod.cn\0CSrW4_oGQID2alQACEveUyG_fpopwW26WA0ZMpsD2Pk",
      );
    }
  });

  it("exports local OAuth credentials and re-keys them cleanly for a different target dataDir", async () => {
    const srcHome = await makeTempDir("paseo-mm-src-");
    const dstHome = await makeTempDir("paseo-mm-dst-");
    const paseoHome = path.join(srcHome, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    await writeFile(path.join(paseoHome, "server-id"), "srv_source\n", "utf8");

    const srcDataDir = path.join(srcHome, ".minimax");
    const record = makeSampleRecord();
    await writeLocalMiniMaxAuth(srcDataDir, {
      kind: "oauth",
      region: "cn",
      recordJson: JSON.stringify(record),
    });

    const paseo = makePaseoStub({
      "minimax-code": {
        extends: "acp",
        command: ["/home/paseo/.local/share/paseo-tools/mcode", "acp"],
        env: { PASEO_ACP_PRESET: "minimax-code" },
      },
    });

    const exported = await exportMiniMaxAuth(
      paseo,
      { id: "minimax-code", sourceServerId: "srv_source" },
      { homedir: () => srcHome, paseoHome: () => paseoHome },
    );
    expect(exported.kind).toBe("oauth");
    if (exported.kind !== "oauth") throw new Error("expected oauth");
    expect(exported.region).toBe("cn");
    expect(JSON.parse(exported.recordJson)).toEqual(record);
    expect(exported.sourceDataDir).toBe(path.resolve(srcDataDir));

    // Pre-create target auth dir with loose permissions to ensure import tightens them to 0o700.
    const dstDataDir = path.join(dstHome, ".minimax-code-2");
    await mkdir(path.join(dstDataDir, "auth"), { recursive: true, mode: 0o755 });
    if (process.platform !== "win32") {
      await chmod(path.join(dstDataDir, "auth"), 0o755);
    }

    const imported = await importMiniMaxAuth(
      makePaseoStub({}),
      { id: "minimax-code-2", configDir: dstDataDir, auth: exported },
      { homedir: () => dstHome },
    );
    expect(imported.ok).toBe(true);
    expect(imported.region).toBe("cn");

    const dstPaths = computeMiniMaxAuthPaths(dstDataDir, "cn");
    const dstAuth = JSON.parse(await readFile(dstPaths.credentialPath, "utf8"));
    expect(Object.keys(dstAuth.records)).toEqual([dstPaths.recordKey]);
    expect(dstAuth.records[dstPaths.recordKey]).toEqual(record);

    const dstState = JSON.parse(await readFile(dstPaths.statePath, "utf8"));
    expect(dstState).toEqual({
      schemaVersion: 2,
      status: "authenticated",
      storeKind: "file",
      clientId: "mcode-public",
      scopes: ["agent.default"],
      audience: "agent-backend",
      buildEnv: "prod",
      region: "cn",
      generation: 3,
      expiresAtMs: record.expiresAtMs,
    });
    expect(JSON.stringify(dstState)).not.toContain("accessToken");
    expect(JSON.stringify(dstState)).not.toContain("refreshToken");

    const dstPref = JSON.parse(await readFile(dstPaths.regionPrefPath, "utf8"));
    expect(dstPref.version).toBe(1);
    expect(dstPref.regions.prod).toBe("cn");

    if (process.platform !== "win32") {
      expect((await stat(dstPaths.authHome)).mode & 0o777).toBe(0o700);
      expect((await stat(dstPaths.namespaceHome)).mode & 0o777).toBe(0o700);
      expect((await stat(dstPaths.preferencesDir)).mode & 0o777).toBe(0o700);
      expect((await stat(dstPaths.credentialPath)).mode & 0o777).toBe(0o600);
      expect((await stat(dstPaths.statePath)).mode & 0o777).toBe(0o600);
      expect((await stat(dstPaths.regionPrefPath)).mode & 0o777).toBe(0o600);
    }

    // Chained export from target succeeds cleanly.
    const reExported = await readLocalMiniMaxAuth(dstDataDir);
    expect(reExported.region).toBe("cn");
    expect(JSON.parse(reExported.recordJson)).toEqual(record);
  });

  it("prefers MINIMAX_API_KEY over disk OAuth credentials when configured", async () => {
    const home = await makeTempDir("paseo-mm-key-");
    const paseo = makePaseoStub({
      "minimax-code": {
        extends: "acp",
        command: domesticLaunchCommand(["mcode", "acp"], "minimax-code"),
        env: { PASEO_ACP_PRESET: "minimax-code", MINIMAX_API_KEY: "sk-mm-explicit" },
      },
    });
    const exported = await exportMiniMaxAuth(
      paseo,
      { id: "minimax-code" },
      { homedir: () => home, paseoHome: () => path.join(home, ".paseo") },
    );
    expect(exported).toEqual({
      kind: "api-key",
      tokenEnv: "MINIMAX_API_KEY",
      token: "sk-mm-explicit",
    });
  });

  it("exports remote source host MiniMax OAuth credentials via SSH container route", async () => {
    const home = await makeTempDir("paseo-mm-ssh-");
    const paseoHome = path.join(home, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    await writeFile(path.join(paseoHome, "server-id"), "srv_local", "utf8");

    const record = makeSampleRecord({ generation: 5 });
    const execMock = vi.fn(async () => ({
      stdout: JSON.stringify({
        kind: "oauth",
        region: "cn",
        recordJson: JSON.stringify(record),
        sourceDataDir: "/home/paseo/.minimax-code-2",
      }),
      stderr: "",
    }));

    const paseo = makePaseoStub(
      {},
      {
        srv_idc: {
          "minimax-code-2": {
            extends: "acp",
            env: {
              PASEO_ACP_PRESET: "minimax-code",
              MINIMAX_DATA_DIR: "/home/paseo/.minimax-code-2",
            },
          },
        },
      },
    );

    const exported = await exportMiniMaxAuth(
      paseo,
      { id: "minimax-code-2", sourceServerId: "srv_idc" },
      {
        homedir: () => home,
        paseoHome: () => paseoHome,
        exec: execMock as unknown as typeof import("@getpaseo/plugin/server").execCommand,
        platform: "darwin",
        listRoutes: async () => ({
          filePath: "/tmp/routes.json",
          routes: [
            {
              serverId: "srv_idc",
              sshHost: "coolify-us",
              container: "paseo-agents",
              containerUser: "paseo",
              containerHome: "/home/paseo",
            },
          ],
        }),
      },
    );

    expect(exported.kind).toBe("oauth");
    if (exported.kind !== "oauth") throw new Error("expected oauth");
    expect(exported.region).toBe("cn");
    expect(JSON.parse(exported.recordJson)).toEqual(record);
    expect(exported.sourceDataDir).toBe("/home/paseo/.minimax-code-2");
    expect(execMock).toHaveBeenCalledOnce();
    const sshArgs = (execMock.mock.calls[0] as unknown[])[1] as string[];
    expect(sshArgs.at(-1)).toContain("'docker' 'exec' '-u' 'paseo'");
    expect(sshArgs.at(-1)).toContain("'/home/paseo/.minimax-code-2'");
  });

  it("executes MINIMAX_AUTH_HYDRATE_SCRIPT end-to-end via node --input-type=module -e", async () => {
    expect(MINIMAX_AUTH_HYDRATE_SCRIPT).not.toContain('"');
    expect(MINIMAX_AUTH_HYDRATE_SCRIPT).not.toContain("\n");

    const tmpHome = await makeTempDir("paseo-mm-hydrate-");
    const customTarget = path.join(tmpHome, ".minimax-code-2");
    const record = makeSampleRecord({ generation: 4 });
    const payloadB64 = Buffer.from(
      JSON.stringify({ region: "cn", record }),
      "utf8",
    ).toString("base64");

    const err = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", MINIMAX_AUTH_HYDRATE_SCRIPT],
      {
        env: {
          ...process.env,
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          MINIMAX_DATA_DIR: customTarget,
          PASEO_MINIMAX_SYNC_PAYLOAD_B64: payloadB64,
          PASEO_MINIMAX_SYNC_NONCE: "nonce42",
        },
      },
    ).catch((e: { stderr?: string }) => e);

    expect(String((err as { stderr?: string }).stderr ?? "")).toContain("PASEO_MINIMAX_SYNC_OK:nonce42");

    const paths = computeMiniMaxAuthPaths(customTarget, "cn");
    const authJson = JSON.parse(await readFile(paths.credentialPath, "utf8"));
    expect(authJson.records[paths.recordKey]).toEqual(record);
    const stateJson = JSON.parse(await readFile(paths.statePath, "utf8"));
    expect(stateJson.status).toBe("authenticated");
    expect(stateJson.generation).toBe(4);
    const prefJson = JSON.parse(await readFile(paths.regionPrefPath, "utf8"));
    expect(prefJson.regions.prod).toBe("cn");
  });

  it("executes MINIMAX_AUTH_EXPORT_SCRIPT and MINIMAX_AUTH_HYDRATE_TERMINAL_SCRIPT end-to-end", async () => {
    const srcHome = await makeTempDir("paseo-mm-term-src-");
    const dstHome = await makeTempDir("paseo-mm-term-dst-");
    const srcDataDir = path.join(srcHome, ".minimax");
    const dstDataDir = path.join(dstHome, ".minimax-code-2");
    const record = makeSampleRecord({ generation: 9 });
    await writeLocalMiniMaxAuth(srcDataDir, {
      kind: "oauth",
      region: "en",
      recordJson: JSON.stringify(record),
    });

    const { stdout: exportOut } = await execFileAsync(
      process.execPath,
      [
        "-e",
        `const fn = new Function('require','payload','return (async () => {' + process.env.SCRIPT + '})()'); fn(require, JSON.parse(process.env.PAYLOAD)).then((r) => process.stdout.write(JSON.stringify(r)));`,
      ],
      {
        env: {
          ...process.env,
          HOME: srcHome,
          USERPROFILE: srcHome,
          SCRIPT: MINIMAX_AUTH_EXPORT_SCRIPT,
          PAYLOAD: JSON.stringify({ dataDir: "" }),
        },
      },
    );
    const exported = JSON.parse(exportOut);
    expect(exported.kind).toBe("oauth");
    expect(exported.region).toBe("en");
    expect(JSON.parse(exported.recordJson)).toEqual(record);

    const { stdout: hydrateOut } = await execFileAsync(
      process.execPath,
      [
        "-e",
        `const fn = new Function('require','payload','return (async () => {' + process.env.SCRIPT + '})()'); fn(require, JSON.parse(process.env.PAYLOAD)).then((r) => process.stdout.write(JSON.stringify(r)));`,
      ],
      {
        env: {
          ...process.env,
          HOME: dstHome,
          USERPROFILE: dstHome,
          SCRIPT: MINIMAX_AUTH_HYDRATE_TERMINAL_SCRIPT,
          PAYLOAD: JSON.stringify({
            configDir: dstDataDir,
            region: exported.region,
            recordJson: exported.recordJson,
          }),
        },
      },
    );
    expect(JSON.parse(hydrateOut)).toEqual({ ok: true });
    const dstPaths = computeMiniMaxAuthPaths(dstDataDir, "en");
    const dstAuth = JSON.parse(await readFile(dstPaths.credentialPath, "utf8"));
    expect(dstAuth.records[dstPaths.recordKey]).toEqual(record);
    const dstPref = JSON.parse(await readFile(dstPaths.regionPrefPath, "utf8"));
    expect(dstPref.regions.prod).toBe("en");
  });

  it("domestic-launcher syncMiniMaxAuthFromSource refreshes missing or expiring tokens and skips fresh ones", async () => {
    const tmpHome = await makeTempDir("paseo-mm-launcher-");
    const paseoHome = path.join(tmpHome, ".paseo");
    const routesDir = path.join(paseoHome, "plugin-data", "provider-accounts");
    await mkdir(routesDir, { recursive: true });
    await writeFile(
      path.join(routesDir, "codex-source-routes.json"),
      JSON.stringify({
        srv_idc: {
          sshHost: "coolify-us",
          container: "paseo-agents",
          containerUser: "paseo",
          containerHome: "/home/paseo",
        },
      }),
      "utf8",
    );

    const dataDir = path.join(tmpHome, ".minimax");
    const now = 1_800_000_000_000;
    const freshRemote = makeSampleRecord({
      accessToken: "mm-fresh-from-idc",
      expiresAtMs: now + 8 * 3600_000,
      generation: 7,
    });
    const runSsh = vi.fn(() => JSON.stringify({ region: "cn", record: freshRemote }));

    // 1. Missing local auth -> pulls via SSH and writes re-keyed auth files.
    const first = syncMiniMaxAuthFromSource({
      dataDir,
      sourceServerId: "srv_idc",
      sourceDataDir: "/home/paseo/.minimax",
      paseoHome,
      now,
      runSsh,
    });
    expect(first).toEqual({ updated: true, region: "cn" });
    expect(runSsh).toHaveBeenCalledTimes(1);

    const localPaths = computeMiniMaxAuthPaths(dataDir, "cn");
    const written = JSON.parse(await readFile(localPaths.credentialPath, "utf8"));
    expect(written.records[localPaths.recordKey].accessToken).toBe("mm-fresh-from-idc");

    // 2. Local auth is still fresh -> skips SSH completely.
    const second = syncMiniMaxAuthFromSource({
      dataDir,
      sourceServerId: "srv_idc",
      sourceDataDir: "/home/paseo/.minimax",
      paseoHome,
      now: now + 60_000,
      runSsh,
    });
    expect(second).toEqual({ updated: false, reason: "fresh" });
    expect(runSsh).toHaveBeenCalledTimes(1);

    // 3. Near expiry (5 min left) -> pulls rotated token from source host.
    const rotatedRemote = makeSampleRecord({
      accessToken: "mm-rotated-from-idc",
      expiresAtMs: now + 20 * 3600_000,
      generation: 8,
    });
    runSsh.mockReturnValueOnce(JSON.stringify({ region: "cn", record: rotatedRemote }));
    const third = syncMiniMaxAuthFromSource({
      dataDir,
      sourceServerId: "srv_idc",
      sourceDataDir: "/home/paseo/.minimax",
      paseoHome,
      now: freshRemote.expiresAtMs - 5 * 60_000,
      runSsh,
    });
    expect(third).toEqual({ updated: true, region: "cn" });
    expect(runSsh).toHaveBeenCalledTimes(2);
    const updatedDoc = JSON.parse(await readFile(localPaths.credentialPath, "utf8"));
    expect(updatedDoc.records[localPaths.recordKey].accessToken).toBe("mm-rotated-from-idc");

    // A stale source snapshot must not undo a refresh on the target.
    for (const [record, reason] of [
      [{ ...rotatedRemote, expiresAtMs: now - 1, generation: 9 }, "source-expired"],
      [{ ...rotatedRemote, expiresAtMs: now + 24 * 3600_000, generation: 7 }, "local-newer"],
    ] as const) {
      const result = syncMiniMaxAuthFromSource({
        dataDir,
        sourceServerId: "srv_idc",
        paseoHome,
        now: rotatedRemote.expiresAtMs - 60_000,
        runSsh: () => JSON.stringify({ region: "cn", record }),
      });
      expect(result).toEqual({ updated: false, reason });
      expect(JSON.parse(await readFile(localPaths.credentialPath, "utf8"))).toEqual(updatedDoc);
    }

    // 4. Unknown source route (e.g. Aliyun US without SSH route) degrades cleanly without throwing.
    const noRoute = syncMiniMaxAuthFromSource({
      dataDir: path.join(tmpHome, ".minimax-unrouted"),
      sourceServerId: "srv_unknown",
      paseoHome,
      now,
      runSsh,
    });
    expect(noRoute).toEqual({ updated: false, reason: "no-route" });
  });
});
