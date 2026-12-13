import { base64ToUtf8, utf8ToBase64 } from "./encoding";
import { ResetViewSchema, type ResetRequest } from "./contracts";

interface HostPaseoClient {
  workspaces: { list(): Promise<unknown> };
  terminals: {
    create(input: {
      workspaceId: string;
      name: string;
      size: { rows: number; cols: number };
    }): Promise<{
      capture(options: {
        start: number;
        stripAnsi: boolean;
      }): Promise<{ lines?: readonly string[] }>;
      write(text: string): void;
      kill(): Promise<void>;
    }>;
  };
}

export function randomNonce(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.replace(
    /[^a-z0-9]/gi,
    "",
  );
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function chunkBase64Lines(value: string, chunkSize = 180): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < value.length; i += chunkSize) {
    chunks.push(value.slice(i, i + chunkSize));
  }
  return chunks;
}

export function extractLastFramedBase64(
  lines: readonly string[],
  beginMarker: string,
  endMarker: string,
): string | null {
  let active = false;
  let chunks: string[] = [];
  let lastFound: string | null = null;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!active) {
      const idx = trimmed.indexOf(beginMarker);
      if (idx >= 0) {
        const rest = trimmed.slice(idx + beginMarker.length);
        const endIdx = rest.indexOf(endMarker);
        if (endIdx >= 0) {
          lastFound = rest.slice(0, endIdx).replace(/[^A-Za-z0-9+/=]/g, "");
        } else {
          active = true;
          chunks = rest ? [rest] : [];
        }
      }
      continue;
    }
    const endIdx = trimmed.indexOf(endMarker);
    if (endIdx >= 0) {
      chunks.push(trimmed.slice(0, endIdx));
      lastFound = chunks.join("").replace(/[^A-Za-z0-9+/=]/g, "");
      active = false;
      chunks = [];
    } else {
      chunks.push(trimmed);
    }
  }
  return lastFound;
}

export async function listRemoteWorkspaces(
  client: HostPaseoClient,
): Promise<Array<{ id: string; cwd: string }>> {
  const res = await Promise.resolve()
    .then(() => client.workspaces?.list?.())
    .catch(() => null);
  const rec = res && typeof res === "object" ? (res as unknown as Record<string, unknown>) : null;
  const rawEntries = Array.isArray(rec?.entries)
    ? rec.entries
    : Array.isArray(rec?.workspaces)
      ? rec.workspaces
      : null;
  if (!Array.isArray(rawEntries)) return [];
  const result: Array<{ id: string; cwd: string }> = [];
  for (const rawItem of rawEntries) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = rawItem as Record<string, unknown>;
    if (item.archivedAt || item.archivingAt) continue;
    const rawId =
      typeof item.id === "string"
        ? item.id
        : typeof item.workspaceId === "string"
          ? item.workspaceId
          : "";
    if (!rawId.trim()) continue;
    let cwd = "";
    for (const key of ["workspaceDirectory", "projectRootPath", "cwd", "path"]) {
      const val = item[key];
      if (typeof val === "string" && val.trim()) {
        cwd = val.trim();
        break;
      }
    }
    result.push({ id: rawId.trim(), cwd });
  }
  return result;
}

export async function pickRemoteWorkspaceId(client: HostPaseoClient): Promise<string | null> {
  const list = await listRemoteWorkspaces(client);
  return list[0]?.id ?? null;
}

/**
 * Run a short Node.js script on a remote host via a temporary Paseo terminal.
 * Both the script body and JSON payload are passed over stdin as base64, avoiding
 * all POSIX/Windows shell quoting issues and `$` variable expansion.
 */
export async function runRemoteNodeJson<T>(
  client: HostPaseoClient,
  opts: {
    name: string;
    script: string;
    payload: unknown;
    timeoutMs?: number;
  },
): Promise<T> {
  if (typeof client.terminals?.create !== "function") {
    throw new Error("Remote terminal API is unavailable on this host.");
  }
  const workspaceId = await pickRemoteWorkspaceId(client);
  if (!workspaceId) {
    throw new Error("No workspace is available on the target host for remote command execution.");
  }

  const nonce = randomNonce();
  const readyMarker = `RN_R_${nonce}`;
  const okBegin = `RN_O_${nonce}`;
  const okEnd = `RN_OE_${nonce}`;
  const errBegin = `RN_E_${nonce}`;
  const errEnd = `RN_EE_${nonce}`;

  // Zero `$` characters, double-quote-safe for bash, zsh, PowerShell, and cmd.exe.
  const bootstrap =
    `node -e "const n='${nonce}',s='ST_'+n,e='END_'+n;let b='';` +
    `const emit=(t,v)=>{console.log('RN_'+t+'_'+n);const enc=Buffer.from(v,'utf8').toString('base64');for(let i=0;i<enc.length;i+=120)console.log(enc.slice(i,i+120));console.log('RN_'+t+'E_'+n)};` +
    `console.log('RN_'+'R_'+n);` +
    `process.stdin.setEncoding('utf8');` +
    `process.stdin.on('data',d=>{b+=d;const i=b.indexOf(e);if(i<0)return;const j=b.indexOf(s);if(j<0)return;process.stdin.removeAllListeners('data');process.stdin.pause();` +
    `Promise.resolve().then(async()=>{const pkt=JSON.parse(Buffer.from(b.slice(j+s.length,i).replace(/[^A-Za-z0-9+/=]/g,''),'base64').toString('utf8'));` +
    `const fn=new Function('require','payload','return (async () => {'+pkt.script+'})()');` +
    `const res=await fn(require,pkt.payload);emit('O',JSON.stringify(res===undefined?null:res));` +
    `}).catch(err=>{emit('E',String(err&&err.message||err))}).finally(()=>setTimeout(()=>process.exit(0),15000))})"`;

  const term = await client.terminals.create({
    workspaceId,
    name: opts.name,
    size: { rows: 32, cols: 240 },
  });
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  const readyDeadline = Math.min(deadline, Date.now() + 15_000);
  try {
    term.write(`${bootstrap}\r`);
    let ready = false;
    while (Date.now() < readyDeadline) {
      const cap = await term.capture({ start: 0, stripAnsi: true });
      if ((cap.lines ?? []).join("\n").includes(readyMarker)) {
        ready = true;
        break;
      }
      await delay(120);
    }
    if (!ready) {
      throw new Error("Timed out waiting for Node on the target host.");
    }

    const encoded = utf8ToBase64(JSON.stringify({ script: opts.script, payload: opts.payload }));
    const chunks = chunkBase64Lines(encoded, 180);
    term.write(`ST_${nonce}\r`);
    for (let idx = 0; idx < chunks.length; idx += 1) {
      term.write(`${chunks[idx]}\r`);
      if ((idx + 1) % 2 === 0) {
        await delay(25);
      }
    }
    term.write(`END_${nonce}\r`);

    while (Date.now() < deadline) {
      const cap = await term.capture({ start: 0, stripAnsi: true });
      const lines = cap.lines ?? [];
      const okB64 = extractLastFramedBase64(lines, okBegin, okEnd);
      if (okB64 !== null) {
        return JSON.parse(base64ToUtf8(okB64)) as T;
      }
      const errB64 = extractLastFramedBase64(lines, errBegin, errEnd);
      if (errB64 !== null) {
        throw new Error(base64ToUtf8(errB64) || "Remote Node command failed.");
      }
      await delay(120);
    }
    throw new Error("Timed out waiting for remote command result.");
  } finally {
    await term.kill().catch(() => undefined);
  }
}

export async function remoteReset(client: HostPaseoClient, input: ResetRequest) {
  const raw = await runRemoteNodeJson(client, {
    name: "provider-accounts-reset",
    timeoutMs: 45000,
    payload: input,
    script: `
const path=require("node:path");
const home=process.env.PASEO_HOME || path.join(require("node:os").homedir(),".paseo");
const file=path.join(home,"plugin-data","provider-accounts","runtime","reset-cards.mjs");
const { runReset }=await import(require("node:url").pathToFileURL(file).href);
return runReset(payload);`,
  });
  return ResetViewSchema.nullable().parse(raw);
}
