import { messages, type Translate } from "./messages";
import type { syncCodexSourceDependentsViaPaseoClient } from "./remote-host-adapter";

export function codexSyncFeedback(
  t: Translate,
  hosts: readonly { serverId: string; label: string }[],
  {
    refreshedHosts,
    failedHosts,
    pendingHosts = [],
  }: Awaited<ReturnType<typeof syncCodexSourceDependentsViaPaseoClient>>,
): { variant: "success" | "warning" | "error"; message: string } | null {
  const labels = new Map(hosts.map((host) => [host.serverId, host.label]));
  const names = (ids: string[]) => ids.map((id) => labels.get(id) || id).join(", ");
  const lines: string[] = [];
  if (failedHosts.length) lines.push(t("manager.codexSyncFailed", { hosts: names(failedHosts) }));
  if (pendingHosts.length)
    lines.push(t("manager.codexSyncPending", { hosts: names(pendingHosts) }));
  if (refreshedHosts.length)
    lines.push(t("manager.codexSyncReady", { hosts: names(refreshedHosts) }));
  if (!lines.length) return null;
  const message = lines.join("\n");
  if (failedHosts.length) return { variant: "error", message };
  if (pendingHosts.length) return { variant: "warning", message };
  return { variant: "success", message };
}

const sharedKeys = [
  "account.disabled",
  "account.ready",
  "editor.antigravityBuiltIn",
  "editor.enterAGeminiApiKey",
] as const;

type DiagnosticKey = `diagnostics.${keyof typeof messages.resources.en.diagnostics}`;
type MessageKey = DiagnosticKey | (typeof sharedKeys)[number];

const diagnosticKeys = Object.keys(messages.resources.en.diagnostics).map(
  (key) => `diagnostics.${key}` as DiagnosticKey,
);
const exact = new Map<string, MessageKey>();
const patterns: Array<{ key: MessageKey; names: string[]; pattern: RegExp; literalLength: number }> = [];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

for (const resource of [messages.resources.en, messages.resources["zh-CN"]] as const) {
  for (const key of [...diagnosticKeys, ...sharedKeys]) {
    const [section, name] = key.split(".") as [keyof typeof resource, string];
    const source = (resource[section] as Record<string, string>)[name];
    if (!source) continue;

    const parts = source.split(/{{(\w+)}}/g);
    if (parts.length === 1) {
      exact.set(source, key);
      continue;
    }
    const literals = parts.filter((_, index) => index % 2 === 0);
    const literalLength = literals.join("").length;
    if (literalLength === 0) continue;

    patterns.push({
      key,
      names: parts.filter((_, index) => index % 2 === 1),
      pattern: new RegExp(`^${literals.map(escapeRegex).join("([\\s\\S]*?)")}$`),
      literalLength,
    });
  }
}
patterns.sort((a, b) => b.literalLength - a.literalLength);

/** Localizes recognized plugin messages carried in existing RPC string fields. */
export function translateDiagnostic(t: Translate, text: string, identity?: string | null): string {
  // Remote account summaries may include a display identity ahead of the
  // diagnostic. Keep that value out of the translation and match only the suffix.
  const prefix = identity && `${identity} · `;
  if (prefix && text.startsWith(prefix)) {
    return prefix + translateDiagnostic(t, text.slice(prefix.length));
  }
  const key = exact.get(text);
  if (key) return t(key);

  for (const { key, names, pattern } of patterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const values = Object.fromEntries(
      names.map((name, index) => [name, match[index + 1]]),
    );
    return t(key, values);
  }

  return text;
}
