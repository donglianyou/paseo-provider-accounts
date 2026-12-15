import {
  PROVIDER_ID_REGEX,
  isManagedBuiltinId,
  type DiscoverModelsInput,
  type ModelEntry,
  type ModelThinkingOption,
} from "./contracts";

interface Provider {
  label?: string;
  command?: readonly string[];
  extends?: string;
  enabled?: boolean;
  models?: ModelEntry[];
  additionalModels?: ModelEntry[];
}
interface Snapshot {
  label?: string;
  provider: string;
  enabled?: boolean;
  models?: readonly unknown[];
}

// One-shot sync providers can appear in a snapshot until the next daemon refresh.
function isSyncHelper(id: string, cfg?: Provider, snapshotLabel?: string) {
  const label = cfg?.label ?? snapshotLabel;
  if (label === "Qoder Auth Sync") return id.startsWith("qoder-auth-sync-");
  if (label === "WorkBuddy Auth Sync") return id.startsWith("workbuddy-auth-sync-");
  if (label !== "Temporary Provider Accounts sync") return false;
  return (
    !cfg ||
    (cfg.extends === "acp" && cfg.command?.[1] === "--input-type=module" && cfg.command[2] === "-e")
  );
}

export function modelProviderIds(providers: Record<string, Provider>, entries: Snapshot[]) {
  const ids = new Set(
    Object.keys(providers).filter((id) => {
      const cfg = providers[id];
      if (isSyncHelper(id, cfg)) return false;
      return (
        isManagedBuiltinId(id) || cfg.extends || cfg.models?.length || cfg.additionalModels?.length
      );
    }),
  );
  for (const entry of entries) {
    if (isSyncHelper(entry.provider, providers[entry.provider], entry.label)) continue;
    if (isManagedBuiltinId(entry.provider) || entry.models?.length || entry.enabled !== false) {
      ids.add(entry.provider);
    }
  }
  return [...ids].filter((id) => PROVIDER_ID_REGEX.test(id));
}

export function mergeCatalog(base: ModelEntry[], additions: ModelEntry[]): ModelEntry[] {
  const models = new Map(base.map((model) => [model.id, model]));
  for (const model of additions) {
    models.set(model.id, { ...models.get(model.id), ...model });
  }
  return [...models.values()];
}

export function modelEndpoint(env: Record<string, string>) {
  const endpoints = [
    ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"],
    ["OPENAI_BASE_URL", "OPENAI_API_KEY"],
    ["GEMINI_BASE_URL", "GEMINI_API_KEY", "GOOGLE_API_KEY"],
    ["DEEPSEEK_BASE_URL", "DEEPSEEK_API_KEY"],
    ["KIMI_BASE_URL", "KIMI_API_KEY"],
    ["CODEBUDDY_BASE_URL", "CODEBUDDY_API_KEY"],
    ["BASE_URL", "API_KEY"],
  ];
  for (const [urlKey, ...keys] of endpoints) {
    const baseUrl = env[urlKey]?.trim();
    if (baseUrl) return { baseUrl, urlKey, keys };
  }
  return null;
}

export function modelUrls(baseUrl: string): string[] {
  const base = new URL(baseUrl);
  if (
    !/^https?:$/.test(base.protocol) ||
    base.username ||
    base.password ||
    base.hash ||
    base.search
  ) {
    throw new Error("Invalid model API Base URL.");
  }
  const clean = base.origin + base.pathname.replace(/\/+$/, "");
  return /\/v\d+(?:beta\d*)?$/i.test(clean)
    ? [clean + "/models"]
    : [clean + "/v1/models", clean + "/models"];
}

export function matchModelEndpoint(env: Record<string, string>, input: DiscoverModelsInput) {
  const endpoint = modelEndpoint(env);
  if (!endpoint || modelUrls(endpoint.baseUrl).join() !== modelUrls(input.baseUrl).join()) {
    throw new Error("Enter the API key for the new Base URL.");
  }
  return endpoint;
}

function asThinkingOptions(value: unknown): ModelThinkingOption[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: ModelThinkingOption[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim()) continue;
    const id = rec.id.trim();
    out.push({
      id,
      label: typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : id,
      ...(typeof rec.description === "string" && rec.description.trim()
        ? { description: rec.description.trim() }
        : {}),
      ...(rec.isDefault === true ? { isDefault: true } : {}),
    });
  }
  return out;
}

export function asModels(value: unknown): ModelEntry[] {
  if (!Array.isArray(value)) return [];
  const models: ModelEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim()) continue;
    if (rec.isSelectable === false) continue;
    const thinkingOptions = asThinkingOptions(rec.thinkingOptions);
    models.push({
      id: rec.id.trim(),
      label: typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : rec.id.trim(),
      ...(typeof rec.description === "string" && rec.description.trim()
        ? { description: rec.description.trim() }
        : {}),
      ...(rec.isDefault === true ? { isDefault: true } : {}),
      ...(thinkingOptions !== undefined ? { thinkingOptions } : {}),
    });
  }
  return models;
}
