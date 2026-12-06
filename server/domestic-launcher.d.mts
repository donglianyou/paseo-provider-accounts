export const MINIMAX_RUNTIME_VERSION: string;
export const supportsActions: boolean;

export function resolveMiniMaxInvocation(): Promise<{
  bin: string;
  prefix: string[];
  useShell: boolean;
}>;

export function syncMiniMaxAuthFromSource(options?: {
  dataDir?: string;
  sourceServerId?: string;
  sourceDataDir?: string;
  paseoHome?: string;
  now?: number;
  runSsh?: (route: Record<string, unknown>, remoteCmd: string) => string;
}): { updated: true; region: "cn" | "en" } | { updated: false; reason: string };

export function launch(preset: string, action?: string): Promise<void>;
