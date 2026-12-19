import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, chmod, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import {
  prepareCodexSourceRequest,
  createSourceCapacity,
  CREATE_SOURCE_DIRECTORY,
  DEFAULT_CODEX_SOURCE_IDLE_TIMEOUT_MS,
  createCodexSourceIdleTracker,
  resolveCodexSourceIdleTimeoutMs,
  withSourceDirectoryCleanup,
  runSourceSshCommand,
} from "./codex-source-input.mjs";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP9sAAAAASUVORK5CYII=";

test.each(["turn/start", "turn/steer"])(
  "%s sends image bytes without relying on the source host filesystem",
  async (method) => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-source-image-test-"));
    const imagePath = path.join(root, "screenshot.png");
    const text = { type: "text", text: "Describe the screenshot", text_elements: [] };
    const imageUrl = { type: "image", url: "https://example.com/screenshot.png" };
    const params = {
      threadId: "thread-1",
      expectedTurnId: "turn-1",
      input: [text, { type: "localImage", path: imagePath }, imageUrl],
    };
    const request = { id: 1, method, params };

    try {
      await writeFile(imagePath, Buffer.from(PNG, "base64"));
      const forwarded = await prepareCodexSourceRequest(request);
      await rm(imagePath);
      expect(forwarded).toEqual({
        ...request,
        params: {
          ...params,
          input: [text, { type: "image", url: `data:image/png;base64,${PNG}` }, imageUrl],
        },
      });
      await expect(prepareCodexSourceRequest(request)).rejects.toThrow("re-attach the image");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32").each([
  ["normal close", "true", 0],
  ["bridge failure", "false", 1],
  ["channel hangup", "kill -HUP $$", 1],
])("the source host removes the socket after %s", async (_, bridge, expectedCode) => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-link-"));
  try {
    await writeFile(path.join(directory, "s"), "");
    const result = await promisify(execFile)("sh", [
      "-c",
      withSourceDirectoryCleanup(directory, bridge),
    ]).then(
      () => 0,
      (error) => error.code,
    );
    expect(result).toBe(expectedCode);
    await expect(access(directory)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("simultaneous version probes use a single successful source request and keep routes separate", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-ssh-test-"));
  let calls = 0;
  async function load() {
    calls++;
    return "codex-cli 0.169.0\n";
  }
  try {
    const options = { home: root, sshHost: "source", versionKey: "container-A" };
    const responses = await Promise.all(
      Array.from({ length: 12 }, () => runSourceSshCommand(options, load)),
    );
    expect(responses).toEqual(Array(12).fill("codex-cli 0.169.0\n"));
    expect(calls).toBe(1);
    await runSourceSshCommand({ ...options, versionKey: "container-B" }, load);
    expect(calls).toBe(2);
    await expect(
      runSourceSshCommand({ ...options, versionKey: "container-C" }, async () => {
        throw new Error("source unavailable");
      }),
    ).rejects.toThrow("source unavailable");
    expect(await runSourceSshCommand({ ...options, versionKey: "container-C" }, load)).toBe(
      "codex-cli 0.169.0\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a new probe recovers when the process holding the SSH lock was killed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-ssh-crash-"));
  const options = { home: root, sshHost: "source", versionKey: "container" };
  const moduleUrl = new URL("./codex-source-input.mjs", import.meta.url).href;
  const holder = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { runSourceSshCommand } from ${JSON.stringify(moduleUrl)};
    await runSourceSshCommand(${JSON.stringify(options)}, async () => {
      process.stdout.write("locked");
      return await new Promise(() => setInterval(() => {}, 1000));
    });
  `,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  try {
    const closed = once(holder, "close");
    await once(holder.stdout, "data");
    holder.kill("SIGKILL");
    await closed;
    expect(await runSourceSshCommand(options, async () => "new version")).toBe("new version");
  } finally {
    holder.kill("SIGKILL");
    await rm(root, { force: true, recursive: true });
  }
});

test.skipIf(process.platform === "win32")(
  "a dropped multiplex handshake retries a completed mkdir once, over a fresh SSH link",
  async () => {
    const home = await mkdtemp(path.join(tmpdir(), "codex-mux-"));
    const directory = path.join(home, "codex-link-test");
    const attempts = [];
    try {
      await runSourceSshCommand({ home, sshHost: "source" }, async (control) => {
        attempts.push(control);
        await promisify(execFile)(process.execPath, ["-e", CREATE_SOURCE_DIRECTORY, directory]);
        if (attempts.length === 1) {
          throw Object.assign(new Error("SSH failed"), {
            code: 255,
            stderr: "mux_client_request_session: read from master failed: Broken pipe\r\n",
          });
        }
        return "";
      });
      expect(attempts).toHaveLength(2);
      expect(attempts[0]).toContain("-oControlMaster=auto");
      expect(attempts[1]).toEqual(["-oControlMaster=no", "-oControlPath=none"]);
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      const link = path.join(home, "link");
      await symlink(directory, link);
      await expect(
        promisify(execFile)(process.execPath, ["-e", CREATE_SOURCE_DIRECTORY, link]),
      ).rejects.toThrow();
      await writeFile(path.join(directory, "in-use"), "");
      await expect(
        promisify(execFile)(process.execPath, ["-e", CREATE_SOURCE_DIRECTORY, directory]),
      ).rejects.toThrow();
      await rm(path.join(directory, "in-use"));
      await chmod(directory, 0o755);
      await expect(
        promisify(execFile)(process.execPath, ["-e", CREATE_SOURCE_DIRECTORY, directory]),
      ).rejects.toThrow();
      expect((await stat(directory)).mode & 0o777).toBe(0o755);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32").each([
  ["mux_client_request_session: read from master failed: Broken pipe", 2],
  ["Connection closed by 192.0.2.10 port 22", 2],
  ["kex_exchange_identification: read: Connection reset by peer\nConnection reset by 192.0.2.10 port 22", 2],
  ["Permission denied (publickey).", 1],
  ["Host key verification failed.", 1],
])("bounds attempts when SSH reports %s", async (stderr, expectedAttempts) => {
  const home = await mkdtemp(path.join(tmpdir(), "codex-mux-fail-"));
  let attempts = 0;
  const failure = Object.assign(new Error("SSH"), { code: 255, stderr });
  try {
    await expect(
      runSourceSshCommand({ home, sshHost: "source" }, async () => {
        attempts++;
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(attempts).toBe(expectedAttempts);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("resolveCodexSourceIdleTimeoutMs parses overrides and defaults safely", () => {
  expect(resolveCodexSourceIdleTimeoutMs(undefined)).toBe(DEFAULT_CODEX_SOURCE_IDLE_TIMEOUT_MS);
  expect(resolveCodexSourceIdleTimeoutMs("")).toBe(DEFAULT_CODEX_SOURCE_IDLE_TIMEOUT_MS);
  expect(resolveCodexSourceIdleTimeoutMs("0")).toBe(0);
  expect(resolveCodexSourceIdleTimeoutMs("60000")).toBe(60_000);
  expect(resolveCodexSourceIdleTimeoutMs("-5")).toBe(DEFAULT_CODEX_SOURCE_IDLE_TIMEOUT_MS);
  expect(resolveCodexSourceIdleTimeoutMs("nope")).toBe(DEFAULT_CODEX_SOURCE_IDLE_TIMEOUT_MS);
});

test("createCodexSourceIdleTracker waits for turns, pending requests, and canReclaim before firing", async () => {
  let idleCalls = 0;
  let allowReclaim = false;
  let probeCalls = 0;
  const tracker = createCodexSourceIdleTracker({
    idleTimeoutMs: 40,
    canReclaim: async () => {
      probeCalls += 1;
      return allowReclaim;
    },
    onIdle: () => {
      idleCalls += 1;
    },
  });

  try {
    // Active turn blocks idle reclamation even past the timeout.
    tracker.onClientMessage({ id: 1, method: "turn/start", params: {} });
    tracker.onServerMessage({ id: 1, result: { turn: { id: "turn-1" } } });
    tracker.onServerMessage({ method: "turn/started", params: { turn: { id: "turn-1" } } });
    expect(tracker.isBusy()).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(idleCalls).toBe(0);
    expect(probeCalls).toBe(0);

    // Server-initiated approval request also blocks idle reclamation after turn completes.
    tracker.onServerMessage({ id: "srv-1", method: "approval/request", params: {} });
    tracker.onServerMessage({ method: "turn/completed", params: { turn: { id: "turn-1" } } });
    expect(tracker.isBusy()).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(idleCalls).toBe(0);
    expect(probeCalls).toBe(0);

    // Once approval is answered, canReclaim=false still defers reclamation.
    tracker.onClientMessage({ id: "srv-1", result: { approved: true } });
    expect(tracker.isBusy()).toBe(false);
    await new Promise((r) => setTimeout(r, 80));
    expect(probeCalls).toBeGreaterThanOrEqual(1);
    expect(idleCalls).toBe(0);

    // Once canReclaim=true, the next idle interval triggers onIdle exactly once.
    allowReclaim = true;
    await new Promise((r) => setTimeout(r, 120));
    expect(idleCalls).toBe(1);
  } finally {
    tracker.dispose();
  }
});

test("capacity cooldown survives a launcher restart and never crosses accounts", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "codex-capacity-"));
  let now = Date.now();
  const open = (email = "a@example.com") => createSourceCapacity({
    home, sourceServer: "server", provider: "codex", email, now: () => now,
  });
  const model = "gpt-6.3-astra";
  const fallback = "gpt-6.2-astra";
  const catalog = [
    { model },
    { model: "gpt-6.2-sol" },
    { model: "gpt-6.4-astra", hidden: true },
    { model: "gpt-6.1-astra", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
    { model: fallback, supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
  ];
  const params = { threadId: "thread", model, effort: "high", collaborationMode: { settings: { model } } };
  const choose = (source) => source.select(params, model, async () => catalog);
  try {
    const source = open();
    for (const error of [
      { message: "Unauthorized" }, { message: "429" }, { message: "usage_limit_reached" },
      { message: "Selected model is at capacity.", codexErrorInfo: "usageLimitExceeded" },
    ]) {
      expect(await source.record(model, error)).toBe(false);
    }
    expect(await choose(source)).toBe(model);
    expect(await source.record(model, { message: "Reconnecting...", codexErrorInfo: "serverOverloaded" })).toBe(true);
    expect(await choose(open())).toBe(fallback);
    expect(await choose(open("other@example.com"))).toBe(model);
    expect(await open().select(params, model, async () => [])).toBe(model);
    expect(await open().select(params, model, async () => { throw new Error("offline"); })).toBe(model);
    expect(await source.record(fallback, { message: "Selected model is at capacity. Please try a different model." })).toBe(true);
    expect(await choose(open())).toBe(model);
    // Once a retry succeeds, other launchers can use that model immediately.
    await source.recovered(model);
    expect(await choose(open())).toBe(model);
    expect(await source.select({ ...params, model: fallback }, fallback, async () => catalog)).toBe(model);
    await source.record(model, { codexErrorInfo: "serverOverloaded" });
    now += 11 * 60_000;
    expect(await choose(open())).toBe(model);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
