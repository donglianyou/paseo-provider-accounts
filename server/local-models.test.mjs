import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { catalogFor } from "./local-catalog.mjs";
import { localPool, prepareLocalModel } from "./local-models.mjs";

let home, root, members, providers, states, calls, servers;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "local-gpu-"));
  root = join(home, "provider-accounts");
  calls = [];
  servers = [];
  members = {};
  providers = {};
  states = {
    ollama: { model: "qwen3.5:9b", loaded: false },
    strata: { service: "strata", api_key: true, model: "qwen4", loaded: false },
    fermion: {
      model: "neutrino-2",
      loaded: false,
      active: 0,
      loading: false,
      releasing: false,
      idle_unload: true,
    },
  };
  for (const [engine, state] of Object.entries(states)) {
    const server = createServer(async (req, res) => {
      const route = req.url;
      let data = "";
      for await (const part of req) data += part;
      const body = data && JSON.parse(data);
      calls.push({ engine, route, body });
      const send = (result) =>
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
      if (engine === "ollama") {
        if (req.headers.authorization) return res.writeHead(403).end();
        if (route === "/api/ps")
          return send({ models: [{ model: "embedding" }, ...(state.loaded ? [state] : [])] });
        if (route === "/api/generate") {
          state.loaded = false;
          return send({ done: true });
        }
      }
      if (req.headers.authorization !== "Bearer " + engine) return res.writeHead(401).end();
      if (state.redirect) return res.writeHead(302, { location: members.ollama.baseUrl }).end();
      if (route === "/health") return send(state);
      if (route === "/slots") return send([{ is_processing: !!state.busy }]);
      if (route === "/unload") {
        if (state.refuse) return res.writeHead(409).end();
        const status = state.loaded ? "unloaded" : "not loaded";
        state.loaded = false;
        return send({ status });
      }
      res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    servers.push(server);
    const baseUrl = "http://127.0.0.1:" + server.address().port + "/v1";
    const dir = join(root, engine, "home");
    await mkdir(dir, { recursive: true });
    members[engine] = { engine, model: state.model, baseUrl, minVramMiB: 7800 };
    providers[engine] = {
      extends: "codex",
      models: [{ id: state.model }],
      env: { CODEX_HOME: dir, OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: engine },
    };
  }
  await save();
});

async function save() {
  await writeFile(join(root, "local-models.json"), JSON.stringify(members));
  await writeFile(join(home, "config.json"), JSON.stringify({ agents: { providers } }));
}

afterEach(async () => {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
  await rm(home, { recursive: true, force: true });
});

test("switches to Fermion, waits for CUDA to return memory and leaves other Ollama runners alone", async () => {
  states.ollama.loaded = states.strata.loaded = true;
  const gpu = vi.fn().mockResolvedValueOnce(2000).mockResolvedValue(9100);
  await prepareLocalModel(await localPool(home, "fermion"), AbortSignal.timeout(5000), gpu);
  expect(gpu).toHaveBeenCalledTimes(2);
  expect(calls.filter((call) => call.route === "/api/generate")).toEqual([
    {
      engine: "ollama",
      route: "/api/generate",
      body: { model: "qwen3.5:9b", keep_alive: 0, stream: false },
    },
  ]);
  expect(states.strata.loaded).toBe(false);
  expect(calls.some(({ route }) => route.startsWith("/v1/"))).toBe(false);
});

test("reuses a warm target even though its own weights occupy VRAM", async () => {
  states.strata.loaded = states.fermion.loaded = true;
  const gpu = vi.fn();
  await prepareLocalModel(await localPool(home, "strata"), AbortSignal.timeout(5000), gpu);
  expect(gpu).not.toHaveBeenCalled();
  expect(states.fermion.loaded).toBe(false);
  expect(states.strata.loaded).toBe(true);
});

test.each([
  ["strata", { busy: true, loaded: true }],
  ["fermion", { loading: true }],
  ["fermion", { active: 1, loaded: true }],
  ["fermion", { releasing: true }],
])("never unloads a busy %s or starts a competing model", async (engine, state) => {
  Object.assign(states[engine], state);
  const gpu = vi.fn();
  const pool = await localPool(home, "ollama");
  await expect(prepareLocalModel(pool, AbortSignal.timeout(300), gpu)).rejects.toThrow();
  expect(calls.some((call) => call.engine === engine && call.route === "/health")).toBe(true);
  expect(calls.some((call) => call.engine === engine && call.route === "/unload")).toBe(false);
  expect(gpu).not.toHaveBeenCalled();
});

test("honors a cold Strata's atomic refusal even with no slots", async () => {
  states.strata.refuse = true;
  const gpu = vi.fn();
  const pool = await localPool(home, "fermion");
  await expect(prepareLocalModel(pool, AbortSignal.timeout(300), gpu)).rejects.toThrow();
  expect(calls.some((call) => call.engine === "strata" && call.route === "/unload")).toBe(true);
  expect(gpu).not.toHaveBeenCalled();
});

test("rejects redirects, model mismatches and non-loopback registrations before control writes", async () => {
  const prepare = async () =>
    prepareLocalModel(await localPool(home, "strata"), AbortSignal.timeout(2000));
  states.fermion.redirect = true;
  await expect(prepare()).rejects.toThrow();
  states.fermion.redirect = false;
  states.fermion.model = "someone-else";
  await expect(prepare()).rejects.toThrow(/Unexpected/);
  expect(calls.every((call) => ["/api/ps", "/health"].includes(call.route))).toBe(true);
  for (const address of [
    "https://relay.example/v1",
    "http://127.0.0.1:8080@other.invalid/v1",
    "http://localhost:8080/v1",
  ]) {
    providers.fermion.env.OPENAI_BASE_URL = members.fermion.baseUrl = address;
    await save();
    await expect(localPool(home, "strata")).rejects.toThrow(/registration/);
  }
});

test("catalog preserves local instructions and limits independently of project sections", async () => {
  const target = (await localPool(home, "strata")).target;
  const toml =
    "model_context_window = 32768\nmodel_auto_compact_token_limit = 15000\n[projects.test]\nmodel_context_window=100\n";
  const [model] = catalogFor(target, toml, "Original instructions").models;
  expect(model).toMatchObject({
    slug: "qwen4",
    context_window: 32768,
    max_context_window: 32768,
    auto_compact_token_limit: 15000,
    base_instructions: "Original instructions",
    input_modalities: ["text"],
  });
  expect(catalogFor({ ...target, vision: true }, toml, "test").models[0].input_modalities).toEqual([
    "text",
    "image",
  ]);
  expect(() => catalogFor(target, "", "test")).toThrow(/context/);
});

test("a long-lived app-server rechecks peers each turn, forwards deltas and releases failed starts", async () => {
  states.ollama.loaded = true;
  const file = join(home, "fake-cli.mjs");
  await writeFile(
    file,
    `
    import {createInterface} from "node:readline";
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method} = JSON.parse(line);
      if(method==="turn/start" && id===2) console.log(JSON.stringify({id,error:{code:400,message:"rejected"}}));
      else if(method==="turn/start") {
        const turn={id:"t"+id,status:"inProgress"};
        console.log(JSON.stringify({id,result:{turn}}));
        console.log(JSON.stringify({method:"item/agentMessage/delta",params:{delta:"你好"}}));
        console.log(JSON.stringify({method:"turn/completed",params:{turn}}));
      } else console.log(line);
    }
  `,
  );
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "codex-local.mjs"), file, "app-server"],
    { env: { ...process.env, ...providers.ollama.env }, windowsHide: true },
  );
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = once(child, "close");
  const send = (id, method) => child.stdin.write(JSON.stringify({ id, method }) + "\n");
  const read = async () => JSON.parse((await lines.next()).value);
  try {
    send(1, "initialize");
    expect(await read()).toEqual({ id: 1, method: "initialize" });
    expect(calls).toHaveLength(0);
    send(2, "turn/start");
    expect((await read()).error.message).toBe("rejected");
    for (const id of [3, 4]) {
      states.fermion.loaded = true;
      send(id, "turn/start");
      expect((await read()).id).toBe(id);
      expect((await read()).params.delta).toBe("你好");
      expect((await read()).method).toBe("turn/completed");
      expect(states.fermion.loaded).toBe(false);
    }
    child.stdin.end();
    expect((await closed)[0]).toBe(0);
    expect(await readdir(join(root, ".local-turns"))).toHaveLength(0);
  } finally {
    if (child.exitCode === null) child.kill();
    await closed;
  }
}, 15000);

test("another app-server waits until the active turn is interrupted", async () => {
  states.ollama.loaded = true;
  members.strata.minVramMiB = 0;
  await save();
  const file = join(home, "hold-turn.mjs");
  await writeFile(
    file,
    `
    import {createInterface} from "node:readline";
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method} = JSON.parse(line);
      const turn={id:"held",status:"inProgress"};
      if (method==="turn/start") console.log(JSON.stringify({id,result:{turn}}));
      else if (method==="turn/interrupt")
        console.log(JSON.stringify({method:"turn/completed",params:{turn:{...turn,status:"interrupted"}}}));
      else console.log(line);
    }
  `,
  );
  const launch = (account) => {
    const child = spawn(
      process.execPath,
      [join(import.meta.dirname, "codex-local.mjs"), file, "app-server"],
      { env: { ...process.env, ...providers[account].env }, windowsHide: true },
    );
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return {
      send: (id, method) => child.stdin.write(JSON.stringify({ id, method }) + "\n"),
      read: async () => JSON.parse((await lines.next()).value),
      close: async () => {
        child.stdin.end();
        await closed;
      },
    };
  };
  const first = launch("ollama");
  const other = launch("strata");
  try {
    other.send(1, "initialize");
    expect((await other.read()).id).toBe(1);
    first.send(2, "turn/start");
    expect((await first.read()).result.turn.status).toBe("inProgress");
    other.send(3, "turn/start");
    await delay(420);
    expect(states.ollama.loaded).toBe(true);
    first.send(4, "turn/interrupt");
    expect((await first.read()).params.turn.status).toBe("interrupted");
    expect((await other.read()).id).toBe(3);
    expect(states.ollama.loaded).toBe(false);
    other.send(5, "turn/interrupt");
    expect((await other.read()).params.turn.status).toBe("interrupted");
  } finally {
    await Promise.all([first.close(), other.close()]);
  }
  expect(await readdir(join(root, ".local-turns"))).toHaveLength(0);
}, 15000);
