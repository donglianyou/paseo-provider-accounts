import { readFile } from "node:fs/promises";
import path from "node:path";

const MIME_BY_EXTENSION = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".bmp", "image/bmp"],
  [".tiff", "image/tiff"],
]);

export async function prepareCodexSourceRequest(request) {
  if (request.method !== "turn/start" && request.method !== "turn/steer") return request;
  const { params } = request;
  if (!Array.isArray(params?.input) || !params.input.some((item) => item?.type === "localImage")) {
    return request;
  }
  const input = [];
  for (const item of params.input) {
    if (item?.type !== "localImage") {
      input.push(item);
      continue;
    }
    const mime =
      typeof item.path === "string" && MIME_BY_EXTENSION.get(path.extname(item.path).toLowerCase());
    if (!mime)
      throw new Error("Unsupported image format for Codex SSH source. Re-attach the image as PNG, JPEG, or WebP.");
    let bytes;
    try {
      bytes = await readFile(item.path);
    } catch {
      throw new Error("Failed to read Codex image attachment. Please re-attach the image and try again.");
    }
    const { path: _localPath, ...options } = item;
    input.push({
      ...options,
      type: "image",
      url: `data:${mime};base64,${bytes.toString("base64")}`,
    });
  }
  return { ...request, params: { ...params, input } };
}
