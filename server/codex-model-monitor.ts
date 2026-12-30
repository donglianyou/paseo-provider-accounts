import { accountTimer } from "./operations";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  enabledCodexProviders,
  isCodexModelId,
  readCodexSourceBinding,
  type ListAccountsOutput,
} from "../shared/contracts";
import { readProvidersFromDisk, writeFileAtomic } from "./account-storage";
import {
  asStringRecord,
  expandUserPath,
  inspectCodexAuth,
  queryRelayModels,
  resolvePaseoExecutable,
  type RawProviderConfig,
} from "./accounts";

type PaseoApi = PluginHandlerContext["paseo"];
const STARTUP_DELAY_MS = accountTimer("startupMs");
const MODEL_INTERVAL_MS = accountTimer("modelMinutes") * 60_000;
const CatalogSchema = z.object({
  ids: z.array(z.string()),
  added: z.array(z.string()),
});
const HistorySchema = z.object({
  checkedAt: z.number(),
  catalogs: z.record(z.string(), CatalogSchema),
});
type Catalog = z.infer<typeof CatalogSchema>;

async function relayModels(id: string, config: RawProviderConfig): Promise<string[] | null> {
  const env = asStringRecord(config.env);
  if (readCodexSourceBinding(env)) return null;
  let baseUrl = env.OPENAI_BASE_URL;
  let apiKey = env.OPENAI_API_KEY;
  if (id === "codex" && !baseUrl) {
    const auth = await inspectCodexAuth(
      expandUserPath(env.CODEX_HOME || path.join(homedir(), ".codex")),
    );
    baseUrl = auth.configBaseUrl ?? "";
    apiKey = auth.apiKey ?? "";
  }
  if (!baseUrl) return null;
  if (!apiKey) return [];
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") return [];
  const proxy =
    env.ALL_PROXY ||
    env.all_proxy ||
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy;
  const { models } = await queryRelayModels(url, "codex-relay", apiKey, proxy);
  return models.map((model) => model.id).filter(isCodexModelId);
}

// Before the first RPC or agent hook the plugin has no SDK handle. Read the daemon's
// background catalog through its CLI so an unattended host can still track additions.
async function cliModels(home: string, provider: string): Promise<string[]> {
  const { stdout } = await execCommand(
    resolvePaseoExecutable(),
    ["--home", home, "provider", "models", provider, "--json"],
    { timeout: 25_000, maxBuffer: 2 * 1024 * 1024 },
  );
  const models = z.array(z.object({ id: z.string().min(1) })).parse(JSON.parse(stdout));
  return models.map((model) => model.id);
}

export class CodexModelMonitor {
  private readonly file: string;
  private paseo?: PaseoApi;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private nextCheck = 0;
  private pending?: Promise<void>;
  private catalogs = new Map<string, Catalog>();

  constructor(
    private readonly home = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo"),
  ) {
    this.file = path.join(this.home, "plugin-data", "provider-accounts", "codex-models.json");
  }

  attachPaseo(paseo: PaseoApi): void {
    this.paseo = paseo;
  }

  async start(): Promise<void> {
    let delay = STARTUP_DELAY_MS;
    try {
      const history = HistorySchema.parse(JSON.parse(await readFile(this.file, "utf8")));
      this.catalogs = new Map(Object.entries(history.catalogs));
      const elapsed = Date.now() - history.checkedAt;
      if (elapsed >= 0 && elapsed < MODEL_INTERVAL_MS) {
        delay = MODEL_INTERVAL_MS - elapsed;
      }
    } catch {
      // First run or unreadable history. Establish a baseline after daemon startup.
    }
    this.schedule(delay);
  }

  private schedule(delay: number): void {
    if (this.disposed) return;
    this.nextCheck = Date.now() + delay;
    this.timer = setTimeout(() => {
      this.nextCheck = 0;
      void this.check().catch(() => console.warn("Codex catalog check failed"));
    }, delay);
    this.timer.unref?.();
  }

  check(): Promise<void> {
    if (this.pending) return this.pending;
    if (this.disposed || Date.now() < this.nextCheck) return Promise.resolve();
    clearTimeout(this.timer);
    const checkedAt = Date.now();
    this.pending = this.scan(checkedAt).finally(() => {
      this.pending = undefined;
      this.schedule(Math.max(0, checkedAt + MODEL_INTERVAL_MS - Date.now()));
    });
    return this.pending;
  }

  private async scan(checkedAt: number): Promise<void> {
    const paseo = this.paseo;
    const configured = paseo
      ? (((await paseo.config.get()).config.providers ?? {}) as Record<string, RawProviderConfig>)
      : await readProvidersFromDisk(this.home);
    const providers = enabledCodexProviders(configured);
    const current = new Map<string, string[]>();
    const official: string[] = [];
    for (const id of providers) {
      if (this.disposed) return;
      try {
        const relay = await relayModels(id, configured[id] ?? {});
        if (relay !== null) current.set(id, relay);
        else if (paseo) official.push(id);
        else current.set(id, await cliModels(this.home, id));
      } catch {
        console.warn("Could not check Codex models for", id);
      }
    }

    if (paseo && official.length && !this.disposed) {
      try {
        await paseo.providers.refresh({ providers: official });
        const { entries } = await paseo.providers.snapshot();
        for (const entry of entries) {
          if (entry.status !== "ready" || !official.includes(entry.provider)) continue;
          current.set(
            entry.provider,
            (entry.models ?? [])
              .filter((model) => model.isSelectable !== false)
              .map((model) => model.id),
          );
        }
      } catch {
        console.warn("Could not refresh Codex provider catalogs");
      }
    }

    if (this.disposed) return;
    const catalogs = new Map<string, Catalog>();
    for (const id of providers) {
      const previous = this.catalogs.get(id);
      const ids = current.get(id);
      if (!ids?.length) {
        if (previous) catalogs.set(id, previous);
        continue;
      }
      const known = new Set(previous?.ids);
      const added = previous ? ids.filter((modelId) => !known.has(modelId)) : [];
      catalogs.set(id, { ids, added });
    }
    this.catalogs = catalogs;
    await writeFileAtomic(
      this.file,
      JSON.stringify({ checkedAt, catalogs: Object.fromEntries(catalogs) }),
    );
  }

  newModels(id: string): string[] {
    return this.catalogs.get(id)?.added ?? [];
  }

  withUpdates(result: ListAccountsOutput): ListAccountsOutput {
    for (const account of result.accounts) {
      if (!account.enabled || !account.kind.startsWith("codex-")) continue;
      const selected = new Set(account.models.map((model) => model.id));
      const ids = this.newModels(account.id).filter((id) =>
        account.kind === "codex-relay" ? !selected.has(id) : selected.has(id),
      );
      if (ids.length > 0) account.newModelIds = ids;
    }
    result.modelCheckInMs = Math.max(STARTUP_DELAY_MS, this.nextCheck - Date.now());
    return result;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
  }
}
