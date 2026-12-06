import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
    expect(RUNTIME_LAUNCHER_FILES).toContain("domestic-launcher.mjs");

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
});
