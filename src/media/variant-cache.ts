// On-disk cache of finished image variants, shared by the dev server and by
// previews/publications of the same state directory (`<stateDir>/cache/media`).
//
// An entry is the encoded variant bytes (metadata already stripped: the source
// is never stored) plus a `.sha256` sidecar with the digest of those bytes.
// The entry name is a digest of everything that decides the bytes (source
// digest, format, width, encoder settings, every bundled library version:
// ./encode.ts), so a changed source or encoder simply misses. A read is
// trusted only when the bytes hash to the sidecar; anything missing, partial
// or corrupt is a miss and the caller encodes again.
//
// The cache is disposable: no failure to read, write or trim it ever fails
// the caller. A failure counts `media.cache.<op>-failed` in the timings and
// warns once per process on stderr (the error code only); the work goes on
// without the cache.
//
// Safe across processes: both files are written to a unique temp file and
// renamed into place, and encoding is deterministic, so concurrent writers
// write the same bytes. Bounded, eventually: every write is followed, once
// enough bytes were written since the last trim, by a trim that removes least
// recently used entries (a hit refreshes the entry's mtime) until everything
// in the folder (entries, sidecars, temp files) fits in 90 % of the budget.
// Writers in other processes trim from their own snapshot, so the folder can
// briefly exceed the budget by what they write meanwhile.
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { sha256Hex } from '../shared/canonical.js';
import { count } from '../observability/timings.js';

export const DEFAULT_CACHE_MAX_BYTES = 4 * 1024 ** 3;
const SIDECAR = '.sha256';
const TEMP = '.tmp';
const STALE_TEMP_MS = 60 * 60 * 1000;

/** A verified cached variant: its bytes and their SHA-256 (hex). */
export interface CachedVariant {
  bytes: Buffer;
  sha256: string;
}

export interface VariantCache {
  readonly dir: string;
  /** A verified entry, or null (missing, corrupt or unreadable). Never throws. */
  read(key: string, ext: string): Promise<CachedVariant | null>;
  /** Stores bytes whose SHA-256 is `sha256`, then trims when due. Never throws. */
  write(key: string, ext: string, bytes: Buffer, sha256?: string): Promise<void>;
  /** Removes least recently used entries until the folder fits the budget. Never throws. */
  prune(): Promise<void>;
}

/** Cache entry name for one variant: every input that decides its bytes. */
export function variantCacheKey(parts: readonly unknown[]): string {
  return sha256Hex(JSON.stringify(['media-variant', ...parts]));
}

function codeOf(error: unknown): string {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'error';
}

const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes(codeOf(error));

const FAILURE_EFFECTS = { read: 'could not read an entry', write: 'could not store a variant', trim: 'could not be trimmed and may exceed its size limit' } as const;
const warned = new Set<string>();
function cacheFailed(op: 'read' | 'write' | 'trim', error: unknown): void {
  count(`media.cache.${op}-failed`);
  if (warned.has(op)) return;
  warned.add(op);
  process.stderr.write(`Warning: the image variant cache ${FAILURE_EFFECTS[op]} (${codeOf(error)}); continuing without it.\n`);
}

// Temp names are unique per process and write; no random bytes (deterministic runs draw those).
let writes = 0;
async function atomicWrite(file: string, data: string | Buffer): Promise<void> {
  const temp = `${file}.${process.pid}.${++writes}${TEMP}`;
  try {
    await writeFile(temp, data);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

// Removes least recently used entries until the folder holds at most `target` bytes. Throws fs errors.
async function trim(dir: string, target: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir, { recursive: true });
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  const sizes = new Map<string, number>();
  const entries: Array<{ file: string; mtimeMs: number }> = [];
  let total = 0;
  const now = Date.now();
  for (const name of names) {
    const file = path.join(dir, name);
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) continue;
    if (name.endsWith(TEMP) && now - info.mtimeMs > STALE_TEMP_MS) {
      await rm(file, { force: true });
      continue;
    }
    sizes.set(file, info.size);
    total += info.size;
    if (!name.endsWith(TEMP) && !name.endsWith(SIDECAR)) entries.push({ file, mtimeMs: info.mtimeMs });
  }
  for (const [file, size] of sizes) {
    if (file.endsWith(SIDECAR) && !sizes.has(file.slice(0, -SIDECAR.length))) {
      await rm(file, { force: true }); // orphan sidecar
      total -= size;
    }
  }
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const { file } of entries) {
    if (total <= target) break;
    await rm(`${file}${SIDECAR}`, { force: true });
    await rm(file, { force: true });
    total -= (sizes.get(file) ?? 0) + (sizes.get(`${file}${SIDECAR}`) ?? 0);
  }
}

export function createVariantCache({ dir, maxBytes = DEFAULT_CACHE_MAX_BYTES }: { dir: string; maxBytes?: number }): VariantCache {
  if (!path.isAbsolute(dir)) throw new TypeError('createVariantCache: `dir` must be absolute');
  if (!Number.isInteger(maxBytes) || maxBytes < 0) throw new TypeError('createVariantCache: `maxBytes` must be a non-negative integer');
  const fileOf = (key: string, ext: string): string => path.join(dir, key.slice(0, 2), `${key}${ext}`);
  // A trim after the first write of this process, then after every 1/16 of the budget written.
  const trimEvery = Math.max(1, Math.floor(maxBytes / 16));
  let writtenSinceTrim = trimEvery;
  let trimming: Promise<void> | null = null;

  const prune = (): Promise<void> => {
    trimming ??= trim(dir, Math.floor(maxBytes * 0.9))
      .catch((error: unknown) => cacheFailed('trim', error))
      .finally(() => {
        trimming = null;
      });
    return trimming;
  };

  return {
    dir,
    async read(key, ext) {
      const file = fileOf(key, ext);
      let bytes: Buffer;
      let expected: string;
      try {
        [bytes, expected] = await Promise.all([readFile(file), readFile(`${file}${SIDECAR}`, 'utf8')]);
      } catch (error) {
        if (!isMissing(error)) cacheFailed('read', error);
        return null;
      }
      const sha256 = sha256Hex(bytes);
      if (sha256 !== expected.trim()) return null;
      const now = new Date();
      await utimes(file, now, now).catch(() => {}); // recency for trimming; a lost race is harmless
      return { bytes, sha256 };
    },
    async write(key, ext, bytes, sha256 = sha256Hex(bytes)) {
      const file = fileOf(key, ext);
      try {
        await mkdir(path.dirname(file), { recursive: true });
        await atomicWrite(file, bytes); // bytes first: a sidecar never names absent bytes for long
        await atomicWrite(`${file}${SIDECAR}`, `${sha256}\n`);
      } catch (error) {
        cacheFailed('write', error); // read() treats a half-written entry as a miss
        return;
      }
      writtenSinceTrim += bytes.byteLength;
      if (writtenSinceTrim < trimEvery) return;
      writtenSinceTrim = 0;
      await prune();
    },
    prune,
  };
}
