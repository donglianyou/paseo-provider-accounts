import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import {
  bounds,
  defaultProfile,
  defaultTuning,
  integer,
  limitSchema,
  localGateway,
  profileSchema,
  httpSchema,
  defaultHttp,
  tuningSchema,
} from "../shared/access-config";
import { gatewaySettings, withinLimits, type GatewaySettings } from "../shared/gateway";
import { PROVIDER_ID_REGEX } from "../shared/contracts";
import { gatewayDeployment } from "./gateway-access";

const adapter = z
  .object({
    protocol: z.enum(["openai", "anthropic"]),
    auth: z.enum(["bearer", "x-api-key"]),
  })
  .strict();
export type ProviderAdapters = Record<string, z.infer<typeof adapter>>;
const localConfig = z
  .object({
    version: z.literal(1).optional(),
    publicUrl: z.string().optional(),
    proxyMode: z.boolean().optional(),
    port: integer(bounds.port).optional(),
    workspace: profileSchema.shape.workspace.optional(),
    service: gatewaySettings
      .pick({ concurrency: true, timeout: true, rpm: true })
      .partial()
      .strict()
      .optional(),
    limits: limitSchema.partial().optional(),
    tuning: tuningSchema.partial().optional(),
    http: httpSchema.partial().optional(),
    keyDays: profileSchema.shape.keyDays.optional(),
    defaultDays: profileSchema.shape.defaultDays.optional(),
    clientSource: profileSchema.shape.clientSource.optional(),
    providers: z.record(z.string().regex(PROVIDER_ID_REGEX), adapter).optional(),
  })
  .strict();
type LocalConfig = z.infer<typeof localConfig>;

function resolveProfile(config: LocalConfig, env: NodeJS.ProcessEnv) {
  const days = [...new Set(config.keyDays ?? defaultProfile.keyDays)];
  const fallback = days.includes(defaultProfile.defaultDays) ? defaultProfile.defaultDays : days[0];
  const profile = profileSchema.parse({
    limits: { ...defaultProfile.limits, ...config.limits },
    initialTuning: { ...defaultTuning, ...config.tuning },
    workspace: config.workspace ?? defaultProfile.workspace,
    keyDays: days,
    defaultDays: config.defaultDays ?? fallback,
    clientSource: config.clientSource ?? defaultProfile.clientSource,
    pinnedPort:
      env.PASEO_ACCOUNTS_PORT === undefined
        ? config.port
        : integer(bounds.port).parse(Number(env.PASEO_ACCOUNTS_PORT)),
  });
  if (!days.includes(profile.defaultDays)) throw Error("Unknown key duration");
  const source = new URL(profile.clientSource);
  if (
    source.protocol !== "https:" ||
    source.username ||
    source.password ||
    source.search ||
    source.hash
  )
    throw Error("Invalid client source");
  return profile;
}

export function resolveAccessConfig(input: unknown, env: NodeJS.ProcessEnv) {
  const config = localConfig.parse(input);
  const profile = resolveProfile(config, env);
  const http = httpSchema.parse({ ...defaultHttp, ...config.http });
  if (http.headersMs > http.uploadMs) throw Error("Header timeout must not exceed upload timeout");
  const url = env.PASEO_ACCOUNTS_PUBLIC_URL ?? config.publicUrl;
  const proxy = env.PASEO_ACCOUNTS_PROXY ?? (config.proxyMode ? "1" : "0");
  if (!["1", "0"].includes(proxy)) throw Error("Invalid proxy mode");
  const deployment = gatewayDeployment({
    PASEO_ACCOUNTS_PUBLIC_URL: url,
    PASEO_ACCOUNTS_PROXY: proxy,
  });
  if ((url || proxy === "1") && !deployment.publicUrl)
    throw Error("A valid HTTPS root is required");
  const tuning = profile.initialTuning;
  const initial: GatewaySettings = {
    enabled: false,
    port: profile.pinnedPort ?? localGateway.port,
    concurrency: Math.min(bounds.service.concurrency, profile.limits.concurrency),
    rpm: Math.min(bounds.service.rpm, profile.limits.rpm),
    timeout: Math.min(bounds.service.timeout, profile.limits.timeout),
    ...config.service,
    models: [],
    origins: [],
    tuning,
  };
  if (!withinLimits(initial, profile)) throw Error("Initial settings exceed configured limits");
  return {
    initial,
    profile,
    http,
    deployment,
    restrictDays: config.keyDays !== undefined,
    providers: config.providers ?? {},
  };
}
export interface CatalogConfig {
  workspace: string;
  peerDeadline: number;
  agentTimeoutMs: number;
  providers: ProviderAdapters;
}
export const catalogDefaults: CatalogConfig = {
  workspace: defaultProfile.workspace,
  peerDeadline: defaultTuning.peerDeadline,
  agentTimeoutMs: defaultProfile.limits.timeout * 1000,
  providers: {},
};
export type AccessConfig = ReturnType<typeof resolveAccessConfig>;

export async function readAccessConfig(stateFile: string, env: NodeJS.ProcessEnv) {
  const override = env.PASEO_ACCOUNTS_CONFIG?.trim();
  if (override && !isAbsolute(override))
    throw Error("Access configuration must use an absolute path");
  const path = override || join(dirname(stateFile), "access-config.json");
  let input: unknown = {};
  try {
    input = JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
  } catch (error) {
    if (override || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return resolveAccessConfig(input, env);
}

export function effectiveSettings(
  config: AccessConfig,
  input: GatewaySettings,
  previous = config.initial,
) {
  return gatewaySettings.parse({
    ...input,
    hosts: input.hosts ?? previous.hosts,
    port: config.profile.pinnedPort ?? input.port,
    tuning: { ...config.initial.tuning, ...previous.tuning, ...input.tuning },
  });
}
