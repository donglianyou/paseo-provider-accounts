import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import {
  prepareCodexSourceRequest,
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
