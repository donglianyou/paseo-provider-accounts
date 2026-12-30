import { z } from "zod";
import access from "./access.json";
import defaults from "./access-defaults.json";
import { clientSource } from "./project";

export const channelProfiles = access.channels;
export type Channel = keyof typeof channelProfiles;
export const channels = Object.keys(channelProfiles) as Channel[];
export const localGateway = access.local;
export const clientDefaults = access.clients;
export const bounds = defaults;
export const serviceFields = ["port", "concurrency", "timeout", "rpm"] as const;
export type ServiceField = (typeof serviceFields)[number];
export type TuningField = keyof typeof defaults.tuning;
export const tuningFields = Object.keys(defaults.tuning) as TuningField[];
interface Range {
  min: number;
  max: number;
}
type NumericRanges = Record<string, Range & { initial: number }>;
export function integer({ min, max }: Range) {
  return z.number().int().min(min).max(max);
}
function schema<T extends NumericRanges>(fields: T) {
  const entries = Object.entries(fields).map(([name, range]) => [name, integer(range)]);
  return z.object(Object.fromEntries(entries) as { [P in keyof T]: z.ZodNumber }).strict();
}
function initial<T extends NumericRanges>(fields: T) {
  return Object.fromEntries(
    Object.entries(fields).map(([name, range]) => [name, range.initial]),
  ) as Record<keyof T, number>;
}
export const httpSchema = schema(defaults.http);
export const defaultHttp = httpSchema.parse(initial(defaults.http));
export const tuningSchema = schema(defaults.tuning);
export const limitSchema = schema(defaults.limits);
export const defaultLimits = limitSchema.parse(initial(defaults.limits));
export const defaultTuning = tuningSchema.parse(initial(defaults.tuning));
export const lifetime = z.number().int().nonnegative().max(defaults.input.keyDays);
export const profileSchema = z.object({
  limits: limitSchema,
  initialTuning: tuningSchema,
  workspace: z
    .string()
    .trim()
    .min(1)
    .max(defaults.input.workspaceChars)
    .regex(/^[\p{L}\p{N}_-]+$/u),
  keyDays: z.array(lifetime).min(1).max(defaults.input.durationChoices),
  defaultDays: lifetime,
  clientSource: z.string().url(),
  pinnedPort: integer(defaults.port).optional(),
});
export type AccessProfile = z.infer<typeof profileSchema>;
export const defaultProfile: AccessProfile = profileSchema.parse({
  limits: defaultLimits,
  initialTuning: defaultTuning,
  workspace: defaults.workspace,
  keyDays: defaults.keyDays,
  defaultDays: defaults.defaultDays,
  clientSource,
});
export function fieldRange(name: ServiceField | TuningField, profile: AccessProfile): Range {
  if (name === "port") return defaults.port;
  if (name in defaults.tuning) return defaults.tuning[name as TuningField];
  const service = name as Exclude<ServiceField, "port">;
  return { min: defaults.limits[service].min, max: profile.limits[service] };
}
export function channelAddress(channel: Channel, root: string) {
  const definition = channelProfiles[channel];
  if (definition.protocol === "native") return root + definition.prefix + "/v1";
  if (definition.protocol === "mcp") return root + definition.prefix;
  return root;
}
export function localAddress(port: number) {
  return "http://" + localGateway.host + ":" + port;
}
