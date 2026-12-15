import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { tryNormalizePlanExpiresAt } from "../shared/contracts";
import { writeFileAtomic } from "./account-storage";

export interface PlanExpiryCacheEntry {
  planExpiresAt: string | null;
  isActive?: boolean;
  planType?: string | null;
  fingerprint: string;
  fetchedAt: number;
}

interface CacheDocument {
  version: 1;
  entries: Record<string, PlanExpiryCacheEntry>;
}

const memoryCache = new Map<string, PlanExpiryCacheEntry>();
let loadedFromDiskPath: string | null = null;
let diskWriteChain: Promise<void> = Promise.resolve();

function resolveCacheFilePath(override?: string | null): string | null {
  if (override !== undefined) return override;
  if (process.env.VITEST) return null;
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "provider-accounts", "plan-expiry-cache.json");
}

function sanitizeEntry(raw: unknown): PlanExpiryCacheEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const fingerprint = typeof row.fingerprint === "string" ? row.fingerprint.trim() : "";
  const fetchedAt = typeof row.fetchedAt === "number" && Number.isFinite(row.fetchedAt) ? row.fetchedAt : 0;
  if (!fingerprint || fetchedAt <= 0) return null;
  const planExpiresAt =
    row.planExpiresAt === null
      ? null
      : tryNormalizePlanExpiresAt(typeof row.planExpiresAt === "string" ? row.planExpiresAt : null);
  if (row.planExpiresAt !== null && !planExpiresAt) return null;
  return {
    planExpiresAt,
    ...(typeof row.isActive === "boolean" ? { isActive: row.isActive } : {}),
    ...(typeof row.planType === "string" && row.planType.trim()
      ? { planType: row.planType.trim() }
      : row.planType === null
        ? { planType: null }
        : {}),
    fingerprint,
    fetchedAt,
  };
}

async function ensureDiskLoaded(filePath: string | null): Promise<void> {
  if (!filePath || loadedFromDiskPath === filePath) return;
  loadedFromDiskPath = filePath;
  try {
    const raw = JSON.parse(await readFile(filePath, "utf8")) as Partial<CacheDocument>;
    const entries = raw?.entries;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return;
    for (const [providerId, rawEntry] of Object.entries(entries)) {
      if (memoryCache.has(providerId)) continue;
      const sanitized = sanitizeEntry(rawEntry);
      if (sanitized) memoryCache.set(providerId, sanitized);
    }
  } catch {
    // Missing or unreadable cache file is non-fatal.
  }
}

function schedulePersist(filePath: string | null): Promise<void> {
  if (!filePath) return Promise.resolve();
  const payload: CacheDocument = {
    version: 1,
    entries: Object.fromEntries(memoryCache.entries()),
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  diskWriteChain = diskWriteChain
    .then(() => writeFileAtomic(filePath, serialized))
    .catch(() => undefined);
  return diskWriteChain;
}

export function computePlanExpiryFingerprint(
  parts: ReadonlyArray<string | null | undefined>,
): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part ?? "", "utf8");
    hash.update("\0", "utf8");
  }
  return hash.digest("hex").slice(0, 24);
}

export async function getCachedPlanExpiry(
  providerId: string,
  fingerprint: string,
  cacheFileOverride?: string | null,
): Promise<PlanExpiryCacheEntry | null> {
  const filePath = resolveCacheFilePath(cacheFileOverride);
  await ensureDiskLoaded(filePath);
  const entry = memoryCache.get(providerId);
  if (!entry || entry.fingerprint !== fingerprint) return null;
  return entry;
}

export async function setCachedPlanExpiry(
  providerId: string,
  entry: PlanExpiryCacheEntry,
  cacheFileOverride?: string | null,
): Promise<void> {
  const filePath = resolveCacheFilePath(cacheFileOverride);
  await ensureDiskLoaded(filePath);
  const normalizedExpiry = entry.planExpiresAt
    ? tryNormalizePlanExpiresAt(entry.planExpiresAt)
    : null;
  if (entry.planExpiresAt && !normalizedExpiry) return;
  memoryCache.set(providerId, {
    ...entry,
    planExpiresAt: normalizedExpiry,
  });
  await schedulePersist(filePath);
}

export async function clearCachedPlanExpiry(
  providerId: string,
  cacheFileOverride?: string | null,
): Promise<void> {
  const filePath = resolveCacheFilePath(cacheFileOverride);
  await ensureDiskLoaded(filePath);
  if (!memoryCache.delete(providerId)) return;
  await schedulePersist(filePath);
}

export function resetPlanExpiryCacheForTest(): void {
  memoryCache.clear();
  loadedFromDiskPath = null;
}
