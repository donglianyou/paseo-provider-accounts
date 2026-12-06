import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  normalizeProxyAddress,
  readProxySourceBinding,
  type SshSourceRoute,
} from "../shared/contracts";
import { asStringRecord, type RawProviderConfig } from "./accounts";

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const SAFE_SSH_HOST = /^[a-zA-Z0-9][a-zA-Z0-9._@:-]*$/;

export interface SharedTunnelStateRecord {
  serverId: string;
  sshHost: string;
  proxyUrl: string;
  port: number;
  ownerPid: number;
  sshPid: number | null;
  state: "starting" | "ready" | "reconnecting";
  updatedAt: number;
}

export interface SshTunnelManagerOptions {
  paseoHome?: string;
  sshBin?: string;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  stableThresholdMs?: number;
  startupTimeoutMs?: number;
}

interface ManagedTunnel {
  serverId: string;
  sshHost: string;
  port: number;
  state: "starting" | "ready" | "reconnecting";
  child: ChildProcess | null;
  backoffMs: number;
  consecutiveFastFailures: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  readyWaiters: Set<(proxyUrl: string | null) => void>;
  stopped: boolean;
  readyAt: number | null;
  generation: number;
}

function probePort(host: string, port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection({ host, port });
    const done = (ok: boolean) => {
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

function allocateLoopbackPort(): Promise<number> {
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

function parseProxyHostPort(proxyUrl: string): { host: string; port: number } | null {
  try {
    const parsed = new URL(proxyUrl);
    const isSocks = /^socks/i.test(parsed.protocol);
    const port = parsed.port
      ? Number(parsed.port)
      : isSocks
        ? 1080
        : parsed.protocol === "https:"
          ? 443
          : 80;
    if (!parsed.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host: parsed.hostname, port };
  } catch {
    return null;
  }
}

export function getSharedTunnelsDir(paseoHome: string): string {
  return path.join(paseoHome, "plugin-data", "provider-accounts", "tunnels");
}

export function getSharedTunnelStatePath(paseoHome: string, serverId: string): string {
  return path.join(getSharedTunnelsDir(paseoHome), `${serverId}.json`);
}

function buildDirectSshEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) =>
        !/^(http_proxy|https_proxy|all_proxy|paseo_proxy_source_.*|paseo_original_command)$/i.test(
          k,
        ),
    ),
  );
}

export class SshTunnelManager {
  private readonly tunnels = new Map<string, ManagedTunnel>();
  private readonly startingLocks = new Map<string, Promise<ManagedTunnel | null>>();
  private readonly paseoHomeOverride?: string;
  private readonly sshBinOverride?: string;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly stableThresholdMs: number;
  private readonly startupTimeoutMs: number;
  private disposed = false;

  constructor(options: SshTunnelManagerOptions = {}) {
    this.paseoHomeOverride = options.paseoHome;
    this.sshBinOverride = options.sshBin;
    this.initialBackoffMs = options.initialBackoffMs ?? 1000;
    this.maxBackoffMs = options.maxBackoffMs ?? 15_000;
    this.stableThresholdMs = options.stableThresholdMs ?? 30_000;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 12_000;
  }

  private getPaseoHome(): string {
    return (
      this.paseoHomeOverride?.trim() ||
      process.env.PASEO_HOME?.trim() ||
      path.join(os.homedir(), ".paseo")
    );
  }

  private getSshBin(): string {
    if (this.sshBinOverride) return this.sshBinOverride;
    if (process.platform === "win32") {
      const sysRoot = process.env.SystemRoot ?? "C:\\Windows";
      const candidates = [
        path.join(sysRoot, "System32", "OpenSSH", "ssh.exe"),
        "C:\\Program Files\\Git\\usr\\bin\\ssh.exe",
      ];
      return candidates.find((c) => existsSync(c)) ?? "ssh";
    }
    return existsSync("/usr/bin/ssh") ? "/usr/bin/ssh" : "ssh";
  }

  private async readRoute(serverId: string): Promise<SshSourceRoute | null> {
    if (!SAFE_ID.test(serverId)) return null;
    const routeFile = path.join(
      this.getPaseoHome(),
      "plugin-data",
      "provider-accounts",
      "codex-source-routes.json",
    );
    try {
      const parsed: unknown = JSON.parse(await readFile(routeFile, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const map = parsed as Record<string, unknown>;
      if (!Object.hasOwn(map, serverId)) return null;
      const raw = map[serverId];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const rec = raw as Record<string, unknown>;
      const sshHost = typeof rec.sshHost === "string" ? rec.sshHost.trim() : "";
      if (!sshHost || !SAFE_SSH_HOST.test(sshHost)) return null;
      const socksProxy =
        typeof rec.socksProxy === "string" && rec.socksProxy.trim()
          ? (normalizeProxyAddress(rec.socksProxy) ?? undefined)
          : undefined;
      return {
        serverId,
        sshHost,
        ...(socksProxy ? { socksProxy } : {}),
      };
    } catch {
      return null;
    }
  }

  private async writeStateFile(tunnel: ManagedTunnel): Promise<void> {
    if (tunnel.stopped) return;
    const filePath = getSharedTunnelStatePath(this.getPaseoHome(), tunnel.serverId);
    const payload: SharedTunnelStateRecord = {
      serverId: tunnel.serverId,
      sshHost: tunnel.sshHost,
      proxyUrl: `socks5://127.0.0.1:${tunnel.port}`,
      port: tunnel.port,
      ownerPid: process.pid,
      sshPid: tunnel.child?.pid ?? null,
      state: tunnel.state,
      updatedAt: Date.now(),
    };
    try {
      await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        await rename(tmp, filePath);
      } finally {
        await rm(tmp, { force: true }).catch(() => undefined);
      }
    } catch {
      // Non-fatal: launcher still falls back to ephemeral tunnel if state file cannot be written.
    }
  }

  private async removeStateFile(serverId: string): Promise<void> {
    const filePath = getSharedTunnelStatePath(this.getPaseoHome(), serverId);
    await rm(filePath, { force: true }).catch(() => undefined);
  }

  private notifyWaiters(tunnel: ManagedTunnel, value: string | null): void {
    for (const resolve of tunnel.readyWaiters) {
      resolve(value);
    }
    tunnel.readyWaiters.clear();
  }

  private waitForReady(tunnel: ManagedTunnel, waitMs: number): Promise<string | null> {
    if (tunnel.stopped) return Promise.resolve(null);
    if (tunnel.state === "ready") {
      return Promise.resolve(`socks5://127.0.0.1:${tunnel.port}`);
    }
    if (waitMs <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      const done = (value: string | null) => {
        clearTimeout(timer);
        tunnel.readyWaiters.delete(done);
        resolve(value);
      };
      const timer = setTimeout(() => done(null), waitMs);
      timer.unref?.();
      tunnel.readyWaiters.add(done);
    });
  }

  private scheduleReconnect(tunnel: ManagedTunnel): void {
    if (tunnel.stopped || this.disposed) return;
    if (tunnel.reconnectTimer) {
      clearTimeout(tunnel.reconnectTimer);
      tunnel.reconnectTimer = null;
    }
    const jitter = Math.floor(Math.random() * Math.min(300, Math.max(50, tunnel.backoffMs * 0.25)));
    const delay = tunnel.backoffMs + jitter;
    tunnel.backoffMs = Math.min(this.maxBackoffMs, Math.max(this.initialBackoffMs, tunnel.backoffMs * 2));
    tunnel.reconnectTimer = setTimeout(() => {
      tunnel.reconnectTimer = null;
      if (tunnel.stopped || this.disposed) return;
      void this.launchSshChild(tunnel);
    }, delay);
    tunnel.reconnectTimer.unref?.();
  }

  private async launchSshChild(tunnel: ManagedTunnel): Promise<void> {
    if (tunnel.stopped || this.disposed) return;

    // If repeated fast failures happened before ever binding (e.g. OS process stole the old port),
    // allocate a fresh loopback port before retrying.
    if (tunnel.consecutiveFastFailures >= 3 && tunnel.readyAt === null) {
      try {
        tunnel.port = await allocateLoopbackPort();
        tunnel.consecutiveFastFailures = 0;
      } catch {
        // Keep current port if allocation fails.
      }
    }

    const gen = ++tunnel.generation;
    tunnel.state = tunnel.readyAt === null ? "starting" : "reconnecting";
    tunnel.child = null;
    await this.writeStateFile(tunnel);
    if (tunnel.stopped || this.disposed || tunnel.generation !== gen) return;

    const sshArgs = [
      "-N",
      "-T",
      "-D",
      `127.0.0.1:${tunnel.port}`,
      "-oBatchMode=yes",
      "-oStrictHostKeyChecking=yes",
      "-oConnectTimeout=10",
      "-oControlMaster=no",
      "-oControlPath=none",
      "-oExitOnForwardFailure=yes",
      "-oTCPKeepAlive=yes",
      "-oServerAliveInterval=5",
      "-oServerAliveCountMax=3",
      "-oProxyCommand=none",
      "-oProxyJump=none",
      tunnel.sshHost,
    ];

    let child: ChildProcess;
    try {
      child = spawn(this.getSshBin(), sshArgs, {
        env: buildDirectSshEnv(),
        stdio: ["ignore", "ignore", "ignore"],
      });
    } catch {
      tunnel.consecutiveFastFailures += 1;
      this.scheduleReconnect(tunnel);
      return;
    }

    tunnel.child = child;
    let exited = false;
    let becameReady = false;

    const handleChildGone = () => {
      if (exited) return;
      exited = true;
      if (tunnel.child === child) {
        tunnel.child = null;
      }
      if (tunnel.stopped || this.disposed || tunnel.generation !== gen) return;

      const aliveMs = tunnel.readyAt !== null ? Date.now() - tunnel.readyAt : 0;
      if (becameReady && aliveMs >= this.stableThresholdMs) {
        tunnel.backoffMs = this.initialBackoffMs;
        tunnel.consecutiveFastFailures = 0;
      } else {
        tunnel.consecutiveFastFailures += 1;
      }
      tunnel.state = "reconnecting";
      void this.writeStateFile(tunnel);
      this.scheduleReconnect(tunnel);
    };

    child.once("error", handleChildGone);
    child.once("exit", handleChildGone);

    const deadline = Date.now() + this.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (exited || tunnel.stopped || this.disposed || tunnel.generation !== gen) return;
      if (await probePort("127.0.0.1", tunnel.port, 200)) {
        if (exited || tunnel.stopped || this.disposed || tunnel.generation !== gen) return;
        becameReady = true;
        tunnel.state = "ready";
        tunnel.readyAt = Date.now();
        tunnel.backoffMs = this.initialBackoffMs;
        tunnel.consecutiveFastFailures = 0;
        await this.writeStateFile(tunnel);
        this.notifyWaiters(tunnel, `socks5://127.0.0.1:${tunnel.port}`);
        return;
      }
      await new Promise((r) => setTimeout(r, 120));
    }

    // Startup timed out without opening the SOCKS5 port; kill and let exit handler schedule reconnect.
    if (!exited && !tunnel.stopped) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill failure.
      }
      handleChildGone();
    }
  }

  private async getOrCreateTunnel(serverId: string, sshHost: string): Promise<ManagedTunnel | null> {
    if (this.disposed) return null;

    const existing = this.tunnels.get(serverId);
    if (existing && !existing.stopped) {
      if (existing.sshHost === sshHost) {
        return existing;
      }
      await this.stopTunnel(serverId);
    }

    const inflight = this.startingLocks.get(serverId);
    if (inflight) return inflight;

    const createPromise = (async (): Promise<ManagedTunnel | null> => {
      try {
        const port = await allocateLoopbackPort();
        if (this.disposed) return null;
        const tunnel: ManagedTunnel = {
          serverId,
          sshHost,
          port,
          state: "starting",
          child: null,
          backoffMs: this.initialBackoffMs,
          consecutiveFastFailures: 0,
          reconnectTimer: null,
          readyWaiters: new Set(),
          stopped: false,
          readyAt: null,
          generation: 0,
        };
        this.tunnels.set(serverId, tunnel);
        void this.launchSshChild(tunnel);
        return tunnel;
      } catch {
        return null;
      } finally {
        this.startingLocks.delete(serverId);
      }
    })();

    this.startingLocks.set(serverId, createPromise);
    return createPromise;
  }

  async ensureTunnel(
    serverId: string,
    options: { waitMs?: number } = {},
  ): Promise<string | null> {
    if (this.disposed || !SAFE_ID.test(serverId)) return null;
    const route = await this.readRoute(serverId);
    if (!route) return null;

    // Defer to user-configured persistent proxy if its TCP port is currently live.
    if (route.socksProxy) {
      const parsed = parseProxyHostPort(route.socksProxy);
      if (parsed && (await probePort(parsed.host, parsed.port, 300))) {
        return route.socksProxy;
      }
    }

    const tunnel = await this.getOrCreateTunnel(serverId, route.sshHost);
    if (!tunnel) return null;

    if (tunnel.state === "ready" && (await probePort("127.0.0.1", tunnel.port, 250))) {
      return `socks5://127.0.0.1:${tunnel.port}`;
    }

    return this.waitForReady(tunnel, options.waitMs ?? 6000);
  }

  async reconcileRoute(route: SshSourceRoute): Promise<void> {
    if (this.disposed) return;
    const existing = this.tunnels.get(route.serverId);
    if (!existing) return;

    // If user configured a now-live persistent socksProxy, stop our redundant SSH tunnel.
    if (route.socksProxy) {
      const parsed = parseProxyHostPort(route.socksProxy);
      if (parsed && (await probePort(parsed.host, parsed.port, 300))) {
        await this.stopTunnel(route.serverId);
        return;
      }
    }

    if (existing.sshHost !== route.sshHost) {
      await this.stopTunnel(route.serverId);
      void this.ensureTunnel(route.serverId, { waitMs: 0 }).catch(() => undefined);
    }
  }

  async stopTunnel(serverId: string): Promise<void> {
    const tunnel = this.tunnels.get(serverId);
    if (tunnel) {
      tunnel.stopped = true;
      tunnel.generation += 1;
      if (tunnel.reconnectTimer) {
        clearTimeout(tunnel.reconnectTimer);
        tunnel.reconnectTimer = null;
      }
      this.notifyWaiters(tunnel, null);
      const child = tunnel.child;
      tunnel.child = null;
      this.tunnels.delete(serverId);
      if (child) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore cleanup errors.
        }
      }
    }
    await this.removeStateFile(serverId);
  }

  async warmFromConfig(): Promise<void> {
    if (this.disposed) return;
    const configPath = path.join(this.getPaseoHome(), "config.json");
    try {
      const raw = await readFile(configPath, "utf8");
      const parsed = JSON.parse(raw) as {
        agents?: { providers?: Record<string, RawProviderConfig> };
      };
      const providers = parsed?.agents?.providers ?? {};
      const serverIds = new Set<string>();
      for (const cfg of Object.values(providers)) {
        if (!cfg || cfg.enabled === false) continue;
        const env = asStringRecord(cfg.env);
        if (
          env.PASEO_PROXY_SOURCE_BYPASS === "1" ||
          Boolean(env.ANTHROPIC_BASE_URL) ||
          Boolean(env.OPENAI_BASE_URL)
        ) {
          continue;
        }
        const binding = readProxySourceBinding(env);
        if (binding?.serverId && !binding.fixedProxyUrl) {
          serverIds.add(binding.serverId);
        }
      }
      for (const serverId of serverIds) {
        void this.ensureTunnel(serverId, { waitMs: 0 }).catch(() => undefined);
      }
    } catch {
      // Ignore missing or unreadable config.json during startup.
    }
  }

  getTunnelStatus(serverId: string): SharedTunnelStateRecord | null {
    const tunnel = this.tunnels.get(serverId);
    if (!tunnel || tunnel.stopped) return null;
    return {
      serverId: tunnel.serverId,
      sshHost: tunnel.sshHost,
      proxyUrl: `socks5://127.0.0.1:${tunnel.port}`,
      port: tunnel.port,
      ownerPid: process.pid,
      sshPid: tunnel.child?.pid ?? null,
      state: tunnel.state,
      updatedAt: Date.now(),
    };
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    const ids = [...this.tunnels.keys()];
    await Promise.all(ids.map((id) => this.stopTunnel(id)));
    this.tunnels.clear();
    this.startingLocks.clear();
  }
}
