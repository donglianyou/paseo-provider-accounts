import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  exportAntigravityAuth,
  getAntigravityTokenPath,
  importAntigravityAuth,
  readLocalAntigravityAuth,
  validateAntigravityTokenJson,
  writeLocalAntigravityAuth,
} from "./antigravity-auth-sync";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("antigravity-auth-sync", () => {
  test("validates and normalizes Antigravity OAuth token JSON", () => {
    const valid = validateAntigravityTokenJson(
      JSON.stringify({
        token: {
          access_token: "ya29.test-access",
          refresh_token: "1//test-refresh",
          token_type: "Bearer",
        },
        auth_method: "consumer",
        id_token_email: "user@example.com",
      }),
    );
    expect(valid.email).toBe("user@example.com");
    expect(JSON.parse(valid.tokenJson)).toMatchObject({
      auth_method: "consumer",
      id_token_email: "user@example.com",
    });

    expect(() => validateAntigravityTokenJson("")).toThrow(/empty or malformed/i);
    expect(() => validateAntigravityTokenJson("{not-json")).toThrow(/invalid JSON/i);
    expect(() => validateAntigravityTokenJson(JSON.stringify({ token: {} }))).toThrow(
      /missing a valid access_token or refresh_token/i,
    );
  });

  test("writes and reads Antigravity OAuth token atomically with 0600 permissions", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-auth-"));
    tempDirs.push(home);
    const payload = JSON.stringify({
      token: {
        access_token: "ya29.sample",
        refresh_token: "1//sample-refresh",
      },
      auth_method: "consumer",
      id_token_email: "owner@example.com",
    });

    const writeRes = await writeLocalAntigravityAuth(payload, { homedir: () => home });
    expect(writeRes).toEqual({ ok: true, email: "owner@example.com" });

    const tokenPath = getAntigravityTokenPath(home);
    const raw = await readFile(tokenPath, "utf8");
    expect(JSON.parse(raw)).toMatchObject({ id_token_email: "owner@example.com" });
    if (process.platform !== "win32") {
      const st = await stat(tokenPath);
      expect(st.mode & 0o777).toBe(0o600);
    }

    const readRes = await readLocalAntigravityAuth({ homedir: () => home, antigravityHome: () => "" });
    expect(readRes.email).toBe("owner@example.com");
    expect(JSON.parse(readRes.tokenJson).token.refresh_token).toBe("1//sample-refresh");
  });

  test("exportAntigravityAuth and importAntigravityAuth work locally via deps", async () => {
    const srcHome = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-src-"));
    const dstHome = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-dst-"));
    tempDirs.push(srcHome, dstHome);
    const fakePaseo = {} as Parameters<typeof exportAntigravityAuth>[0];

    const payload = JSON.stringify({
      token: { refresh_token: "1//portable-refresh" },
      id_token_email: "sync@example.com",
    });
    await importAntigravityAuth(fakePaseo, { tokenJson: payload }, { homedir: () => srcHome });

    const exported = await exportAntigravityAuth(
      fakePaseo,
      {},
      { homedir: () => srcHome, antigravityHome: () => "" },
    );
    expect(exported.email).toBe("sync@example.com");

    const imported = await importAntigravityAuth(
      fakePaseo,
      { tokenJson: exported.tokenJson },
      { homedir: () => dstHome },
    );
    expect(imported).toEqual({ ok: true, email: "sync@example.com" });
  });
});
