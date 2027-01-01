import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const base = "https://agents.dongliyun.com.cn/.well-known/paseo-plugin-registry/";
const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const tag = "v" + JSON.parse(readFileSync("package.json")).version;
const manifest = JSON.parse(readFileSync("paseo-plugin.json"));
const id = "donglianyou/" + manifest.id;
// The registry expands package paths for default media only. Localized URLs pass through.
const source = "https://github.com/donglianyou/paseo-provider-accounts/raw/" + commit + "/";
const media = manifest.media.map((file) => new URL(file, source).href);
async function get(path) {
  const result = await fetch(base + path, { signal: AbortSignal.timeout(25000) });
  if (!result.ok) throw new Error(path + " returned " + result.status);
  return result.json();
}
for (let attempt = 1; ; attempt++) {
  try {
    const detail = await get("plugins/" + id + ".json");
    const listing = (await get("index.json")).plugins.find((item) => item.id === id);
    if (
      [detail, listing].some(
        (item) =>
          item?.artifact.commit !== commit ||
          item.artifact.tag !== tag ||
          item.description !== manifest.description ||
          item.translations["zh-CN"].description !== manifest.translations["zh-CN"].description ||
          item.updatedAt !== detail.updatedAt,
      ) ||
      detail.history[0].commit !== commit
    ) {
      throw new Error("Waiting for " + tag + " at " + commit);
    }
    for (const item of [detail, listing]) {
      if (
        !isDeepStrictEqual(item.media, media) ||
        !isDeepStrictEqual(item.translations["zh-CN"].media, manifest.translations["zh-CN"].media)
      ) {
        throw new Error("Waiting for the English and Chinese galleries for " + tag);
      }
    }
    console.log(id, tag, commit, detail.updatedAt);
    break;
  } catch (error) {
    if (attempt >= 12) throw error;
    console.log(error.message);
    await delay(10000);
  }
}
