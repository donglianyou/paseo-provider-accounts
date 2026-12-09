import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { exportClaudeAuth, importClaudeAuth } from "./claude-auth-sync";

test("deploying Claude browser credentials replaces stale settings credentials", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "paseo-claude-sync-"));
  try {
    const sourceDir = path.join(home, "source");
    const targetDir = path.join(home, "target");
    await Promise.all([mkdir(sourceDir), mkdir(targetDir)]);
    const settings = path.join(targetDir, "settings.json");
    const credentials = { claudeAiOauth: { accessToken: "test-access", refreshToken: "test-refresh" } };
    await Promise.all([
      writeFile(path.join(sourceDir, ".credentials.json"), JSON.stringify(credentials)),
      writeFile(settings, JSON.stringify({
        apiKeyHelper: "old-helper", permissions: { allow: [] },
        env: { ANTHROPIC_BASE_URL: "https://old.example", CLAUDE_CODE_OAUTH_TOKEN: "old-token", EDITOR: "vi" },
      })),
    ]);
    const paseo = { config: { get: async () => ({
      config: { providers: { "claude-source": { extends: "claude", env: { CLAUDE_CONFIG_DIR: sourceDir } } } },
    }) } } as unknown as Parameters<typeof exportClaudeAuth>[0];
    const auth = await exportClaudeAuth(paseo, { id: "claude-source" });
    expect(auth.kind).toBe("credentials");
    await importClaudeAuth(paseo, { id: "claude-target", configDir: targetDir, auth });
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ permissions: { allow: [] }, env: { EDITOR: "vi" } });
    expect(JSON.parse(await readFile(path.join(targetDir, ".credentials.json"), "utf8"))).toEqual(credentials);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
