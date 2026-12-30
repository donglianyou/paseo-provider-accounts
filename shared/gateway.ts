import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const channels = ["api", "mcp", "acp", "sdk", "desktop", "extension"] as const;
export type Channel = (typeof channels)[number];
const channelList = z.array(z.enum(channels)).min(1).max(channels.length);
const modelList = z.array(z.string().min(1).max(512)).min(1).max(2048);
const origin = z
  .string()
  .max(300)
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
  port: z.number().int().min(1024).max(65535),
  concurrency: z.number().int().min(1).max(32),
  timeout: z.number().int().min(5).max(600),
  rpm: z.number().int().min(1).max(3000),
  origins: z.array(origin).max(32),
  hosts: z.array(z.string().min(1).max(200)).max(12).optional(),
  models: z.array(z.string().min(1).max(512)).max(2048),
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
    name: z.string().trim().min(1).max(48),
    agents: z.boolean(),
    channels: channelList.optional(),
    models: modelList.optional(),
    days: z.number().int().min(1).max(365).optional(),
  }),
  z.object({ action: z.literal("revoke"), id: z.string().min(1) }),
]);
const output = z.object({
  settings: gatewaySettings,
  running: z.boolean(),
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
