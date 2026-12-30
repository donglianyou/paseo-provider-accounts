import vendorEndpoints from "../shared/vendor-endpoints.json";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { tryNormalizePlanExpiresAt } from "../shared/contracts";
import { getQuotaJson, type AccountQuotaRoute } from "./quota-http";

export interface CodexLiveSubscription {
  isActive: boolean;
  planType: string | null;
  planExpiresAt: string | null;
}

export interface CodexAuthTokensInfo {
  accessToken: string;
  accountId: string;
  accessTokenExpired: boolean;
}

export interface CodexSubscriptionFetchResult {
  subscription: CodexLiveSubscription | null;
  authExpired?: boolean;
}

const CODEX_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
const SUBSCRIPTIONS_URL = vendorEndpoints.openai.subscriptions;
const ACCOUNTS_CHECK_URL = vendorEndpoints.openai.accountCheck;

function asRow(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const parsed: unknown = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseIsoTimestamp(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    const iso = new Date(ms).toISOString();
    return tryNormalizePlanExpiresAt(iso);
  }
  if (typeof value === "string" && value.trim()) {
    const normalized = tryNormalizePlanExpiresAt(value);
    if (normalized) return normalized;
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) {
      return tryNormalizePlanExpiresAt(new Date(ms).toISOString());
    }
  }
  return null;
}

export function parseCodexSubscriptionPayload(body: unknown): CodexLiveSubscription | null {
  const root = asRow(body);
  if (!Object.keys(root).length) return null;
  const entitlement = asRow(root.entitlement);
  const hasIsActive = typeof root.is_active === "boolean";
  const hasEntitlementActive = typeof entitlement.has_active_subscription === "boolean";
  const planType =
    typeof root.plan_type === "string" && root.plan_type.trim() ? root.plan_type.trim() : null;
  const planExpiresAt =
    parseIsoTimestamp(root.active_until) ??
    parseIsoTimestamp(entitlement.renews_at) ??
    parseIsoTimestamp(entitlement.cancels_at) ??
    parseIsoTimestamp(entitlement.expires_at);
  if (!hasIsActive && !hasEntitlementActive && !planExpiresAt && !planType) {
    return null;
  }
  const isActive =
    root.is_active === true || entitlement.has_active_subscription === true;
  return { isActive, planType, planExpiresAt };
}

export function parseCodexAccountsCheckPayload(
  body: unknown,
  accountId?: string,
): CodexLiveSubscription | null {
  const root = asRow(body);
  const accounts = asRow(root.accounts);
  const entries = Object.entries(accounts);
  if (!entries.length) return null;
  const selected =
    (accountId && Object.hasOwn(accounts, accountId) ? asRow(accounts[accountId]) : null) ??
    (Object.hasOwn(accounts, "default") ? asRow(accounts.default) : null) ??
    asRow(entries[0]?.[1]);
  if (!Object.keys(selected).length) return null;
  const entitlement = asRow(selected.entitlement);
  const account = asRow(selected.account);
  const hasActive = typeof entitlement.has_active_subscription === "boolean";
  const planType =
    typeof account.plan_type === "string" && account.plan_type.trim()
      ? account.plan_type.trim()
      : null;
  const planExpiresAt =
    parseIsoTimestamp(entitlement.renews_at) ??
    parseIsoTimestamp(entitlement.cancels_at) ??
    parseIsoTimestamp(entitlement.expires_at);
  if (!hasActive && !planExpiresAt && !planType) return null;
  return {
    isActive: entitlement.has_active_subscription === true,
    planType,
    planExpiresAt,
  };
}

export async function readCodexAuthTokens(codexHome: string): Promise<CodexAuthTokensInfo | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(codexHome, "auth.json"), "utf8")) as {
      tokens?: { access_token?: unknown; id_token?: unknown; account_id?: unknown };
    };
    const accessToken =
      typeof raw.tokens?.access_token === "string" ? raw.tokens.access_token.trim() : "";
    if (!accessToken) return null;
    const accessPayload = decodeJwtPayload(accessToken);
    const idPayload =
      typeof raw.tokens?.id_token === "string" ? decodeJwtPayload(raw.tokens.id_token) : null;
    const accessAuth = asRow(accessPayload?.["https://api.openai.com/auth"]);
    const idAuth = asRow(idPayload?.["https://api.openai.com/auth"]);
    const accountId =
      (typeof raw.tokens?.account_id === "string" && raw.tokens.account_id.trim()) ||
      (typeof accessAuth.chatgpt_account_id === "string" && accessAuth.chatgpt_account_id.trim()) ||
      (typeof idAuth.chatgpt_account_id === "string" && idAuth.chatgpt_account_id.trim()) ||
      "";
    const expSec = typeof accessPayload?.exp === "number" ? accessPayload.exp : null;
    const accessTokenExpired =
      expSec !== null && Number.isFinite(expSec) && expSec * 1000 <= Date.now() + 30_000;
    return { accessToken, accountId, accessTokenExpired };
  } catch {
    return null;
  }
}

const inFlightSubscriptions = new Map<string, Promise<CodexSubscriptionFetchResult>>();

export async function fetchCodexLiveSubscription(
  codexHome: string,
  route: AccountQuotaRoute = {},
  options: { timeoutMs?: number } = {},
): Promise<CodexSubscriptionFetchResult> {
  const tokens = await readCodexAuthTokens(codexHome);
  if (!tokens) return { subscription: null };
  const timeoutMs = options.timeoutMs ?? 6000;
  const dedupKey = JSON.stringify([
    codexHome,
    tokens.accountId,
    route.proxyUrl ?? null,
    route.proxySource?.serverId ?? null,
    route.proxySource?.fixedProxyUrl ?? null,
  ]);
  const pending = inFlightSubscriptions.get(dedupKey);
  if (pending) return pending;

  const task = (async (): Promise<CodexSubscriptionFetchResult> => {
    const headers: Record<string, string> = {
      "User-Agent": CODEX_USER_AGENT,
      ...(tokens.accountId ? { "ChatGPT-Account-Id": tokens.accountId } : {}),
    };
    const subUrl = tokens.accountId
      ? `${SUBSCRIPTIONS_URL}?account_id=${encodeURIComponent(tokens.accountId)}`
      : SUBSCRIPTIONS_URL;

    let firstParsed: CodexLiveSubscription | null = null;
    try {
      const subRes = await getQuotaJson(
        subUrl,
        tokens.accessToken,
        route,
        headers,
        "GET",
        undefined,
        timeoutMs,
      );
      if (subRes.status === 401) {
        return { subscription: null, authExpired: true };
      }
      if (subRes.status >= 200 && subRes.status < 300) {
        firstParsed = parseCodexSubscriptionPayload(subRes.body);
        if (firstParsed && (firstParsed.planExpiresAt || !firstParsed.isActive)) {
          return { subscription: firstParsed };
        }
      }
    } catch {
      // Fall through to accounts/check fallback.
    }

    try {
      const checkRes = await getQuotaJson(
        ACCOUNTS_CHECK_URL,
        tokens.accessToken,
        route,
        headers,
        "GET",
        undefined,
        timeoutMs,
      );
      if (checkRes.status === 401) {
        return { subscription: firstParsed, authExpired: true };
      }
      if (checkRes.status >= 200 && checkRes.status < 300) {
        const checked = parseCodexAccountsCheckPayload(checkRes.body, tokens.accountId || undefined);
        if (checked) {
          return {
            subscription: firstParsed
              ? {
                  isActive: firstParsed.isActive || checked.isActive,
                  planType: checked.planType ?? firstParsed.planType,
                  planExpiresAt: firstParsed.planExpiresAt ?? checked.planExpiresAt,
                }
              : checked,
          };
        }
      }
    } catch {
      // Fall back to firstParsed if available.
    }

    return { subscription: firstParsed };
  })().finally(() => {
    inFlightSubscriptions.delete(dedupKey);
  });

  inFlightSubscriptions.set(dedupKey, task);
  return task;
}
