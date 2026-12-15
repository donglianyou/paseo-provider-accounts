import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RawProviderConfig } from "./accounts";

export async function readProvidersFromDisk(
  paseoHome: string,
): Promise<Record<string, RawProviderConfig>> {
  const raw = await readFile(path.join(paseoHome, "config.json"), "utf8");
  const parsed = JSON.parse(raw) as {
    agents?: { providers?: Record<string, RawProviderConfig> };
    providers?: Record<string, RawProviderConfig>;
  };
  return parsed?.agents?.providers ?? parsed?.providers ?? {};
}

export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}
