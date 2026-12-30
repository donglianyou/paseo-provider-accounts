import vendorEndpoints from "./runtime-config.generated.mjs";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  expandHome,
  getQuotaJson,
  readClaudeOAuthToken,
  readJsonSafe,
} from "./remote-quota-probe.mjs";

function fingerprint(...values) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function timestamp(value) {
  if (value == null) return Infinity;
  return typeof value === "number" ? value * 1000 : Date.parse(value);
}

async function request(url, token, route, headers, body) {
  const result = await getQuotaJson(url, token, route, headers, body ? "POST" : "GET", body);
  if (result.status !== 200 || !result.body) throw new Error("Reset service unavailable");
  return result.body;
}

function codexIdentity(accountId, token) {
  // Team members can share an account ID but have separate usage windows.
  let subject;
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    subject = claims.sub;
  } catch {
    // With opaque tokens, require fresh consent after token rotation.
  }
  return fingerprint("codex", accountId, subject || token);
}

async function codexCredentials(env) {
  const home = expandHome(
    env.CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  );
  const auth = await readJsonSafe(path.join(home, "auth.json"));
  const token = auth?.tokens?.access_token;
  const id = auth?.tokens?.account_id;
  if (
    !token ||
    !id ||
    auth.auth_mode === "apikey" ||
    env.OPENAI_BASE_URL ||
    env.OPENAI_API_KEY ||
    env.CODEX_API_KEY ||
    env.CODEX_ACCESS_TOKEN ||
    env.PASEO_CODEX_SOURCE_SERVER
  ) {
    throw new Error("Requires a local Codex subscription");
  }
  const toml = await readFile(path.join(home, "config.toml"), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  if (/^\s*(?:openai_base_url\s*=|model_provider\s*=\s*["'](?!openai["']))/m.test(toml)) {
    throw new Error("Requires official Codex");
  }
  return { id, token };
}

async function codexCards(env, route, auto) {
  const { id, token } = await codexCredentials(env);
  const headers = { "ChatGPT-Account-Id": id };
  const base = vendorEndpoints.openai.wham;
  const url = base + "rate-limit-reset-credits";
  let exhausted = false;
  if (auto) {
    const { rate_limit: limits } = await request(base + "usage", token, route, headers);
    if (typeof limits?.allowed !== "boolean") throw new Error("Unknown limit status");
    if (!limits.allowed && limits.limit_reached !== true) throw new Error("Unknown limit status");
    exhausted = !limits.allowed;
  }
  const data = await request(url, token, route, headers);
  if (!Array.isArray(data.credits) && !Number.isSafeInteger(data.available_count))
    throw new Error("Unknown reset inventory");
  const credits = (Array.isArray(data.credits) ? data.credits : [])
    .filter(
      (c) =>
        c?.id &&
        c.status === "available" &&
        c.reset_type === "codex_rate_limits" &&
        timestamp(c.expires_at) > Date.now(),
    )
    .sort((a, b) => timestamp(a.expires_at) - timestamp(b.expires_at));
  const next = credits[0];
  const count =
    Number.isSafeInteger(data.available_count) && data.available_count >= 0
      ? data.available_count
      : credits.length;
  return {
    identity: codexIdentity(id, token),
    count,
    exhausted,
    expiry: timestamp(next?.expires_at),
    card: count && next ? fingerprint(next.id) : null,
    async consume() {
      const res = await request(url + "/consume", token, route, headers, {
        credit_id: next.id,
        redeem_request_id: randomUUID(),
      });
      return res.code === "reset";
    },
  };
}

async function claudeToken(env) {
  const dir = expandHome(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
  const settings = (await readJsonSafe(path.join(dir, "settings.json")))?.env || {};
  if (
    [env, settings].some(
      (e) => e.ANTHROPIC_BASE_URL || e.ANTHROPIC_API_KEY || e.ANTHROPIC_AUTH_TOKEN,
    )
  ) {
    throw new Error("Requires a Claude subscription");
  }
  const explicit = env.CLAUDE_CODE_OAUTH_TOKEN || settings.CLAUDE_CODE_OAUTH_TOKEN;
  const oauth = explicit
    ? { token: explicit }
    : await readClaudeOAuthToken(
        dir,
        Boolean(env.CLAUDE_CONFIG_DIR),
        env.CLAUDE_SECURESTORAGE_CONFIG_DIR,
      );
  if (!oauth?.token || oauth.expired) throw new Error("Sign in to Claude");
  return oauth.token;
}

async function claudeCards(env, route) {
  const token = await claudeToken(env);
  const headers = {
    "anthropic-beta": "oauth-2025-04-20",
    "User-Agent": "claude-cli/2.1.332 (external, cli)",
  };
  const base = vendorEndpoints.anthropic.api + "/api/";
  const usage = await request(
    base + "oauth/usage?cedar_ember=1&skip_spend=1",
    token,
    route,
    headers,
  );
  const program = usage.cedar_ember;
  if (program?.eligible !== true) return null;
  const profile = await request(base + "oauth/profile", token, route, headers);
  const org = profile.organization?.uuid;
  if (!org || !/^[a-zA-Z0-9-]+$/.test(org) || !profile.account?.uuid)
    throw new Error("Missing Claude identity");
  const grants = (Array.isArray(program.grants) ? program.grants : []).filter(
    (g) =>
      g?.id &&
      Number.isSafeInteger(g.resets_left) &&
      g.resets_left > 0 &&
      !g.paused &&
      (g.starts_at == null || timestamp(g.starts_at) <= Date.now()) &&
      timestamp(g.ends_at) > Date.now(),
  );
  const next = grants.find((g) => g.id === program.next_grant_id);
  const ready =
    next?.usable_now === true &&
    (!next.use_requires_limit || program.at_limit === true) &&
    (program.cooldown_until == null || timestamp(program.cooldown_until) <= Date.now());
  return {
    identity: fingerprint("claude", org, profile.account.uuid),
    count: grants.reduce((sum, g) => sum + g.resets_left, 0),
    expiry: timestamp(next?.ends_at ?? grants[0]?.ends_at),
    card: ready ? fingerprint(next.id, next.resets_left) : null,
    exhausted: program.at_limit,
    async consume() {
      const res = await request(
        base + "organizations/" + org + "/reset_rate_limits",
        token,
        route,
        headers,
        { program: "cedar_ember", grant_id: next.id, request_id: randomUUID() },
      );
      return res.result === "reset";
    },
  };
}

async function resolveAccount(provider, action) {
  const home = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
  const cfg = JSON.parse(await readFile(path.join(home, "config.json"), "utf8"));
  const entry = (cfg.agents?.providers ?? cfg.providers ?? {})[provider];
  const kind = provider === "codex" || provider === "claude" ? provider : entry?.extends;
  const env = entry?.env ?? {};
  if (
    !["claude", "codex"].includes(kind) ||
    (action === "auto" && entry?.enabled === false) ||
    (provider !== kind &&
      !(kind === "codex" ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR || env.CLAUDE_CODE_OAUTH_TOKEN))
  ) {
    throw new Error("Unsupported reset account");
  }
  const route = {
    proxyUrl: env.HTTPS_PROXY || env.HTTP_PROXY || env.ALL_PROXY,
    proxySource: env.PASEO_PROXY_SOURCE_SERVER
      ? { serverId: env.PASEO_PROXY_SOURCE_SERVER, fixedProxyUrl: env.PASEO_PROXY_SOURCE_FIXED_URL }
      : null,
  };
  return { kind, env, route, home };
}

// Runs on the account host. Only opaque fingerprints and display data leave it.
export async function runReset({ provider, action, identity, card }) {
  const { kind, env, route, home } = await resolveAccount(provider, action);
  const state =
    kind === "codex"
      ? await codexCards(env, route, action === "auto")
      : await claudeCards(env, route);
  if (!state) {
    if (action === "read") return null;
    throw new Error("No reset program");
  }
  const view = {
    identity: state.identity,
    count: state.count,
    card: state.card,
    expiresAt: Number.isFinite(state.expiry) ? new Date(state.expiry).toISOString() : null,
    used: false,
  };
  if (action === "read") return view;
  if (!["use", "auto"].includes(action) || identity !== state.identity)
    throw new Error("Account changed");
  const root = path.join(home, "plugin-data", "provider-accounts", "resets");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const guard = path.join(root, identity + ".json");
  const lock = guard + ".lock";
  // A terminated remote terminal may have left its lock behind. Requests time out within 11s.
  const stale = await stat(lock).catch(() => null);
  if (stale && Date.now() - stale.mtimeMs > 120000)
    await rm(lock, { recursive: true, force: true });
  await mkdir(lock, { mode: 0o700 });
  try {
    return await redeem(state, view, action, card, guard);
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

async function redeem(state, view, action, card, guard) {
  const previous = await readFile(guard, "utf8")
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  if (action === "auto") {
    if (state.exhausted === false) {
      await rm(guard, { force: true });
      return view;
    }
    if (state.exhausted !== true) throw new Error("Unknown limit status");
    if (!state.card || previous?.confirmed) return view;
    if (previous) throw new Error("Previous reset unconfirmed");
  }
  if (!state.card || (action === "use" && card !== state.card))
    throw new Error("Reset card changed");
  if (previous && Date.now() - previous.time < 60000) throw new Error("Reset pending");

  // A timeout can happen after the provider debits a card. Do not automatically
  // issue another POST until the provider reports that the limit has cleared.
  const attempt = { card: state.card, time: Date.now() };
  await writeFile(guard, JSON.stringify(attempt), { mode: 0o600 });
  if (!(await state.consume())) throw new Error("Reset not confirmed");
  await writeFile(guard, JSON.stringify({ ...attempt, confirmed: true }), { mode: 0o600 });
  return { ...view, used: true, card: null, count: Math.max(0, state.count - 1), expiresAt: null };
}
