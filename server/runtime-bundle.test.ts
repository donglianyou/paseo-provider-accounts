import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { remoteReset } from "../shared/remote-node";
import { gunzipSync } from "node:zlib";
import { beforeEach, describe, expect, test } from "vitest";
import {
  RUNTIME_LAUNCHER_FILES,
  buildRuntimeBundle,
  clearRuntimeBundleCache,
  ensureLocalStandaloneRuntime,
} from "./runtime-bundle";

describe("buildRuntimeBundle", () => {
  beforeEach(() => {
    clearRuntimeBundleCache();
  });

  test("bundles all standalone launcher files including domestic-launcher.mjs with deterministic version hash", async () => {
    const fakePaseo = {
      config: {
        get: async () => ({ config: {} }),
      },
    } as Parameters<typeof buildRuntimeBundle>[0];

    const first = await buildRuntimeBundle(fakePaseo);
    const second = await buildRuntimeBundle(fakePaseo);

    expect(first.version).toMatch(/^[a-f0-9]{24}$/);
    expect(second).toEqual(first);
    expect(RUNTIME_LAUNCHER_FILES).toContain("codex-quota-read.mjs");
    expect(RUNTIME_LAUNCHER_FILES).toContain("domestic-launcher.mjs");
    expect(RUNTIME_LAUNCHER_FILES).toContain("windows-checkin.mjs");
    expect(RUNTIME_LAUNCHER_FILES).toContain("workbuddy-desktop.mjs");
    expect(RUNTIME_LAUNCHER_FILES).toContain("codex-paseo-target.mjs");
    expect(RUNTIME_LAUNCHER_FILES).toContain("codex-paseo-direct.mjs");
    expect(RUNTIME_LAUNCHER_FILES).toContain("local-endpoint.mjs");
    expect(RUNTIME_LAUNCHER_FILES).toContain("codex-local.mjs");
    expect(RUNTIME_LAUNCHER_FILES).toContain("local-models.mjs");
    expect(RUNTIME_LAUNCHER_FILES).toContain("local-catalog.mjs");
    expect(RUNTIME_LAUNCHER_FILES).not.toContain("codex-paseo-coordinator.mjs");

    const decoded = JSON.parse(
      gunzipSync(Buffer.from(first.gzipBase64, "base64")).toString("utf8"),
    ) as { version: string; files: Record<string, string> };

    expect(decoded.version).toBe(first.version);
    expect(typeof decoded.files["domestic-launcher.mjs"]).toBe("string");
    expect(decoded.files["domestic-launcher.mjs"]!.length).toBeGreaterThan(200);
    for (const filename of RUNTIME_LAUNCHER_FILES) {
      expect(typeof decoded.files[filename]).toBe("string");
      expect(decoded.files[filename]!.length).toBeGreaterThan(200);
    }
  });

  test("ensureLocalStandaloneRuntime writes all launcher files and skips redundant writes", async () => {
    const fakePaseo = {
      config: {
        get: async () => ({ config: {} }),
      },
    } as Parameters<typeof buildRuntimeBundle>[0];
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), "paseo-rt-home-"));
    try {
      const first = await ensureLocalStandaloneRuntime(fakePaseo, { paseoHome: tmpHome });
      expect(first.staged).toBe(true);
      const ver = (await readFile(path.join(first.dir, ".version"), "utf8")).trim();
      expect(ver).toBe(first.version);

      const second = await ensureLocalStandaloneRuntime(fakePaseo, { paseoHome: tmpHome });
      expect(second.staged).toBe(false);
      expect(second.version).toBe(first.version);
    } finally {
      await rm(tmpHome, { recursive: true, force: true });
    }
  });

  test("runs the packaged card query through the terminal protocol without exposing login data", async () => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), "paseo-card-runtime-"));
    const paseo = { config: { get: async () => ({ config: {} }) } } as Parameters<
      typeof buildRuntimeBundle
    >[0];
    let child: ChildProcessWithoutNullStreams | undefined;
    let closed = Promise.resolve();
    let stdout = "";
    try {
      await ensureLocalStandaloneRuntime(paseo, { paseoHome: tmpHome });
      await writeFile(
        path.join(tmpHome, "config.json"),
        JSON.stringify({ agents: { providers: { codex: { env: { CODEX_HOME: tmpHome } } } } }),
      );
      await writeFile(
        path.join(tmpHome, "auth.json"),
        JSON.stringify({ tokens: { access_token: "test-token", account_id: "test-account" } }),
      );
      const mockFetch =
        "globalThis.fetch=async()=>Response.json({credits:[{id:'test-credit',reset_type:'codex_rate_limits',status:'available'}]});";
      const result = await remoteReset(
        {
          workspaces: {
            list: async () => ({ entries: [{ id: "old", archivedAt: "2026" }, { id: "active" }] }),
          },
          terminals: {
            create: async ({ workspaceId }) => {
              expect(workspaceId).toBe("active");
              return {
                write(data) {
                  if (child) {
                    child.stdin.write(data);
                    return;
                  }
                  const bootstrap = data.trim().match(/^node -e "(.*)"$/)?.[1];
                  if (!bootstrap) throw new Error("Missing bootstrap");
                  child = spawn(process.execPath, ["-e", mockFetch + bootstrap], {
                    cwd: tmpHome,
                    env: { ...process.env, PASEO_HOME: tmpHome },
                  });
                  const processToClose = child;
                  closed = new Promise<void>((resolve) => {
                    processToClose.once("close", () => resolve());
                  });
                  child.stdout.on("data", (chunk) => {
                    stdout += String(chunk);
                  });
                },
                async capture() {
                  return { lines: stdout.split(/\r?\n/) };
                },
                async kill() {
                  child?.kill();
                },
              };
            },
          },
        },
        { provider: "codex", action: "read" },
      );
      expect(result).toMatchObject({
        count: 1,
        used: false,
        card: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(JSON.stringify(result)).not.toMatch(/test-(token|account|credit)/);
      expect(child?.killed).toBe(true);
    } finally {
      child?.kill();
      // Windows holds the test directory until the child has released its cwd.
      await closed;
      await rm(tmpHome, { recursive: true, force: true });
    }
  });
});
