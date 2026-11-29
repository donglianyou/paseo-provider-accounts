import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { prepareCodexSourceRequest } from "./codex-source-input.mjs";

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
