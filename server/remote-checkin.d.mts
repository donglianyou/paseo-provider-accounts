import type { AccountCheckinRecord, CheckinMode, FleetAccountCheckinEntry } from "../shared/contracts";

export interface RemoteCheckinHttpRequest {
  url: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  allowHttp?: boolean;
  timeoutMs?: number;
  route?: unknown;
}

export interface RemoteCheckinHttpResponse {
  status: number;
  body: unknown;
  rawText: string;
  isChallenge: boolean;
}

export interface RemoteCheckinDeps {
  httpRequest?: (req: RemoteCheckinHttpRequest) => Promise<RemoteCheckinHttpResponse>;
  homedir?: () => string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export function runRemoteCheckin(
  payload: {
    mode?: CheckinMode;
    dayKey?: string;
    timezone?: string;
    hostLabel?: string;
    providerId?: string;
    accounts?: Array<Record<string, unknown>>;
    providers?: Record<string, unknown>;
    completedByDedupKey?: Record<string, Record<string, unknown>>;
  },
  deps?: RemoteCheckinDeps,
): Promise<FleetAccountCheckinEntry[]>;

export function withCheckinLock<T>(home: string, run: () => Promise<T>): Promise<T>;
export function runRemoteCheckinOnHost(
  home: string,
  payload: Parameters<typeof runRemoteCheckin>[0] & { scheduledBy?: string },
  deps?: RemoteCheckinDeps,
): Promise<FleetAccountCheckinEntry[]>;

export function executeTraeDesktop(
  ctx: import("./checkin-utils").CheckinExecutionContext,
  env: Record<string, string>,
  platform: NodeJS.Platform,
  procEnv: NodeJS.ProcessEnv,
  accountKey: string | undefined,
  reused: AccountCheckinRecord | null,
): Promise<AccountCheckinRecord | null>;
