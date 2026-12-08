export const MINIMAX_RUNTIME_VERSION: string;
export const supportsActions: boolean;
export const supportedPresets: readonly string[];

export function resolveMiniMaxInvocation(): Promise<{
  bin: string;
  prefix: string[];
  useShell: boolean;
}>;

export function resolveQoderInvocation(
  preset: "qoder" | "qoder-cn",
  options?: {
    homeDir?: string;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    npmBin?: string;
  },
): {
  bin: string;
  prefix: string[];
  useShell: boolean;
  source: "installed" | "qodersec" | "npx";
};

export function syncMiniMaxAuthFromSource(options?: {
  dataDir?: string;
  sourceServerId?: string;
  sourceDataDir?: string;
  paseoHome?: string;
  now?: number;
  runSsh?: (route: Record<string, unknown>, remoteCmd: string) => string;
}): { updated: true; region: "cn" | "en" } | { updated: false; reason: string };

export function launch(preset: string, action?: string): Promise<void>;
