import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { localPool } from "./local-models.mjs";

// Ask the installed CLI for its own neutral instructions. Only the synthetic
// session created in this empty, private home is read. No user history, login,
// workspace or requests to an inference service are needed.
async function defaultInstructions(cli) {
  const dir = await mkdtemp(join(tmpdir(), "local-catalog-"));
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(400, { "content-type": "application/json" });
    res.end('{"error":{"message":"Local catalog probe complete"}}');
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    await writeFile(
      join(dir, "config.toml"),
      `model_provider = "localprobe"
model = "local-catalog-probe"
check_for_update_on_startup = false
web_search = "disabled"
[model_providers.localprobe]
name = "Local catalog"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
env_key = "LOCAL_PROBE_KEY"
request_max_retries = 0
stream_max_retries = 0
`,
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(PATH|SystemRoot|WINDIR|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|HOME)$/i.test(key),
      ),
    );
    const run = promisify(execFile)(
      process.execPath,
      [cli, "exec", "--sandbox", "read-only", "--skip-git-repo-check", "catalog check"],
      {
        cwd: dir,
        windowsHide: true,
        timeout: 30000,
        env: { ...env, CODEX_HOME: dir, LOCAL_PROBE_KEY: "local-only" },
      },
    );
    run.child.stdin.end();
    await run.catch((error) => {
      if (!error.stderr?.includes("Local catalog probe complete"))
        throw new Error("Codex probe failed.");
    });
    const sessions = join(dir, "sessions");
    const logs = (await readdir(sessions, { recursive: true })).filter((name) =>
      name.endsWith(".jsonl"),
    );
    if (logs.length !== 1) throw new Error("Missing Codex probe session.");
    const meta = JSON.parse((await readFile(join(sessions, logs[0]), "utf8")).split("\n", 1)[0]);
    const text = meta.payload?.base_instructions?.text;
    if (meta.type !== "session_meta" || typeof text !== "string" || !text.trim())
      throw new Error("This Codex CLI did not provide default instructions.");
    return text;
  } finally {
    server.close();
    server.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  }
}

export function catalogFor(target, toml, instructions) {
  const root = toml.replace(/^\uFEFF/, "").split(/^\s*\[/m, 1)[0];
  const number = (key) =>
    Number(new RegExp("^\\s*" + key + "\\s*=\\s*(\\d+)\\s*(?:#.*)?$", "m").exec(root)?.[1]);
  const window = number("model_context_window");
  const compact = number("model_auto_compact_token_limit");
  if (
    !Number.isSafeInteger(window) ||
    window <= 0 ||
    (Number.isFinite(compact) && (compact <= 0 || compact >= window))
  )
    throw new Error("Check the local model context and compaction settings.");
  return {
    models: [
      {
        slug: target.model,
        display_name: target.label,
        description: target.label,
        default_reasoning_level: null,
        supported_reasoning_levels: [],
        shell_type: "unified_exec",
        visibility: "list",
        supported_in_api: true,
        priority: 0,
        additional_speed_tiers: [],
        service_tiers: [],
        base_instructions: instructions,
        supports_reasoning_summary_parameter: true,
        default_reasoning_summary: "auto",
        support_verbosity: false,
        truncation_policy: { mode: "bytes", limit: 10000 },
        supports_image_detail_original: false,
        context_window: window,
        max_context_window: window,
        ...(Number.isFinite(compact) && { auto_compact_token_limit: compact }),
        effective_context_window_percent: 95,
        experimental_supported_tools: [],
        input_modalities: target.vision ? ["text", "image"] : ["text"],
        supports_search_tool: false,
      },
    ],
  };
}

export async function installCatalog(home, id, cli) {
  const { target } = await localPool(home, id);
  const dir = join(home, "provider-accounts", id, "home");
  const config = join(dir, "config.toml");
  const original = await readFile(config, "utf8");
  const file = join(dir, "paseo-local-models.json");
  const setting = "model_catalog_json = " + JSON.stringify(file.replaceAll("\\", "/"));
  if (original.split(/\r?\n/)[0].replace(/^\uFEFF/, "") === setting) {
    const installed = JSON.parse(await readFile(file, "utf8"));
    if (installed.models?.some((model) => model.slug === target.model)) return;
  }
  if (/^\s*model_catalog_json\s*=/m.test(original))
    throw new Error("A model catalog is already configured.");
  const data = catalogFor(target, original, await defaultInstructions(cli));
  const updated = original.replace(
    /^\uFEFF?/,
    (bom) => bom + setting + (original.includes("\r\n") ? "\r\n" : "\n"),
  );
  const tmp = config + "." + randomUUID() + ".tmp";
  const exclusive = { mode: 0o600, flag: "wx" };
  try {
    await writeFile(tmp, updated, exclusive);
    await writeFile(file, JSON.stringify(data, null, 2) + "\n", exclusive);
    try {
      if ((await readFile(config, "utf8")) !== original)
        throw new Error("The account changed during setup.");
      await writeFile(config + ".pre-local-catalog", original, exclusive);
      await rename(tmp, config);
    } catch (error) {
      await rm(file, { force: true });
      throw error;
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [id, cli] = process.argv.slice(2);
  if (!id || !cli) throw new Error("Usage: node local-catalog.mjs <account-id> <path-to-codex.js>");
  await installCatalog(
    resolve(process.env.PASEO_HOME || join(homedir(), ".paseo")),
    id,
    resolve(cli),
  );
}
