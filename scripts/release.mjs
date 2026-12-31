import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
if (git("status", "--porcelain")) throw new Error("Commit changes before publishing");
git("fetch", "--tags", "origin", "main");
git("merge-base", "--is-ancestor", "FETCH_HEAD", "HEAD");
const pkg = read("package.json");
const manifest = read("paseo-plugin.json");
if (manifest.id !== "provider-accounts" || !manifest.translations["zh-CN"].description) {
  throw new Error("Missing provider-accounts listing");
}
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
if (!semver.test(pkg.version)) throw new Error("Expected a stable package version");
const latest = git("tag", "--merged", "HEAD", "--sort=-version:refname", "--list", "v*")
  .split("\n").find((tag) => semver.test(tag.slice(1)));
if (latest && git("rev-parse", latest + "^{commit}") === git("rev-parse", "HEAD")) {
  console.log("Already published", latest);
  process.exit(0);
}
if (latest) {
  const previous = latest.slice(1).split(".").map(Number);
  const next = pkg.version.split(".").map(Number);
  const changed = next.findIndex((part, i) => part !== previous[i]);
  if (changed === -1) pkg.version = [next[0], next[1], next[2] + 1].join(".");
  else if (next[changed] < previous[changed]) throw new Error("Refusing a version downgrade");
}
pkg.description = manifest.description;
writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
execFileSync(process.execPath, ["scripts/sync-config.mjs"], { stdio: "inherit" });
execFileSync(process.execPath, ["scripts/sync-config.mjs", "--check"], { stdio: "inherit" });
const tag = "v" + pkg.version;
if (git("status", "--porcelain", "--untracked-files=no")) {
  git("commit", "-am", "chore: synchronize Paseo release " + tag);
}
git("push", "--atomic", "origin", "HEAD:refs/heads/main", "HEAD:refs/tags/" + tag);
git("fetch", "origin", "tag", tag);
console.log(tag, git("rev-parse", "HEAD"));
