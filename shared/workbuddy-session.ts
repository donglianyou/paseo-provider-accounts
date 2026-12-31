import endpoints from "./vendor-endpoints.json";

const { codebuddy } = endpoints;

export const workBuddyRejected =
  "WorkBuddy rejected this login. Sign in to the same account with CodeBuddy CLI on the source host, then resend it.";

export const workBuddyExpired =
  "WorkBuddy login expired. Sign in again on the source host and resend the account, or enter a new API key.";

function timestamp(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return;
  return n < 1e11 ? n * 1000 : n;
}

// Only reject sessions known to be unusable. The CLI may still refresh an
// expired access token. Missing expiry metadata is common on older clients.
export function workBuddyDeadline(raw: string | undefined): number | undefined {
  if (!raw) return;
  try {
    const login = JSON.parse(raw);
    const auth = login?.session?.auth ?? login?.auth;
    if (typeof auth?.accessToken !== "string" || !auth.accessToken.trim()) return;
    const access = timestamp(auth.expiresAt);
    if (!access) return;
    if (!auth.refreshToken) return access;
    const refresh = timestamp(auth.refreshExpiresAt);
    return refresh ? Math.max(access, refresh) : undefined;
  } catch {
    return;
  }
}

type PersonalLogin = {
  uid: string;
  domain: string;
  token: string;
  refreshedAt?: number;
  expiresAt?: number;
};

// Only compare explicit personal CN sessions. A matching display name or the
// default CLI profile on its own is never evidence of the selected account.
export function workBuddyPersonalLogin(raw: string | undefined): PersonalLogin | undefined {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.provider !== undefined && parsed.provider !== "workbuddy") return;
    const { account, auth } = parsed?.session ?? parsed;
    if (
      account?.type !== "personal" ||
      (account.accountType && account.accountType !== "personal") ||
      account.enterpriseId || account.enterprise_id || account.isCurrentOneIdEnterprise ||
      typeof account.uid !== "string" || !account.uid.trim() ||
      typeof auth?.domain !== "string" ||
      typeof auth.accessToken !== "string" || !auth.accessToken.trim() ||
      /[\r\n\0]/.test(auth.accessToken)
    ) return;
    const domain = auth.domain.trim().replace(/^https:\/\//, "").replace(/\/$/, "");
    if (![codebuddy.origin, codebuddy.workbuddy].includes("https://" + domain)) return;
    return {
      uid: account.uid,
      domain,
      token: auth.accessToken,
      refreshedAt: timestamp(auth.lastRefreshTime),
      expiresAt: timestamp(auth.expiresAt),
    };
  } catch {
    return;
  }
}

export function renewedWorkBuddyLogin(saved: string, sessionJson: string): string | undefined {
  const current = workBuddyPersonalLogin(saved);
  const next = workBuddyPersonalLogin(sessionJson);
  if (
    !current || !next || current.uid !== next.uid || current.domain !== next.domain ||
    current.token === next.token || !next.expiresAt || next.expiresAt <= Date.now() ||
    !next.refreshedAt || !current.refreshedAt || next.refreshedAt <= current.refreshedAt
  ) return;
  const login = JSON.parse(saved);
  const { account, auth, accounts } = JSON.parse(sessionJson);
  if (login.provider !== "workbuddy" || login.version !== 1 || !login.session || !account || !auth)
    return;
  const session = { account, auth, ...(Array.isArray(accounts) ? { accounts: [account] } : {}) };
  return JSON.stringify({ ...login, session });
}
