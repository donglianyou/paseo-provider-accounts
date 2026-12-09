import type { SshSourceRoute } from "../shared/contracts";

export const ANTIGRAVITY_READ_SCRIPT: string;
export function antigravitySshArgs(route: SshSourceRoute, sourceHome?: string): string[];
export function antigravitySnapshotPath(id: string, paseoHome?: string): string;
export function clearAntigravityKeyring(platform?: NodeJS.Platform): void;
export function writeAntigravityJson(destination: string, token: unknown): void;
export function withAntigravityWriter(token: Record<string, unknown>): Record<string, unknown>;
export function ensureSyncedAntigravityAuth(
  env: Record<string, string | undefined>,
  options?: {
    home?: string;
    paseoHome?: string;
    tokenFile?: string;
    platform?: NodeJS.Platform;
    execSsh?: (args: string[]) => Promise<string>;
  },
): Promise<void>;
