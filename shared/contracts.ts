import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { domesticBootstrap, packageSpec } from "./launcher-bootstrap";
import launcher from "./launcher-config.json";
import presets from "./provider-presets.json";
import operations from "./operations.json";
import modelProfiles from "./model-profiles.json";

export const PROVIDER_ID_REGEX = /^[a-z][a-z0-9-]*$/;

export const CODEX_MODEL_CHECK_INTERVAL_MS = operations.timers.modelMinutes.initial * 60_000;

export function enabledCodexProviders(
  configured: Record<string, { extends?: string; enabled?: boolean }>,
): string[] {
  const providers: typeof configured = { codex: {}, ...configured };
  return Object.entries(providers)
    .filter(([id, cfg]) => (id === "codex" || cfg.extends === "codex") && cfg.enabled !== false)
    .map(([id]) => id);
}

export function isCodexModelId(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower.includes("codex") || lower.startsWith("gpt-") || /^o[1-9]/.test(lower);
}

export const MANAGED_BUILTIN_IDS = ["codex", "claude", "antigravity"] as const;
export type ManagedBuiltinId = (typeof MANAGED_BUILTIN_IDS)[number];

export function isManagedBuiltinId(id: string): id is ManagedBuiltinId {
  return (MANAGED_BUILTIN_IDS as readonly string[]).includes(id);
}

export const DEFAULT_LAN_NO_PROXY =
  "localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12";

export const PROXY_SCHEME_REGEX = /^(?:https?|socks(?:4a?|5h?)):\/\//i;

export const ISOLATED_DIR_ENV_KEYS = [
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "ANTIGRAVITY_HOME",
  "TRAE_HOME",
  "QODER_CONFIG_DIR",
  "QODERCN_CONFIG_DIR",
  "CODEBUDDY_CONFIG_DIR",
  "ZCODE_HOME",
  "MINIMAX_DATA_DIR",
  "KIMI_SHARE_DIR",
  "QWEN_DIR",
] as const;
export type IsolatedDirEnvKey = (typeof ISOLATED_DIR_ENV_KEYS)[number];

export const LanProxyProfileSchema = z.object({
  primaryProxy: z.string().default(""),
  primaryHostId: z.string().default(""),
  backupProxy: z.string().default(""),
  backupHostId: z.string().default(""),
  activeSlot: z.enum(["primary", "backup", "direct"]).default("primary"),
  noProxy: z.string().default(DEFAULT_LAN_NO_PROXY),
  includeAntigravity: z.boolean().default(true),
  includeOfficialCustom: z.boolean().default(true),
  includeBuiltinCli: z.boolean().default(true),
});
export type LanProxyProfile = z.infer<typeof LanProxyProfileSchema>;

export const lanProxySettings = defineSettings({
  id: "lan-proxy",
  scope: "device",
  version: 1,
  schema: LanProxyProfileSchema,
});

export const AccountKindSchema = z.enum([
  "codex-official",
  "claude-official",
  "claude-relay",
  "codex-relay",
  "antigravity",
  "domestic-acp",
  "other-custom",
]);
export type AccountKind = z.infer<typeof AccountKindSchema>;

export const EditableAccountKindSchema = z.enum([
  "codex-official",
  "claude-official",
  "claude-relay",
  "codex-relay",
  "antigravity",
  "domestic-acp",
]);
export type EditableAccountKind = z.infer<typeof EditableAccountKindSchema>;

export const AntigravitySubmodeSchema = z.enum(["google-oauth", "api-key", "relay"]);
export type AntigravitySubmode = z.infer<typeof AntigravitySubmodeSchema>;

export const DomesticAcpPresetSchema = z.enum(Object.keys(presets) as (keyof typeof presets)[]);
export type DomesticAcpPreset = z.infer<typeof DomesticAcpPresetSchema>;

export const CodeBuddyRegionSchema = z.enum(["internal", "ioa", "overseas", "self_hosted"]);
export type CodeBuddyRegion = z.infer<typeof CodeBuddyRegionSchema>;

export interface DomesticAcpPresetMeta {
  readonly preset: DomesticAcpPreset;
  readonly title: string;
  readonly badge: string;
  readonly defaultLabel: string;
  readonly idPrefix: string;
  readonly defaultCommand: readonly [string, ...string[]];
  readonly isolatedDirEnv: IsolatedDirEnvKey | null;
  readonly defaultDirPrefix: string;
  readonly defaultDesktopDir: string;
  readonly supportsReuseDesktopDir: boolean;
  readonly supportsCliLogin: boolean;
  readonly supportsLogout: boolean;
  readonly supportsRegionSelect: boolean;
  readonly tokenEnv: string | null;
  readonly tokenLabel: string;
  readonly tokenPlaceholder: string;
  readonly hostEnv: string | null;
  readonly hostLabel: string;
  readonly hostPlaceholder: string;
  readonly installUrl: string;
  readonly guide: string;
}

const presetCommand = z.tuple([z.string().min(1)]).rest(z.string());
const presetDir = z.enum(ISOLATED_DIR_ENV_KEYS).nullable();
function presetMeta(preset: DomesticAcpPreset): DomesticAcpPresetMeta {
  const meta = presets[preset];
  return {
    ...meta,
    preset,
    isolatedDirEnv: presetDir.parse(meta.isolatedDirEnv),
    defaultCommand: presetCommand.parse(
      meta.defaultCommand.map((part) => {
        if (part !== "{{package}}") return part;
        if (!Object.hasOwn(launcher.packages, preset)) throw Error("Missing launcher package");
        return packageSpec(preset as keyof typeof launcher.packages);
      }),
    ),
  };
}

export const DOMESTIC_ACP_PRESETS = Object.fromEntries(
  DomesticAcpPresetSchema.options.map((id) => [id, presetMeta(id)]),
) as Record<DomesticAcpPreset, DomesticAcpPresetMeta>;

const reservedEnvPrefix = /^(?:PASEO|NODE|NPM|GIT|SSH|LD|DYLD|XDG|JAVA|PYTHON|RUBY|PERL|SHELL|SYSTEM|USER|DOTNET|COMSPEC|ELECTRON|DOCKER|TMP|TEMP|VIRTUAL|CARGO|RUSTUP|GRADLE|GOPATH)_/;

const customTokenName = z.string().trim().max(80).regex(
  /^(?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|TOKEN)$/,
  "API key environment variable must be API_KEY or end with _API_KEY or _TOKEN",
).refine((name) => !reservedEnvPrefix.test(name), "This environment variable name is reserved by the runtime");
const customDirName = z.string().trim().max(80).regex(
  /^[A-Z][A-Z0-9_]*_(?:HOME|DIR)$/,
  "Account directory environment variable must end with _HOME or _DIR",
).refine((name) => !reservedEnvPrefix.test(name), "This environment variable name is reserved by the runtime");

export function resolveAcpEnvironment(
  preset: DomesticAcpPreset,
  command: readonly string[] | undefined,
  env: Readonly<Record<string, string>>,
  input?: { customTokenEnv?: string; customDirEnv?: string },
): { tokenEnv: string | null; isolatedDirEnv: string | null } {
  const meta = DOMESTIC_ACP_PRESETS[preset];
  if (preset !== "custom-acp") return { tokenEnv: meta.tokenEnv, isolatedDirEnv: meta.isolatedDirEnv };
  const deepseek = /(?:^|[\\/])dsh(?:\.exe|\.cmd)?$/i.test(command?.[0] ?? "");
  const readName = (name: string | undefined, stored: string | undefined, schema: typeof customTokenName) => {
    if (name?.trim()) return schema.parse(name);
    if (name !== undefined) return undefined;
    // Malformed metadata on a manually edited provider must not break the account list.
    const result = schema.safeParse(stored);
    return result.success ? result.data : undefined;
  };
  return {
    tokenEnv: readName(input?.customTokenEnv, env.PASEO_ACP_TOKEN_ENV, customTokenName) ??
      (deepseek ? "DEEPSEEK_API_KEY" : "API_KEY"),
    isolatedDirEnv: readName(input?.customDirEnv, env.PASEO_ACP_DIR_ENV, customDirName) ??
      (deepseek ? "DSH_HOME" : null),
  };
}

export function writeAcpEnvironment(
  env: Record<string, string>,
  preset: DomesticAcpPreset,
  names: ReturnType<typeof resolveAcpEnvironment>,
  dir: string | null,
  apiKey: string | undefined,
): void {
  if (preset === "custom-acp") {
    for (const [marker, selected, schema] of [
      ["PASEO_ACP_TOKEN_ENV", names.tokenEnv, customTokenName],
      ["PASEO_ACP_DIR_ENV", names.isolatedDirEnv, customDirName],
    ] as const) {
      const old = schema.safeParse(env[marker]);
      if (old.success && old.data !== selected) delete env[old.data];
      if (selected) env[marker] = selected;
      else delete env[marker];
    }
  }
  if (names.isolatedDirEnv) {
    if (dir) env[names.isolatedDirEnv] = dir;
    else delete env[names.isolatedDirEnv];
  }
  if (names.tokenEnv && apiKey?.trim()) env[names.tokenEnv] = apiKey.trim();
}

export interface ProviderConfigLike {
  extends?: string;
  command?: unknown;
  env?: unknown;
  [key: string]: unknown;
}

export interface ClassifiedProviderMeta {
  kind: AccountKind;
  antigravityMode: AntigravitySubmode | null;
  domesticPreset: DomesticAcpPreset | null;
  codebuddyRegion: CodeBuddyRegion | null;
}

function readEnvMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function readCommandStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

export const CodexSourceBindingSchema = z.object({
  serverId: z.string().min(1),
  providerId: z.string().min(1),
  hostLabel: z.string().min(1),
});
export type CodexSourceBinding = z.infer<typeof CodexSourceBindingSchema>;

export function readCodexSourceBinding(env: Record<string, string>): CodexSourceBinding | null {
  const result = CodexSourceBindingSchema.safeParse({
    serverId: env.PASEO_CODEX_SOURCE_SERVER,
    providerId: env.PASEO_CODEX_SOURCE_PROVIDER,
    hostLabel: env.PASEO_CODEX_SOURCE_LABEL,
  });
  return result.success ? result.data : null;
}

export const ProxySourceBindingSchema = z.object({
  serverId: z.string().min(1),
  hostLabel: z.string().min(1),
  fixedProxyUrl: z.string().optional(),
});
export type ProxySourceBinding = z.infer<typeof ProxySourceBindingSchema>;

export function readProxySourceBinding(env: Record<string, string>): ProxySourceBinding | null {
  const result = ProxySourceBindingSchema.safeParse({
    serverId: env.PASEO_PROXY_SOURCE_SERVER,
    hostLabel: env.PASEO_PROXY_SOURCE_LABEL,
    ...(env.PASEO_PROXY_SOURCE_FIXED_URL?.trim()
      ? { fixedProxyUrl: env.PASEO_PROXY_SOURCE_FIXED_URL.trim() }
      : {}),
  });
  return result.success ? result.data : null;
}

export function deriveCodeBuddyRegion(env: Record<string, string>): CodeBuddyRegion {
  if ((env.CODEBUDDY_BASE_URL ?? "").trim()) return "self_hosted";
  const raw = (env.CODEBUDDY_INTERNET_ENVIRONMENT ?? "").trim().toLowerCase();
  if (raw === "internal") return "internal";
  if (raw === "ioa") return "ioa";
  return "overseas";
}

export function classifyProviderMeta(id: string, cfg: ProviderConfigLike): ClassifiedProviderMeta {
  const env = readEnvMap(cfg.env);
  const cmdJoined = readCommandStrings(cfg.command).join(" ").toLowerCase();
  const firstBin = (readCommandStrings(cfg.command)[0] ?? "").toLowerCase();

  if (id === "antigravity") {
    if (env.PASEO_ACCOUNT_KIND === "antigravity-relay") {
      return {
        kind: "antigravity",
        antigravityMode: "relay",
        domesticPreset: null,
        codebuddyRegion: null,
      };
    }
    if (env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()) {
      return {
        kind: "antigravity",
        antigravityMode: "api-key",
        domesticPreset: null,
        codebuddyRegion: null,
      };
    }
    return {
      kind: "antigravity",
      antigravityMode: "google-oauth",
      domesticPreset: null,
      codebuddyRegion: null,
    };
  }

  if (id === "codex") {
    if (readCodexSourceBinding(env)) {
      return {
        kind: "codex-official",
        antigravityMode: null,
        domesticPreset: null,
        codebuddyRegion: null,
      };
    }
    return {
      kind: env.OPENAI_BASE_URL ? "codex-relay" : "codex-official",
      antigravityMode: null,
      domesticPreset: null,
      codebuddyRegion: null,
    };
  }

  if (id === "claude") {
    return {
      kind: env.ANTHROPIC_BASE_URL ? "claude-relay" : "claude-official",
      antigravityMode: null,
      domesticPreset: null,
      codebuddyRegion: null,
    };
  }

  if (env.PASEO_ACCOUNT_KIND === "antigravity-relay") {
    return {
      kind: "antigravity",
      antigravityMode: "relay",
      domesticPreset: null,
      codebuddyRegion: null,
    };
  }

  if (env.PASEO_ACCOUNT_KIND === "antigravity-oauth") {
    return {
      kind: "antigravity",
      antigravityMode: "google-oauth",
      domesticPreset: null,
      codebuddyRegion: null,
    };
  }

  if (
    env.PASEO_ACCOUNT_KIND === "antigravity-acp" ||
    (cfg.extends === "acp" &&
      (/(?:^|[/\\])agy(?:\.exe)?$/i.test(firstBin) || id.startsWith("antigravity-")))
  ) {
    const hasApiKey = Boolean(env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim());
    const isIsolatedOAuth =
      env.PASEO_ACCOUNT_KIND !== "antigravity-acp" &&
      !hasApiKey &&
      Boolean(
        env.ANTIGRAVITY_HOME?.trim() ||
          env.PASEO_ANTIGRAVITY_USE_TOKEN_FILE === "1" ||
          cmdJoined.includes("--paseo-agent=antigravity"),
      );
    return {
      kind: "antigravity",
      antigravityMode: isIsolatedOAuth ? "google-oauth" : "api-key",
      domesticPreset: null,
      codebuddyRegion: null,
    };
  }

  if (cfg.extends === "acp") {
    const explicitPreset = env.PASEO_ACP_PRESET;
    let preset: DomesticAcpPreset = "custom-acp";
    if (
      explicitPreset &&
      (DomesticAcpPresetSchema.options as readonly string[]).includes(explicitPreset)
    ) {
      preset = explicitPreset as DomesticAcpPreset;
    } else if (
      id === "minimax-code" ||
      canonicalAcpProgram(firstBin) === "mcode" ||
      cmdJoined.includes(launcher.packages["minimax-code"].name + "@")
    ) {
      preset = "minimax-code";
    } else if (id === "traecli" || id.startsWith("trae") || cmdJoined.includes("traecli")) {
      preset = "trae";
    } else if (
      id === "qoder-cn" ||
      id === "qodercn" ||
      id.startsWith("qoder-cn") ||
      id.startsWith("qodercn") ||
      cmdJoined.includes("qodercn") ||
      cmdJoined.includes("qoderclicn") ||
      Boolean(env.QODERCN_CONFIG_DIR || env.QODERCN_PERSONAL_ACCESS_TOKEN)
    ) {
      preset = "qoder-cn";
    } else if (id === "qoder" || id.startsWith("qoder") || cmdJoined.includes("qoder")) {
      preset = "qoder";
    } else if (
      id.startsWith("workbuddy") ||
      cmdJoined.includes("workbuddy") ||
      (env.CODEBUDDY_CONFIG_DIR ?? "").toLowerCase().includes("workbuddy")
    ) {
      preset = "workbuddy";
    } else if (
      id === "codebuddy-code" ||
      id.startsWith("codebuddy") ||
      cmdJoined.includes("codebuddy")
    ) {
      preset = "codebuddy";
    } else if (id.startsWith("zcode") || cmdJoined.includes("zcode")) {
      preset = "zcode";
    } else if (id === "kimi" || id.startsWith("kimi") || cmdJoined.includes("kimi")) {
      preset = "kimi";
    } else if (id.startsWith("qwen") || cmdJoined.includes("qwen-code")) {
      preset = "qwen-code";
    }

    return {
      kind: "domestic-acp",
      antigravityMode: null,
      domesticPreset: preset,
      codebuddyRegion:
        preset === "workbuddy" || preset === "codebuddy" ? deriveCodeBuddyRegion(env) : null,
    };
  }

  if (cfg.extends === "codex") {
    return {
      kind: env.OPENAI_BASE_URL ? "codex-relay" : "codex-official",
      antigravityMode: null,
      domesticPreset: null,
      codebuddyRegion: null,
    };
  }

  if (cfg.extends === "claude") {
    return {
      kind: env.ANTHROPIC_BASE_URL ? "claude-relay" : "claude-official",
      antigravityMode: null,
      domesticPreset: null,
      codebuddyRegion: null,
    };
  }

  return {
    kind: "other-custom",
    antigravityMode: null,
    domesticPreset: null,
    codebuddyRegion: null,
  };
}

export const AuthStateSchema = z.enum(["logged_in", "logged_out", "api_key", "unknown"]);
export type AuthState = z.infer<typeof AuthStateSchema>;

export const ProviderHealthSchema = z.enum([
  "ready",
  "loading",
  "error",
  "unavailable",
  "disabled",
]);
export type ProviderHealth = z.infer<typeof ProviderHealthSchema>;

export function codexSourceAuth(
  source: CodexSourceBinding,
  status: ProviderHealth,
  email?: string | null,
): { authState: AuthState; authSummary: string } {
  // A saved source survives an expired login or a broken SSH route.
  if (status !== "ready") {
    return {
      authState: "unknown",
      authSummary:
        status === "disabled"
          ? "Disabled"
          : "Select this host to view sign-in status and account email.",
    };
  }
  const summary = `Model requests use ${source.hostLabel} (${source.providerId}). Files and commands run on this host.`;
  return { authState: "logged_in", authSummary: email ? `${email} · ${summary}` : summary };
}

export const ModelThinkingOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
});
export type ModelThinkingOption = z.infer<typeof ModelThinkingOptionSchema>;

export const ModelEntrySchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
  thinkingOptions: z.array(ModelThinkingOptionSchema).optional(),
});
export type ModelEntry = z.infer<typeof ModelEntrySchema>;

export type ThinkingInferenceContext =
  | "antigravity"
  | "antigravity-relay"
  | "claude-relay"
  | "codex-relay";

const profiles = new Map(
  Object.entries(modelProfiles.profiles).map(
    ([name, options]) => [name, z.array(ModelThinkingOptionSchema).parse(options)] as const,
  ),
);
function thinkingProfile(name: string): readonly ModelThinkingOption[] {
  const profile = profiles.get(name);
  if (!profile) throw Error("Unknown model profile " + name);
  return profile;
}

// Keep the public exports for callers using the previous account contracts.
export const {
  ANTIGRAVITY_THINKING_WITH_EXTRA,
  ANTIGRAVITY_THINKING_HIGH_DEFAULT,
  ANTIGRAVITY_THINKING_MEDIUM_DEFAULT,
  CODEX_THINKING_GPT6,
  CODEX_THINKING_GPT56_ULTRA,
  CODEX_THINKING_GPT5_MAX,
  CODEX_THINKING_STANDARD,
} = modelProfiles.profiles;

export const ANTIGRAVITY_BUILTIN_MODEL_OVERRIDES: readonly ModelEntry[] = modelProfiles.builtIn.map(
  ({ profile, ...model }) =>
    ModelEntrySchema.parse({
      ...model,
      thinkingOptions: thinkingProfile(profile),
    }),
);

export const ANTIGRAVITY_DEFAULT_ACP_MODELS: readonly ModelEntry[] =
  ANTIGRAVITY_BUILTIN_MODEL_OVERRIDES.map((model, idx) => ({
    ...model,
    ...(idx === 0 ? { isDefault: true } : {}),
    thinkingOptions: model.thinkingOptions ? [...model.thinkingOptions] : undefined,
  }));

function cloneThinkingOptions(
  options: readonly ModelThinkingOption[],
): ModelThinkingOption[] {
  return options.map((opt) => ({ ...opt }));
}

// Compile the packaged catalog once. Explicit provider metadata always wins.
const inferenceRules = new Map(
  Object.entries(modelProfiles.rules).map(
    ([context, rules]) =>
      [
        context,
        rules.map(({ pattern, profile }) => ({ match: new RegExp(pattern, "i"), profile })),
      ] as const,
  ),
);
function profileForModel(baseId: string, context: string) {
  return inferenceRules.get(context)?.find((rule) => rule.match.test(baseId))?.profile;
}

export function inferModelThinkingOptions(
  modelId: string,
  context: ThinkingInferenceContext,
): ModelThinkingOption[] | undefined {
  const baseId = modelId
    .trim()
    .toLowerCase()
    .replace(/\[\d+[mk]\]$/i, "");
  if (!baseId) return undefined;
  const family = context === "antigravity-relay" ? "antigravity" : context;
  let profile = profileForModel(baseId, family);
  if (profile && inferenceRules.has(profile)) profile = profileForModel(baseId, profile);
  return profile ? cloneThinkingOptions(thinkingProfile(profile)) : undefined;
}

export function enrichModelsWithThinkingOptions(
  models: readonly ModelEntry[],
  context: ThinkingInferenceContext,
): ModelEntry[] {
  return models.map((model) => {
    if (model.thinkingOptions !== undefined) {
      return {
        ...model,
        thinkingOptions: cloneThinkingOptions(model.thinkingOptions),
      };
    }
    const inferred = inferModelThinkingOptions(model.id, context);
    return inferred !== undefined ? { ...model, thinkingOptions: inferred } : { ...model };
  });
}

export function summarizeThinkingOptions(
  options: readonly ModelThinkingOption[] | undefined,
  noThinkingLabel = "No thinking",
): string | null {
  if (options === undefined) return null;
  if (options.length === 0) return noThinkingLabel;
  const first = options[0];
  const last = options[options.length - 1];
  if (!first || !last) return null;
  if (options.length === 1) return first.label;
  return `${first.label}-${last.label}`;
}

export function resolveSupportedThinkingOption(
  requestedThinkingId: string | null | undefined,
  options: readonly ModelThinkingOption[] | undefined,
): { changed: boolean; nextThinkingOptionId: string | undefined } {
  const trimmed = typeof requestedThinkingId === "string" ? requestedThinkingId.trim() : "";
  if (options === undefined) {
    return { changed: false, nextThinkingOptionId: trimmed || undefined };
  }
  if (options.length === 0) {
    return { changed: Boolean(trimmed), nextThinkingOptionId: undefined };
  }
  if (!trimmed) {
    return { changed: false, nextThinkingOptionId: undefined };
  }
  if (options.some((opt) => opt.id === trimmed)) {
    return { changed: false, nextThinkingOptionId: trimmed };
  }
  const lower = trimmed.toLowerCase();
  const highRanks = new Set(["ultra", "max", "xhigh", "high"]);
  if (highRanks.has(lower)) {
    const highestFallback =
      options.find((opt) => opt.id === "xhigh")?.id ??
      options.find((opt) => opt.id === "high")?.id ??
      options[options.length - 1]?.id;
    return { changed: true, nextThinkingOptionId: highestFallback };
  }
  const defaultFallback =
    options.find((opt) => opt.isDefault)?.id ?? options[0]?.id;
  return { changed: true, nextThinkingOptionId: defaultFallback };
}

export const ManagedAccountSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string(),
  kind: AccountKindSchema,
  antigravityMode: AntigravitySubmodeSchema.nullable().optional(),
  domesticPreset: DomesticAcpPresetSchema.nullable().optional(),
  customTokenEnv: z.string().nullable().optional(),
  customDirEnv: z.string().nullable().optional(),
  codebuddyRegion: CodeBuddyRegionSchema.nullable().optional(),
  codexSource: CodexSourceBindingSchema.nullable().optional(),
  proxySource: ProxySourceBindingSchema.nullable().optional(),
  builtinRelaySource: z.enum(["config-file", "env"]).nullable().optional(),
  oauthTokenConfigured: z.boolean().optional(),
  commandPreview: z.string().nullable().optional(),
  terminalLoginCommand: z.string().nullable().optional(),
  extendsProvider: z.string().nullable(),
  enabled: z.boolean(),
  isBuiltin: z.boolean(),
  canDelete: z.boolean(),
  canLogin: z.boolean(),
  supportsDeviceLogin: z.boolean(),
  canLogout: z.boolean().optional(),
  authState: AuthStateSchema,
  authSummary: z.string(),
  accountEmail: z.string().nullable(),
  planType: z.string().nullable(),
  planExpiresAt: z.string().nullable().optional(),
  planExpiresAtSource: z.enum(["manual", "auto"]).nullable().optional(),
  isolatedDir: z.string().nullable(),
  baseUrl: z.string().nullable(),
  hasApiKey: z.boolean(),
  hasPortableLogin: z.boolean().optional(),
  maskedApiKey: z.string().nullable(),
  hasRelayCheckinConfig: z.boolean().optional(),
  maskedRelayCheckinToken: z.string().nullable().optional(),
  relayCheckinUser: z.string().nullable().optional(),
  relayCheckinPath: z.string().nullable().optional(),
  proxyUrl: z.string().nullable(),
  noProxy: z.string().nullable(),
  disableWebSearch: z.boolean(),
  models: z.array(ModelEntrySchema),
  hasConfiguredModels: z.boolean().optional(),
  newModelIds: z.array(z.string()).optional(),
  providerStatus: ProviderHealthSchema,
  providerError: z.string().nullable(),
});
export type ManagedAccount = z.infer<typeof ManagedAccountSchema>;

export const LocalProxyProbeSchema = z.object({
  port: z.number(),
  loopbackOpen: z.boolean(),
  lanIp: z.string().nullable(),
  lanOpen: z.boolean(),
});
export type LocalProxyProbe = z.infer<typeof LocalProxyProbeSchema>;

export const HostNetworkInfoSchema = z.object({
  lanIps: z.array(z.string()),
  proxyProbe: LocalProxyProbeSchema.nullable(),
});
export type HostNetworkInfo = z.infer<typeof HostNetworkInfoSchema>;

export const ListAccountsOutputSchema = z.object({
  hostHome: z.string(),
  platform: z.string(),
  detectedProxy: z.string().nullable(),
  suggestedNextCodexId: z.string(),
  suggestedNextClaudeId: z.string(),
  suggestedNextAntigravityId: z.string().optional(),
  remoteCapability: z.enum(["full", "config-only"]).optional(),
  network: HostNetworkInfoSchema.optional(),
  accounts: z.array(ManagedAccountSchema),
  modelCheckInMs: z.number().nonnegative().optional(),
});
export type ListAccountsOutput = z.infer<typeof ListAccountsOutputSchema>;

export const RuntimeBundleOutputSchema = z.object({
  version: z.string().min(1),
  gzipBase64: z.string().min(1),
});
export type RuntimeBundleOutput = z.infer<typeof RuntimeBundleOutputSchema>;

export const getRuntimeBundleRpc = defineRpc({
  name: "accounts.runtime.bundle",
  input: z.object({}),
  output: RuntimeBundleOutputSchema,
});

// Single-line, double-quote-free ESM loaders so Windows cmd.exe never truncates or misquotes `-e`.
// Loads from an enabled local `provider-accounts` installation when present and compatible,
// otherwise falls back to the standalone runtime staged under `$PASEO_HOME/plugin-data/provider-accounts/runtime/`.
function buildStandaloneRuntimeLoader(filename: string): string {
  const isSshProxy = filename === "ssh-proxy-launcher.mjs";
  const pickLauncher = isSshProxy
    ? "const needSync = Boolean(process.env.PASEO_ANTIGRAVITY_PROVIDER_ID); const needAgyHome = Boolean((process.env.ANTIGRAVITY_HOME || '').trim()); " +
      "const supports = async (p) => { if (!p || !existsSync(p)) return false; if (!needAgyHome && !needSync) return true; try { const src = await readFile(p, 'utf8'); return (!needAgyHome || src.includes('ANTIGRAVITY_HOME')) && (!needSync || src.includes('ensureSyncedAntigravityAuth')); } catch { return false; } }; " +
      "const launcher = (await supports(pluginLauncher)) ? pluginLauncher : (await supports(runtimeLauncher)) ? runtimeLauncher : ''; " +
      "if (!launcher) throw new Error(needAgyHome && ((pluginLauncher && existsSync(pluginLauncher)) || existsSync(runtimeLauncher)) ? 'Provider Accounts runtime on this host is outdated and does not support isolated ANTIGRAVITY_HOME accounts. Update Provider Accounts or re-send this account from an updated host.' : 'Provider Accounts runtime is missing on this host. Re-save or re-send this account from the host running Provider Accounts.'); "
    : "const launcher = pluginLauncher && existsSync(pluginLauncher) ? pluginLauncher : existsSync(runtimeLauncher) ? runtimeLauncher : ''; " +
      "if (!launcher) throw new Error('Provider Accounts runtime is missing on this host. Re-save or re-send this account from the host running Provider Accounts.'); ";
  return (
    "import { existsSync } from 'node:fs'; " +
    "import { readFile } from 'node:fs/promises'; " +
    "import { homedir } from 'node:os'; " +
    "import { join } from 'node:path'; " +
    "import { pathToFileURL } from 'node:url'; " +
    "const home = process.env.PASEO_HOME || join(homedir(), '.paseo'); " +
    "let cfg = {}; " +
    "try { cfg = JSON.parse(await readFile(join(home, 'config.json'), 'utf8')); } catch {} " +
    "const inst = cfg.plugins?.['provider-accounts']; " +
    `const pluginLauncher = cfg.pluginsEnabled !== false && inst?.path && inst.enabled !== false ? join(inst.path, 'server', '${filename}') : ''; ` +
    `const runtimeLauncher = join(home, 'plugin-data', 'provider-accounts', 'runtime', '${filename}'); ` +
    pickLauncher +
    "process.argv.splice(1, 0, launcher); " +
    "await import(pathToFileURL(launcher).href);"
  );
}

export const LOAD_CODEX_SOURCE = buildStandaloneRuntimeLoader("codex-source.mjs");
export const LOAD_SSH_PROXY_LAUNCHER = buildStandaloneRuntimeLoader("ssh-proxy-launcher.mjs");

export function upgradeStaleWrapperCommand(command: unknown): string[] | null {
  if (!Array.isArray(command) || command.length < 4) return null;
  if (command[0] !== "node" && command[0] !== "node.exe") return null;
  if (!command.includes("--input-type=module")) return null;
  const evalIdx = command.indexOf("-e");
  if (evalIdx < 0 || typeof command[evalIdx + 1] !== "string") return null;
  const currentScript = command[evalIdx + 1];
  let desiredScript: string | null = null;
  if (currentScript.includes("ssh-proxy-launcher.mjs")) {
    desiredScript = LOAD_SSH_PROXY_LAUNCHER;
  } else if (currentScript.includes("codex-source.mjs")) {
    desiredScript = LOAD_CODEX_SOURCE;
  } else if (currentScript.includes("domestic-launcher.mjs") && isDomesticBootstrapCommand(command.map(String))) {
    desiredScript = domesticBootstrap;
  }
  if (!desiredScript || currentScript === desiredScript) return null;
  const next = command.map(String);
  next[evalIdx + 1] = desiredScript;
  return next;
}

export const SaveAccountInputSchema = z.object({
  mode: z.enum(["create", "edit"]),
  id: z.string().trim().optional(),
  kind: EditableAccountKindSchema,
  isBuiltinEdit: z.boolean().optional(),
  antigravityMode: AntigravitySubmodeSchema.optional(),
  domesticPreset: DomesticAcpPresetSchema.optional(),
  customTokenEnv: z.union([customTokenName, z.literal("")]).optional(),
  customDirEnv: z.union([customDirName, z.literal("")]).optional(),
  codebuddyRegion: CodeBuddyRegionSchema.optional(),
  reuseDesktopDir: z.boolean().optional(),
  customCommand: z.string().trim().optional(),
  label: z.string().trim().min(1, "Display name cannot be empty"),
  description: z.string().trim().optional(),
  planExpiresAt: z.string().trim().nullable().optional(),
  isolatedDir: z.string().trim().optional(),
  proxyUrl: z.string().trim().optional(),
  noProxy: z.string().trim().optional(),
  baseUrl: z.string().trim().optional(),
  apiKey: z.string().trim().optional(),
  relayCheckinToken: z.string().trim().optional(),
  clearRelayCheckinToken: z.boolean().optional(),
  relayCheckinUser: z.string().trim().optional(),
  relayCheckinPath: z.string().trim().optional(),
  claudeOauthToken: z.string().trim().optional(),
  proxySource: ProxySourceBindingSchema.nullable().optional(),
  clearSourceBinding: z.boolean().optional(),
  codexCapacityFallback: z.boolean().optional(),
  overwriteTargetBuiltin: z.boolean().optional(),
  disableWebSearch: z.boolean().optional(),
  models: z.array(ModelEntrySchema).optional(),
  enabled: z.boolean().optional(),
});
export type SaveAccountInput = z.infer<typeof SaveAccountInputSchema>;

export const LoginMethodSchema = z.enum(["browser", "device", "relogin", "relogin-device"]);
export type LoginMethod = z.infer<typeof LoginMethodSchema>;

export const LoginJobStatusSchema = z.enum(["running", "succeeded", "failed", "canceled"]);
export type LoginJobStatus = z.infer<typeof LoginJobStatusSchema>;

export const LoginJobSnapshotSchema = z.object({
  jobId: z.string(),
  providerId: z.string(),
  status: LoginJobStatusSchema,
  authUrl: z.string().nullable(),
  deviceCode: z.string().nullable(),
  awaitingAuthCode: z.boolean().optional(),
  authCodeSubmitted: z.boolean().optional(),
  message: z.string(),
  outputTail: z.string(),
});
export type LoginJobSnapshot = z.infer<typeof LoginJobSnapshotSchema>;

export const SshSourceRouteSchema = z.object({
  serverId: z.string().trim().min(1, "Select or enter the source host Server ID"),
  sshHost: z.string().trim().min(1, "Enter an SSH host alias or user@host"),
  container: z.string().trim().optional(),
  containerUser: z.string().trim().optional(),
  containerHome: z.string().trim().optional(),
  volumeHome: z.string().trim().optional(),
  owner: z.string().trim().optional(),
  executor: z.string().trim().optional(),
  socksProxy: z.string().trim().optional(),
});
export type SshSourceRoute = z.infer<typeof SshSourceRouteSchema>;

export const SshRouteTestResultSchema = z.object({
  ok: z.boolean(),
  sshOk: z.boolean(),
  socksProxyOk: z.boolean().nullable(),
  codexBridgeOk: z.boolean().nullable(),
  message: z.string(),
  detail: z.string().optional(),
});
export type SshRouteTestResult = z.infer<typeof SshRouteTestResultSchema>;

export const CodexQuotaSchema = z.object({
  status: z.enum(["available", "exhausted", "unknown", "unavailable"]),
  remainingPct: z.number().min(0).max(100).nullable(),
  resetsAt: z.string().datetime().nullable(),
});
export type CodexQuota = z.infer<typeof CodexQuotaSchema>;

export const AccountQuotaResultSchema = CodexQuotaSchema.extend({
  failure: z
    .enum([
      "connection",
      "config",
      "runtime",
      "execution",
      "response",
      "codexMissing",
      "rateLimited",
    ])
    .optional(),
  status: z.enum(["available", "exhausted", "unknown", "unavailable", "unsupported"]),
  creditBalance: z.number().finite().nonnegative().optional(),
  balances: z.array(z.object({
    currency: z.string().regex(/^[A-Z]{3}$/),
    amount: z.number().finite(),
  })).optional(),
  windows: z.array(z.object({
    label: z.string(),
    remainingPct: z.number().min(0).max(100).optional(),
    remaining: z.number().finite().optional(),
    limit: z.number().finite().optional(),
    unit: z.string().optional(),
    resetsAt: z.string().datetime().optional(),
  })).optional(),
  usageUrl: z.string().url().optional(),
  planExpiresAt: z.string().datetime().optional(),
});
export type AccountQuotaResult = z.infer<typeof AccountQuotaResultSchema>;

export function isAccountQuotaEligible(account: Pick<ManagedAccount, "authState" | "providerStatus">): boolean {
  return account.authState === "logged_in" || account.authState === "api_key" ||
    (account.authState === "unknown" && account.providerStatus === "ready");
}

const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
export const ResetViewSchema = z.object({
  identity: fingerprint,
  count: z.number().int().nonnegative(),
  card: fingerprint.nullable(),
  expiresAt: z.string().datetime().nullable(),
  used: z.boolean(),
});
export type ResetView = z.infer<typeof ResetViewSchema>;
const resetProvider = z.string().regex(PROVIDER_ID_REGEX);
const resetRequest = z.discriminatedUnion("action", [
  z.object({ provider: resetProvider, action: z.literal("read") }),
  z.object({
    provider: resetProvider,
    action: z.literal("use"),
    identity: fingerprint,
    card: fingerprint,
  }),
]);
export type ResetRequest =
  | z.infer<typeof resetRequest>
  | { provider: string; action: "auto"; identity: string };
export const resetCardsRpc = defineRpc({
  name: "accounts.reset-cards",
  input: resetRequest,
  output: ResetViewSchema.nullable(),
});
export const ResetTargetSchema = z.object({
  provider: resetProvider,
  serverId: z.string().min(1).max(256).nullable(),
});
export type ResetTarget = z.infer<typeof ResetTargetSchema>;
export const resetScheduleRpc = defineRpc({
  name: "accounts.reset-schedule",
  input: ResetTargetSchema.extend({
    enabled: z.boolean().optional(),
    identity: fingerprint.optional(),
  }),
  output: z.object({
    identity: fingerprint.nullable(),
    failed: z.boolean(),
    intervalMinutes: z.number().int().positive().optional(),
  }),
});

export const accountQuotaRpc = defineRpc({
  name: "accounts.quota",
  input: z.object({ provider: z.string().regex(PROVIDER_ID_REGEX) }),
  output: AccountQuotaResultSchema,
});

export const remoteRelayQuotaRpc = defineRpc({
  name: "accounts.remote-relay-quota",
  input: z.object({
    kind: AccountKindSchema,
    antigravityMode: AntigravitySubmodeSchema.nullable().optional(),
    baseUrl: z.string().nullable(),
    apiKey: z.string(),
    proxyUrl: z.string().nullable().optional(),
    relayCheckinToken: z.string().optional(),
    relayCheckinUser: z.string().optional(),
  }),
  output: AccountQuotaResultSchema,
});

export const DEFAULT_CHECKIN_TIME = operations.checkin.schedule;
export const DEFAULT_CHECKIN_TIMEZONE = operations.checkin.timezone;
export const CHECKIN_TIME_REGEX = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export const RELAY_CHECKIN_TOKEN_ENV = "PASEO_RELAY_CHECKIN_TOKEN";
export const RELAY_CHECKIN_USER_ENV = "PASEO_RELAY_CHECKIN_USER";
export const RELAY_CHECKIN_PATH_ENV = "PASEO_RELAY_CHECKIN_PATH";
export const ACCOUNT_EMAIL_ENV = "PASEO_ACCOUNT_EMAIL";
export const ACCOUNT_PLAN_ENV = "PASEO_ACCOUNT_PLAN";
export const ACCOUNT_PLAN_EXPIRES_AT_ENV = "PASEO_ACCOUNT_PLAN_EXPIRES_AT";

const NAIVE_PLAN_EXPIRES_AT_REGEX =
  /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const ZONED_PLAN_EXPIRES_AT_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function isValidCalendarParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): boolean {
  if (
    year < 2000 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day &&
    check.getUTCHours() === hour &&
    check.getUTCMinutes() === minute &&
    check.getUTCSeconds() === second
  );
}

export function normalizePlanExpiresAt(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;

  const naive = NAIVE_PLAN_EXPIRES_AT_REGEX.exec(trimmed);
  if (naive) {
    const year = Number(naive[1]);
    const month = Number(naive[2]);
    const day = Number(naive[3]);
    const hour = Number(naive[4]);
    const minute = Number(naive[5]);
    const second = naive[6] ? Number(naive[6]) : 0;
    if (!isValidCalendarParts(year, month, day, hour, minute, second)) {
      throw new Error("Enter expiration time as YYYY-MM-DD HH:mm (with hours and minutes).");
    }
    const localDate = new Date(year, month - 1, day, hour, minute, second, 0);
    if (
      localDate.getFullYear() !== year ||
      localDate.getMonth() !== month - 1 ||
      localDate.getDate() !== day ||
      localDate.getHours() !== hour ||
      localDate.getMinutes() !== minute
    ) {
      throw new Error("Enter expiration time as YYYY-MM-DD HH:mm (with hours and minutes).");
    }
    return localDate.toISOString();
  }

  const zoned = ZONED_PLAN_EXPIRES_AT_REGEX.exec(trimmed);
  if (zoned) {
    const year = Number(zoned[1]);
    const month = Number(zoned[2]);
    const day = Number(zoned[3]);
    const hour = Number(zoned[4]);
    const minute = Number(zoned[5]);
    const second = zoned[6] ? Number(zoned[6]) : 0;
    if (!isValidCalendarParts(year, month, day, hour, minute, second)) {
      throw new Error("Enter expiration time as YYYY-MM-DD HH:mm (with hours and minutes).");
    }
    const ms = Date.parse(trimmed.replace(" ", "T"));
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }

  throw new Error("Enter expiration time as YYYY-MM-DD HH:mm (with hours and minutes).");
}

export function tryNormalizePlanExpiresAt(raw: string | null | undefined): string | null {
  try {
    return normalizePlanExpiresAt(raw);
  } catch {
    return null;
  }
}

export function formatPlanExpiresAt(raw: string | null | undefined): string | null {
  const normalized = tryNormalizePlanExpiresAt(raw);
  if (!normalized) return null;
  const date = new Date(normalized);
  if (!Number.isFinite(date.getTime())) return null;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function classifyPlanExpiration(
  raw: string | null | undefined,
  nowMs = Date.now(),
): "expired" | "soon" | "active" | null {
  const normalized = tryNormalizePlanExpiresAt(raw);
  if (!normalized) return null;
  const diff = Date.parse(normalized) - nowMs;
  if (!Number.isFinite(diff)) return null;
  if (diff <= 0) return "expired";
  if (diff <= 7 * 24 * 60 * 60 * 1000) return "soon";
  return "active";
}

export function resolveAccountPlanExpiration(
  manualRaw: string | null | undefined,
  detectedRaw: string | null | undefined,
  nowMs = Date.now(),
): { planExpiresAt: string | null; planExpiresAtSource: "manual" | "auto" | null } {
  const manual = tryNormalizePlanExpiresAt(manualRaw);
  const detected = tryNormalizePlanExpiresAt(detectedRaw);
  if (manual && detected) {
    const manualMs = Date.parse(manual);
    const detectedMs = Date.parse(detected);
    // When a saved manual/synced expiration is already in the past but live detection reports
    // an active future expiration (e.g. after renewing or topping up), prefer the live date.
    if (
      Number.isFinite(manualMs) &&
      Number.isFinite(detectedMs) &&
      manualMs <= nowMs &&
      detectedMs > nowMs
    ) {
      return { planExpiresAt: detected, planExpiresAtSource: "auto" };
    }
    return { planExpiresAt: manual, planExpiresAtSource: "manual" };
  }
  if (manual) return { planExpiresAt: manual, planExpiresAtSource: "manual" };
  if (detected) return { planExpiresAt: detected, planExpiresAtSource: "auto" };
  return { planExpiresAt: null, planExpiresAtSource: null };
}

export function resolveDisplayPlanExpiration(
  account: Pick<ManagedAccount, "planExpiresAt" | "planExpiresAtSource">,
  livePlanExpiresAt: string | null | undefined,
  nowMs = Date.now(),
): { planExpiresAt: string | null; planExpiresAtSource: "manual" | "auto" | null } {
  const stored = tryNormalizePlanExpiresAt(account.planExpiresAt);
  const live = tryNormalizePlanExpiresAt(livePlanExpiresAt);
  const storedSource: "manual" | "auto" | null = stored
    ? account.planExpiresAtSource === "auto"
      ? "auto"
      : "manual"
    : null;
  if (!stored) {
    return live
      ? { planExpiresAt: live, planExpiresAtSource: "auto" }
      : { planExpiresAt: null, planExpiresAtSource: null };
  }
  if (!live) {
    return { planExpiresAt: stored, planExpiresAtSource: storedSource };
  }
  if (storedSource === "auto") {
    return { planExpiresAt: live, planExpiresAtSource: "auto" };
  }
  const storedMs = Date.parse(stored);
  const liveMs = Date.parse(live);
  if (
    Number.isFinite(storedMs) &&
    Number.isFinite(liveMs) &&
    storedMs <= nowMs &&
    liveMs > nowMs
  ) {
    return { planExpiresAt: live, planExpiresAtSource: "auto" };
  }
  return { planExpiresAt: stored, planExpiresAtSource: storedSource };
}

export function formatAntigravityPlanType(authMethod: string | null | undefined): string | null {
  const trimmed = authMethod?.trim() ?? "";
  if (!trimmed) return null;
  return trimmed === "consumer" ? "Google personal" : trimmed;
}

export function normalizeRelayCheckinPath(rawPath: string | undefined | null): string | null {
  const trimmed = (rawPath ?? "").trim();
  if (!trimmed) return null;
  if (
    trimmed.includes("://") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\0") ||
    /[\r\n\\]/.test(trimmed)
  ) {
    throw new Error("Check-in path must be a relative path starting with /");
  }
  const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (normalized.split("/").some((seg) => seg === "..")) {
    throw new Error("Check-in path cannot contain parent directory segments");
  }
  return normalized;
}

export const CheckinProviderKindSchema = z.enum([
  "codebuddy",
  "minimax",
  "qoder",
  "qoder-cn",
  "trae-cn",
  "relay",
]);
export type CheckinProviderKind = z.infer<typeof CheckinProviderKindSchema>;

export const CheckinStatusSchema = z.enum([
  "pending",
  "claimed",
  "already_checked_in",
  "no_campaign",
  "auth_expired",
  "blocked",
  "unsupported",
  "error",
]);
export type CheckinStatus = z.infer<typeof CheckinStatusSchema>;

export const CheckinModeSchema = z.enum(["claim", "inspect"]);
export type CheckinMode = z.infer<typeof CheckinModeSchema>;

export const AccountCheckinRecordSchema = z.object({
  providerId: z.string(),
  providerKind: CheckinProviderKindSchema.nullable().optional(),
  status: CheckinStatusSchema,
  checkedAt: z.string().datetime(),
  dayKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  rewardAmount: z.number().finite().optional(),
  rewardUnit: z.string().optional(),
  balanceBefore: z.number().finite().optional(),
  balanceAfter: z.number().finite().optional(),
  balanceUnit: z.string().optional(),
  streakDays: z.number().int().min(0).optional(),
  message: z.string().optional(),
  dedupKey: z.string().optional(),
  verified: z.boolean().optional(),
  miniMaxStatusConfirmed: z.boolean().optional(),
  awaitingConfirmation: z.boolean().optional(),
  // Null exhausts automatic retries. Older receipts have no separate manual cooldown.
  miniMaxRetryAt: z.string().datetime().nullable().optional(),
  miniMaxManualRetryAt: z.string().datetime().optional(),
  // The API acknowledged a claim, but an independent query still showed it available.
  miniMaxDesktopPending: z.literal(true).optional(),
  // Keep the submission diagnostic separate if a later status read also fails.
  miniMaxClaimMessage: z.string().max(200).optional(),
});
export type AccountCheckinRecord = z.infer<typeof AccountCheckinRecordSchema>;

export const FleetAccountCheckinEntrySchema = AccountCheckinRecordSchema.extend({
  label: z.string().optional(),
  sharedWithHostLabel: z.string().optional(),
});
export type FleetAccountCheckinEntry = z.infer<typeof FleetAccountCheckinEntrySchema>;

export const FleetHostCheckinSnapshotSchema = z.object({
  serverId: z.string().min(1),
  hostLabel: z.string().min(1),
  status: z.enum(["ok", "offline", "error"]),
  checkedAt: z.string().datetime(),
  dayKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  error: z.string().optional(),
  // The receipt from this manual desktop attempt can differ from the day's best result.
  desktopAttempt: FleetAccountCheckinEntrySchema.optional(),
  records: z.array(FleetAccountCheckinEntrySchema),
});
export type FleetHostCheckinSnapshot = z.infer<typeof FleetHostCheckinSnapshotSchema>;

export const CheckinStateOutputSchema = z.object({
  replicaOf: z.string().min(1).optional(),
  enabled: z.boolean(),
  scheduleTime: z.string().regex(CHECKIN_TIME_REGEX),
  timezone: z.string().min(1),
  todayKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  lastSweepAt: z.string().datetime().nullable(),
  nextRunAt: z.string().datetime().nullable(),
  disabledAccountIds: z.array(z.string()),
  records: z.record(z.string(), AccountCheckinRecordSchema),
  fleetLastRunAt: z.string().datetime().nullable().optional(),
  fleetHosts: z.record(z.string(), FleetHostCheckinSnapshotSchema).optional(),
});
export type CheckinStateOutput = z.infer<typeof CheckinStateOutputSchema>;

export interface AccountCheckinCapability {
  supported: boolean;
  kind: CheckinProviderKind | null;
}

export function isRelayAccountKind(
  account: Pick<ManagedAccount, "kind" | "antigravityMode">,
): boolean {
  return (
    account.kind === "claude-relay" ||
    account.kind === "codex-relay" ||
    (account.kind === "antigravity" && account.antigravityMode === "relay")
  );
}

export function isTraeCheckinProviderId(id: string | undefined | null): boolean {
  const normalized = (id ?? "").trim().toLowerCase();
  return (
    normalized === "trae" ||
    normalized === "trae-cn" ||
    normalized === "desktop-trae-cn" ||
    normalized === "traecli" ||
    normalized.startsWith("traecli-") ||
    normalized.startsWith("trae-")
  );
}

export function getAccountCheckinCapability(
  account: Pick<
    ManagedAccount,
    | "kind"
    | "antigravityMode"
    | "domesticPreset"
    | "codebuddyRegion"
    | "baseUrl"
    | "hasRelayCheckinConfig"
  > & { id?: string },
): AccountCheckinCapability {
  if (account.kind === "domestic-acp") {
    const preset = account.domesticPreset;
    if (preset === "workbuddy" || preset === "codebuddy") {
      const region = account.codebuddyRegion;
      if (region === "ioa" || region === "self_hosted") {
        return { supported: false, kind: null };
      }
      return { supported: true, kind: "codebuddy" };
    }
    if (preset === "minimax-code") {
      return { supported: true, kind: "minimax" };
    }
    if (preset === "qoder-cn") {
      return { supported: true, kind: "qoder-cn" };
    }
    if (preset === "qoder") {
      return { supported: true, kind: "qoder" };
    }
    // The desktop bridge runs its own ACP command but uses the TRAE CN desktop login.
    if (preset === "trae" || (preset === "custom-acp" && account.id === "desktop-trae-cn")) {
      return { supported: true, kind: "trae-cn" };
    }
    return { supported: false, kind: null };
  }
  if (account.kind === "other-custom") {
    const id = (account.id ?? "").trim().toLowerCase();
    if (isTraeCheckinProviderId(id)) {
      return { supported: true, kind: "trae-cn" };
    }
    if (id === "codebuddy-code" || id.startsWith("codebuddy-") || id === "workbuddy" || id.startsWith("workbuddy-")) {
      const region = account.codebuddyRegion;
      if (region === "ioa" || region === "self_hosted") {
        return { supported: false, kind: null };
      }
      return { supported: true, kind: "codebuddy" };
    }
    if (id === "minimax-code" || id.startsWith("minimax-code-")) {
      return { supported: true, kind: "minimax" };
    }
    if (id === "qoder-cn" || id.startsWith("qoder-cn-") || id === "qodercn") {
      return { supported: true, kind: "qoder-cn" };
    }
    if (id === "qoder" || id.startsWith("qoder-")) {
      return { supported: true, kind: "qoder" };
    }
  }
  if (isRelayAccountKind(account) && account.baseUrl && account.hasRelayCheckinConfig) {
    return { supported: true, kind: "relay" };
  }
  return { supported: false, kind: null };
}

export const getCheckinStateRpc = defineRpc({
  name: "accounts.checkin.state",
  input: z.object({}),
  output: CheckinStateOutputSchema,
});

const FleetRunRequestSchema = z.object({
  requestId: z.string().min(1).max(128).optional(),
  background: z.boolean().optional(),
});
const FleetRunReplySchema = z
  .union([z.string(), z.object({ waiting: z.literal(true) })])
  .nullable();
export type FleetRunRequest = z.infer<typeof FleetRunRequestSchema>;
export type FleetRunReply = z.infer<typeof FleetRunReplySchema>;

export const beginFleetRunRpc = defineRpc({
  name: "accounts.checkin.fleet.begin",
  input: FleetRunRequestSchema,
  output: FleetRunReplySchema,
});

export const renewFleetRunRpc = defineRpc({
  name: "accounts.checkin.fleet.renew",
  input: z.object({ runId: z.string().min(1) }),
  output: z.boolean(),
});

export const connectedCheckinHostsRpc = defineRpc({
  name: "accounts.checkin.hosts",
  input: z.object({}),
  output: z.array(
    z.object({
      serverId: z.string().min(1),
      label: z.string(),
      status: z.enum(["online", "offline"]),
    }),
  ),
});

const FleetJobInputSchema = z.object({
  runId: z.string().min(1),
  mode: CheckinModeSchema,
  serverId: z.string().min(1).optional(),
  provider: z.string().regex(PROVIDER_ID_REGEX).optional(),
  skipDesktop: z.boolean().optional(),
});
const FleetJobResultSchema = z.object({
  results: z.array(FleetAccountCheckinEntrySchema),
  snapshot: FleetHostCheckinSnapshotSchema.optional(),
});
export type FleetJobInput = z.infer<typeof FleetJobInputSchema>;
export type FleetJobResult = z.infer<typeof FleetJobResultSchema>;

export const pollFleetJobRpc = defineRpc({
  name: "accounts.checkin.fleet.poll",
  input: FleetJobInputSchema,
  output: FleetJobResultSchema.nullable(),
});

export const endFleetRunRpc = defineRpc({
  name: "accounts.checkin.fleet.end",
  input: z.object({ runId: z.string().min(1) }),
  output: z.object({}),
});

export const reserveRemoteCheckinRpc = defineRpc({
  name: "accounts.checkin.remote.reserve",
  input: z.object({ serverId: z.string().min(1), runId: z.string().min(1).optional() }),
  output: CheckinStateOutputSchema.nullable(),
});

export const updateCheckinSettingsRpc = defineRpc({
  name: "accounts.checkin.settings.update",
  input: z.object({
    enabled: z.boolean().optional(),
    scheduleTime: z.string().regex(CHECKIN_TIME_REGEX).optional(),
    timezone: z.string().trim().min(1).max(80).optional(),
    accountId: z.string().regex(PROVIDER_ID_REGEX).optional(),
    accountEnabled: z.boolean().optional(),
  }),
  output: CheckinStateOutputSchema,
});

export const runCheckinRpc = defineRpc({
  name: "accounts.checkin.run",
  input: z.object({
    provider: z.string().regex(PROVIDER_ID_REGEX).optional(),
    force: z.boolean().optional(),
    skipDesktop: z.boolean().optional(),
    mode: CheckinModeSchema.optional(),
  }),
  output: z.object({
    results: z.array(AccountCheckinRecordSchema),
    state: CheckinStateOutputSchema,
  }),
});

export const saveFleetCheckinRpc = defineRpc({
  name: "accounts.checkin.fleet.save",
  input: z.object({
    checkedAt: z.string().datetime().optional(),
    hosts: z.array(FleetHostCheckinSnapshotSchema),
  }),
  output: CheckinStateOutputSchema,
});

export const codexQuotaRpc = defineRpc({
  name: "accounts.codex-quota",
  input: z.object({ provider: z.string().regex(PROVIDER_ID_REGEX) }),
  output: CodexQuotaSchema,
});

export const codexPoolMembersRpc = defineRpc({
  name: "accounts.codex-pool-members",
  input: z.object({}),
  output: z.object({ providers: z.array(z.string()) }),
});

export const listAccountsRpc = defineRpc({
  name: "accounts.list",
  input: z.object({
    quick: z.boolean().optional(),
    refreshExpiry: z.boolean().optional(),
  }),
  output: ListAccountsOutputSchema,
});

export const deployAcpKeyRpc = defineRpc({
  name: "accounts.acp.deploy-key",
  input: z.object({
    id: z.string().regex(PROVIDER_ID_REGEX),
    targetId: z.string().min(1).nullable(),
    sourceServerId: z.string().min(1).optional(),
  }),
  output: z.object({}),
});

export const QoderPresetSchema = z.enum(["qoder", "qoder-cn"]);
export type QoderPreset = z.infer<typeof QoderPresetSchema>;

export const QoderBrowserAuthSchema = z.object({
  preset: QoderPresetSchema,
  user: z.string().min(1).max(32_768),
  machineId: z.string().min(1).max(256),
});
export type QoderBrowserAuth = z.infer<typeof QoderBrowserAuthSchema>;

export const QoderExportedAuthSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("pat"),
    preset: QoderPresetSchema,
    tokenEnv: z.string().min(1),
    token: z.string().min(1),
  }),
  z.object({
    kind: z.literal("browser-auth"),
    preset: QoderPresetSchema,
    user: z.string().min(1).max(32_768),
    machineId: z.string().min(1).max(256),
  }),
]);
export type QoderExportedAuth = z.infer<typeof QoderExportedAuthSchema>;

export const exportQoderAuthRpc = defineRpc({
  name: "accounts.qoder.export-auth",
  input: z.object({
    id: z.string().regex(PROVIDER_ID_REGEX),
    sourceServerId: z.string().min(1).optional(),
  }),
  output: QoderExportedAuthSchema,
});

export const importQoderAuthRpc = defineRpc({
  name: "accounts.qoder.import-auth",
  input: z.object({
    id: z.string().regex(PROVIDER_ID_REGEX),
    preset: QoderPresetSchema,
    configDir: z.string().trim().optional(),
    user: z.string().min(1).max(32_768),
    machineId: z.string().min(1).max(256),
  }),
  output: z.object({ ok: z.literal(true) }),
});

export const WORKBUDDY_AUTH_SNAPSHOT_FILENAME = "paseo-auth-snapshot.json";

export const WorkBuddySyncedAuthSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("session"),
    sessionJson: z.string().min(1).max(65_536),
  }),
  z.object({
    kind: z.literal("auth-token"),
    token: z.string().min(1).max(16_384),
  }),
]);
export type WorkBuddySyncedAuth = z.infer<typeof WorkBuddySyncedAuthSchema>;

export const WorkBuddyExportedAuthSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("api-key"),
    tokenEnv: z.literal("CODEBUDDY_API_KEY"),
    token: z.string().min(1),
  }),
  z.object({
    kind: z.literal("session"),
    sessionJson: z.string().min(1).max(65_536),
  }),
  z.object({
    kind: z.literal("auth-token"),
    token: z.string().min(1).max(16_384),
  }),
]);
export type WorkBuddyExportedAuth = z.infer<typeof WorkBuddyExportedAuthSchema>;

export const exportWorkBuddyAuthRpc = defineRpc({
  name: "accounts.workbuddy.export-auth",
  input: z.object({
    id: z.string().regex(PROVIDER_ID_REGEX),
    sourceServerId: z.string().min(1).optional(),
  }),
  output: WorkBuddyExportedAuthSchema,
});

export const importWorkBuddyAuthRpc = defineRpc({
  name: "accounts.workbuddy.import-auth",
  input: z.object({
    id: z.string().regex(PROVIDER_ID_REGEX),
    configDir: z.string().trim().optional(),
    auth: WorkBuddySyncedAuthSchema,
  }),
  output: z.object({ ok: z.literal(true), snapshotPath: z.string().min(1) }),
});

export const MINIMAX_AUTH_SOURCE_SERVER_ENV = "PASEO_MINIMAX_AUTH_SOURCE_SERVER";
export const MINIMAX_AUTH_SOURCE_DIR_ENV = "PASEO_MINIMAX_AUTH_SOURCE_DIR";

export const MiniMaxRegionSchema = z.enum(["cn", "en"]);
export type MiniMaxRegion = z.infer<typeof MiniMaxRegionSchema>;

export const MiniMaxSyncedAuthSchema = z.object({
  kind: z.literal("oauth"),
  region: MiniMaxRegionSchema,
  recordJson: z.string().min(1).max(32_768),
  stateJson: z.string().min(1).max(16_384).optional(),
  sourceDataDir: z.string().trim().optional(),
});
export type MiniMaxSyncedAuth = z.infer<typeof MiniMaxSyncedAuthSchema>;

export const MiniMaxExportedAuthSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("api-key"),
    tokenEnv: z.literal("MINIMAX_API_KEY"),
    token: z.string().min(1),
  }),
  MiniMaxSyncedAuthSchema,
]);
export type MiniMaxExportedAuth = z.infer<typeof MiniMaxExportedAuthSchema>;

export const exportMiniMaxAuthRpc = defineRpc({
  name: "accounts.minimax.export-auth",
  input: z.object({
    id: z.string().regex(PROVIDER_ID_REGEX),
    sourceServerId: z.string().min(1).optional(),
  }),
  output: MiniMaxExportedAuthSchema,
});

export const importMiniMaxAuthRpc = defineRpc({
  name: "accounts.minimax.import-auth",
  input: z.object({
    id: z.string().regex(PROVIDER_ID_REGEX),
    configDir: z.string().trim().optional(),
    auth: MiniMaxSyncedAuthSchema,
  }),
  output: z.object({
    ok: z.literal(true),
    region: MiniMaxRegionSchema,
    credentialPath: z.string().min(1),
  }),
});

export const ANTIGRAVITY_AUTH_SOURCE_SERVER_ENV = "PASEO_ANTIGRAVITY_AUTH_SOURCE_SERVER";
export const ANTIGRAVITY_AUTH_SOURCE_HOME_ENV = "PASEO_ANTIGRAVITY_AUTH_SOURCE_HOME";
export const ANTIGRAVITY_PROVIDER_ID_ENV = "PASEO_ANTIGRAVITY_PROVIDER_ID";

export const AntigravityExportedAuthSchema = z.object({
  tokenJson: z.string().min(1).max(32_768),
  email: z.string().nullable().optional(),
  authMethod: z.string().nullable().optional(),
  sourceHome: z.string().trim().optional(),
});
export type AntigravityExportedAuth = z.infer<typeof AntigravityExportedAuthSchema>;

export const exportAntigravityAuthRpc = defineRpc({
  name: "accounts.antigravity.export-auth",
  input: z.object({
    id: z.string().trim().min(1).optional(),
    sourceServerId: z.string().trim().min(1).optional(),
    antigravityHome: z.string().trim().min(1).optional(),
  }),
  output: AntigravityExportedAuthSchema,
});

export const importAntigravityAuthRpc = defineRpc({
  name: "accounts.antigravity.import-auth",
  input: z.object({
    id: z.string().trim().min(1).optional(),
    antigravityHome: z.string().trim().min(1).optional(),
    sourceServerId: z.string().trim().min(1).optional(),
    sourceHome: z.string().trim().min(1).optional(),
    tokenJson: z.string().min(1).max(32_768),
  }),
  output: z.object({
    ok: z.literal(true),
    email: z.string().nullable().optional(),
  }),
});

export const ClaudeSyncedAuthSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("oauth-token"),
    token: z.string().min(1).max(16_384),
  }),
  z.object({
    kind: z.literal("api-key"),
    apiKey: z.string().min(1).max(16_384),
  }),
  z.object({
    kind: z.literal("credentials"),
    credentialsJson: z.string().min(1).max(65_536),
    accessToken: z.string().min(1).max(16_384).optional(),
  }),
]);
export type ClaudeSyncedAuth = z.infer<typeof ClaudeSyncedAuthSchema>;

export const exportClaudeAuthRpc = defineRpc({
  name: "accounts.claude.export-auth",
  input: z.object({
    id: z.string().trim().min(1),
    sourceServerId: z.string().trim().min(1).optional(),
  }),
  output: ClaudeSyncedAuthSchema,
});

export const importClaudeAuthRpc = defineRpc({
  name: "accounts.claude.import-auth",
  input: z.object({
    id: z.string().trim().min(1),
    configDir: z.string().trim().optional(),
    auth: ClaudeSyncedAuthSchema,
  }),
  output: z.object({
    ok: z.literal(true),
  }),
});

export const saveAccountRpc = defineRpc({
  name: "accounts.save",
  input: SaveAccountInputSchema,
  output: z.object({
    account: ManagedAccountSchema,
    created: z.boolean(),
  }),
});

export const toggleAccountRpc = defineRpc({
  name: "accounts.toggle",
  input: z.object({
    id: z.string().min(1),
    enabled: z.boolean(),
  }),
  output: z.object({ ok: z.literal(true) }),
});

export const deleteAccountRpc = defineRpc({
  name: "accounts.delete",
  input: z.object({
    id: z.string().min(1),
    deleteCredentialsDir: z.boolean().optional(),
  }),
  output: z.object({ ok: z.literal(true) }),
});

export const logoutAccountRpc = defineRpc({
  name: "accounts.logout",
  input: z.object({
    id: z.string().min(1),
  }),
  output: z.object({
    ok: z.literal(true),
    message: z.string(),
  }),
});

export const startLoginRpc = defineRpc({
  name: "accounts.login.start",
  input: z.object({
    id: z.string().min(1),
    method: LoginMethodSchema,
  }),
  output: LoginJobSnapshotSchema,
});

export const pollLoginRpc = defineRpc({
  name: "accounts.login.poll",
  input: z.object({
    jobId: z.string().min(1),
  }),
  output: LoginJobSnapshotSchema,
});

export const submitLoginCodeRpc = defineRpc({
  name: "accounts.login.submit-code",
  input: z.object({
    jobId: z.string().min(1),
    code: z.string().trim().min(1, "Paste the authorization code or full callback URL first"),
  }),
  output: LoginJobSnapshotSchema,
});

export const cancelLoginRpc = defineRpc({
  name: "accounts.login.cancel",
  input: z.object({
    jobId: z.string().min(1),
  }),
  output: z.object({ ok: z.literal(true) }),
});

export const ProxyTestResultSchema = z.object({
  ok: z.boolean(),
  host: z.string(),
  port: z.number(),
  latencyMs: z.number().nullable(),
  message: z.string(),
});
export type ProxyTestResult = z.infer<typeof ProxyTestResultSchema>;

export const testProxyRpc = defineRpc({
  name: "accounts.proxy.test",
  input: z.object({
    proxyUrl: z.string().min(1),
  }),
  output: ProxyTestResultSchema,
});

export const listSshRoutesRpc = defineRpc({
  name: "accounts.routes.list",
  input: z.object({}),
  output: z.object({
    filePath: z.string(),
    routes: z.array(SshSourceRouteSchema),
  }),
});

export const saveSshRouteRpc = defineRpc({
  name: "accounts.routes.save",
  input: SshSourceRouteSchema,
  output: z.object({
    ok: z.literal(true),
    route: SshSourceRouteSchema,
  }),
});

export const deleteSshRouteRpc = defineRpc({
  name: "accounts.routes.delete",
  input: z.object({
    serverId: z.string().min(1),
  }),
  output: z.object({ ok: z.literal(true) }),
});

export const testSshRouteRpc = defineRpc({
  name: "accounts.routes.test",
  input: SshSourceRouteSchema,
  output: SshRouteTestResultSchema,
});

export const DiscoverModelsInputSchema = z.object({
  kind: z.enum(["claude-relay", "codex-relay", "antigravity-relay"]),
  baseUrl: z.string().trim().min(1, "Enter the relay Base URL first"),
  apiKey: z.string().trim().optional(),
  existingProviderId: z.string().trim().optional(),
  proxyUrl: z.string().trim().optional(),
});
export type DiscoverModelsInput = z.infer<typeof DiscoverModelsInputSchema>;

export const DiscoverModelsOutputSchema = z.object({
  models: z.array(ModelEntrySchema),
  sourceUrl: z.string(),
  note: z.string(),
});
export type DiscoverModelsOutput = z.infer<typeof DiscoverModelsOutputSchema>;

export const discoverModelsRpc = defineRpc({
  name: "accounts.models.discover",
  input: DiscoverModelsInputSchema,
  output: DiscoverModelsOutputSchema,
});

export const AntigravityHostSyncResultSchema = z.object({
  serverId: z.string(),
  label: z.string(),
  ok: z.boolean(),
  skipped: z.boolean().optional(),
  detail: z.string(),
});
export type AntigravityHostSyncResult = z.infer<typeof AntigravityHostSyncResultSchema>;

export const AntigravityLocalSyncStatsSchema = z.object({
  reloadedIdle: z.number(),
  queuedRunning: z.number(),
  terminatedOrphanPids: z.number(),
  usageRefreshed: z.boolean(),
});
export type AntigravityLocalSyncStats = z.infer<typeof AntigravityLocalSyncStatsSchema>;

export function isSocksProxyUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return /^socks(?:4a?|5h?):\/\//i.test(raw.trim());
}

export function normalizeProxyAddress(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return PROXY_SCHEME_REGEX.test(trimmed) ? trimmed : `http://${trimmed}`;
}

export function toLoopbackProxyUrl(proxyUrl: string): string {
  try {
    const normalized = normalizeProxyAddress(proxyUrl) ?? proxyUrl;
    const parsed = new URL(normalized);
    const defaultPort = isSocksProxyUrl(normalized)
      ? "1080"
      : parsed.protocol === "https:"
        ? "443"
        : "80";
    const port = parsed.port || defaultPort;
    return `${parsed.protocol}//127.0.0.1:${port}`;
  } catch {
    return proxyUrl;
  }
}

export function mergeNoProxyValues(existing: string | null | undefined, additions: string): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const raw of [existing ?? "", additions]) {
    for (const part of raw.split(",")) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(cleaned);
    }
  }
  return merged.join(",");
}

export function maskSecret(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}***`;
  return `${trimmed.slice(0, 6)}•••${trimmed.slice(-4)}`;
}

export function slugifyProviderId(raw: string, fallbackPrefix: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned && PROVIDER_ID_REGEX.test(cleaned)) {
    return cleaned;
  }
  if (cleaned && /^[0-9]/.test(cleaned)) {
    return `${fallbackPrefix}-${cleaned}`;
  }
  return fallbackPrefix;
}

function portableExecutable(executable: string): string {
  return executable.split(/[\\/]/).pop()!.replace(/\.(exe|cmd|bat)$/i, "");
}

export function isQoderPreset(
  preset: DomesticAcpPreset | null | undefined,
): preset is "qoder" | "qoder-cn" {
  return preset === "qoder" || preset === "qoder-cn";
}

export function isQoderEntryDispatcherPath(
  executable: string | undefined,
  preset?: DomesticAcpPreset | null,
): boolean {
  if (!executable) return false;
  const norm = executable.replaceAll("\\", "/").trim();
  if (preset === "qoder") {
    return /(?:^|\/)\.qoder\/entry\/qoder(?:\.(?:exe|cmd|bat))?$/i.test(norm);
  }
  if (preset === "qoder-cn") {
    return /(?:^|\/)\.qoder-cn\/entry\/qoder-?cn(?:\.(?:exe|cmd|bat))?$/i.test(norm);
  }
  return /(?:^|\/)\.qoder(?:-cn)?\/entry\/qoder(?:-?cn)?(?:\.(?:exe|cmd|bat))?$/i.test(norm);
}

function qoderPackagePreset(value: string) {
  const token = value.trim().toLowerCase();
  return (["qoder", "qoder-cn"] as const).find((preset) => {
    const name = launcher.packages[preset].name.toLowerCase();
    return token === name || (token.startsWith(name + "@") && token.length > name.length + 1);
  });
}

export function isLegacyNpxQoderCommand(command: readonly string[] | undefined): boolean {
  if (!command || command.length < 3) return false;
  const bin = portableExecutable(command[0] ?? "").toLowerCase();
  if (bin !== "npx") return false;
  return command.some((arg) => !!qoderPackagePreset(arg));
}

export const MINIMAX_ACP_PACKAGE_VERSION = launcher.packages["minimax-code"].version;
export const MINIMAX_ACP_PACKAGE_COMMAND = [
  "npx",
  "-y",
  "-p",
  packageSpec("minimax-code"),
  ...presets["minimax-code"].defaultCommand,
] as const;

export function isMiniMaxPackageCommand(command: readonly string[]): boolean {
  const args = presets["minimax-code"].defaultCommand;
  const packagePrefix = launcher.packages["minimax-code"].name + "@";
  return (
    command.length === 4 + args.length &&
    canonicalAcpProgram(command[0]) === "npx" &&
    command[1] === "-y" &&
    (command[2] === "-p" || command[2] === "--package") &&
    command[3]?.startsWith(packagePrefix) &&
    /^[0-9.]+$/.test(command[3].slice(packagePrefix.length)) &&
    args.every((arg, index) => arg === command[index + 4])
  );
}

export function domesticActionCommand(
  preset: DomesticAcpPreset,
  action: "login" | "logout",
  options?: { isWindows?: boolean },
): string[] {
  const nodeBin = options?.isWindows ? "node.exe" : "node";
  return [nodeBin, "--input-type=module", "-e", domesticBootstrap, preset, action];
}

export function usesCopiedMiniMaxLogin(command: readonly string[] | undefined): boolean {
  return usesCopiedLogin(command, "minimax-code");
}

export function usesCopiedLogin(
  command: readonly string[] | undefined,
  preset: "minimax-code" | "workbuddy",
): boolean {
  if (
    command?.length !== 5 ||
    canonicalAcpProgram(command[0]) !== "node" ||
    command[2] !== "-e" ||
    command[4] !== preset
  ) return false;

  return command[1] === "--input-type=module"
    ? command[3].includes("PASEO_ACCOUNT_LOGIN")
    : command[1].startsWith("--import=data:text/javascript;base64,") && command[3] === "0";
}

export function miniMaxLoginCommand(
  command: readonly string[],
  isolatedDir: string | null,
  windows: boolean,
): string {
  const quote = (value: string) =>
    windows
      ? "'" + value.replaceAll("'", "''") + "'"
      : "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const argv = [...command, "login"].map(quote).join(" ");
  if (windows)
    return `${isolatedDir ? `$env:MINIMAX_DATA_DIR = ${quote(isolatedDir)}; ` : ""}& ${argv}`;
  return `${isolatedDir ? `MINIMAX_DATA_DIR=${quote(isolatedDir)} ` : ""}${argv}`;
}

export function domesticAccountDirectory(id: string) {
  // ~/.minimax-code contains the installed CLI and its releases.
  return id === "minimax-code" ? ".minimax-code-account" : `.${id}`;
}

export function isManagedDomesticPreset(preset: DomesticAcpPreset | null | undefined) {
  return !!preset && launcher.managedPresets.includes(preset);
}

export function isWorkBuddyPreset(
  preset: DomesticAcpPreset | null | undefined,
): preset is "workbuddy" | "codebuddy" {
  return preset === "workbuddy" || preset === "codebuddy";
}

export function isMiniMaxPreset(
  preset: DomesticAcpPreset | null | undefined,
): preset is "minimax-code" {
  return preset === "minimax-code";
}

export function isDomesticBootstrapCommand(
  command: readonly string[] | undefined,
  preset?: DomesticAcpPreset | null,
): boolean {
  if (!command || command.length !== 5) return false;
  const bin = portableExecutable(command[0] ?? "").toLowerCase();
  if (bin !== "node") return false;
  if (command[1] !== "--input-type=module" || command[2] !== "-e") return false;
  if (typeof command[3] !== "string" || !command[3].includes("domestic-launcher.mjs")) return false;
  return preset ? command[4] === preset : isManagedDomesticPreset(command[4] as DomesticAcpPreset);
}

export function domesticLaunchCommand(
  command: string[],
  preset: DomesticAcpPreset,
  options?: { isWindows?: boolean },
): string[] {
  if (!isManagedDomesticPreset(preset)) return command;
  const nodeBin = options?.isWindows ? "node.exe" : "node";
  if (isDomesticBootstrapCommand(command, preset)) {
    return [nodeBin, "--input-type=module", "-e", domesticBootstrap, preset];
  }
  const standard = DOMESTIC_ACP_PRESETS[preset].defaultCommand;
  if (isQoderPreset(preset) && isLegacyNpxQoderCommand(command)) {
    const normalized = normalizePortableAcpCommand(command, preset);
    if (JSON.stringify(normalized.slice(1)) === JSON.stringify(standard.slice(1))) {
      return [nodeBin, "--input-type=module", "-e", domesticBootstrap, preset];
    }
  }
  const executable = command[0]?.replaceAll("\\", "/") ?? "";
  const officialPath =
    (preset === "workbuddy" && /WorkBuddy(?:\.app)?\/.*\/cli\/bin\/codebuddy(?:\.cmd)?$/i.test(executable)) ||
    (isQoderPreset(preset) && isQoderEntryDispatcherPath(executable, preset));
  const matches = (officialPath || !executable.includes("/")) && canonicalAcpProgram(executable) === standard[0] &&
    JSON.stringify(command.slice(1)) === JSON.stringify(standard.slice(1));
  const miniMaxPackage = preset === "minimax-code" && isMiniMaxPackageCommand(command);
  const bareZcode =
    preset === "zcode" &&
    !executable.includes("/") &&
    canonicalAcpProgram(executable) === "zcode-acp-server" &&
    command.length === 2 &&
    command[1] === "server";
  return matches || miniMaxPackage || bareZcode ? [nodeBin, "--input-type=module", "-e", domesticBootstrap, preset] : command;
}

export function normalizePortableAcpCommand(
  command: readonly string[],
  preset?: DomesticAcpPreset | null,
): string[] {
  if (preset && isDomesticBootstrapCommand(command, preset)) {
    return [...DOMESTIC_ACP_PRESETS[preset].defaultCommand];
  }
  if (command.length === 0) return [];
  if (isLegacyNpxQoderCommand(command)) {
    const pkgIdx = command.findIndex((arg) => !!qoderPackagePreset(arg));
    const bin =
      preset === "qoder-cn" || qoderPackagePreset(command[pkgIdx] ?? "") === "qoder-cn"
        ? "qodercn"
        : "qoder";
    const tail = pkgIdx >= 0 ? command.slice(pkgIdx + 1) : ["--acp"];
    return [bin, ...(tail.length > 0 ? tail : ["--acp"])];
  }
  if (isQoderPreset(preset) && command.length === 1) {
    return [command[0]!, "--acp"];
  }
  return [...command];
}

export function canonicalAcpProgram(executable: string): string {
  const base = portableExecutable(executable).toLowerCase();
  if (base === "qodercli") return "qoder";
  if (base === "qoderclicn") return "qodercn";
  return base;
}

function hostPathArgument(arg: string) {
  return /^(?:(--?[\w-]+)=)?((?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/).*)$/.exec(arg);
}

export function deploymentCommand(
  source: string[],
  previous?: string[],
  preset?: DomesticAcpPreset | null,
): string[] {
  const normalizedSource = normalizePortableAcpCommand(source, preset);
  const [executable, ...args] = normalizedSource;
  const effectivePrevious =
    previous &&
    (isLegacyNpxQoderCommand(previous) ||
      (isQoderPreset(preset) && isQoderEntryDispatcherPath(previous[0], preset)))
      ? undefined
      : previous;
  const targetExe = effectivePrevious?.[0];
  const name = portableExecutable(executable ?? "");
  if (!name || name === "." || name === "..") throw new Error("Enter a valid ACP executable name.");
  const sameProgram =
    Boolean(targetExe) && canonicalAcpProgram(targetExe!) === canonicalAcpProgram(name);
  // Old copies can have exactly the absolute command of the source.
  const command = [sameProgram && targetExe !== executable ? targetExe! : name];
  for (const [index, arg] of args.entries()) {
    const pathArg = hostPathArgument(arg);
    if (!pathArg) {
      command.push(arg);
      continue;
    }
    const targetArg = sameProgram && effectivePrevious?.[index + 1];
    const targetPath = targetArg && hostPathArgument(targetArg);
    if (!targetPath || targetArg === arg || targetPath[1] !== pathArg[1] ||
      targetPath[2].split(/[\\/]/).pop() !== pathArg[2].split(/[\\/]/).pop() ||
      (index > 0 && args[index - 1].startsWith("-") && effectivePrevious?.[index] !== args[index - 1])) {
      throw new Error("Launch arguments contain a source-host path. Configure the matching script or file path on the target host first, then retry deployment.");
    }
    command.push(targetArg);
  }
  return command;
}

export function formatCommandString(argv: readonly string[]): string {
  return argv.map((arg) => {
    if (arg && !/[\s'"]/.test(arg)) return arg;
    return "'" + arg.replace(/'/g, "'\"'\"'") + "'";
  }).join(" ");
}

export function tokenizeCommandString(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      started = true;
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    started = true;
    current += ch;
  }
  if (started) tokens.push(current);
  return tokens;
}

export function parseModelsText(text: string): ModelEntry[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const seen = new Set<string>();
  const models: ModelEntry[] = [];
  for (const line of lines) {
    const [rawId, rawLabel] = line.split("|").map((part) => part.trim());
    if (!rawId || seen.has(rawId)) continue;
    seen.add(rawId);
    models.push({
      id: rawId,
      label: rawLabel && rawLabel.length > 0 ? rawLabel : rawId,
      ...(models.length === 0 ? { isDefault: true } : {}),
    });
  }
  return models;
}

export function formatModelsText(models: readonly ModelEntry[]): string {
  return models
    .map((model) =>
      model.label && model.label !== model.id ? `${model.id} | ${model.label}` : model.id,
    )
    .join("\n");
}

export function formatDiscoveredModelLabel(modelId: string, rawName?: string): string {
  const trimmedName = rawName?.trim();
  if (trimmedName && trimmedName !== modelId) return trimmedName;
  return modelId;
}

export function parseDiscoveredModelsPayload(
  payload: unknown,
  kind: "claude-relay" | "codex-relay" | "antigravity-relay",
): ModelEntry[] {
  let rawItems: unknown[] = [];
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (payload && typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.data)) rawItems = rec.data;
    else if (Array.isArray(rec.models)) rawItems = rec.models;
  }

  const seen = new Set<string>();
  const models: ModelEntry[] = [];
  for (const item of rawItems) {
    let id = "";
    let rawLabel: string | undefined;
    if (typeof item === "string") {
      id = item.trim();
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      if (typeof rec.id === "string") id = rec.id.trim();
      else if (typeof rec.name === "string") id = rec.name.trim();
      if (typeof rec.display_name === "string") rawLabel = rec.display_name;
      else if (typeof rec.label === "string") rawLabel = rec.label;
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: formatDiscoveredModelLabel(id, rawLabel),
    });
  }

  const scoreModel = (id: string): number => {
    const lower = id.toLowerCase();
    if (kind === "antigravity-relay") {
      if (lower.includes("gemini")) return 0;
      if (lower.includes("claude")) return 1;
      if (lower.includes("gpt")) return 2;
      return 3;
    }
    if (kind === "claude-relay") {
      if (lower.includes("claude")) return 0;
      if (lower.includes("sonnet") || lower.includes("opus") || lower.includes("haiku")) return 1;
      return 2;
    }
    if (lower.includes("codex")) return 0;
    if (lower.startsWith("gpt-")) return 1;
    if (/^o[1-9]/.test(lower)) return 2;
    return 3;
  };

  models.sort((a, b) => scoreModel(a.id) - scoreModel(b.id) || a.id.localeCompare(b.id));
  return enrichModelsWithThinkingOptions(models, kind);
}
