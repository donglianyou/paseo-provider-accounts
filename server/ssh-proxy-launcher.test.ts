import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import https from "node:https";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyAntigravityTokenFileEnv,
  canReachUpstreamDirectly,
  discoverAndSaveSshRoute,
  readSharedTunnelProxy,
  resolveAntigravityTokenFilePath,
  resolveSshExecutable,
  resolveTargetCommand,
  startHttpToSocksBridge,
} from "./ssh-proxy-launcher.mjs";

type Cleanup = () => Promise<void> | void;
const cleanups: Cleanup[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function listenServer(server: net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      if (!addr || typeof addr !== "object") {
        reject(new Error("Missing server address"));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function startFakeSocks5Server(
  handler: (sock: net.Socket, attempt: number) => void,
): Promise<{ port: number; attempts: () => number }> {
  let attempts = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    attempts += 1;
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
    handler(sock, attempts);
  });
  const port = await listenServer(server);
  cleanups.push(async () => {
    for (const sock of sockets) sock.destroy();
    await closeServer(server);
  });
  return { port, attempts: () => attempts };
}

function acceptSocks5AndEcho(sock: net.Socket, banner: string): void {
  let step = 0;
  let buf = Buffer.alloc(0);
  sock.on("data", (chunk) => {
    if (step < 2) {
      buf = Buffer.concat([buf, chunk]);
      if (step === 0 && buf.length >= 3) {
        buf = buf.subarray(3);
        step = 1;
        sock.write(Buffer.from([0x05, 0x00]));
      }
      if (step === 1 && buf.length >= 5) {
        const atyp = buf[3];
        const reqLen = atyp === 0x03 ? 4 + 1 + buf[4] + 2 : atyp === 0x01 ? 10 : 22;
        if (buf.length < reqLen) return;
        const rest = buf.subarray(reqLen);
        step = 2;
        // Reply: VER=5, REP=0 (succeeded), RSV=0, ATYP=1, BND.ADDR=127.0.0.1, BND.PORT=0
        sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        if (rest.length > 0) sock.write(`${banner}:${rest.toString("utf8")}`);
      }
      return;
    }
    sock.write(`${banner}:${chunk.toString("utf8")}`);
  });
}

function sendConnect(proxyUrl: string, target: string, payload?: string): Promise<string> {
  const parsed = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: parsed.hostname, port: Number(parsed.port) });
    let data = "";
    let sentPayload = false;
    sock.once("error", reject);
    sock.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (!sentPayload && data.includes("\r\n\r\n")) {
        if (!data.startsWith("HTTP/1.1 200")) {
          sock.destroy();
          resolve(data);
          return;
        }
        if (payload) {
          sentPayload = true;
          sock.write(payload);
        } else {
          sock.destroy();
          resolve(data);
        }
      } else if (sentPayload && payload && data.includes(payload)) {
        sock.destroy();
        resolve(data);
      }
    });
    sock.once("close", () => resolve(data));
    sock.once("connect", () => {
      sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    });
  });
}

describe("startHttpToSocksBridge", () => {
  it("falls back to a dedicated SSH tunnel when the shared SOCKS5 port stalls", async () => {
    const stalledPrimary = await startFakeSocks5Server(() => {
      // Simulate TCP head-of-line stall: accept connection but never reply.
    });
    const healthyFallback = await startFakeSocks5Server((sock) => {
      acceptSocks5AndEcho(sock, "fallback-ok");
    });

    let fallbackStarts = 0;
    let fallbackStops = 0;
    const diagnostics: string[] = [];

    const bridge = await startHttpToSocksBridge(
      { host: "127.0.0.1", port: stalledPrimary.port },
      {
        connectTimeoutMs: 120,
        retryDelayMs: 20,
        fallbackCooldownMs: 5_000,
        fallbackSshHost: "coolify-us",
        startFallbackTunnel: async () => {
          fallbackStarts += 1;
          return {
            proxyUrl: `socks5://127.0.0.1:${healthyFallback.port}`,
            stop: () => {
              fallbackStops += 1;
            },
          };
        },
        onDiagnostic: (msg: string) => diagnostics.push(msg),
      },
    );
    cleanups.push(() => bridge.stop());

    const first = await sendConnect(
      bridge.httpProxyUrl,
      "daily-cloudcode-pa.googleapis.com:443",
      "PING1",
    );
    expect(first).toContain("HTTP/1.1 200 Connection Established");
    expect(first).toContain("fallback-ok:PING1");
    expect(stalledPrimary.attempts()).toBe(1);
    expect(fallbackStarts).toBe(1);
    expect(diagnostics.some((line) => line.includes("switching to fallback SSH tunnel"))).toBe(
      true,
    );

    // Second request during cooldown reuses the healthy fallback immediately without stalling on primary.
    const second = await sendConnect(
      bridge.httpProxyUrl,
      "daily-cloudcode-pa.googleapis.com:443",
      "PING2",
    );
    expect(second).toContain("fallback-ok:PING2");
    expect(stalledPrimary.attempts()).toBe(1);
    expect(fallbackStarts).toBe(1);

    bridge.stop();
    expect(fallbackStops).toBe(1);
  });

  it("retries immediately when primary SOCKS5 closes before completing handshake", async () => {
    const flakyPrimary = await startFakeSocks5Server((sock, attempt) => {
      if (attempt === 1) {
        sock.destroy();
        return;
      }
      acceptSocks5AndEcho(sock, "retry-ok");
    });

    const bridge = await startHttpToSocksBridge(
      { host: "127.0.0.1", port: flakyPrimary.port },
      {
        connectTimeoutMs: 500,
        retryDelayMs: 20,
        onDiagnostic: () => undefined,
      },
    );
    cleanups.push(() => bridge.stop());

    const response = await sendConnect(
      bridge.httpProxyUrl,
      "daily-cloudcode-pa.googleapis.com:443",
      "HELLO",
    );
    expect(response).toContain("HTTP/1.1 200 Connection Established");
    expect(response).toContain("retry-ok:HELLO");
    expect(flakyPrimary.attempts()).toBe(2);
  });

  it("returns 502 Bad Gateway with a diagnostic when all attempts fail", async () => {
    const brokenPrimary = await startFakeSocks5Server((sock) => {
      sock.destroy();
    });
    const diagnostics: string[] = [];

    const bridge = await startHttpToSocksBridge(
      { host: "127.0.0.1", port: brokenPrimary.port },
      {
        connectTimeoutMs: 200,
        retryDelayMs: 10,
        onDiagnostic: (msg: string) => diagnostics.push(msg),
      },
    );
    cleanups.push(() => bridge.stop());

    const response = await sendConnect(
      bridge.httpProxyUrl,
      "daily-cloudcode-pa.googleapis.com:443",
    );
    expect(response).toContain("HTTP/1.1 502 Bad Gateway");
    expect(diagnostics.some((line) => line.includes("daily-cloudcode-pa.googleapis.com:443"))).toBe(
      true,
    );
  });

  it("runs a local Antigravity probe while the selected SSH route is offline", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-offline-route-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dir = path.join(root, "plugin-data", "provider-accounts");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "codex-source-routes.json"),
      JSON.stringify({
        srv_test: { sshHost: "offline.invalid" },
      }),
    );

    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        path.resolve("server", "ssh-proxy-launcher.mjs"),
        "--paseo-agent=antigravity",
        "-e",
        "process.stdout.write(process.env.HTTPS_PROXY ?? '')",
      ],
      {
        env: {
          ...process.env,
          PASEO_HOME: root,
          PASEO_PROXY_SOURCE_AGENT: "antigravity",
          PASEO_PROXY_SOURCE_SERVER: "srv_test",
          PASEO_PROXY_SOURCE_FIXED_URL: "",
          PASEO_PROXY_SOURCE_BYPASS: "",
          ANTHROPIC_BASE_URL: "",
          OPENAI_BASE_URL: "",
          PASEO_PROXY_SOURCE_TARGET_CMD: JSON.stringify([process.execPath]),
        },
        timeout: 5000,
      },
    );
    expect(stdout).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it("waits for the managed tunnel to reconnect without starting another SSH login", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-reconnecting-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const live = await startFakeSocks5Server((sock) => acceptSocks5AndEcho(sock, "shared"));
    const dir = path.join(root, "plugin-data", "provider-accounts", "tunnels");
    const file = path.join(dir, "srv_test.json");
    const state = {
      ownerPid: process.pid,
      sshHost: "source",
      proxyUrl: `socks5://127.0.0.1:${live.port}`,
    };
    await mkdir(dir, { recursive: true });
    await writeFile(file, JSON.stringify({ ...state, state: "reconnecting" }));
    let starts = 0;
    const bridge = await startHttpToSocksBridge(null, {
      fallbackSshHost: "source",
      findSharedFallbackTunnel: () =>
        readSharedTunnelProxy("srv_test", {
          paseoHome: root,
          expectedSshHost: "source",
          waitMs: 10,
        }),
      startFallbackTunnel: async () => {
        starts += 1;
        throw new Error("unexpected independent SSH login");
      },
      onDiagnostic: () => {},
    });
    cleanups.push(() => bridge.stop());

    const pending = await Promise.all([
      sendConnect(bridge.httpProxyUrl, "model.test:443"),
      sendConnect(bridge.httpProxyUrl, "model.test:443"),
    ]);
    expect(pending.every((response) => response.startsWith("HTTP/1.1 502"))).toBe(true);
    expect(starts).toBe(0);
    await writeFile(file, JSON.stringify({ ...state, state: "ready" }));
    expect(await sendConnect(bridge.httpProxyUrl, "model.test:443", "hello")).toContain(
      "shared:hello",
    );
    expect(starts).toBe(0);
  });

  it("falls back when a lazily discovered shared SOCKS proxy accepts TCP but stalls", async () => {
    const shared = await startFakeSocks5Server(() => {});
    const dedicated = await startFakeSocks5Server((sock) => acceptSocks5AndEcho(sock, "dedicated"));
    let starts = 0;
    const bridge = await startHttpToSocksBridge(null, {
      connectTimeoutMs: 40,
      fallbackSshHost: "source",
      findSharedFallbackTunnel: async () => `socks5://127.0.0.1:${shared.port}`,
      startFallbackTunnel: async () => {
        starts += 1;
        return { proxyUrl: `socks5://127.0.0.1:${dedicated.port}`, stop: () => {} };
      },
      onDiagnostic: () => {},
    });
    cleanups.push(() => bridge.stop());
    expect(starts).toBe(0);
    expect(await sendConnect(bridge.httpProxyUrl, "model.test:443", "ping")).toContain(
      "dedicated:ping",
    );
    expect(starts).toBe(1);
  });

  it("prefers a live shared fallback tunnel before spawning an ephemeral SSH process", async () => {
    const stalledPrimary = await startFakeSocks5Server(() => {
      // Stalled primary SOCKS5.
    });
    const healthyShared = await startFakeSocks5Server((sock) => {
      acceptSocks5AndEcho(sock, "shared-ok");
    });

    let ephemeralStarts = 0;
    const bridge = await startHttpToSocksBridge(
      { host: "127.0.0.1", port: stalledPrimary.port },
      {
        connectTimeoutMs: 120,
        retryDelayMs: 20,
        fallbackSshHost: "coolify-us",
        findSharedFallbackTunnel: async () => `socks5://127.0.0.1:${healthyShared.port}`,
        startFallbackTunnel: async () => {
          ephemeralStarts += 1;
          throw new Error("should not spawn ephemeral ssh when shared tunnel is live");
        },
        onDiagnostic: () => undefined,
      },
    );
    cleanups.push(() => bridge.stop());

    const res = await sendConnect(
      bridge.httpProxyUrl,
      "daily-cloudcode-pa.googleapis.com:443",
      "PING",
    );
    expect(res).toContain("HTTP/1.1 200 Connection Established");
    expect(res).toContain("shared-ok:PING");
    expect(ephemeralStarts).toBe(0);
  });

  it("reclaims an idle fallback SSH tunnel after fallbackIdleTimeoutMs and re-acquires on demand", async () => {
    const stalledPrimary = await startFakeSocks5Server(() => {});
    const healthyFallback = await startFakeSocks5Server((sock) => {
      acceptSocks5AndEcho(sock, "fallback-idle");
    });

    let fallbackStarts = 0;
    let fallbackStops = 0;
    const bridge = await startHttpToSocksBridge(
      { host: "127.0.0.1", port: stalledPrimary.port },
      {
        connectTimeoutMs: 60,
        retryDelayMs: 10,
        fallbackCooldownMs: 5_000,
        fallbackIdleTimeoutMs: 60,
        fallbackSshHost: "coolify-us",
        startFallbackTunnel: async () => {
          fallbackStarts += 1;
          return {
            proxyUrl: `socks5://127.0.0.1:${healthyFallback.port}`,
            stop: () => {
              fallbackStops += 1;
            },
          };
        },
        onDiagnostic: () => undefined,
      },
    );
    cleanups.push(() => bridge.stop());

    const first = await sendConnect(bridge.httpProxyUrl, "model.test:443", "A");
    expect(first).toContain("fallback-idle:A");
    expect(fallbackStarts).toBe(1);
    expect(fallbackStops).toBe(0);

    // After idle timeout with zero open fallback sockets, the ephemeral tunnel is disposed.
    await new Promise((r) => setTimeout(r, 140));
    expect(fallbackStops).toBe(1);

    // Subsequent traffic transparently starts a new fallback tunnel.
    const second = await sendConnect(bridge.httpProxyUrl, "model.test:443", "B");
    expect(second).toContain("fallback-idle:B");
    expect(fallbackStarts).toBe(2);
  });

  it("disposes the fallback SSH tunnel once the primary SOCKS5 proxy recovers", async () => {
    let primaryHealthy = false;
    const primary = await startFakeSocks5Server((sock) => {
      if (!primaryHealthy) {
        sock.destroy();
        return;
      }
      acceptSocks5AndEcho(sock, "primary-back");
    });
    const healthyFallback = await startFakeSocks5Server((sock) => {
      acceptSocks5AndEcho(sock, "fallback-temp");
    });

    let fallbackStops = 0;
    const bridge = await startHttpToSocksBridge(
      { host: "127.0.0.1", port: primary.port },
      {
        connectTimeoutMs: 100,
        retryDelayMs: 10,
        fallbackCooldownMs: 40,
        fallbackIdleTimeoutMs: 60_000,
        fallbackSshHost: "coolify-us",
        startFallbackTunnel: async () => ({
          proxyUrl: `socks5://127.0.0.1:${healthyFallback.port}`,
          stop: () => {
            fallbackStops += 1;
          },
        }),
        onDiagnostic: () => undefined,
      },
    );
    cleanups.push(() => bridge.stop());

    const first = await sendConnect(bridge.httpProxyUrl, "model.test:443", "X");
    expect(first).toContain("fallback-temp:X");
    expect(fallbackStops).toBe(0);

    primaryHealthy = true;
    await new Promise((r) => setTimeout(r, 60));

    const second = await sendConnect(bridge.httpProxyUrl, "model.test:443", "Y");
    expect(second).toContain("primary-back:Y");
    expect(fallbackStops).toBe(1);
  });
});

describe("resolveTargetCommand and readSharedTunnelProxy", () => {
  it("handles Antigravity ACP, login, profile flags, non-ACP usage, and stale binary paths", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-launcher-cmd-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const fakeAgy = path.join(root, "agy");
    await writeFile(fakeAgy, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

    const baseEnv = {
      PASEO_PROXY_SOURCE_TARGET_CMD: JSON.stringify([
        fakeAgy,
        "acp",
        "--gemini-dir",
        ".gemini-work",
        "--app-data-dir",
        "antigravity-work",
      ]),
    };

    // Non-ACP usage command strips `acp` and ACP-only profile flags
    expect(
      resolveTargetCommand("antigravity", ["-p", "/usage", "--output-format", "json"], baseEnv),
    ).toEqual({
      bin: fakeAgy,
      args: ["-p", "/usage", "--output-format", "json"],
      skipTunnel: false,
    });

    // Explicit `acp --login` places profile args AFTER `acp` and keeps `--disable-telemetry`
    expect(resolveTargetCommand("antigravity", ["acp", "--login"], baseEnv)).toEqual({
      bin: fakeAgy,
      args: [
        "acp",
        "--gemini-dir",
        ".gemini-work",
        "--app-data-dir",
        "antigravity-work",
        "--login",
        "--disable-telemetry",
      ],
      skipTunnel: false,
    });

    // `--version` bypasses tunnel
    expect(resolveTargetCommand("antigravity", ["--version"], baseEnv)).toEqual({
      bin: fakeAgy,
      args: ["--version"],
      skipTunnel: true,
    });

    // Non-existent absolute binary falls back to host default instead of throwing ENOENT
    const stale = resolveTargetCommand("antigravity", ["acp"], {
      PASEO_PROXY_SOURCE_TARGET_CMD: JSON.stringify(["/nonexistent/path/to/agy", "acp"]),
    });
    expect(stale.bin).not.toBe("/nonexistent/path/to/agy");
    expect(stale.args).toEqual(["acp", "--disable-telemetry"]);

    // Misconfigured bare "antigravity" binary normalizes to host default agy executable
    const wrongBin = resolveTargetCommand("antigravity", ["acp"], {
      PASEO_PROXY_SOURCE_TARGET_CMD: JSON.stringify(["antigravity", "acp"]),
    });
    expect(wrongBin.bin.toLowerCase()).not.toBe("antigravity");
    expect(wrongBin.args).toEqual(["acp", "--disable-telemetry"]);
  });

  it("injects SSH_CONNECTION when PASEO_ANTIGRAVITY_USE_TOKEN_FILE=1 and token file exists", async () => {
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-token-env-"));
    cleanups.push(() => rm(fakeHome, { recursive: true, force: true }));
    const tokenPath = resolveAntigravityTokenFilePath(["acp", "--disable-telemetry"], fakeHome);
    expect(tokenPath).toBe(path.join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"));

    // Without token file on disk, do not force SSH_CONNECTION for normal ACP runs
    const withoutFile: Record<string, string | undefined> = {};
    applyAntigravityTokenFileEnv(
      withoutFile,
      "antigravity",
      ["acp", "--disable-telemetry"],
      { PASEO_ANTIGRAVITY_USE_TOKEN_FILE: "1" },
      fakeHome,
    );
    expect(withoutFile.SSH_CONNECTION).toBeUndefined();
    expect(withoutFile.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();

    // Newer agy versions need an explicit file store even in an SSH session.
    await mkdir(path.dirname(tokenPath), { recursive: true });
    await writeFile(tokenPath, JSON.stringify({ token: { refresh_token: "1//ok" } }), { mode: 0o600 });
    const withFile: Record<string, string | undefined> = { SSH_CONNECTION: "existing" };
    applyAntigravityTokenFileEnv(
      withFile,
      "antigravity",
      ["acp", "--disable-telemetry"],
      { PASEO_ANTIGRAVITY_USE_TOKEN_FILE: "1" },
      fakeHome,
    );
    expect(withFile.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true");
    expect(withFile.SSH_CONNECTION).toBe("existing");
  });

  it("isolates HOME/USERPROFILE and forces SSH_CONNECTION when ANTIGRAVITY_HOME is set", () => {
    const posixEnv: Record<string, string | undefined> = {};
    applyAntigravityTokenFileEnv(
      posixEnv,
      "antigravity",
      ["acp", "--disable-telemetry"],
      { ANTIGRAVITY_HOME: "~/.antigravity-official" },
      "/Users/tester",
      "darwin",
    );
    expect(posixEnv.HOME).toBe(path.join("/Users/tester", ".antigravity-official"));
    expect(posixEnv.USERPROFILE).toBeUndefined();
    expect(posixEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true");
    expect(posixEnv.SSH_CONNECTION).toBe("127.0.0.1 1 127.0.0.1 22");

    const winEnv: Record<string, string | undefined> = {
      HOMEDRIVE: "C:",
      HOMEPATH: "\\Users\\tester",
    };
    applyAntigravityTokenFileEnv(
      winEnv,
      "antigravity",
      ["acp", "--disable-telemetry"],
      { ANTIGRAVITY_HOME: "C:\\Users\\tester\\.antigravity-official" },
      "C:\\Users\\tester",
      "win32",
    );
    expect(winEnv.HOME).toBe("C:\\Users\\tester\\.antigravity-official");
    expect(winEnv.USERPROFILE).toBe("C:\\Users\\tester\\.antigravity-official");
    expect(winEnv.HOMEDRIVE).toBeUndefined();
    expect(winEnv.HOMEPATH).toBeUndefined();
    expect(winEnv.SSH_CONNECTION).toBe("127.0.0.1 1 127.0.0.1 22");
  });

  it("reads a live shared tunnel state file from PASEO_HOME", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-shared-tunnel-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const live = await startFakeSocks5Server((sock) => {
      acceptSocks5AndEcho(sock, "ok");
    });

    const tunnelsDir = path.join(root, "plugin-data", "provider-accounts", "tunnels");
    await mkdir(tunnelsDir, { recursive: true });
    await writeFile(
      path.join(tunnelsDir, "srv_test.json"),
      JSON.stringify({
        serverId: "srv_test",
        sshHost: "coolify-us",
        proxyUrl: `socks5://127.0.0.1:${live.port}`,
        port: live.port,
        state: "ready",
      }),
    );

    expect(
      await readSharedTunnelProxy("srv_test", { paseoHome: root, expectedSshHost: "coolify-us" }),
    ).toBe(`socks5://127.0.0.1:${live.port}`);
    expect(
      await readSharedTunnelProxy("srv_test", { paseoHome: root, expectedSshHost: "other-host" }),
    ).toBeNull();
  });

  it("checks direct upstream reachability for overseas direct fallback", async () => {
    const requestedUrls: string[] = [];
    const spy = vi.spyOn(https, "request").mockImplementation(((url: unknown, _opts: unknown, cb?: unknown) => {
      requestedUrls.push(String(url));
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => {};
      req.end = () => {
        if (String(url).includes("googleapis") || String(url).includes("google.com")) {
          const res = new EventEmitter() as EventEmitter & { statusCode: number; resume: () => void };
          res.statusCode = 204;
          res.resume = () => {};
          if (typeof cb === "function") cb(res);
        } else {
          req.emit("error", new Error("ETIMEDOUT"));
        }
      };
      return req as never;
    }) as never);
    cleanups.push(() => spy.mockRestore());

    expect(await canReachUpstreamDirectly("antigravity", 200)).toBe(true);
    expect(await canReachUpstreamDirectly("claude", 200)).toBe(false);
    expect(requestedUrls).toEqual([
      "https://accounts.google.com/generate_204",
      "https://api.anthropic.com/",
    ]);
  });

  it("resolves OpenSSH executable path on Windows and POSIX", async () => {
    const posixBin = resolveSshExecutable();
    expect(posixBin === "/usr/bin/ssh" || posixBin === "ssh" || posixBin.toLowerCase().endsWith("ssh.exe")).toBe(true);

    const fakeSysRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-win-ssh-"));
    cleanups.push(() => rm(fakeSysRoot, { recursive: true, force: true }));
    const openSshDir = path.join(fakeSysRoot, "System32", "OpenSSH");
    const openSshExe = path.join(openSshDir, "ssh.exe");
    await mkdir(openSshDir, { recursive: true });
    await writeFile(openSshExe, "");

    const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    const origSysRoot = process.env.SystemRoot;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    process.env.SystemRoot = fakeSysRoot;
    cleanups.push(() => {
      if (origPlatform) Object.defineProperty(process, "platform", origPlatform);
      if (origSysRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = origSysRoot;
    });

    expect(resolveSshExecutable()).toBe(openSshExe);
  });

  it.each(["srv_other", "srv_source_extra", "banner srv_source", ""])(
    "does not save an unverified SSH route for %j",
    async (identity) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "paseo-route-mismatch-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const rec = await discoverAndSaveSshRoute("srv_source", {
        paseoHome: root,
        aliases: ["only-host"],
        probeSocks: async () => false,
        probeAlias: async () => ["PASEO_SSH_OK", identity].join("\r\n"),
      });
      expect(rec).toBeNull();
      await expect(
        readFile(path.join(root, "plugin-data", "provider-accounts", "codex-source-routes.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  function discoverTestRoute(paseoHome: string, id = "srv_new") {
    return discoverAndSaveSshRoute(id, {
      paseoHome,
      aliases: ["new-host"],
      probeSocks: async () => false,
      probeAlias: async () => `PASEO_SSH_OK\n${id}\n`,
    });
  }

  it("creates missing SSH route data and merges later discoveries", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-discovery-merge-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const file = path.join(root, "plugin-data", "provider-accounts", "codex-source-routes.json");
    await discoverTestRoute(root, "srv_old");
    await discoverTestRoute(root);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      srv_old: { sshHost: "new-host" },
      srv_new: { sshHost: "new-host" },
    });
  });

  it.each(["[]", "null", "42", "false", '"text"', '{"old":'])(
    "preserves invalid SSH route data during discovery over %j",
    async (raw) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "paseo-discovery-invalid-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const file = path.join(root, "plugin-data", "provider-accounts", "codex-source-routes.json");
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, raw);
      await expect(discoverTestRoute(root)).rejects.toThrow();
      expect(await readFile(file, "utf8")).toBe(raw);
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves unreadable SSH route data during discovery",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "paseo-discovery-unreadable-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const file = path.join(root, "plugin-data", "provider-accounts", "codex-source-routes.json");
      await mkdir(path.dirname(file), { recursive: true });
      await symlink(file, file);
      await expect(discoverTestRoute(root)).rejects.toMatchObject({ code: "ELOOP" });
      expect(await readlink(file)).toBe(file);
    },
  );

  it("discovers and persists Docker container owner and home from server-id metadata", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-discover-route-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    const rec = await discoverAndSaveSshRoute("srv_coolify", {
      paseoHome: root,
      aliases: ["coolify-us"],
      probeSocks: async () => true,
      probeAlias: async () =>
        [
          "PASEO_SSH_OK",
          "srv_coolify",
          "PASEO_CONTAINER:paseo-agents|paseo|/home/paseo|/var/lib/docker/volumes/paseo/_data|1000:1000",
        ].join("\n"),
    });

    expect(rec).toEqual({
      sshHost: "coolify-us",
      container: "paseo-agents",
      containerUser: "paseo",
      containerHome: "/home/paseo",
      volumeHome: "/var/lib/docker/volumes/paseo/_data",
      owner: "1000:1000",
      socksProxy: "socks5://127.0.0.1:17891",
    });

    const saved = JSON.parse(
      await readFile(path.join(root, "plugin-data", "provider-accounts", "codex-source-routes.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(saved.srv_coolify).toEqual(rec);
  });
});
