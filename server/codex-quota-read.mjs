import endpoints from "./runtime-config.generated.mjs";

const unknown = { status: "unknown", remainingPct: null, resetsAt: null };
const unavailable = { ...unknown, status: "unavailable" };

function known(result) {
  return result?.status === "available" || result?.status === "exhausted";
}

async function within(task, ms) {
  let timer;
  try {
    return await Promise.race([
      task,
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function usageWindow(window) {
  const raw = window?.used_percent;
  const used = typeof raw === "string" && raw.trim() ? Number(raw) : raw;
  if (!Number.isFinite(used) || used < 0 || used > 100) return null;
  const secs = window.limit_window_seconds;
  return {
    usedPercent: used,
    resetsAt: Number.isFinite(window.reset_at) ? Math.trunc(window.reset_at) : null,
    windowDurationMins: Number.isFinite(secs) && secs > 0 ? Math.round(secs / 60) : null,
  };
}

function summarizeUsage(body, summarize) {
  const limits = body.rate_limit;
  return summarize({
    rateLimits: {
      limitId: "codex",
      primary: usageWindow(limits?.primary_window),
      secondary: usageWindow(limits?.secondary_window),
      credits: {
        hasCredits: body.credits?.has_credits === true,
        unlimited: body.credits?.unlimited === true,
      },
    },
  });
}

async function readUsage({ readTokens, getJson, summarize }, accountId, signal) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 350));
    if (signal.aborted) break;
    // The CLI may have rotated the token since the first read.
    const tokens = await readTokens();
    if (!tokens || signal.aborted || (accountId && tokens.accountId !== accountId)) break;
    const headers = {
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      ...(tokens.accountId ? { "ChatGPT-Account-Id": tokens.accountId } : {}),
    };
    try {
      const { status, body } = await getJson(
        endpoints.openai.wham + "usage",
        tokens.accessToken,
        headers,
      );
      if (status === 401) return { ...unavailable, authExpired: true };
      if (status === 403) return unavailable;
      if (status === 429) return { ...unknown, failure: "rateLimited" };
      if (status >= 400 && status < 500 && status !== 408) break;
      if (status < 200 || status >= 300 || !body) continue;
      const result = summarizeUsage(body, summarize);
      if (known(result)) return result;
    } catch {
      // Retry a transient transport or response failure once.
    }
  }
  return unknown;
}

// Shared by the plugin and the standalone runtime on the selected host.
export async function readCodexLoginQuota(options) {
  const tokens = await options.readTokens();
  const controller = new AbortController();
  const cli = (refresh) => options.queryCli(refresh, controller.signal).catch(() => unknown);
  if (!tokens) return cli(false);

  const plan = () => options.readPlanExpiry().catch(() => undefined);
  let expiry;
  async function query(refresh) {
    // Refreshes must finish writing auth.json before any HTTP request uses it.
    const app = cli(refresh);
    if (refresh) await app;
    if (controller.signal.aborted) return unknown;
    expiry = plan();
    const first = await within(app, 1500);
    if (known(first)) return first;

    // A stalled CLI must leave time for the HTTP path inside the remote probe deadline.
    const http = readUsage(options, tokens.accountId, controller.signal);
    const early = await Promise.race([app, http]);
    if (known(early)) return early;
    const [appResult, usage] = await Promise.all([app, http]);
    if (known(appResult)) return appResult;
    if (usage.authExpired && !refresh && !controller.signal.aborted) return query(true);
    if (usage.status === "unavailable") return unavailable;
    return known(usage) || usage.failure ? usage : appResult;
  }

  let quota;
  try {
    // A workspace-less host runs this inside a 20s ACP diagnostic.
    quota = await within(query(tokens.accessTokenExpired), 17_000);
  } finally {
    controller.abort();
  }
  if (!quota) return unknown;
  const planExpiresAt = await within(expiry, 750);
  return planExpiresAt ? { ...quota, planExpiresAt } : quota;
}
