import type net from "node:net";

export interface HttpToSocksBridgeOptions {
  connectTimeoutMs?: number;
  retryDelayMs?: number;
  fallbackCooldownMs?: number;
  fallbackSshHost?: string;
  findSharedFallbackTunnel?: () => Promise<string | null>;
  startFallbackTunnel?: (
    sshHost: string,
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
  socksHost: string,
  socksPort: number,
  options?: HttpToSocksBridgeOptions,
): Promise<{ httpProxyUrl: string; stop: () => void }>;

export function resolveTargetCommand(
  agentKind: string,
  forwardedArgs: string[],
  env?: Record<string, string | undefined>,
): { bin: string; args: string[]; skipTunnel: boolean };

export function readSharedTunnelProxy(
  sourceServerId: string,
  options?: { paseoHome?: string; expectedSshHost?: string },
): Promise<string | null>;
