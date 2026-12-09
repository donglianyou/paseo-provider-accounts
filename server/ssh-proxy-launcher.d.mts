export { ensureSyncedAntigravityAuth } from "./antigravity-storage.mjs";
import type net from "node:net";

export interface HttpToSocksBridgeOptions {
  connectTimeoutMs?: number;
  retryDelayMs?: number;
  fallbackCooldownMs?: number;
  fallbackIdleTimeoutMs?: number;
  fallbackSshHost?: string;
  findSharedFallbackTunnel?: () => Promise<string | null>;
  startFallbackTunnel?: (
    sshHost: string,
    signal: AbortSignal,
  ) => Promise<{ proxyUrl: string; stop: () => void }>;
  onDiagnostic?: (message: string) => void;
}

export function connectViaSocks5(
  socksHost: string,
  socksPort: number,
  targetHost: string,
  targetPort: number,
  timeoutMs?: number,
): Promise<{ sock: net.Socket; leftover: Buffer }>;

export function startHttpToSocksBridge(
  primary: { host: string; port: number } | null,
  options?: HttpToSocksBridgeOptions,
): Promise<{ httpProxyUrl: string; stop: () => void }>;

export function resolveTargetCommand(
  agentKind: string,
  forwardedArgs: string[],
  env?: Record<string, string | undefined>,
): { bin: string; args: string[]; skipTunnel: boolean };

export function readSharedTunnelProxy(
  sourceServerId: string,
  options?: { paseoHome?: string; expectedSshHost?: string; waitMs?: number },
): Promise<string | null>;

export function resolveAntigravityTokenFilePath(
  args: string[],
  home?: string,
): string;

export function applyAntigravityTokenFileEnv(
  childEnv: Record<string, string | undefined>,
  agentKind: string,
  args: string[],
  sourceEnv?: Record<string, string | undefined>,
  home?: string,
  platform?: NodeJS.Platform,
): Record<string, string | undefined>;

export function resolveSshExecutable(): string;

export function parseSshConfigAliases(userHome?: string): string[];

export function discoverAndSaveSshRoute(
  sourceServerId: string,
  options?: {
    home?: string;
    paseoHome?: string;
    aliases?: string[];
    sshBin?: string;
    probeAlias?: (alias: string) => Promise<string>;
    probeSocks?: () => Promise<boolean>;
  },
): Promise<{
  sshHost: string;
  container?: string;
  containerUser?: string;
  containerHome?: string;
  volumeHome?: string;
  owner?: string;
  socksProxy?: string;
} | null>;

export function canReachUpstreamDirectly(agentKind: string, timeoutMs?: number): Promise<boolean>;
