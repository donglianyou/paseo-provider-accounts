import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  canonicalAcpProgram,
  classifyProviderMeta,
  deploymentCommand,
  domesticLaunchCommand,
  normalizePortableAcpCommand,
  resolveAcpEnvironment,
} from "../shared/contracts";
import type { RawProviderConfig } from "./accounts";

function account(config: RawProviderConfig | undefined, id: string) {
  if (config?.extends !== "acp" || !config.command?.length) {
    throw new Error("Matching ACP account was not found.");
  }
  const preset = classifyProviderMeta(id, config).domesticPreset;
  if (!preset) throw new Error("This account does not have an ACP key configured.");
  const env = config.env ?? {};
  const managed = domesticLaunchCommand(config.command, preset);
  const normalizedCommand = normalizePortableAcpCommand(managed, preset);
  const { tokenEnv } = resolveAcpEnvironment(preset, normalizedCommand, env);
  if (!tokenEnv) throw new Error("Set the API key environment variable name on the source account first.");
  const executable = canonicalAcpProgram(normalizedCommand[0]!);
  return { env, preset, tokenEnv, executable, command: normalizedCommand };
}

// This RPC accepts only an account ID and a registered destination. The selected
// provider owns the key name and location. Secret values never enter its response.
export async function deployAcpKey(
  paseo: PluginHandlerContext["paseo"],
  id: string,
  targetId: string | null,
  sourceServerId?: string,
) {
  if (!targetId && !sourceServerId) throw new Error("Choose a different host as the source or target.");
  const remote = sourceServerId ? await paseo.hosts.client(sourceServerId) : null;
  const { config } = await (remote ?? paseo).config.get().finally(async () => { await remote?.dispose(); });
  const source = account(config.providers?.[id] as RawProviderConfig | undefined, id);
  let key: string | undefined = source.env[source.tokenEnv];
  if (!remote && !key && source.executable === "dsh" && source.tokenEnv === "DEEPSEEK_API_KEY") {
    const home = source.env.DSH_HOME || process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
    key = parseEnv(await readFile(path.join(home, ".env"), "utf8").catch(() => ""))[source.tokenEnv];
  }
  if (!key?.trim()) throw new Error("The source account has no model API key to deploy. Enter an API key or use target-host sign-in.");

  const target = targetId ? await paseo.hosts.client(targetId).catch(() => {
    throw new Error("The source host cannot connect to this target. Register the target on the source host or enter an API key in the deploy form.");
  }) : null;
  const destinationClient = target ?? paseo;
  try {
    const { config: targetConfig } = await destinationClient.config.get();
    const destination = account(targetConfig.providers?.[id] as RawProviderConfig | undefined, id);
    if (
      destination.preset !== source.preset ||
      destination.executable !== source.executable ||
      destination.tokenEnv !== source.tokenEnv ||
      JSON.stringify(destination.command.slice(1)) !==
        JSON.stringify(deploymentCommand(source.command, destination.command, source.preset).slice(1))
    ) {
      throw new Error("The target account's command or API key variable differs from the source. Check its configuration.");
    }
    await destinationClient.config.patch({ providers: { [id]: { env: { [destination.tokenEnv]: key } } } })
      .catch(() => { throw new Error("Failed to save the model API key on the target host."); });
  } finally {
    await target?.dispose();
  }
}
