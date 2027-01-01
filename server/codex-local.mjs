import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { localPool, prepareLocalModel } from "./local-models.mjs";

const [launcher, ...args] = process.argv.slice(2);
const accountDir = dirname(process.env.CODEX_HOME);
const home = dirname(dirname(accountDir));
const id = basename(accountDir);
const directory = join(home, "provider-accounts", ".local-turns");
let marker;

function release() {
  if (marker) rmSync(marker, { force: true });
  marker = undefined;
}

// Each app-server can live much longer than a turn. Publish our own unique
// marker *before* looking for other owners so two cold starts cannot overlap.
async function acquire(signal) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (;;) {
    signal.throwIfAborted();
    const own = process.pid + "-" + randomUUID();
    marker = join(directory, own);
    writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
    const occupied = readdirSync(directory).some((name) => {
      const match = /^(\d+)-[a-f0-9-]{36}$/.exec(name);
      if (!match || name === own) return false;
      try {
        const owner = Number(match[1]);
        if (owner === process.pid) return false;
        process.kill(owner, 0);
        return true;
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
        rmSync(join(directory, name), { force: true });
        return false;
      }
    });
    if (!occupied) return;
    release();
    await delay(180 + Math.random() * 180, undefined, { signal });
  }
}

const stopped = new AbortController();
async function prepare() {
  const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(45000)]);
  const pool = await localPool(home, id);
  if (
    pool.target.baseUrl !== process.env.OPENAI_BASE_URL ||
    pool.target.key !== process.env.OPENAI_API_KEY
  ) {
    throw new Error("Local provider changed. Reopen the session.");
  }
  await acquire(signal);
  await prepareLocalModel(pool, signal);
}

function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

async function beginTurn(req, pending) {
  pending.add(req.id);
  if (marker) return true;
  try {
    await prepare();
    return true;
  } catch (error) {
    pending.delete(req.id);
    release();
    if (!stopped.signal.aborted) {
      const busy = ["TimeoutError", "AbortError"].includes(error.name);
      const message = busy
        ? "Another local task is active or GPU/system memory is still in use. Try again when it finishes."
        : "Local model unavailable. Check the service, its account settings and the local model registration.";
      process.stdout.write(JSON.stringify({ id: req.id, error: { code: -32000, message } }) + "\n");
    }
    return false;
  }
}

async function serve(child) {
  const pending = new Set();
  const active = new Set();
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stdout.pipe(process.stdout, { end: false });
  output.on("line", (line) => {
    if (!marker || (!pending.size && !line.includes('"turn/'))) return;
    const event = parse(line);
    if (!event) return;
    if (!event.method && pending.delete(event.id)) {
      const turn = event.result?.turn;
      if (turn?.id && turn.status === "inProgress") active.add(turn.id);
    }
    const turnId = event.params?.turn?.id;
    if (event.method === "turn/started" && turnId) active.add(turnId);
    if (event.method === "turn/completed") active.delete(turnId);
    if (!pending.size && !active.size) release();
  });
  child.once("exit", () => {
    input.close();
    process.stdin.pause();
  });
  process.stdin.once("end", () => stopped.abort());
  for await (const line of input) {
    const req = parse(line);
    if (req?.method === "turn/start" && req.id != null && !(await beginTurn(req, pending)))
      continue;
    if (stopped.signal.aborted || child.stdin.destroyed) break;
    if (!child.stdin.write(line + "\n"))
      await once(child.stdin, "drain", { signal: stopped.signal });
  }
  child.stdin.end();
}

process.once("exit", release);
const stdio = args.includes("app-server");
if (!stdio && args.includes("exec")) await prepare();
const child = spawn(process.execPath, [launcher, ...args], {
  windowsHide: true,
  stdio: stdio ? ["pipe", "pipe", "inherit"] : "inherit",
});
child.once("exit", (code) => {
  stopped.abort();
  process.exitCode = code ?? 1;
});
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
if (stdio) {
  child.stdin.on("error", () => stopped.abort());
  await serve(child);
}
