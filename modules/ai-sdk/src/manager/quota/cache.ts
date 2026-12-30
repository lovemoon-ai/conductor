import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { resolveDefaultQuotaCacheDir } from "../paths.js";

export interface CacheEntry<T> {
  fetchedAt: number;
  value: T;
}

export function fingerprintKey(parts: string[]): string {
  const h = createHash("sha1");
  for (const p of parts) {
    h.update(p);
    h.update("\0");
  }
  return h.digest("hex").slice(0, 16);
}

export async function readCache<T>(file: string): Promise<CacheEntry<T> | null> {
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      typeof (parsed as Record<string, unknown>).fetchedAt !== "number" ||
      !Number.isFinite((parsed as Record<string, unknown>).fetchedAt) ||
      !(parsed as Record<string, unknown>).value ||
      typeof (parsed as Record<string, unknown>).value !== "object"
    ) {
      return null;
    }
    return parsed as CacheEntry<T>;
  } catch {
    return null;
  }
}

export async function writeCache<T>(file: string, value: T): Promise<CacheEntry<T>> {
  const entry: CacheEntry<T> = { fetchedAt: Math.floor(Date.now() / 1000), value };
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(entry), "utf8");
    await rename(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return entry;
}

export function cacheFile(tool: string, fingerprint: string, dir = resolveDefaultQuotaCacheDir()): string {
  return join(dir, `quota-${tool}-${fingerprint}.json`);
}

export function isFresh(entry: CacheEntry<unknown> | null, ttlSeconds: number): boolean {
  if (!entry) return false;
  const age = Math.floor(Date.now() / 1000) - entry.fetchedAt;
  return age >= 0 && age < ttlSeconds;
}
