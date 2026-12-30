import vendorEndpoints from "../shared/vendor-endpoints.json";
import { stat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { parseSimpleYaml } from "./simple-yaml";
import { z } from "zod";

export async function inspectDeepSeekHarness(
  command: string[] | undefined,
  env: Record<string, string>,
  isolatedDir: string | null,
) {
  if (!/(?:^|[\\/])dsh(?:\.exe|\.cmd)?$/i.test(command?.[0] ?? "")) return null;
  const home =
    isolatedDir || env.DSH_HOME || process.env.DSH_HOME || path.join(env.HOME || homedir(), ".dsh");
  let settings: Record<string, string | undefined> = {};
  let storedKey: string | undefined;
  try {
    const file = path.join(home, ".credentials.yaml");
    const info = await stat(file);
    if (info.size > 1024 * 1024 || (process.platform !== "win32" && info.mode & 0o077)) return null;
    const store = z
      .object({
        version: z.literal(1),
        refs: z.record(z.string(), z.string()).optional(),
      })
      .safeParse(parseSimpleYaml(await readFile(file, "utf8")));
    if (!store.success) return null;
    storedKey = store.data.refs?.DEEPSEEK_API_KEY;
  } catch (error) {
    // The CLI gives this store priority over environment variables and legacy .env files.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  try {
    const f = path.join(home, ".env");
    if ((await stat(f)).size > 65536) return null;
    settings = parseEnv(await readFile(f, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  const apiKey = storedKey || env.DEEPSEEK_API_KEY || settings.DEEPSEEK_API_KEY;
  if (!apiKey) return null;
  return {
    apiKey,
    baseUrl: env.DEEPSEEK_BASE_URL || settings.DEEPSEEK_BASE_URL || vendorEndpoints.deepseek.api,
  };
}
