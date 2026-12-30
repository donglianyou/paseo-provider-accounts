import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const origin = z
  .string()
  .max(300)
  .refine((value) => {
    try {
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
  models: z.array(z.string().min(1).max(512)).max(2048),
});
export type GatewaySettings = z.infer<typeof gatewaySettings>;
export const keyInfo = z.object({
  id: z.string(),
  name: z.string(),
  agents: z.boolean(),
  created: z.number(),
});
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status") }),
  z.object({ action: z.literal("save"), settings: gatewaySettings }),
  z.object({
    action: z.literal("issue"),
    name: z.string().trim().min(1).max(48),
    agents: z.boolean(),
  }),
  z.object({ action: z.literal("revoke"), id: z.string().min(1) }),
]);
const output = z.object({
  settings: gatewaySettings,
  running: z.boolean(),
  problem: z.enum(["port", "storage", "catalog"]).nullable(),
  keys: z.array(keyInfo),
  secret: z.string().optional(),
  routes: z.array(z.object({ id: z.string(), kind: z.enum(["agent", "openai", "anthropic"]) })),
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
