import { readFile } from "node:fs/promises";
import { asStringRecord } from "./accounts";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { ClaudeSyncedAuthSchema, type ClaudeSyncedAuth } from "../shared/contracts";
import { CLAUDE_AUTH_EXPORT_SCRIPT, CLAUDE_AUTH_HYDRATE_SCRIPT } from "../shared/claude-auth-scripts";

type PaseoApi = PluginHandlerContext["paseo"];

const requireNode = createRequire(path.join(os.homedir(), "package.json"));

function runAuthScript(script: string, payload: unknown): unknown {
  return new Function("require", "payload", script)(requireNode, payload);
}

export async function exportClaudeAuth(
  paseo: PaseoApi,
  input: { id: string; sourceServerId?: string },
): Promise<ClaudeSyncedAuth> {
  if (input.sourceServerId) {
    const localServerId = await readFile(
      path.join(process.env.PASEO_HOME || path.join(os.homedir(), ".paseo"), "server-id"), "utf8",
    );
    if (localServerId.trim() !== input.sourceServerId) {
      throw new Error("Export Claude sign-in from the selected source host.");
    }
  }
  const { config } = await paseo.config.get();
  const provider = config.providers?.[input.id];
  if (input.id !== "claude" && provider?.extends !== "claude") {
    throw new Error("The selected provider is not a Claude account.");
  }
  const env = asStringRecord(provider?.env);
  return ClaudeSyncedAuthSchema.parse(runAuthScript(CLAUDE_AUTH_EXPORT_SCRIPT, {
    configDir: env?.CLAUDE_CONFIG_DIR || (input.id === "claude" ? "" : `~/.${input.id}`),
    builtin: input.id === "claude",
    env: { CLAUDE_CODE_OAUTH_TOKEN: env?.CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY: env?.ANTHROPIC_API_KEY,
      ANTHROPIC_BASE_URL: env?.ANTHROPIC_BASE_URL },
  }));
}

export async function importClaudeAuth(
  paseo: PaseoApi,
  input: { id: string; configDir?: string; auth: ClaudeSyncedAuth },
): Promise<{ ok: true }> {
  if (!/^[a-z][a-z0-9-]*$/.test(input.id)) throw new Error("Invalid Claude provider ID.");
  const { config } = await paseo.config.get();
  const configDir = input.configDir || asStringRecord(config.providers?.[input.id]?.env).CLAUDE_CONFIG_DIR ||
    (input.id === "claude" ? "" : `~/.${input.id}`);
  runAuthScript(CLAUDE_AUTH_HYDRATE_SCRIPT, { configDir, auth: ClaudeSyncedAuthSchema.parse(input.auth) });
  return { ok: true };
}
