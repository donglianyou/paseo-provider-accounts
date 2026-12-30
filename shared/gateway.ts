import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

import {
  bounds,
  channels,
  integer,
  type AccessProfile,
  profileSchema,
  tuningSchema,
} from "./access-config";
export { channels, type Channel } from "./access-config";

const channelList = z.array(z.enum(channels)).min(1).max(channels.length);
const modelList = z
  .array(z.string().min(1).max(bounds.input.modelChars))
  .min(1)
  .max(bounds.limits.models.max);
const origin = z
  .string()
  .max(bounds.input.originChars)
  .refine((value) => {
    try {
      if (/^chrome-extension:\/\/[a-p]{32}$/.test(value)) return true;
      const url = new URL(value);
      return (
        !value.includes("*") &&
        url.origin === value &&
        (url.protocol === "https:" ||
          (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
      );
    } catch {
      return false;
    }
  });
export const gatewaySettings = z.object({
  enabled: z.boolean(),
  port: integer(bounds.port),
  concurrency: integer(bounds.limits.concurrency),
  timeout: integer(bounds.limits.timeout),
  rpm: integer(bounds.limits.rpm),
  origins: z.array(origin).max(bounds.limits.origins.max),
  tuning: tuningSchema.partial().optional(),
  hosts: z
    .array(z.string().min(1).max(bounds.input.hostChars))
    .max(bounds.limits.hosts.max)
    .optional(),
  models: z.array(z.string().min(1).max(bounds.input.modelChars)).max(bounds.limits.models.max),
});
export type GatewaySettings = z.infer<typeof gatewaySettings>;
export const keyInfo = z.object({
  id: z.string(),
  name: z.string(),
  agents: z.boolean(),
  created: z.number(),
  channels: channelList.optional(),
  models: modelList.optional(),
  expiresAt: z.number().int().positive().optional(),
});
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status"), cached: z.boolean().optional() }),
  z.object({ action: z.literal("save"), settings: gatewaySettings }),
  z.object({
    action: z.literal("issue"),
    name: z.string().trim().min(1).max(bounds.input.nameChars),
    agents: z.boolean(),
    channels: channelList.optional(),
    models: modelList.optional(),
    days: z.number().int().min(1).max(bounds.input.keyDays).optional(),
  }),
  z.object({ action: z.literal("revoke"), id: z.string().min(1) }),
]);
const output = z.object({
  settings: gatewaySettings,
  running: z.boolean(),
  profile: profileSchema.optional(),
  configIssue: z.enum(["file", "limits"]).optional(),
  publicUrl: z.string().optional(),
  proxyMode: z.boolean().optional(),
  problem: z.enum(["port", "storage", "catalog"]).nullable(),
  keys: z.array(keyInfo.extend({ calls: z.number().optional(), lastUsed: z.number().optional() })),
  secret: z.string().optional(),
  routes: z.array(
    z.object({
      id: z.string(),
      hostId: z.string().optional(),
      kind: z.enum(["agent", "openai", "anthropic"]),
    }),
  ),
  metrics: z.object({
    active: z.number(),
    success: z.number(),
    failed: z.number(),
    lastMs: z.number(),
    lastStatus: z.number(),
  }),
});
export type GatewayCommand = z.infer<typeof input>;
export type GatewayState = z.infer<typeof output>;
export const gatewayRpc = defineRpc({ name: "accounts.gateway", input, output });

export function withinLimits(settings: GatewaySettings, profile: AccessProfile) {
  const { limits } = profile;
  return (
    settings.concurrency <= limits.concurrency &&
    settings.rpm <= limits.rpm &&
    settings.timeout <= limits.timeout &&
    settings.models.length <= limits.models &&
    settings.origins.length <= limits.origins &&
    (settings.hosts?.length ?? 0) <= limits.hosts
  );
}
