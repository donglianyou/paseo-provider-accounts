import { gunzipSync } from "node:zlib";
import { beforeEach, describe, expect, test } from "vitest";
import {
  RUNTIME_LAUNCHER_FILES,
  buildRuntimeBundle,
  clearRuntimeBundleCache,
} from "./runtime-bundle";

describe("buildRuntimeBundle", () => {
  beforeEach(() => {
    clearRuntimeBundleCache();
  });

  test("bundles all four standalone launcher files with deterministic version hash", async () => {
    const fakePaseo = {
      config: {
        get: async () => ({ config: {} }),
      },
    } as Parameters<typeof buildRuntimeBundle>[0];

    const first = await buildRuntimeBundle(fakePaseo);
    const second = await buildRuntimeBundle(fakePaseo);

    expect(first.version).toMatch(/^[a-f0-9]{24}$/);
    expect(second).toEqual(first);

    const decoded = JSON.parse(
      gunzipSync(Buffer.from(first.gzipBase64, "base64")).toString("utf8"),
    ) as { version: string; files: Record<string, string> };

    expect(decoded.version).toBe(first.version);
    for (const filename of RUNTIME_LAUNCHER_FILES) {
      expect(typeof decoded.files[filename]).toBe("string");
      expect(decoded.files[filename]!.length).toBeGreaterThan(200);
    }
  });
});
