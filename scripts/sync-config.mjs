// Paseo bundles only shared/, client/ and server/. An unpacked Chrome extension
// cannot access files outside its own directory. Keep these copies reproducible.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createBillingResolver } from "../shared/billing-registry.mjs";

const check = process.argv.includes("--check");
const root = new URL("../", import.meta.url);
function read(path) {
  return JSON.parse(readFileSync(new URL(path, root), "utf8"));
}
function sync(path, value) {
  const url = new URL(path, root);
  if (existsSync(url) && JSON.stringify(read(path)) === JSON.stringify(value)) return;
  if (!check) {
    writeFileSync(url, JSON.stringify(value, null, 2) + "\n");
    return;
  }
  console.error(path + " is out of sync. Run npm run config:sync.");
  process.exitCode = 1;
}
const { version, repository } = read("package.json");
const access = read("shared/access.json");
sync("shared/project.generated.json", { version, repository: repository.url });
sync("connect/extension/access.json", access);
const manifest = read("connect/extension/manifest.json");
manifest.version = version;
manifest.commands._execute_action.suggested_key = access.clients.extensionKeys;
sync("connect/extension/manifest.json", manifest);
const desktop = read("connect/desktop/package.json");
sync("connect/desktop/package.json", { ...desktop, version });
for (const path of ["package-lock.json", "connect/desktop/package-lock.json"]) {
  const lock = read(path);
  lock.version = version;
  lock.packages[""].version = version;
  sync(path, lock);
}

// Standalone helpers run on remote hosts without the shared/ directory.
function syncSource(path, content) {
  const url = new URL(path, root);
  const existing = existsSync(url) ? readFileSync(url, "utf8").replace(/\r\n/g, "\n") : undefined;
  if (existing === content) return;
  if (check) {
    console.error(path + " is out of sync. Run npm run config:sync.");
    process.exitCode = 1;
  } else writeFileSync(url, content);
}
const endpoints = read("shared/vendor-endpoints.json");
function validateUrls(v) {
  if (typeof v === "string") {
    const url = new URL(v);
    if (url.protocol !== "https:" || url.username || url.password || url.hash)
      throw Error("Invalid vendor URL");
    return;
  }
  Object.values(v).forEach(validateUrls);
}
validateUrls(endpoints);
const runtime = "server/runtime-config.generated.mjs";
const { checkin } = read("shared/operations.json");
const launcher = read("shared/launcher-config.json");
const presets = read("shared/provider-presets.json");
if (
  !Array.isArray(launcher.managedPresets) ||
  !launcher.managedPresets.length ||
  new Set(launcher.managedPresets).size !== launcher.managedPresets.length ||
  launcher.managedPresets.some((id) => !Object.hasOwn(presets, id))
)
  throw Error("Invalid launcher presets");
const minimum = launcher.packages["minimax-code"].minimumCachedMinor;
if (!Number.isSafeInteger(minimum) || minimum < 0) throw Error("Invalid minimum runtime version");
for (const { name, version: release, portable } of Object.values(launcher.packages)) {
  if (typeof name !== "string" || !/^(?:@[\w][\w.-]*\/)?[\w][\w.-]*$/.test(name))
    throw Error("Invalid package name");
  if (
    portable &&
    (typeof portable.entry !== "string" ||
      !portable.entry.split("/").every((part) => /^[\w-][\w.-]*$/.test(part)) ||
      typeof portable.argument !== "string" ||
      !/^[\w-]+$/.test(portable.argument))
  )
    throw Error("Invalid portable package entry");
  for (const tag of [release, portable?.version ?? release]) {
    if (!/^(?:latest|\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.test(tag))
      throw Error("Invalid launcher version");
  }
}
if (
  Object.values(launcher.install).some((v) => !Number.isSafeInteger(v) || v < 1) ||
  launcher.install.timeoutMs >= launcher.install.staleLockMs
)
  throw Error("Invalid launcher timeouts");
const resolver = readFileSync(new URL("shared/billing-registry.mjs", root), "utf8")
  .replace(/\r\n/g, "\n")
  .trim();
const { billing, quotaUnitsPerUsd } = read("shared/provider-adapters.json");
if (!Number.isFinite(quotaUnitsPerUsd) || quotaUnitsPerUsd <= 0)
  throw Error("Invalid quota conversion");
createBillingResolver(endpoints, billing);
const output = [
  "// Generated from shared configuration by npm run config:sync.",
  "export const launcherConfig = " + JSON.stringify(launcher, null, 2) + ";",
  "export const checkinSchedule = " + JSON.stringify(checkin, null, 2) + ";",
  "const vendorEndpoints = " + JSON.stringify(endpoints, null, 2) + ";",
  "export default vendorEndpoints;",
  "export const quotaUnitsPerUsd = " + quotaUnitsPerUsd + ";",
  resolver,
  "export const billingTarget = createBillingResolver(vendorEndpoints, " +
    JSON.stringify(billing, null, 2) +
    ");",
  "",
].join("\n");
syncSource(runtime, output);
const bridgePath = "server/codex-source-bridge.cjs";
const bridge = readFileSync(new URL(bridgePath, root), "utf8").replace(/\r\n/g, "\n");
const marker = /^const vendorEndpoints = .*;$/m;
if (!marker.test(bridge)) throw Error("Missing embedded bridge metadata");
const { subscriptions, accountCheck } = endpoints.openai;
syncSource(
  bridgePath,
  bridge.replace(
    marker,
    () =>
      "const vendorEndpoints = " +
      JSON.stringify({ openai: { subscriptions, accountCheck } }) +
      ";",
  ),
);

const data = read("shared/access-defaults.json");
function initial(settings) {
  return Object.fromEntries(
    Object.entries(settings).map(([field, value]) => [field, value.initial]),
  );
}
sync("connect/deploy/access-config.example.json", {
  version: 1,
  workspace: data.workspace,
  service: data.service,
  limits: initial(data.limits),
  keyDays: data.keyDays,
  defaultDays: data.defaultDays,
  tuning: initial(data.tuning),
  http: initial(data.http),
});
const overlay = "connect/deploy/compose.gateway.yaml";
const compose = readFileSync(new URL(overlay, root), "utf8").replace(/\r\n/g, "\n");
const portDefault = /\$\{PASEO_GATEWAY_PORT:-\d+\}/g;
if (compose.match(portDefault)?.length !== 2)
  throw Error("Compose listener and upstream must share a port");
syncSource(
  overlay,
  compose.replace(portDefault, () => "${PASEO_GATEWAY_PORT:-" + access.local.port + "}"),
);
