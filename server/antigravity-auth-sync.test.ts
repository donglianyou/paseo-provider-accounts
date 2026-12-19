import { antigravitySnapshotPath, ensureSyncedAntigravityAuth } from "./antigravity-storage.mjs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

  test("restores overwritten and missing tokens and keeps newer same-account refreshes", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-recover-"));
    tempDirs.push(home);
    const paseoHome = path.join(home, ".paseo");
    const fakePaseo = {} as Parameters<typeof importAntigravityAuth>[0];
    const token = (email: string, year: number) => JSON.stringify({
      id_token_email: email,
      token: { access_token: "test-token", expiry: `${year}-01-01T00:00:00Z` },
    });
    const owner = "owner@example.com";
    await importAntigravityAuth(fakePaseo, { tokenJson: token(owner, 2028) }, {
      homedir: () => home, paseoHome: () => paseoHome,
    });
    const snapshotPath = antigravitySnapshotPath("antigravity", paseoHome);
    const tokenPath = getAntigravityTokenPath(home);
    const snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
    expect(snapshot.writer_id).toMatch(/^paseo-sync-[0-9a-f]+$/);
    if (process.platform !== "win32") expect((await stat(snapshotPath)).mode & 0o777).toBe(0o600);
    const env = {
      PASEO_ANTIGRAVITY_PROVIDER_ID: "antigravity",
      PASEO_ANTIGRAVITY_AUTH_SOURCE_SERVER: "srv_upstream",
    };
    await mkdir(path.dirname(snapshotPath), { recursive: true });
    await writeFile(path.join(path.dirname(snapshotPath), "..", "codex-source-routes.json"),
      JSON.stringify({ srv_upstream: { sshHost: "test-upstream" } }));
    const opts = { home, paseoHome, platform: "freebsd" as const };
    await writeFile(tokenPath, token("wrong@example.com", 2030));
    await ensureSyncedAntigravityAuth(env, {
      ...opts, execSsh: async () => token("wrong@example.com", 2030),
    });
    const restored = JSON.parse(await readFile(tokenPath, "utf8"));
    expect(restored.id_token_email).toBe(owner);
    expect(restored.writer_id).not.toBe(snapshot.writer_id);

    await rm(tokenPath);
    await ensureSyncedAntigravityAuth(env, { ...opts, execSsh: async () => token(owner, 2029) });
    expect(JSON.parse(await readFile(tokenPath, "utf8")).token.expiry).toContain("2029");
    await writeFile(tokenPath, token(owner.toUpperCase(), 2030));
    await ensureSyncedAntigravityAuth(env, opts);
    expect(JSON.parse(await readFile(snapshotPath, "utf8")).token.expiry).toContain("2030");

    // A same-email file can be stale after a refresh on another host.
    await writeFile(tokenPath, token(owner, 2001));
    await ensureSyncedAntigravityAuth(env, { ...opts, execSsh: async () => token(owner, 2031) });
    expect(JSON.parse(await readFile(tokenPath, "utf8")).token.expiry).toContain("2031");

    await writeFile(tokenPath, token(owner, 2001));
    await ensureSyncedAntigravityAuth(env, { ...opts, execSsh: async () => token("other@example.com", 2032) });
    expect(JSON.parse(await readFile(tokenPath, "utf8")).token.expiry).toContain("2031");

    await writeFile(tokenPath, token(owner, 2001));
    await ensureSyncedAntigravityAuth(env, {
      ...opts,
      execSsh: async () => {
        await writeFile(tokenPath, token(owner, 2034));
        return token(owner, 2033);
      },
    });
    expect(JSON.parse(await readFile(snapshotPath, "utf8")).token.expiry).toContain("2034");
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

  test("exportAntigravityAuth and importAntigravityAuth isolate accounts by provider id and antigravityHome", async () => {
    const srcHome = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-iso-src-"));
    const dstHome = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-iso-dst-"));
    tempDirs.push(srcHome, dstHome);

    const builtinPayload = JSON.stringify({
      token: { refresh_token: "1//builtin-refresh" },
      id_token_email: "builtin@example.com",
    });
    const isolatedPayload = JSON.stringify({
      token: { refresh_token: "1//isolated-refresh" },
      auth_method: "consumer",
      id_token_email: "isolated@example.com",
    });
    const srcIsolatedDir = path.join(srcHome, ".antigravity-official");

    const srcPaseo = {
      config: {
        get: async () => ({
          config: {
            providers: {
              "antigravity-official": {
                extends: "acp",
                env: { ANTIGRAVITY_HOME: srcIsolatedDir },
              },
            },
          },
        }),
      },
    } as unknown as Parameters<typeof exportAntigravityAuth>[0];

    await writeLocalAntigravityAuth(builtinPayload, { homedir: () => srcHome });
    await importAntigravityAuth(
      srcPaseo,
      { id: "antigravity-official", tokenJson: isolatedPayload },
      { homedir: () => srcHome },
    );

    // Export isolated account by id — must read isolated token, NOT built-in token.
    const exported = await exportAntigravityAuth(
      srcPaseo,
      { id: "antigravity-official" },
      { homedir: () => srcHome, antigravityHome: () => "" },
    );
    expect(exported.email).toBe("isolated@example.com");
    expect(exported.authMethod).toBe("consumer");
    expect(JSON.parse(exported.tokenJson).token.refresh_token).toBe("1//isolated-refresh");

    // Import into target isolated dir without touching target default home token.
    const dstPaseo = {
      config: { get: async () => ({ config: { providers: {} } }) },
    } as unknown as Parameters<typeof importAntigravityAuth>[0];
    const imported = await importAntigravityAuth(
      dstPaseo,
      {
        id: "antigravity-official",
        antigravityHome: "~/.antigravity-official",
        tokenJson: exported.tokenJson,
      },
      { homedir: () => dstHome },
    );
    expect(imported).toEqual({ ok: true, email: "isolated@example.com" });

    const writtenIsolated = await readFile(
      getAntigravityTokenPath(path.join(dstHome, ".antigravity-official")),
      "utf8",
    );
    expect(JSON.parse(writtenIsolated).id_token_email).toBe("isolated@example.com");
    await expect(readFile(getAntigravityTokenPath(dstHome), "utf8")).rejects.toThrow();
  });
});
