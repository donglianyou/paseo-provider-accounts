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
  desktopExec?: DesktopExec;
}

export function miniMaxProfileAuth(
  json: Record<string, unknown>,
  dir: string,
  sub: string,
): Record<string, unknown>;

export function runMiniMaxSignIn(
  ctx: import("./checkin-utils").CheckinExecutionContext,
  dedupKey: string,
  accountInfo: { balance?: number; userId?: string; profileNames?: string[] },
  signIn: (action: "claim" | "status") => Promise<RemoteCheckinHttpResponse>,
  readBalance: () => Promise<number | undefined>,
): Promise<AccountCheckinRecord>;

export const supportsMiniMaxManualRetry: true;
export const supportsWindowsCheckinReceipts: true;
export const supportsWorkBuddySessionRecovery: true;
export function executeCodeBuddy(
  ctx: import("./checkin-utils").CheckinExecutionContext,
  env: Record<string, string>,
  route?: import("./quota-http").AccountQuotaRoute,
  transport?: typeof import("./checkin-http").checkinHttpRequest,
): Promise<AccountCheckinRecord>;
export function canUseCheckinReceipt(record: AccountCheckinRecord, mode: CheckinMode): boolean;

export function miniMaxClaimWindow(
  ctx: import("./checkin-utils").CheckinExecutionContext,
  key: string,
): { wait: boolean; miniMaxRetryAt: string | null; miniMaxManualRetryAt?: string };

export function nativeLoginPaused(
  account: import("../shared/remote-checkin").MinimalCheckinAccount,
  disabledIds: readonly string[],
): boolean;

export function hasNativeCheckinLogin(
  account: import("../shared/remote-checkin").MinimalCheckinAccount,
  deps?: Pick<RemoteCheckinDeps, "platform" | "homedir" | "env">,
  providers?: Record<string, unknown>,
): Promise<boolean>;

export function encryptedWorkBuddyReceipt(
  ctx: import("./checkin-utils").CheckinExecutionContext,
  session: Record<string, unknown>,
): AccountCheckinRecord | null;

export function resolveCodeBuddySession(
  ctx: import("./checkin-utils").CheckinExecutionContext,
  env: Record<string, string>,
): Promise<Record<string, unknown> | null>;

export function runRemoteCheckin(
  payload: {
    mode?: CheckinMode;
    dayKey?: string;
    manualFleet?: boolean;
    scheduledBy?: string;
    desktopRequestId?: string;
    expiresAt?: number;
    timezone?: string;
    hostLabel?: string;
    providerId?: string;
    accounts?: Array<Record<string, unknown>>;
    providers?: Record<string, unknown>;
    completedByDedupKey?: Record<string, Record<string, unknown>>;
  },
  deps?: RemoteCheckinDeps,
): Promise<FleetAccountCheckinEntry[]>;

export function withDesktopSetup<T>(home: string, requestId: string, run: () => Promise<T>): Promise<T>;
export function withCheckinLock<T>(home: string, run: () => Promise<T>): Promise<T>;
export function runRemoteCheckinOnHost(
  home: string,
  payload: Parameters<typeof runRemoteCheckin>[0],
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

type DesktopExec = (exe: string, args: string[], opts: {
  env?: NodeJS.ProcessEnv; windowsHide: boolean; timeout: number;
}) => Promise<{ stdout: string }>;

export const supportsMiniMaxStatusCheck: true;
export const supportsDesktopCheckinRecovery: true;
export const supportsDailyRewardCards: true;
export const supportsTraeColdStart: true;
export const supportsTraeDesktopSession: true;
export const supportsTraeDesktopWait: true;

export function installTraeDesktop(
  procEnv: NodeJS.ProcessEnv,
  activate?: boolean,
  run?: DesktopExec,
): Promise<{ ok: boolean; version?: string; message?: string }>;

export function prepareTraeProbe(
  config: Record<string, unknown>,
  phase: "start" | "wait" | "finish",
  procEnv?: NodeJS.ProcessEnv,
  run?: DesktopExec,
  startedAt?: number,
): Promise<{ waitingForTrae?: boolean; error?: string; loginGroup?: string }>;
