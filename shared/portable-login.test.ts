import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { portableLoginEntry } from "./portable-login.mjs";

// Run the exact embedded program with Node. Substitute only npm so the test
// needs neither network access nor a real login, and still launches the ACP bin.
function launch(failure: string, failAgain = false) {
  const home = mkdtempSync(join(tmpdir(), "portable deployment "));
  const calls = join(home, "npm.jsonl");
  const stub = join(home, "npm.cjs");
  const proxy = "http://127.0.0.1:7897";
  const entry = portableLoginEntry(
    "workbuddy",
    "WorkBuddy",
    JSON.stringify({
      provider: "workbuddy",
      version: 1,
      session: { auth: { accessToken: "test-only" } },
    })
  );
  try {
    writeFileSync(
      stub,
      `
      const fs = require("node:fs"), path = require("node:path");
      require("node:os").homedir = () => process.env.TEST_HOME;
      let attempt = 0;
      require("node:child_process").spawnSync = (bin, args, options) => {
        fs.appendFileSync(process.env.TEST_CALLS, JSON.stringify({
          args, login: process.env.PASEO_ACCOUNT_LOGIN, timeout: options.timeout
        }) + "\\n");
        if (process.env.TEST_FAILURE && (!attempt++ || process.env.TEST_FAIL_AGAIN)) {
          return {status: 1, stderr: process.env.TEST_FAILURE};
        }
        const dir = path.join(options.cwd, "node_modules/@tencent-ai/codebuddy-code/bin");
        fs.mkdirSync(dir, {recursive: true});
        fs.writeFileSync(path.join(dir, "codebuddy"),
          "console.log(process.argv[2], process.env.HTTPS_PROXY, require('fs').existsSync(process.env.CODEBUDDY_AUTH_SNAPSHOT_PATH))");
        return {status: 0, stderr: ""};
      };
      require("node:module").syncBuiltinESMExports();
    `
    );
    const run = spawnSync(
      process.execPath,
      ["--require", stub, ...entry.command.slice(1)],
      {
        cwd: home,
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
        env: {
          ...process.env,
          ...entry.env,
          HTTPS_PROXY: proxy,
          TEST_HOME: home,
          TEST_CALLS: calls,
          TEST_FAILURE: failure,
          TEST_FAIL_AGAIN: failAgain ? "yes" : "",
        },
      }
    );
    const attempts = readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(attempts[0].args.join(" ")).not.toContain("--noproxy");
    for (const attempt of attempts) {
      expect(attempt.login).toBeUndefined();
      expect(attempt.timeout).toBeGreaterThan(0);
    }
    if (run.status === 0)
      expect(run.stdout.trim()).toBe("--acp " + proxy + " true");
    return { ...run, attempts };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const failed = (host: string, address = "127.0.0.1") =>
  "npm error code ECONNREFUSED\nnpm error FetchError: request to https://" +
  host +
  "/@tencent-ai%2fcodebuddy-code failed, reason: connect ECONNREFUSED " +
  address +
  ":7897";

test("a working proxy is used without a direct retry", () => {
  const result = launch("");
  expect(result.status).toBe(0);
  expect(result.attempts).toHaveLength(1);
});

test.each([
  ["registry.npmjs.org", "127.0.0.1", "registry.npmjs.org"],
  [
    "registry.npmmirror.com",
    "[::1]",
    "registry.npmmirror.com,cdn.npmmirror.com",
  ],
  ["cdn.npmmirror.com", "::1", "registry.npmmirror.com,cdn.npmmirror.com"],
])("only retry refused loopback proxies for %s", (host, address, bypass) => {
  const result = launch(failed(host, address));
  expect(result.status).toBe(0);
  expect(result.attempts).toHaveLength(2);
  expect(result.attempts[1].args).toContain("--noproxy=" + bypass);
});

test.each([
  failed("private.example.com"),
  failed("registry.npmjs.org.example.com"),
  failed("registry.npmjs.org", "192.0.2.1"),
  "npm error code E401",
])(
  "do not fall back on private registries, remote errors or auth failures (%s)",
  (failure) => {
    const result = launch(failure);
    expect(result.status).toBe(1);
    expect(result.attempts).toHaveLength(1);
    expect(result.stderr).toContain(
      "Could not install @tencent-ai/codebuddy-code@"
    );
    expect(result.stderr).not.toMatch(/data:text|test-only|https:/);
  }
);

test("a second refusal fails concisely without retrying indefinitely", () => {
  const result = launch(failed("registry.npmjs.org"), true);
  expect(result.status).toBe(1);
  expect(result.attempts).toHaveLength(2);
  expect(result.stderr).toContain("ECONNREFUSED");
  expect(result.stderr.length).toBeLessThan(250);
});
