import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { z } from "zod";
import { keyInfo, type GatewayCommand, type GatewayState } from "../shared/gateway";
import type { AccessConfig } from "./access-config";

// The lookup digest stays independent of the admin's encrypted copy. The request
// path never reads the wrapping key or saves credentials received over HTTP.
export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const generateSecret = () => "sk-pa-" + randomBytes(32).toString("base64url");

const version = "v1";
const algorithm = "aes-256-gcm";
const keyBytes = 32;
const nonceBytes = 12;
const tagBytes = 16;
interface Binding {
  id: string;
  digest: string;
}

function context({ id, digest }: Binding) {
  return Buffer.from(JSON.stringify([version, id, digest]));
}

async function loadKey(file: string) {
  if (!(await lstat(file)).isFile()) throw Error("Invalid gateway key file");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size !== keyBytes ||
      (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
    )
      throw Error("Invalid gateway key file");
    const key = await handle.readFile();
    if (key.length !== keyBytes) throw Error("Incomplete gateway key file");
    return key;
  } finally {
    await handle.close();
  }
}

async function wrappingKey(file: string, create: boolean) {
  if (!isAbsolute(file)) throw Error("An absolute gateway key path is required");
  try {
    return await loadKey(file);
  } catch (error) {
    if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  // Never replace a key, including when another instance wins the creation race.
  const handle = await open(file, "wx", 0o600);
  const key = randomBytes(keyBytes);
  try {
    await handle.writeFile(key);
    await handle.sync();
  } finally {
    key.fill(0);
    await handle.close();
  }
  return loadKey(file);
}

async function sealSecret(file: string, binding: Binding, secret: string) {
  const key = await wrappingKey(file, true);
  try {
    const nonce = randomBytes(nonceBytes);
    const cipher = createCipheriv(algorithm, key, nonce, { authTagLength: tagBytes });
    cipher.setAAD(context(binding));
    const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    const data = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
    return version + "." + data.toString("base64url");
  } finally {
    key.fill(0);
  }
}

async function openSecret(file: string, record: Binding & { sealed?: string }) {
  const { sealed } = record;
  if (!sealed?.startsWith(version + ".")) throw Error("No encrypted copy");
  const encoded = sealed.slice(version.length + 1);
  const data = Buffer.from(encoded, "base64url");
  const start = nonceBytes + tagBytes;
  if (data.length <= start || data.toString("base64url") !== encoded)
    throw Error("Invalid encrypted copy");
  const key = await wrappingKey(file, false);
  try {
    const decipher = createDecipheriv(algorithm, key, data.subarray(0, nonceBytes), {
      authTagLength: tagBytes,
    });
    decipher.setAuthTag(data.subarray(nonceBytes, start));
    decipher.setAAD(context(record));
    const bytes = decipher.update(data.subarray(start));
    try {
      decipher.final();
      const secret = bytes.toString("utf8");
      if (hash(secret) !== record.digest) throw Error("Invalid encrypted copy");
      return secret;
    } finally {
      bytes.fill(0);
    }
  } finally {
    key.fill(0);
  }
}

export const storedKey = keyInfo.extend({
  digest: z.string().length(64),
  // Parse the envelope only on demand so damage cannot break existing API keys.
  sealed: z.string().optional(),
});
type StoredKey = z.infer<typeof storedKey>;
type KeyAction = Exclude<GatewayCommand, { action: "save" | "status" }>;
interface KeyChange {
  keys?: StoredKey[];
  abort?: string;
  keyError?: GatewayState["keyError"];
  secret?: string;
}

function expiry(days: number, start = Date.now()) {
  return days ? start + days * 86400000 : undefined;
}

function editKey(command: Extract<KeyAction, { action: "edit" }>, previous: StoredKey) {
  return {
    ...previous,
    name: command.name,
    agents: command.agents,
    // Keys predating channels never had permission to invoke peer agents.
    localOnly: previous.localOnly || !previous.channels,
    channels: command.channels,
    models: command.models ?? undefined,
    expiresAt: command.days === undefined ? previous.expiresAt : expiry(command.days),
    revision: previous.revision + 1,
  };
}

function reduced(before: StoredKey, after: StoredKey) {
  const models = after.models && new Set(after.models);
  return (
    (before.agents && !after.agents) ||
    (after.expiresAt ?? Infinity) < (before.expiresAt ?? Infinity) ||
    (before.channels ?? ["api"]).some((channel) => !after.channels?.includes(channel)) ||
    (models && (!before.models || before.models.some((id) => !models.has(id))))
  );
}

async function protect(
  file: string,
  keys: StoredKey[],
  key: StoredKey,
  secret: string,
  action: "issue" | "restore" | "rotate",
): Promise<KeyChange> {
  try {
    const saved = { ...key, sealed: await sealSecret(file, key, secret) };
    return {
      keys: action === "issue" ? [...keys, saved] : keys.map((k) => (k.id === key.id ? saved : k)),
      secret: action === "restore" ? undefined : secret,
      abort: action === "rotate" ? key.id : undefined,
    };
  } catch {
    return { keyError: "storage" };
  }
}

function issueKey(
  file: string,
  command: Extract<KeyAction, { action: "issue" }>,
  keys: StoredKey[],
  { profile, restrictDays }: AccessConfig,
): Promise<KeyChange> {
  if (keys.length >= profile.limits.keys) throw Error("Key limit reached");
  if ((command.models?.length ?? 0) > profile.limits.models) throw Error("Model limit reached");
  if (restrictDays && !profile.keyDays.includes(command.days ?? 0))
    throw Error("Key duration is not allowed");
  const secret = generateSecret();
  const created = Date.now();
  const key = {
    id: randomUUID(),
    name: command.name,
    agents: command.agents,
    channels: command.channels,
    models: command.models,
    expiresAt: expiry(command.days ?? 0, created),
    created,
    revision: 0,
    digest: hash(secret),
  };
  return protect(file, keys, key, secret, command.action);
}

function updateGrant(
  command: Extract<KeyAction, { action: "edit" }>,
  keys: StoredKey[],
  old: StoredKey,
  enabled: string[],
  { profile, restrictDays }: AccessConfig,
): KeyChange {
  const allowed = new Set([...enabled, ...(old.models ?? [])]);
  if (
    (restrictDays && command.days !== undefined && !profile.keyDays.includes(command.days)) ||
    (command.models?.length ?? 0) > profile.limits.models ||
    command.models?.some((id) => !allowed.has(id))
  )
    return { keyError: "policy" };
  const edited = editKey(command, old);
  return {
    keys: keys.map((key) => (key.id === old.id ? edited : key)),
    abort: reduced(old, edited) ? old.id : undefined,
  };
}

export async function changeKey(
  file: string,
  command: KeyAction,
  keys: StoredKey[],
  enabled: string[],
  config: AccessConfig,
): Promise<KeyChange> {
  if (command.action === "issue") return issueKey(file, command, keys, config);
  const old = keys.find((key) => key.id === command.id);
  if (!old || (command.revision !== undefined && command.revision !== old.revision))
    return { keyError: "stale" };
  switch (command.action) {
    case "revoke":
      return { keys: keys.filter((key) => key.id !== old.id), abort: old.id };
    case "reveal":
      try {
        return { secret: await openSecret(file, old) };
      } catch {
        return { keyError: "unavailable" };
      }
    case "edit":
      return updateGrant(command, keys, old, enabled, config);
    case "restore":
    case "rotate": {
      const secret = command.action === "restore" ? command.secret : generateSecret();
      const digest = hash(secret);
      if (command.action === "restore" && digest !== old.digest) return { keyError: "mismatch" };
      return protect(
        file,
        keys,
        { ...old, digest, revision: old.revision + 1 },
        secret,
        command.action,
      );
    }
  }
}
