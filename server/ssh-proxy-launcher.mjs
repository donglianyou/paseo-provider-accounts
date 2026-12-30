import vendorEndpoints from "./runtime-config.generated.mjs";
import { ensureSyncedAntigravityAuth } from "./antigravity-storage.mjs";
export { ensureSyncedAntigravityAuth } from "./antigravity-storage.mjs";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULT_NO_PROXY =
  "localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12";
const SAFE_SSH_HOST = /^[a-zA-Z0-9][a-zA-Z0-9._@:-]*$/;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

function probePort(host, port, timeoutMs = 300) {
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection({ host, port });
    const done = (ok) => {
      if (settled) return;
      settled = true;
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err || !port) reject(err ?? new Error("Unable to allocate a local proxy port."));
        else resolve(port);
      });
    });
  });
}

function normalizeProxy(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return /^(?:https?|socks(?:4a?|5h?)):\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function parseProxyHostPort(proxyUrl) {
  try {
    const parsed = new URL(proxyUrl);
    const isSocks = /^socks/i.test(parsed.protocol);
    const port = parsed.port ? Number(parsed.port) : isSocks ? 1080 : parsed.protocol === "https:" ? 443 : 80;
    if (!parsed.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host: parsed.hostname, port };
  } catch {
    return null;
  }
}

function mergeNoProxy(existing, extra) {
  const seen = new Set();
  const out = [];
  for (const raw of [existing ?? "", extra]) {
    for (const part of raw.split(",")) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const lower = cleaned.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      out.push(cleaned);
    }
  }
  return out.join(",");
}

function findWindowsPaseoCandidates(subpathSegments, home = homedir()) {
  if (process.platform !== "win32") return [];
  const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  const results = [];
  const seen = new Set();
  const push = (candidate) => {
    const resolved = path.resolve(candidate);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      results.push(resolved);
    }
  };
  push(path.join(localAppData, "Paseo", ...subpathSegments));
  const paseoHome = (process.env.PASEO_HOME ?? "").trim();
  if (paseoHome) {
    const resolvedHome = path.resolve(paseoHome);
    push(path.join(resolvedHome, ...subpathSegments));
    const parent = path.dirname(resolvedHome);
    push(path.join(parent, ...subpathSegments));
    push(path.join(parent, "Paseo", ...subpathSegments));
  }
  try {
    for (const entry of readdirSync(localAppData, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(localAppData, entry.name, "Paseo", ...subpathSegments);
      if (existsSync(candidate)) push(candidate);
    }
  } catch {
    // Ignore unreadable %LOCALAPPDATA%.
  }
  return results;
}

function findInPathDirs(names) {
  const pathRaw = process.env.PATH ?? process.env.Path ?? "";
  const out = [];
  for (const dir of pathRaw.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of names) {
      out.push(path.join(trimmed, name));
    }
  }
  return out;
}

export function resolveSshExecutable() {
  if (process.platform === "win32") {
    const sysRoot = process.env.SystemRoot ?? "C:\\Windows";
    const candidates = [
      path.join(sysRoot, "System32", "OpenSSH", "ssh.exe"),
      "C:\\Program Files\\Git\\usr\\bin\\ssh.exe",
      "C:\\Program Files (x86)\\Git\\usr\\bin\\ssh.exe",
      ...findInPathDirs(["ssh.exe"]),
    ];
    return candidates.find((c) => existsSync(c)) ?? "ssh";
  }
  return existsSync("/usr/bin/ssh") ? "/usr/bin/ssh" : "ssh";
}

function resolveDefaultTargetCommand(agentKind) {
  const home = homedir();
  const isWin = process.platform === "win32";
  if (agentKind === "antigravity") {
    const candidates = isWin
      ? [
          ...findWindowsPaseoCandidates(["providers", "antigravity", "agy.exe"], home),
          path.join(process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "agy", "bin", "agy.exe"),
          path.join(home, ".local", "bin", "agy.exe"),
          path.join(home, ".antigravity", "bin", "agy.exe"),
          ...findInPathDirs(["agy.exe", "agy.cmd"]),
        ]
      : [
          path.join(home, ".local", "bin", "agy"),
          path.join(home, ".antigravity", "bin", "agy"),
          path.join(home, ".npm-global", "bin", "agy"),
          "/opt/homebrew/bin/agy",
          "/usr/local/bin/agy",
          ...findInPathDirs(["agy"]),
        ];
    const bin = candidates.find((c) => existsSync(c)) ?? "agy";
    return [bin, "acp", "--disable-telemetry"];
  }
  if (agentKind === "claude") {
    const candidates = isWin
      ? [
          ...findWindowsPaseoCandidates(["providers", "claude", "claude.exe"], home),
          ...findWindowsPaseoCandidates(["npm-global", "claude.cmd"], home),
          path.join(home, ".local", "bin", "claude.exe"),
          path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "npm", "claude.cmd"),
          ...findInPathDirs(["claude.exe", "claude.cmd"]),
        ]
      : [
          path.join(home, ".local", "bin", "claude"),
          path.join(home, ".npm-global", "bin", "claude"),
          "/opt/homebrew/bin/claude",
          "/usr/local/bin/claude",
          ...findInPathDirs(["claude"]),
        ];
    const bin = candidates.find((c) => existsSync(c)) ?? "claude";
    return [bin];
  }
  const candidates = isWin
    ? [
        path.join(
          process.env.APPDATA ?? path.join(home, "AppData", "Roaming"),
          "npm",
          "node_modules",
          "@openai",
          "codex",
          "node_modules",
          "@openai",
          `codex-win32-${process.arch}`,
          "vendor",
          process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc",
          "bin",
          "codex.exe",
        ),
        ...findWindowsPaseoCandidates(["providers", "codex", "codex.exe"], home),
        ...findWindowsPaseoCandidates(["npm-global", "codex.cmd"], home),
        path.join(home, ".local", "opt", "codex", "codex.exe"),
        path.join(home, ".local", "opt", "codex", "codex.cmd"),
        ...findInPathDirs(["codex.exe", "codex.cmd"]),
      ]
    : [
        path.join(home, ".local", "opt", "codex", "paseo-codex"),
        path.join(home, ".npm-global", "bin", "codex"),
        "/opt/homebrew/bin/codex",
        "/usr/local/bin/codex",
        path.join(home, ".local", "bin", "codex"),
        ...findInPathDirs(["codex"]),
      ];
  const bin = candidates.find((c) => existsSync(c)) ?? "codex";
  return [bin];
}

export function connectViaSocks5(socksHost, socksPort, targetHost, targetPort, timeoutMs = 8_000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: socksHost, port: socksPort });
    let settled = false;
    let phase = 0;
    let buf = Buffer.alloc(0);

    const cleanupListeners = () => {
      sock.off("data", onData);
      sock.off("error", onError);
      sock.off("timeout", onTimeout);
      sock.off("close", onClose);
      sock.off("connect", onConnect);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      sock.destroy();
      reject(err);
    };

    const succeed = (leftover) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      sock.setTimeout(0);
      sock.setKeepAlive(true, 30_000);
      sock.setNoDelay(true);
      resolve({ sock, leftover });
    };

    const onError = (err) => fail(err);
    const onTimeout = () => fail(new Error(`SOCKS5 handshake timed out (${timeoutMs}ms)`));
    const onClose = () => fail(new Error("SOCKS5 connection closed before handshake completed"));

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (phase === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          fail(new Error("Unsupported SOCKS5 authentication method"));
          return;
        }
        buf = buf.subarray(2);
        phase = 1;
        const ipVersion = net.isIP(targetHost);
        let addrBuf;
        let atyp;
        if (ipVersion === 4) {
          atyp = 0x01;
          addrBuf = Buffer.from(targetHost.split(".").map((n) => Number(n) & 0xff));
        } else {
          atyp = 0x03;
          const hostBuf = Buffer.from(targetHost, "utf8");
          if (hostBuf.length > 255) {
            fail(new Error("Target hostname is too long"));
            return;
          }
          addrBuf = Buffer.concat([Buffer.from([hostBuf.length]), hostBuf]);
        }
        const req = Buffer.alloc(4 + addrBuf.length + 2);
        req[0] = 0x05;
        req[1] = 0x01;
        req[2] = 0x00;
        req[3] = atyp;
        addrBuf.copy(req, 4);
        req.writeUInt16BE(targetPort, 4 + addrBuf.length);
        sock.write(req);
      }
      if (phase === 1) {
        if (buf.length < 4) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          fail(new Error(`SOCKS5 connection failed (code=${buf[1]})`));
          return;
        }
        const atyp = buf[3];
        let need = 4;
        if (atyp === 0x01) {
          need += 4 + 2;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          need += 1 + buf[4] + 2;
        } else if (atyp === 0x04) {
          need += 16 + 2;
        } else {
          fail(new Error(`Unknown SOCKS5 address type (${atyp})`));
          return;
        }
        if (buf.length < need) return;
        const leftover = buf.subarray(need);
        succeed(leftover);
      }
    };

    const onConnect = () => {
      sock.write(Buffer.from([0x05, 0x01, 0x00]));
    };

    sock.setTimeout(timeoutMs);
    sock.on("data", onData);
    sock.once("error", onError);
    sock.once("timeout", onTimeout);
    sock.once("close", onClose);
    sock.once("connect", onConnect);
  });
}

function bridgeSockets(clientSock, upstream) {
  clientSock.setKeepAlive(true, 30_000);
  clientSock.setNoDelay(true);
  upstream.setKeepAlive(true, 30_000);
  upstream.setNoDelay(true);
  upstream.pipe(clientSock);
  clientSock.pipe(upstream);
  const destroyClient = () => {
    if (!clientSock.destroyed) clientSock.destroy();
  };
  const destroyUpstream = () => {
    if (!upstream.destroyed) upstream.destroy();
  };
  upstream.once("error", destroyClient);
  upstream.once("close", destroyClient);
  clientSock.once("error", destroyUpstream);
  clientSock.once("close", destroyUpstream);
}

export async function startHttpToSocksBridge(primary, options = {}) {
  const fallbackSshHost =
    typeof options.fallbackSshHost === "string" ? options.fallbackSshHost.trim() : "";
  const defaultConnectTimeoutMs = fallbackSshHost ? 3_500 : 8_000;
  const connectTimeoutMs =
    Number(options.connectTimeoutMs ?? process.env.PASEO_PROXY_CONNECT_TIMEOUT_MS) ||
    defaultConnectTimeoutMs;
  const retryDelayMs =
    Number(options.retryDelayMs ?? process.env.PASEO_PROXY_RETRY_DELAY_MS) || 250;
  const fallbackCooldownMs = Number(options.fallbackCooldownMs) || 60_000;
  const rawFallbackIdle =
    options.fallbackIdleTimeoutMs ?? process.env.PASEO_PROXY_FALLBACK_IDLE_TIMEOUT_MS;
  const parsedFallbackIdle =
    rawFallbackIdle === undefined || rawFallbackIdle === null || String(rawFallbackIdle).trim() === ""
      ? 5 * 60_000
      : Number(rawFallbackIdle);
  const fallbackIdleTimeoutMs =
    Number.isFinite(parsedFallbackIdle) && parsedFallbackIdle >= 0
      ? Math.floor(parsedFallbackIdle)
      : 5 * 60_000;
  const findSharedFallbackTunnel =
    typeof options.findSharedFallbackTunnel === "function"
      ? options.findSharedFallbackTunnel
      : null;
  const startFallbackTunnel = options.startFallbackTunnel ?? startEphemeralSshSocks;
  const onDiagnostic =
    options.onDiagnostic ??
    ((message) => {
      process.stderr.write(`[ssh-proxy-launcher] ${message}\n`);
    });

  const lifetime = new AbortController();
  let stopped = false;
  let sharedLookup = null;
  let fallbackTunnel = null;
  let fallbackStartPromise = null;
  let preferFallbackUntil = 0;

  const clearFallbackIdleTimer = (target) => {
    if (target?.idleTimer) {
      clearTimeout(target.idleTimer);
      target.idleTimer = null;
    }
  };

  const disposeFallback = (target) => {
    if (!target || target.disposed) return;
    target.disposed = true;
    clearFallbackIdleTimer(target);
    if (fallbackTunnel === target) {
      fallbackTunnel = null;
      preferFallbackUntil = 0;
    }
    try {
      target.stop();
    } catch {
      // Ignore fallback cleanup errors.
    }
  };

  const scheduleFallbackIdleDispose = (target) => {
    if (!target || target.disposed || stopped || fallbackTunnel !== target) return;
    clearFallbackIdleTimer(target);
    if (target.activeConnections > 0) return;
    if (target.primaryRecovered) {
      disposeFallback(target);
      return;
    }
    if (fallbackIdleTimeoutMs <= 0) return;
    target.idleTimer = setTimeout(() => {
      target.idleTimer = null;
      if (!stopped && fallbackTunnel === target && target.activeConnections === 0) {
        disposeFallback(target);
      }
    }, fallbackIdleTimeoutMs);
    target.idleTimer.unref?.();
  };

  const trackFallbackConnection = (target, result) => {
    if (!target || !result?.sock) return result;
    clearFallbackIdleTimer(target);
    target.activeConnections += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      target.activeConnections = Math.max(0, target.activeConnections - 1);
      if (target.activeConnections === 0) {
        scheduleFallbackIdleDispose(target);
      }
    };
    result.sock.once("close", release);
    result.sock.once("error", release);
    if (result.sock.destroyed || result.sock.closed) release();
    return result;
  };

  const acquireFallback = async () => {
    if (stopped) return null;
    if (fallbackTunnel) return fallbackTunnel;
    if (fallbackStartPromise) return fallbackStartPromise;
    if (!fallbackSshHost && !findSharedFallbackTunnel) return null;
    fallbackStartPromise = (async () => {
      try {
        if (primary && findSharedFallbackTunnel) {
          const sharedUrl = await findSharedFallbackTunnel();
          const sharedParsed = sharedUrl ? parseProxyHostPort(sharedUrl) : null;
          if (
            sharedParsed &&
            !(sharedParsed.host === primary?.host && sharedParsed.port === primary?.port) &&
            !stopped
          ) {
            fallbackTunnel = {
              host: sharedParsed.host,
              port: sharedParsed.port,
              stop: () => {},
              activeConnections: 0,
              idleTimer: null,
              primaryRecovered: false,
              disposed: false,
            };
            return fallbackTunnel;
          }
        }
        if (!fallbackSshHost || stopped) return null;
        const started = await startFallbackTunnel(fallbackSshHost, lifetime.signal);
        const parsed = parseProxyHostPort(started.proxyUrl);
        if (!parsed || stopped) {
          try {
            started.stop();
          } catch {
            // Ignore cleanup errors.
          }
          return null;
        }
        fallbackTunnel = {
          host: parsed.host,
          port: parsed.port,
          stop: started.stop,
          activeConnections: 0,
          idleTimer: null,
          primaryRecovered: false,
          disposed: false,
        };
        scheduleFallbackIdleDispose(fallbackTunnel);
        return fallbackTunnel;
      } catch (err) {
        onDiagnostic(
          `SSH proxy route unavailable (${fallbackSshHost}): ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      } finally {
        fallbackStartPromise = null;
      }
    })();
    return fallbackStartPromise;
  };

  async function resolveSharedPrimary() {
    if (primary || fallbackTunnel || !findSharedFallbackTunnel) return;
    sharedLookup ??= findSharedFallbackTunnel()
      .then((url) => (url ? parseProxyHostPort(url) : null))
      .finally(() => {
        sharedLookup = null;
      });
    primary = await sharedLookup;
  }

  const dialUpstream = async (targetHost, targetPort) => {
    await resolveSharedPrimary();
    if (fallbackTunnel && Date.now() < preferFallbackUntil) {
      const currentFallback = fallbackTunnel;
      try {
        const result = await connectViaSocks5(
          currentFallback.host,
          currentFallback.port,
          targetHost,
          targetPort,
          connectTimeoutMs,
        );
        return trackFallbackConnection(currentFallback, result);
      } catch {
        disposeFallback(currentFallback);
      }
    }

    let lastError;
    if (primary) {
      try {
        const primaryResult = await connectViaSocks5(
          primary.host,
          primary.port,
          targetHost,
          targetPort,
          connectTimeoutMs,
        );
        if (fallbackTunnel) {
          fallbackTunnel.primaryRecovered = true;
          if (fallbackTunnel.activeConnections === 0) {
            disposeFallback(fallbackTunnel);
          }
        }
        return primaryResult;
      } catch (error) {
        lastError = error;
      }
      if (fallbackSshHost || findSharedFallbackTunnel) {
        onDiagnostic(
          `Primary SOCKS5 (${primary.host}:${primary.port}) failed connecting to ${targetHost}:${targetPort} (${lastError instanceof Error ? lastError.message : String(lastError)}); switching to fallback SSH tunnel`,
        );
      }
    }

    if (fallbackSshHost || findSharedFallbackTunnel) {
      const fallback = await acquireFallback();
      if (fallback) {
        try {
          const result = await connectViaSocks5(
            fallback.host,
            fallback.port,
            targetHost,
            targetPort,
            connectTimeoutMs,
          );
          fallback.primaryRecovered = false;
          preferFallbackUntil = Date.now() + fallbackCooldownMs;
          return trackFallbackConnection(fallback, result);
        } catch (fallbackErr) {
          lastError = fallbackErr;
          disposeFallback(fallback);
        }
      }
    }

    if (!primary) throw lastError ?? new Error("SSH proxy route is unavailable");
    if (retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
    try {
      return await connectViaSocks5(
        primary.host,
        primary.port,
        targetHost,
        targetPort,
        connectTimeoutMs,
      );
    } catch (retryErr) {
      lastError = retryErr;
      onDiagnostic(
        `Proxy connection to ${targetHost}:${targetPort} still failed after retry: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      );
      throw lastError;
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const target = new URL(req.url ?? "");
      const targetHost = target.hostname;
      const targetPort = target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80;
      const { sock: upstream, leftover } = await dialUpstream(targetHost, targetPort);
      const reqPath = `${target.pathname}${target.search}` || "/";
      const headerLines = [`${req.method} ${reqPath} HTTP/1.1`];
      let hasHost = false;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const key = req.rawHeaders[i];
        const val = req.rawHeaders[i + 1];
        if (/^proxy-/i.test(key)) continue;
        if (/^host$/i.test(key)) hasHost = true;
        headerLines.push(`${key}: ${val}`);
      }
      if (!hasHost) headerLines.push(`Host: ${target.host}`);
      headerLines.push("Connection: close", "", "");
      upstream.write(headerLines.join("\r\n"));
      req.pipe(upstream);
      if (leftover.length > 0) res.socket?.write(leftover);
      if (res.socket) {
        upstream.pipe(res.socket);
        const destroyClient = () => {
          if (res.socket && !res.socket.destroyed) res.socket.destroy();
        };
        const destroyUpstream = () => {
          if (!upstream.destroyed) upstream.destroy();
        };
        upstream.once("error", destroyClient);
        upstream.once("close", destroyClient);
        res.socket.once("error", destroyUpstream);
        res.socket.once("close", destroyUpstream);
      } else {
        upstream.destroy();
      }
    } catch {
      if (!res.headersSent) {
        res.writeHead(502);
        res.end("Bad Gateway");
      }
    }
  });

  server.on("connect", async (req, clientSock, head) => {
    const rawTarget = req.url ?? "";
    const lastColon = rawTarget.lastIndexOf(":");
    const host = (lastColon > 0 ? rawTarget.slice(0, lastColon) : rawTarget).replace(/^\[|\]$/g, "");
    const port = lastColon > 0 ? Number(rawTarget.slice(lastColon + 1)) || 443 : 443;
    try {
      const { sock: upstream, leftover } = await dialUpstream(host, port);
      if (clientSock.destroyed) {
        upstream.destroy();
        return;
      }
      clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (leftover.length > 0) clientSock.write(leftover);
      if (head && head.length > 0) upstream.write(head);
      bridgeSockets(clientSock, upstream);
    } catch {
      try {
        if (!clientSock.destroyed) {
          clientSock.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        }
      } catch {
        // Ignore write error on closed client socket.
      }
      clientSock.destroy();
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    httpProxyUrl: `http://127.0.0.1:${port}`,
    stop: () => {
      stopped = true;
      lifetime.abort();
      disposeFallback(fallbackTunnel);
      try {
        server.close();
      } catch {
        // Ignore close errors.
      }
    },
  };
}

function extractAntigravityProfileArgs(baseArgs) {
  const profileArgs = [];
  for (let i = 0; i < baseArgs.length; i += 1) {
    const arg = baseArgs[i];
    if (
      (arg === "--gemini-dir" ||
        arg === "--gemini_dir" ||
        arg === "--app-data-dir" ||
        arg === "--app_data_dir") &&
      typeof baseArgs[i + 1] === "string"
    ) {
      profileArgs.push(arg, baseArgs[i + 1]);
      i += 1;
    }
  }
  return profileArgs;
}

export function resolveTargetCommand(agentKind, forwardedArgs, env = process.env) {
  const rawSaved = env.PASEO_PROXY_SOURCE_TARGET_CMD || env.PASEO_ORIGINAL_COMMAND;
  let base = null;
  if (rawSaved) {
    try {
      const parsed = JSON.parse(rawSaved);
      if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === "string" && parsed[0].trim()) {
        base = parsed.map(String);
      }
    } catch {
      // Fall back to auto-detection.
    }
  }
  if (!base) {
    base = resolveDefaultTargetCommand(agentKind);
  } else if (
    (agentKind === "antigravity" && base[0].trim().toLowerCase() === "antigravity") ||
    (path.isAbsolute(base[0]) && !existsSync(base[0]))
  ) {
    const fallback = resolveDefaultTargetCommand(agentKind);
    base = [fallback[0], ...base.slice(1)];
  }
  const bin = base[0];
  const baseArgs = base.slice(1);

  // Version and local read-only auth status checks must pass straight to the binary without SSH tunnel.
  if (
    (forwardedArgs.length === 1 &&
      (forwardedArgs[0] === "--version" || forwardedArgs[0] === "-v" || forwardedArgs[0] === "-V")) ||
    (agentKind === "claude" && forwardedArgs[0] === "auth" && forwardedArgs[1] === "status") ||
    (agentKind === "codex" && forwardedArgs[0] === "login" && forwardedArgs[1] === "status")
  ) {
    return { bin, args: forwardedArgs, skipTunnel: true };
  }

  if (agentKind === "antigravity") {
    const profileArgs = extractAntigravityProfileArgs(baseArgs);
    const hasExplicitProfile = forwardedArgs.some(
      (arg) =>
        arg === "--gemini-dir" ||
        arg === "--gemini_dir" ||
        arg === "--app-data-dir" ||
        arg === "--app_data_dir",
    );
    const profileSuffix = hasExplicitProfile ? [] : profileArgs;
    const withTelemetryDisabled = (acpArgs) =>
      acpArgs.includes("--disable-telemetry") ||
      acpArgs.includes("--disable_telemetry") ||
      acpArgs.includes("--help") ||
      acpArgs.includes("-h")
        ? acpArgs
        : [...acpArgs, "--disable-telemetry"];

    if (forwardedArgs.length === 0) {
      const acpArgs = baseArgs.includes("acp")
        ? baseArgs
        : ["acp", ...profileSuffix, "--disable-telemetry"];
      return {
        bin,
        args: withTelemetryDisabled(acpArgs),
        skipTunnel: false,
      };
    }
    if (forwardedArgs[0] === "acp") {
      // `--gemini-dir` / `--app-data-dir` are `agy acp` flags and must follow `acp`.
      const merged = ["acp", ...profileSuffix, ...forwardedArgs.slice(1)];
      return {
        bin,
        args: withTelemetryDisabled(merged),
        skipTunnel: false,
      };
    }
    // Non-ACP top-level invocations (e.g. `agy -p /usage --output-format json`, `agy models`)
    // must NOT prepend `acp` or ACP-only flags.
    return { bin, args: forwardedArgs, skipTunnel: false };
  }

  return { bin, args: [...baseArgs, ...forwardedArgs], skipTunnel: false };
}

function managerIsRunning(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function readManagedTunnel(statePath, expectedSshHost) {
  let state;
  try {
    state = JSON.parse(await readFile(statePath, "utf8"));
  } catch {
    return null;
  }
  if (expectedSshHost && state?.sshHost !== expectedSshHost) return null;
  if (!["ready", "starting", "reconnecting"].includes(state?.state)) return null;
  const proxyUrl = normalizeProxy(state.proxyUrl);
  const target = proxyUrl && parseProxyHostPort(proxyUrl);
  return target ? { state: state.state, ownerPid: state.ownerPid, proxyUrl, target } : null;
}

export async function readSharedTunnelProxy(sourceServerId, options = {}) {
  if (!sourceServerId || !SAFE_ID.test(sourceServerId)) return null;
  const paseoHome = options.paseoHome || process.env.PASEO_HOME || path.join(homedir(), ".paseo");
  const expectedSshHost = typeof options.expectedSshHost === "string" ? options.expectedSshHost.trim() : "";
  const statePath = path.join(
    paseoHome,
    "plugin-data",
    "provider-accounts",
    "tunnels",
    `${sourceServerId}.json`,
  );
  const deadline = Date.now() + (options.waitMs ?? 8_000);
  for (;;) {
    const tunnel = await readManagedTunnel(statePath, expectedSshHost);
    if (!tunnel) return null;
    if (
      tunnel.state === "ready" &&
      (await probePort(tunnel.target.host, tunnel.target.port, 250))
    ) {
      return tunnel.proxyUrl;
    }
    // An active manager already retries this route with backoff. A second SSH login
    // from every session or catalog probe can exhaust the source host's MaxStartups.
    if (!managerIsRunning(tunnel.ownerPid)) return null;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Shared SSH tunnel for ${sourceServerId} is reconnecting`);
    await new Promise((resolve) => setTimeout(resolve, Math.min(150, remaining)));
  }
}

function stripInternalEnv(baseEnv) {
  const out = { ...baseEnv };
  for (const key of Object.keys(out)) {
    if (
      /^(paseo_proxy_source_|paseo_original_command$|paseo_antigravity_(?:use_token_file|auth_source_server|auth_source_home|provider_id)$|paseo_account_email$|paseo_account_plan$)/i.test(
        key,
      )
    ) {
      delete out[key];
    }
  }
  return out;
}

export function resolveAntigravityTokenFilePath(args, home = homedir()) {
  let geminiDir = ".gemini";
  let appDataDir = "antigravity-cli";
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if ((arg === "--gemini-dir" || arg === "--gemini_dir") && typeof args[i + 1] === "string" && args[i + 1].trim()) {
      geminiDir = args[i + 1].trim();
      i += 1;
    } else if ((arg === "--app-data-dir" || arg === "--app_data_dir") && typeof args[i + 1] === "string" && args[i + 1].trim()) {
      appDataDir = args[i + 1].trim();
      i += 1;
    }
  }
  const baseGemini = path.isAbsolute(geminiDir) ? geminiDir : path.join(home, geminiDir);
  return path.join(baseGemini, appDataDir, "antigravity-oauth-token");
}

function expandLauncherHome(rawPath, home) {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(home, trimmed.slice(2));
  }
  return trimmed;
}

export function applyAntigravityTokenFileEnv(
  childEnv,
  agentKind,
  args,
  sourceEnv = process.env,
  home = homedir(),
  platform = process.platform,
) {
  if (agentKind !== "antigravity") {
    return childEnv;
  }
  const rawIsolatedHome = (sourceEnv.ANTIGRAVITY_HOME || "").trim();
  if (rawIsolatedHome) {
    const isolatedHome = expandLauncherHome(rawIsolatedHome, home);
    childEnv.HOME = isolatedHome;
    childEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true";
    if (platform === "win32") {
      childEnv.USERPROFILE = isolatedHome;
      delete childEnv.HOMEDRIVE;
      delete childEnv.HOMEPATH;
    }
    if (!childEnv.SSH_CONNECTION && !childEnv.SSH_CLIENT && !childEnv.SSH_TTY) {
      childEnv.SSH_CONNECTION = "127.0.0.1 1 127.0.0.1 22";
    }
    return childEnv;
  }
  if (sourceEnv.PASEO_ANTIGRAVITY_USE_TOKEN_FILE !== "1") {
    return childEnv;
  }
  const tokenPath = resolveAntigravityTokenFilePath(args, home);
  if (existsSync(tokenPath) || args.includes("--login")) {
    childEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true";
    if (!childEnv.SSH_CONNECTION && !childEnv.SSH_CLIENT && !childEnv.SSH_TTY) {
      childEnv.SSH_CONNECTION = "127.0.0.1 1 127.0.0.1 22";
    }
  }
  return childEnv;
}

const IGNORED_SSH_ALIASES = new Set([
  "github.com",
  "gitlab.com",
  "gitee.com",
  "bitbucket.org",
  "ssh.github.com",
  "localhost",
  "127.0.0.1",
]);

function expandIncludePaths(pattern, sshDir, userHome) {
  let raw = pattern.trim().replace(/^["']|["']$/g, "");
  if (!raw) return [];
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    raw = path.join(userHome, raw.slice(2));
  } else if (!path.isAbsolute(raw)) {
    raw = path.join(sshDir, raw);
  }
  if (!/[*?]/.test(raw)) {
    return existsSync(raw) ? [raw] : [];
  }
  const dir = path.dirname(raw);
  const base = path.basename(raw);
  const regex = new RegExp(
    "^" + base.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$",
  );
  try {
    return readdirSync(dir)
      .filter((name) => regex.test(name))
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

export function parseSshConfigAliases(userHome = homedir()) {
  const sshDir = path.join(userHome, ".ssh");
  const aliases = [];
  const visited = new Set();
  const walk = (filePath, depth) => {
    if (depth > 3 || aliases.length >= 12) return;
    const resolved = path.resolve(filePath);
    if (visited.has(resolved)) return;
    visited.add(resolved);
    let content;
    try {
      content = readFileSync(resolved, "utf8");
    } catch {
      return;
    }
    for (const line of content.split(/\r?\n/)) {
      const inc = line.match(/^\s*Include\s+(.+)$/i);
      if (inc) {
        for (const token of inc[1].trim().split(/\s+/)) {
          for (const target of expandIncludePaths(token, sshDir, userHome)) {
            walk(target, depth + 1);
            if (aliases.length >= 12) return;
          }
        }
        continue;
      }
      const m = line.match(/^\s*Host\s+(.+)$/i);
      if (!m) continue;
      for (const token of m[1].trim().split(/\s+/)) {
        const clean = token.trim();
        if (!clean || /[*?!]/.test(clean) || IGNORED_SSH_ALIASES.has(clean.toLowerCase())) continue;
        if (!SAFE_SSH_HOST.test(clean)) continue;
        if (!aliases.includes(clean)) aliases.push(clean);
        if (aliases.length >= 12) return;
      }
    }
  };
  walk(path.join(sshDir, "config"), 0);
  return aliases;
}

function probeSocks5Port(host, port, timeoutMs = 350) {
  return new Promise((resolve) => {
    let settled = false;
    let buf = Buffer.alloc(0);
    const sock = net.createConnection({ host, port });
    const done = (ok) => {
      if (settled) return;
      settled = true;
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => sock.write(Buffer.from([0x05, 0x01, 0x00])));
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length >= 2) done(buf[0] === 0x05 && buf[1] === 0x00);
    });
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
    sock.once("close", () => done(false));
  });
}

function parseContainerMeta(stdout) {
  const m = stdout.match(/PASEO_CONTAINER:([^\r\n]+)/);
  if (!m) return {};
  const [container, containerUser, containerHome, volumeHome, owner] = m[1].split("|");
  const out = {};
  if (container && SAFE_ID.test(container)) out.container = container;
  if (containerUser && SAFE_ID.test(containerUser)) out.containerUser = containerUser;
  if (containerHome && /^\/[a-zA-Z0-9_./-]+$/.test(containerHome)) out.containerHome = containerHome;
  if (volumeHome && /^\/[a-zA-Z0-9_./-]+$/.test(volumeHome)) out.volumeHome = volumeHome;
  if (owner && /^\d+:\d+$/.test(owner)) out.owner = owner;
  return out;
}

async function readSshRoutesFile(routeFile) {
  let raw;
  try {
    raw = await readFile(routeFile, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid SSH routes file ${routeFile}. Expected a JSON object.`);
  }
  return parsed;
}

export async function discoverAndSaveSshRoute(sourceServerId, options = {}) {
  if (!sourceServerId || !SAFE_ID.test(sourceServerId)) return null;
  const userHome = options.home ?? homedir();
  const paseoHome = options.paseoHome || process.env.PASEO_HOME || path.join(userHome, ".paseo");
  const aliases = options.aliases ?? parseSshConfigAliases(userHome);
  if (aliases.length === 0) return null;

  const sshBin = options.sshBin ?? resolveSshExecutable();
  const baseArgs = [
    "-T",
    "-oBatchMode=yes",
    "-oStrictHostKeyChecking=yes",
    "-oConnectTimeout=6",
    "-oControlMaster=no",
    "-oControlPath=none",
  ];
  const probeCmd =
    "echo PASEO_SSH_OK; cat ~/.paseo/server-id 2>/dev/null || true; " +
    "for c in $(docker ps --format {{.Names}} 2>/dev/null | grep -i paseo | head -n 12); do " +
    "sid=$(docker exec $c sh -c 'cat /home/paseo/.paseo/server-id /root/.paseo/server-id 2>/dev/null | head -n 1' 2>/dev/null || true); " +
    "if [ -n \"$sid\" ]; then echo \"$sid\"; " +
    "if [ \"$sid\" = '" + sourceServerId + "' ]; then " +
    "meta=$(docker exec $c sh -c 'if [ -f /home/paseo/.paseo/server-id ]; then sf=/home/paseo/.paseo/server-id; ch=/home/paseo; elif [ -f /root/.paseo/server-id ]; then sf=/root/.paseo/server-id; ch=/root; else sf=\"\"; ch=\"$HOME\"; fi; st=\"\"; if [ -n \"$sf\" ]; then st=$(stat -c \"%U:%u:%g\" \"$sf\" 2>/dev/null || true); fi; case \"$st\" in *:*:*) cu=${st%%:*}; ow=${st#*:}; if [ -z \"$cu\" ] || [ \"$cu\" = UNKNOWN ]; then cu=$(id -un 2>/dev/null || true); fi;; *) cu=$(id -un 2>/dev/null || true); ow=\"$(id -u 2>/dev/null || true):$(id -g 2>/dev/null || true)\";; esac; printf \"%s|%s|%s\" \"$cu\" \"$ch\" \"$ow\"' 2>/dev/null || true); " +
    "cu=${meta%%|*}; rest=${meta#*|}; ch=${rest%%|*}; ow=${rest#*|}; " +
    "vh=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination \"'\"$ch\"'\"}}{{.Source}}{{end}}{{end}}' $c 2>/dev/null || true); " +
    "echo \"PASEO_CONTAINER:$c|$cu|$ch|$vh|$ow\"; " +
    "fi; fi; done; true";

  const sshEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !/^(http_proxy|https_proxy|all_proxy|paseo_proxy_source_.*|paseo_original_command)$/i.test(k),
    ),
  );

  const probeAlias =
    options.probeAlias ??
    (async (alias) => {
      try {
        const { stdout } = await execFileAsync(sshBin, [...baseArgs, alias, probeCmd], {
          encoding: "utf8",
          timeout: 10_000,
          windowsHide: true,
          env: sshEnv,
        });
        return stdout || "";
      } catch (err) {
        return typeof err?.stdout === "string" ? err.stdout : "";
      }
    });

  const [socks17891Ok, probeResults] = await Promise.all([
    options.probeSocks ? options.probeSocks() : probeSocks5Port("127.0.0.1", 17891, 350),
    Promise.all(aliases.map(async (alias) => ({ alias, out: await probeAlias(alias) }))),
  ]);

  const chosen = probeResults.find(({ out }) => {
    const lines = out.split(/\r?\n/).map((line) => line.trim());
    const marker = lines.indexOf("PASEO_SSH_OK");
    return marker >= 0 && lines.includes(sourceServerId, marker + 1);
  });
  if (!chosen) return null;

  const containerMeta = parseContainerMeta(chosen.out);
  const rec = {
    sshHost: chosen.alias,
    ...containerMeta,
    ...(socks17891Ok ? { socksProxy: "socks5://127.0.0.1:17891" } : {}),
  };

  const routeFile = path.join(paseoHome, "plugin-data", "provider-accounts", "codex-source-routes.json");
  const map = (await readSshRoutesFile(routeFile)) ?? {};
  map[sourceServerId] = rec;
  await mkdir(path.dirname(routeFile), { recursive: true, mode: 0o700 });
  const tmp = `${routeFile}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(map, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(tmp, routeFile);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
  return rec;
}

export function canReachUpstreamDirectly(agentKind, timeoutMs = 3_000) {
  const urlString =
    agentKind === "claude"
      ? vendorEndpoints.anthropic.api + "/"
      : agentKind === "codex"
        ? vendorEndpoints.openai.api + "/"
        : vendorEndpoints.google.connectivity;
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = https.request(
      urlString,
      { method: "HEAD", timeout: timeoutMs, agent: false },
      (res) => {
        res.resume();
        done(typeof res.statusCode === "number" && res.statusCode > 0);
      },
    );
    req.once("timeout", () => {
      req.destroy();
      done(false);
    });
    req.once("error", () => done(false));
    req.end();
  });
}

async function readSshRoute(sourceServerId) {
  const paseoHome = process.env.PASEO_HOME || path.join(homedir(), ".paseo");
  const routeFile = path.join(paseoHome, "plugin-data", "provider-accounts", "codex-source-routes.json");
  const routes = await readSshRoutesFile(routeFile);
  if (!routes) {
    const discovered = await discoverAndSaveSshRoute(sourceServerId);
    if (discovered) return discovered;
    throw new Error(
      `Target host has no SSH route configured for source host (${sourceServerId}). Open SSH Routes in Provider Accounts to configure it.`,
    );
  }
  if (!SAFE_ID.test(sourceServerId) || !Object.hasOwn(routes, sourceServerId)) {
    const discovered = await discoverAndSaveSshRoute(sourceServerId);
    if (discovered) return discovered;
    throw new Error(
      `Target host is missing an SSH route for source host (${sourceServerId}). Add it in SSH Routes.`,
    );
  }
  return routes[sourceServerId];
}

async function startEphemeralSshSocks(sshHost, signal) {
  if (typeof sshHost !== "string" || !SAFE_SSH_HOST.test(sshHost.trim())) {
    throw new Error("Invalid sshHost in SSH route configuration.");
  }
  const port = await allocateLoopbackPort();
  signal?.throwIfAborted();
  const sshBin = resolveSshExecutable();
  const sshArgs = [
    "-N",
    "-T",
    "-D",
    `127.0.0.1:${port}`,
    "-oBatchMode=yes",
    "-oStrictHostKeyChecking=yes",
    "-oConnectTimeout=8",
    "-oControlMaster=no",
    "-oControlPath=none",
    "-oExitOnForwardFailure=yes",
    "-oTCPKeepAlive=yes",
    "-oServerAliveInterval=5",
    "-oServerAliveCountMax=3",
    "-oProxyCommand=none",
    "-oProxyJump=none",
    sshHost.trim(),
  ];

  // Ensure ssh itself connects directly without inheriting any broken proxy env vars.
  const sshEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !/^(http_proxy|https_proxy|all_proxy|paseo_proxy_source_.*|paseo_original_command)$/i.test(k),
    ),
  );

  const sshProc = spawn(sshBin, sshArgs, {
    env: sshEnv,
    stdio: ["ignore", "ignore", "pipe"],
  });

  const stop = () => sshProc.kill("SIGTERM");
  signal?.addEventListener("abort", stop, { once: true });
  sshProc.once("close", () => signal?.removeEventListener("abort", stop));
  let sshErr = "";
  let exited = false;
  let exitCode = null;
  sshProc.once("error", (error) => {
    exited = true;
    sshErr = error.message;
  });
  sshProc.stderr?.on("data", (chunk) => {
    sshErr = (sshErr + chunk.toString("utf8")).slice(-800);
  });

  sshProc.once("exit", (code) => {
    exited = true;
    exitCode = code;
  });

  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(
        `SSH exit tunnel failed to start (exit code ${exitCode ?? "?"})${sshErr.trim() ? `: ${sshErr.trim()}` : ""}`,
      );
    }
    if (await probePort("127.0.0.1", port, 200)) {
      return {
        proxyUrl: `socks5://127.0.0.1:${port}`,
        stop,
      };
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  try {
    sshProc.kill("SIGTERM");
  } catch {
    // Ignore cleanup errors.
  }
  throw new Error(`Timed out establishing SSH exit tunnel (sshHost=${sshHost}).`);
}

async function main() {
  let cliAgentKind = "";
  const forwardedArgs = [];
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith("--paseo-agent=")) {
      cliAgentKind = arg.slice("--paseo-agent=".length).trim().toLowerCase();
      continue;
    }
    forwardedArgs.push(arg);
  }
  const agentKind = (process.env.PASEO_PROXY_SOURCE_AGENT || cliAgentKind || "antigravity")
    .trim()
    .toLowerCase();
  const sourceServerId = (process.env.PASEO_PROXY_SOURCE_SERVER || "").trim();
  const fixedOverride = normalizeProxy(process.env.PASEO_PROXY_SOURCE_FIXED_URL);
  const { bin, args, skipTunnel } = resolveTargetCommand(agentKind, forwardedArgs);

  // Safeguard: if a derived relay provider (`extends: "claude"` or `extends: "codex"`) inherited
  // this wrapper from a built-in provider, bypass the SSH tunnel so relays stay direct.
  const isDerivedRelay =
    process.env.PASEO_PROXY_SOURCE_BYPASS === "1" ||
    Boolean(process.env.ANTHROPIC_BASE_URL) ||
    Boolean(process.env.OPENAI_BASE_URL);

  let proxyUrl = null;
  let fallbackSshHost = "";
  let stopHttpBridge = () => {};

  if (!skipTunnel && !isDerivedRelay) {
    // 1. Try explicit fixed proxy URL (e.g. persistent local SOCKS5 socks5://127.0.0.1:17891).
    if (fixedOverride) {
      const parsed = parseProxyHostPort(fixedOverride);
      if (parsed && (await probePort(parsed.host, parsed.port, 350))) {
        proxyUrl = fixedOverride;
      }
      if (sourceServerId) {
        try {
          const route = await readSshRoute(sourceServerId);
          if (typeof route?.sshHost === "string") fallbackSshHost = route.sshHost.trim();
        } catch {
          // Best-effort fallback host lookup when using fixedOverride.
        }
      }
    }

    // Prefer the configured route proxy when it is already listening.
    if (!proxyUrl && sourceServerId) {
      let route = null;
      try {
        route = await readSshRoute(sourceServerId);
      } catch (routeErr) {
        if (
          process.env.PASEO_PROXY_SOURCE_NO_DIRECT_FALLBACK !== "1" &&
          (await canReachUpstreamDirectly(agentKind, 3_000))
        ) {
          route = null;
        } else {
          throw routeErr;
        }
      }
      if (route) {
        if (typeof route?.sshHost === "string") fallbackSshHost = route.sshHost.trim();
        const routeProxy = normalizeProxy(route?.socksProxy);
        if (routeProxy) {
          const parsed = parseProxyHostPort(routeProxy);
          if (parsed && (await probePort(parsed.host, parsed.port, 350))) {
            proxyUrl = routeProxy;
          }
        }
        if (!proxyUrl && !SAFE_SSH_HOST.test(fallbackSshHost)) {
          throw new Error("Invalid sshHost in SSH route configuration.");
        }
      }
    } else if (!proxyUrl && fixedOverride) {
      // No sourceServerId fallback; pass configured fixed proxy even if probe failed so CLI reports it.
      proxyUrl = fixedOverride;
    }
  }

  // Local ACP initialization does not use the network. Attach the proxy now and
  // authenticate SSH on the first outbound request, including after a reconnect.
  if ((!proxyUrl && fallbackSshHost) || /^socks/i.test(proxyUrl ?? "")) {
    const bridge = await startHttpToSocksBridge(proxyUrl ? parseProxyHostPort(proxyUrl) : null, {
      fallbackSshHost,
      findSharedFallbackTunnel: sourceServerId
        ? () => readSharedTunnelProxy(sourceServerId, { expectedSshHost: fallbackSshHost })
        : undefined,
    });
    proxyUrl = bridge.httpProxyUrl;
    stopHttpBridge = bridge.stop;
  }

  if (agentKind === "antigravity" && !args.includes("--login")) {
    const isolated = process.env.ANTIGRAVITY_HOME?.trim();
    const home = isolated ? expandLauncherHome(isolated, homedir()) : homedir();
    await ensureSyncedAntigravityAuth(process.env, { tokenFile: resolveAntigravityTokenFilePath(args, home) });
  }
  const childEnv = stripInternalEnv(process.env);
  applyAntigravityTokenFileEnv(childEnv, agentKind, args, process.env);
  if (agentKind === "antigravity" && (process.env.ANTIGRAVITY_HOME || "").trim() && childEnv.HOME) {
    await mkdir(childEnv.HOME, { recursive: true, mode: 0o700 }).catch(() => undefined);
  }
  if (proxyUrl) {
    delete childEnv.http_proxy;
    delete childEnv.https_proxy;
    delete childEnv.all_proxy;
    delete childEnv.no_proxy;

    childEnv.HTTP_PROXY = proxyUrl;
    childEnv.HTTPS_PROXY = proxyUrl;
    if (agentKind === "codex") {
      // Rust reqwest in Codex CLI rejects socks5:// in ALL_PROXY; HTTP CONNECT works for both REST & WebSocket.
      delete childEnv.ALL_PROXY;
    } else {
      // Route ALL_PROXY through the local failover bridge when active so clients reading ALL_PROXY
      // never bypass failover to hang directly on a stalled primary SOCKS5 port.
      childEnv.ALL_PROXY = proxyUrl;
    }
    childEnv.NO_PROXY = mergeNoProxy(process.env.NO_PROXY || process.env.no_proxy, DEFAULT_NO_PROXY);
  }

  const needsWindowsShell =
    process.platform === "win32" &&
    (/\.(?:cmd|bat)$/i.test(bin) || (!bin.includes("\\") && !bin.includes("/") && !/\.[a-z0-9]+$/i.test(bin)));

  const child = spawn(bin, args, {
    stdio: "inherit",
    env: childEnv,
    ...(needsWindowsShell ? { shell: true } : {}),
  });

  let cleaned = false;
  let forceKillTimer = null;
  const cleanup = () => {
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
    }
    if (cleaned) return;
    cleaned = true;
    stopHttpBridge();
  };

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.once(sig, () => {
      try {
        child.kill(sig);
      } catch {
        // Ignore signal forwarding error.
      }
      cleanup();
      if (child.exitCode === null && child.signalCode === null) {
        forceKillTimer = setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
          } catch {
            // Ignore force-kill error.
          }
          process.exit(0);
        }, 5_000);
        forceKillTimer.unref?.();
      }
    });
  }

  child.on("error", (err) => {
    cleanup();
    process.stderr.write(`Failed to start agent (${bin}): ${err.message}\n`);
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    cleanup();
    if (signal) {
      process.kill(process.pid, signal);
    }
    process.exit(code ?? 1);
  });
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  typeof import.meta.url === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`Failed to start SSH exit proxy: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
