import {
  formatPlanExpiresAt,
  isQoderPreset,
  type AccountQuotaResult,
  type ManagedAccount,
} from "../shared/contracts";
import type { Translate } from "./messages";
import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";

export function isEmptyQoderCatalog(
  account: Pick<
    ManagedAccount,
    "kind" | "domesticPreset" | "models" | "hasConfiguredModels" | "providerError"
  >,
): boolean {
  if (
    account.kind !== "domestic-acp" ||
    !isQoderPreset(account.domesticPreset) ||
    account.models.length ||
    account.hasConfiguredModels
  )
    return false;
  const error = account.providerError ?? "";
  return (
    /model_catalog_unavailable|no models available for this ACP session/i.test(error) ||
    [en, zhCN].some((resource) => error.includes(resource.account.zeroModelsDiagnostic))
  );
}

interface QuotaRow {
  text: string;
  percent?: number;
  reset?: string;
  danger?: boolean;
}

export function quotaRows(
  quota: AccountQuotaResult,
  locale: string,
  t: Translate,
  exhaustedInHeader = false,
): QuotaRow[] {
  const number = new Intl.NumberFormat(locale, { maximumSignificantDigits: 21 });
  const percent = new Intl.NumberFormat(locale, { maximumSignificantDigits: 4 });
  const remaining = (value: number) =>
    t("account.quotaRemaining", { percent: percent.format(value) });
  const expiry = formatPlanExpiresAt(quota.planExpiresAt);
  const formatReset = (date?: string | null) => {
    const time = formatPlanExpiresAt(date);
    return time && time !== expiry ? t("account.quotaResets", { time }) : undefined;
  };
  const rows: QuotaRow[] = (quota.balances ?? []).map(({ currency, amount }) => ({
    text: t("account.quotaBalance", { amount: number.format(amount), currency }),
  }));
  if (quota.creditBalance !== undefined) {
    rows.push({
      text: t("account.quotaCreditBalance", { amount: number.format(quota.creditBalance) }),
    });
  }
  const windows = quota.windows ?? [];
  const summary = quota.remainingPct;
  const reset = formatReset(quota.resetsAt);
  // Providers can round the period value but compute the summary as 100 - used.
  const matching = windows.some(
    (w) =>
      w.remainingPct !== undefined &&
      summary !== null &&
      percent.format(w.remainingPct) === percent.format(summary),
  );
  const summaryReset = windows.some((w) => formatReset(w.resetsAt) === reset) ? undefined : reset;
  if (quota.status === "available") {
    if (summary !== null && !matching)
      rows.push({ text: remaining(summary), percent: summary, reset: summaryReset });
  } else if (!exhaustedInHeader || quota.status !== "exhausted") {
    const failures = {
      connection: "account.quotaConnection",
      config: "account.quotaConfig",
      runtime: "account.quotaRuntime",
      execution: "account.quotaExecution",
      response: "account.quotaResponse",
      codexMissing: "account.quotaCodexMissing",
      rateLimited: "account.quotaRateLimited",
    } as const;
    const keys = {
      exhausted: "account.quotaExhausted",
      unsupported: "account.quotaUnsupported",
      unknown: quota.failure ? failures[quota.failure] : "account.quotaUnknown",
      unavailable: "account.quotaUnavailable",
    } as const;
    rows.push({ text: t(keys[quota.status]), danger: quota.status === "exhausted" });
  }
  for (const window of windows) {
    const values: string[] = [];
    if (window.remaining !== undefined) {
      const count =
        window.limit === undefined
          ? number.format(window.remaining)
          : `${number.format(window.remaining)} / ${number.format(window.limit)}`;
      values.push(
        t("account.quotaWindowRemaining", {
          value: [count, window.unit].filter(Boolean).join(" "),
        }),
      );
    }
    if (window.remainingPct !== undefined) values.push(remaining(window.remainingPct));
    const windowReset = formatReset(window.resetsAt);
    if (values.length || windowReset) {
      rows.push({
        text: [window.label, ...values].filter(Boolean).join(" · "),
        percent: window.remainingPct,
        reset: windowReset,
      });
    }
  }
  if (!rows.length && quota.status === "available")
    rows.push({ text: t("account.quotaAvailable") });
  return uniqueRows(rows, summaryReset);
}

function uniqueRows(rows: QuotaRow[], reset?: string): QuotaRow[] {
  const seen = new Set<string>();
  const unique = rows.filter((row) => {
    const key = JSON.stringify([row.text, row.reset]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (reset && !unique.some((row) => row.reset === reset)) {
    if (unique.length === 1 && !unique[0].reset) unique[0].reset = reset;
    else unique.push({ text: reset });
  }
  return unique;
}

export function safeUsageUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}
