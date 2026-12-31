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
