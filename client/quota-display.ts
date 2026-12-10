import { formatPlanExpiresAt, type AccountQuotaResult } from "../shared/contracts";
import type { Translate } from "./messages";

export function quotaLines(quota: AccountQuotaResult, locale: string, t: Translate): string[] {
  const number = new Intl.NumberFormat(locale, { maximumSignificantDigits: 21 });
  const percent = new Intl.NumberFormat(locale, { maximumSignificantDigits: 4 });
  const formatReset = (date: string) =>
    t("account.quotaResets", { time: new Date(date).toLocaleString(locale) });
  const lines = (quota.balances ?? []).map(({ currency, amount }) =>
    t("account.quotaBalance", { amount: number.format(amount), currency }),
  );
  if (quota.status === "available" && quota.remainingPct !== null) {
    lines.push(t("account.quotaRemaining", { percent: percent.format(quota.remainingPct) }));
  } else if (quota.status === "exhausted") {
    lines.push(t("account.quotaExhausted"));
  } else if (quota.status === "unsupported") {
    lines.push(t("account.quotaUnsupported"));
  } else if (quota.status === "unknown") {
    lines.push(t("account.quotaUnknown"));
  } else if (quota.status === "unavailable") {
    lines.push(t("account.quotaUnavailable"));
  } else if (!lines.length && !quota.windows?.length) {
    lines.push(t("account.quotaAvailable"));
  }
  const formattedPlanExpiry = formatPlanExpiresAt(quota.planExpiresAt);
  if (formattedPlanExpiry) {
    lines.push(t("account.quotaPlanExpires", { time: formattedPlanExpiry }));
  }
  if (quota.resetsAt && quota.resetsAt !== quota.planExpiresAt) {
    lines.push(formatReset(quota.resetsAt));
  }
  for (const window of quota.windows ?? []) {
    const values: string[] = [];
    if (window.remaining !== undefined) {
      const count = window.limit === undefined
        ? number.format(window.remaining)
        : `${number.format(window.remaining)} / ${number.format(window.limit)}`;
      values.push(t("account.quotaWindowRemaining", { value: [count, window.unit].filter(Boolean).join(" ") }));
    }
    if (window.remainingPct !== undefined) {
      values.push(t("account.quotaRemaining", { percent: percent.format(window.remainingPct) }));
    }
    if (window.resetsAt) values.push(formatReset(window.resetsAt));
    if (values.length) lines.push([window.label, ...values].join(" · "));
  }
  return lines;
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
