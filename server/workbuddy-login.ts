import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import endpoints from "../shared/vendor-endpoints.json";
import { workBuddyDeadline, workBuddyPersonalLogin } from "../shared/workbuddy-session";
import { getQuotaJson, type AccountQuotaRoute } from "./quota-http";

// A copied launcher normally has an inline login. Some hosts instead expose
// its isolated directory. Never consult ~/.workbuddy or a sibling account.
export async function copiedWorkBuddyLogin(env: Record<string, string>) {
  if (Object.hasOwn(env, "PASEO_ACCOUNT_LOGIN")) return env.PASEO_ACCOUNT_LOGIN;
  const dir = env.CODEBUDDY_CONFIG_DIR;
  if (
    !dir || !path.isAbsolute(dir) ||
    path.dirname(path.resolve(dir)) !== path.join(homedir(), ".paseo-provider-accounts", "workbuddy") ||
    !/^account-[\w-]{24}$/.test(path.basename(dir))
  ) return;
  return readFile(path.join(dir, "snapshot.json"), "utf8").catch(() => undefined);
}

// The CLI can list models after the vendor has invalidated a session. Keep
// only a short-lived fingerprint, scoped to this provider and login, in memory.
const rejectedUntil = new Map<string, number>();
const pending = new Map<string, Promise<boolean>>();
const retryAfterMs = 2 * 60_000;

export function inspectWorkBuddyLogin(
  id: string,
  raw: string | undefined,
  env: Record<string, string>,
) {
  const deadline = workBuddyDeadline(raw);
  const login = workBuddyPersonalLogin(raw);
  const region = env.CODEBUDDY_INTERNET_ENVIRONMENT?.trim().toLowerCase();
  const expiresAt = login?.expiresAt;
  if (
    !raw || !login || !expiresAt ||
    env.CODEBUDDY_BASE_URL || env.CODEBUDDY_API_KEY || env.CODEBUDDY_AUTH_TOKEN ||
    (region && region !== "internal")
  ) return { deadline };
  const key = createHash("sha256").update(id).update("\0").update(raw).digest("hex");
  const rejected = () => (rejectedUntil.get(key) ?? 0) > Date.now();
  const checkFailure = async (route: AccountQuotaRoute) => {
    if (rejected()) return true;
    // An expired access token alone says nothing about refresh eligibility.
    if (expiresAt <= Date.now()) return false;
    const existing = pending.get(key);
    if (existing) return existing;
    const check = getQuotaJson(
      endpoints.codebuddy.personal, login.token, route, {}, "POST", undefined, 4000,
    ).then(({ status }) => {
      if (status !== 401) return false;
      const now = Date.now();
      for (const [k, until] of rejectedUntil) if (until <= now) rejectedUntil.delete(k);
      rejectedUntil.set(key, now + retryAfterMs);
      return true;
    }).catch(() => false).finally(() => pending.delete(key));
    pending.set(key, check);
    return check;
  };
  return { deadline, rejected, checkFailure };
}

export type WorkBuddyLogin = ReturnType<typeof inspectWorkBuddyLogin>;
