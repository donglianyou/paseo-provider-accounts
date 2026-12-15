import { z } from "zod";
import { getPaseoClient } from "@getpaseo/plugin/client";
import {
  enrichModelsWithThinkingOptions,
  normalizeProxyAddress,
  parseDiscoveredModelsPayload,
  type DiscoverModelsInput,
  type DiscoverModelsOutput,
  type ManagedAccount,
  type ModelEntry,
} from "../shared/contracts";
import { asModels, matchModelEndpoint, modelEndpoint, modelUrls } from "../shared/model-catalog";
import { extractProviderSnapshotEntries, runRemoteNodeJson } from "./remote-exec";

const envSchema = z.record(z.string(), z.string());

// Resolve stored credentials on the target. Only the model fields leave the remote process.
export const REMOTE_MODELS = String.raw`
const fs = require("node:fs");
const path = require("node:path");
let key = payload.apiKey;
if (payload.builtin) {
  const home = require("node:os").homedir();
  const dir = payload.dir?.replace(/^~(?=[\\/]|$)/, home) || path.join(home, "." + payload.builtin);
  if (!path.isAbsolute(dir)) return null;
  const read = file => {
    try { return fs.readFileSync(path.join(dir, file), "utf8"); } catch { return ""; }
  };
  let base;
  if (payload.builtin === "codex") {
    const sections = read("config.toml").split(/^\s*\[/m);
    const root = sections.shift();
    base = root.match(/^\s*openai_base_url\s*=\s*["']([^"']+)/m)?.[1];
    const provider = root.match(/^\s*model_provider\s*=\s*["']([^"']+)/m)?.[1];
    if (!base && provider && provider !== "openai") {
      const section = sections.find(s => s.match(/^model_providers\.["']?([^"'\]]+)["']?\]/)?.[1] === provider);
      base = section?.match(/^\s*base_url\s*=\s*["']([^"']+)/m)?.[1];
    }
    if (base) key = JSON.parse(read("auth.json") || "{}").OPENAI_API_KEY;
  } else {
    const env = JSON.parse(read("settings.json") || "{}").env;
    base = env?.ANTHROPIC_BASE_URL;
    key = env?.ANTHROPIC_AUTH_TOKEN || env?.ANTHROPIC_API_KEY;
  }
  if (!base) return null;
  const url = new URL(base);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return null;
  const clean = url.origin + url.pathname.replace(/\/+$/, "");
  payload.urls = clean.endsWith("/v1") ? [clean + "/models"] : [clean + "/v1/models", clean + "/models"];
}
if (payload.endpoint) {
  const home = process.env.PASEO_HOME || path.join(require("node:os").homedir(), ".paseo");
  const cfg = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
  const env = (cfg.agents?.providers ?? cfg.providers)?.[payload.id]?.env;
  const {urlKey, baseUrl, keys} = payload.endpoint;
  if (env?.[urlKey]?.trim() !== baseUrl) throw Error("Provider endpoint changed. Refresh accounts.");
  key = keys.map(k => env[k]?.trim()).find(Boolean);
}
const headers = {Accept: "application/json", "anthropic-version": "2023-06-01"};
if (key) {
  headers.Authorization = "Bearer " + key;
  headers["x-api-key"] = key;
}
let error = "No models returned";
for (const url of payload.urls) {
  try {
    let data;
    if (payload.proxy) {
      const args = ["-fsS", "--max-time", "10", "-x", payload.proxy, "-H", "@-", url];
      const input = Object.entries(headers).map(([k,v]) => k + ": " + v).join("\n") + "\n";
      const result = require("node:child_process").spawnSync("curl", args, {input, encoding:"utf8", timeout:12000});
      if (result.status !== 0) { error = "Proxy request failed"; continue; }
      data = JSON.parse(result.stdout);
    } else {
      const res = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(10000) });
      if (!res.ok) { error = "HTTP " + res.status; continue; }
      data = await res.json();
    }
    const items = Array.isArray(data) ? data : data?.data ?? data?.models;
    if (!Array.isArray(items) || !items.length) continue;
    const models = items.map(m => typeof m === "string" ? m :
      {id: m?.id ?? m?.name, label: m?.display_name ?? m?.label});
    return {url, models};
  } catch { error = "Model request failed"; }
}
throw Error(error);
`;

type Discover = (input: DiscoverModelsInput) => Promise<DiscoverModelsOutput>;

export async function discoverOnHost(
  serverId: string,
  pluginHostId: string,
  local: Discover,
  input: DiscoverModelsInput,
): Promise<DiscoverModelsOutput> {
  if (serverId === pluginHostId) return local(input);
  const client = getPaseoClient(serverId);
  const urls = modelUrls(input.baseUrl);
  const id = input.existingProviderId;
  let endpoint;
  if (!input.apiKey && id) {
    const { config } = await client.config.get();
    endpoint = matchModelEndpoint(envSchema.parse(config.providers?.[id]?.env ?? {}), input);
  }
  const result = await runRemoteNodeJson<{ url: string; models: unknown }>(client, {
    name: "provider-accounts-models",
    script: REMOTE_MODELS,
    payload: {
      urls,
      endpoint,
      id,
      apiKey: input.apiKey,
      proxy: normalizeProxyAddress(input.proxyUrl),
    },
    timeoutMs: 30_000,
  });
  const models = parseDiscoveredModelsPayload(result.models, input.kind);
  if (!models.length) throw new Error("No models returned");
  return {
    models,
    sourceUrl: result.url,
    note: `Discovered ${models.length} models from ${result.url}`,
  };
}

function relayKind(account: ManagedAccount) {
  if (account.kind === "claude-relay") return "claude-relay";
  if (account.kind === "antigravity") return "antigravity-relay";
  return "codex-relay";
}

function proxyAddress(env: Record<string, string>) {
  return (
    env.ALL_PROXY ||
    env.all_proxy ||
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy
  );
}

export async function fetchAccountModels(
  serverId: string,
  pluginHostId: string,
  local: Discover,
  account: ManagedAccount,
): Promise<{ models: ModelEntry[]; pinned: boolean }> {
  const host = account.codexSource?.serverId ?? serverId;
  const id = account.codexSource?.providerId ?? account.id;
  const client = getPaseoClient(host);
  const { config } = await client.config.get();
  const provider = config.providers?.[id];
  const env = envSchema.parse(provider?.env ?? {});
  const baseUrl =
    modelEndpoint(env)?.baseUrl ??
    (!account.codexSource && account.builtinRelaySource === "config-file" ? account.baseUrl : null);
  if (baseUrl) {
    const result = await discoverOnHost(host, pluginHostId, local, {
      existingProviderId: id,
      baseUrl,
      kind: relayKind(account),
      proxyUrl: proxyAddress(env),
    });
    return { models: result.models, pinned: false };
  }
  if (host !== pluginHostId && (id === "codex" || id === "claude")) {
    const result = await runRemoteNodeJson<{ models: unknown } | null>(client, {
      name: "provider-accounts-builtin-models",
      script: REMOTE_MODELS,
      payload: {
        builtin: id,
        dir: id === "codex" ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR,
        proxy: normalizeProxyAddress(proxyAddress(env)),
      },
      timeoutMs: 30_000,
    }).catch(() => null);
    if (result) {
      return {
        models: parseDiscoveredModelsPayload(result.models, relayKind(account)),
        pinned: false,
      };
    }
  }
  return refreshRuntimeModels(client, id, provider?.models);
}

async function refreshRuntimeModels(
  client: ReturnType<typeof getPaseoClient>,
  id: string,
  configured: unknown,
) {
  await client.providers.refresh({ providers: [id] });
  const entries = extractProviderSnapshotEntries(await client.providers.snapshot());
  const entry = entries.find((item) => item.provider === id);
  if (entry?.error && entry.status !== "ready") throw new Error(entry.error);
  const models = asModels(entry?.models);
  return { models, pinned: Array.isArray(configured) && configured.length > 0 };
}

function thinkingContext(account: ManagedAccount) {
  if (account.kind === "antigravity") {
    return account.antigravityMode === "relay" ? "antigravity-relay" : "antigravity";
  }
  if (account.kind === "codex-relay" || account.kind === "claude-relay") return account.kind;
}

export async function saveAccountModels(
  serverId: string,
  account: ManagedAccount,
  selection: ModelEntry[],
) {
  const client = getPaseoClient(serverId);
  const { config } = await client.config.get();
  const previous = config.providers?.[account.id];
  if (!previous && account.extendsProvider) throw new Error("Provider no longer exists.");
  const context = thinkingContext(account);
  const unique = [...new Map(selection.map((m) => [m.id, m])).values()];
  const models = (context ? enrichModelsWithThinkingOptions(unique, context) : unique).map(
    (model, index) => Object.assign({}, model, { isDefault: index === 0 }),
  );
  if (!models.length && account.kind === "codex-relay")
    throw new Error("Enter at least one model ID.");
  const env = envSchema.parse(previous?.env ?? {});
  const updateDefault =
    Boolean(env.ANTHROPIC_MODEL) &&
    (account.kind === "claude-relay" || account.antigravityMode === "relay");
  const additions = asModels(previous?.additionalModels);
  const selectedIds = new Set(models.map((model) => model.id));
  const retained = additions.filter(
    (model) => selectedIds.has(model.id) && model.isDefault !== true,
  );
  await client.config.patch({
    providers: {
      [account.id]: {
        models,
        ...(additions.length && models.length ? { additionalModels: retained } : {}),
        ...(updateDefault ? { env: { ...env, ANTHROPIC_MODEL: models[0]?.id ?? "" } } : {}),
      },
    },
  });
  if (account.enabled) await client.providers.refresh({ providers: [account.id] });
}
