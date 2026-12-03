// The engine-owned acquisition cache of a source (SessionContext.openItemCache):
// upstream bytes a plugin verified and checked, kept in the site's state
// directory across syncs so an unchanged file need not be downloaded again.
//
// A narrow capability: the plugin names entries by key only (a file name is
// the SHA-256 of the key, never a plugin-chosen path) and reaches no other
// state. Every entry lives in one namespace directory per (site, source,
// plugin and its versions, source settings, access principal, the plugin's
// rule version); a change of any of them is another namespace, and the other
// namespaces of the source are removed when this one is first written.
//
// An entry is one file: a JSON header line (key, SHA-256, size, the plugin's
// metadata) and the bytes. Writes are atomic (temporary file + rename),
// bounded (bytes, metadata, entries and bytes per namespace, least recently
// used first out; one accounting per namespace in the process, recounted on
// disk by each handle's first write) and refused for content that carries a secret of the
// session. Reads re-hash the bytes: a corrupt entry is removed and reported
// as absent. Failures never throw to the plugin: a cache problem means a
// download, never a failed sync.
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { count } from '../observability/timings.js';
import type { CachedItem, ItemCache } from './plugin-api.js';

/** The largest entry (bytes) a plugin may store. */
export const MAX_ITEM_BYTES = 8 << 20;
const MAX_META_FIELDS = 32;
const MAX_META_BYTES = 4096;
const MAX_HEADER_BYTES = 8192;
/** A temporary file older than this is a leftover of a crashed write. */
const STALE_TMP_MS = 10 * 60_000;
const KEY = /^[A-Za-z0-9_.:-]{1,200}$/;
const VERSION = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const FORMAT = 'foliwake-item-cache/1';
const ENTRY = '.entry';

/** What a namespace is made of: a change of any field starts an empty cache. */
export interface ItemCacheScope {
  stateDir: string;
  sourceId: string;
  plugin: string;
  packageVersion: string;
  normalizationVersion: string;
  configDigest: string;
  /** The access principal of the job's credentials (scoped.ts accessPrincipal). */
  access: string;
}

/** Bounds of one namespace (defaults: 256 MiB, 20 000 entries). */
export interface ItemCacheBounds {
  maxBytes: number;
  maxEntries: number;
}

export const DEFAULT_CACHE_BOUNDS: Readonly<ItemCacheBounds> = Object.freeze({ maxBytes: 256 << 20, maxEntries: 20_000 });

type Meta = Readonly<Record<string, string | number | null>>;

const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

type Index = Map<string, { size: number; used: number }>;

/**
 * The accounting of one namespace directory, shared by every handle of this process on it: the
 * size and last use of each entry file (null until a write loads it), and the queue that runs its
 * index loads, writes and evictions one after the other.
 */
interface Namespace {
  index: Index | null;
  queue: Promise<unknown>;
}

const namespaces = new Map<string, Namespace>();

function namespaceState(dir: string): Namespace {
  let state = namespaces.get(dir);
  if (!state) {
    state = { index: null, queue: Promise.resolve() };
    namespaces.set(dir, state);
  }
  return state;
}

/** Runs `work` after every earlier queued work of the namespace (whatever its outcome). */
function serialized<T>(state: Namespace, work: () => Promise<T>): Promise<T> {
  const run = state.queue.then(work, work);
  state.queue = run.catch(() => {});
  return run;
}

/** The cache directory of a source (every namespace below it). */
export function itemCacheRoot(stateDir: string, sourceId: string): string {
  return path.join(stateDir, 'sources', sourceId, 'item-cache');
}

/** The namespace directory name of `scope` and the plugin's rule `version`. */
export function namespaceOf(scope: ItemCacheScope, version: string): string {
  const parts = [FORMAT, scope.plugin, scope.packageVersion, scope.normalizationVersion, scope.configDigest, scope.access, version];
  return sha256(JSON.stringify(parts)).slice(0, 32);
}

/** The checked metadata as JSON, or null when it is not a small flat record of strings, finite numbers and nulls. */
function metaJson(meta: unknown): string | null {
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const entries = Object.entries(meta);
  if (entries.length > MAX_META_FIELDS) return null;
  for (const [, value] of entries) {
    if (value !== null && typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) return null;
  }
  const json = JSON.stringify(Object.fromEntries(entries));
  return Buffer.byteLength(json) <= MAX_META_BYTES ? json : null;
}

function checkKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || !KEY.test(key)) throw new TypeError('item cache: the key must match ^[A-Za-z0-9_.:-]{1,200}$');
}

/** The header and bytes of an entry file, or null when it is not one (corrupt). */
function parseEntry(raw: Buffer, key: string): { sha256: string; meta: Meta; bytes: Uint8Array } | null {
  const newline = raw.subarray(0, MAX_HEADER_BYTES).indexOf(10);
  if (newline < 0) return null;
  let header: unknown;
  try {
    header = JSON.parse(raw.subarray(0, newline).toString('utf8'));
  } catch {
    return null;
  }
  if (header === null || typeof header !== 'object') return null;
  const h = header as Record<string, unknown>;
  const bytes = new Uint8Array(raw.subarray(newline + 1));
  if (h.format !== FORMAT || h.key !== key || typeof h.sha256 !== 'string' || !SHA256.test(h.sha256) || h.size !== bytes.byteLength) return null;
  if (metaJson(h.meta) === null || sha256(bytes) !== h.sha256) return null;
  return { sha256: h.sha256, meta: Object.freeze({ ...(h.meta as Meta) }), bytes };
}

/**
 * Opens the namespace of `scope` and `version` (nothing is read or written until the first call).
 * `leaks` is the session's secret check: bytes or metadata it matches are never stored.
 */
export function openItemCache(
  scope: ItemCacheScope,
  version: string,
  leaks: (text: string) => boolean,
  bounds: ItemCacheBounds = DEFAULT_CACHE_BOUNDS,
): ItemCache {
  if (typeof version !== 'string' || !VERSION.test(version)) throw new TypeError('openItemCache: the version must match ^[a-z0-9][a-z0-9.-]{0,63}$');
  const root = itemCacheRoot(scope.stateDir, scope.sourceId);
  const name = namespaceOf(scope, version);
  const dir = path.join(root, name);
  const fileOf = (key: string): string => path.join(dir, `${sha256(key)}${ENTRY}`);
  const shared = namespaceState(dir);
  /** Whether this handle has counted the namespace on disk (its first write does: other processes may have written). */
  let recounted = false;

  async function loadIndex(): Promise<Index> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Other namespaces of this source were made with other settings, credentials or rules: removed.
    for (const other of await readdir(root)) {
      if (other === name) continue;
      await rm(path.join(root, other), { recursive: true, force: true });
      // Its handles may still write there: they keep the one shared accounting, recounted on their next write.
      const state = namespaces.get(path.join(root, other));
      if (state) void serialized(state, async () => (state.index = null));
    }
    const out: Index = new Map();
    for (const file of await readdir(dir)) {
      const full = path.join(dir, file);
      const info = await stat(full).catch(() => null);
      if (!info) continue;
      if (file.endsWith(ENTRY)) out.set(full, { size: info.size, used: info.mtimeMs });
      else if (Date.now() - info.mtimeMs > STALE_TMP_MS) await rm(full, { force: true });
    }
    return out;
  }

  /** Removes the least recently used entries until the namespace is within its bounds. */
  async function evict(entries: Index): Promise<void> {
    let total = [...entries.values()].reduce((sum, e) => sum + e.size, 0);
    const oldestFirst = [...entries.entries()].sort((a, b) => a[1].used - b[1].used);
    for (const [file, entry] of oldestFirst) {
      if (total <= bounds.maxBytes && entries.size <= bounds.maxEntries) break;
      await rm(file, { force: true });
      entries.delete(file);
      total -= entry.size;
      count('source-cache.evicted');
    }
  }

  return {
    async get(key, expected) {
      checkKey(key);
      if (expected !== undefined && (typeof expected !== 'string' || !SHA256.test(expected))) {
        throw new TypeError('item cache: the expected SHA-256 must be 64 lower-case hex digits');
      }
      const file = fileOf(key);
      const raw = await readFile(file).catch(() => null);
      if (raw === null) {
        count('source-cache.miss');
        return null;
      }
      const entry = parseEntry(raw, key);
      if (entry === null) {
        await rm(file, { force: true }).catch(() => {});
        shared.index?.delete(file);
        count('source-cache.corrupt');
        return null;
      }
      if (expected !== undefined && entry.sha256 !== expected) {
        count('source-cache.stale');
        return null;
      }
      const now = new Date();
      await utimes(file, now, now).catch(() => {});
      const known = shared.index?.get(file);
      if (known) known.used = now.getTime();
      count('source-cache.hit');
      const item: CachedItem = { bytes: entry.bytes, sha256: entry.sha256, meta: entry.meta };
      return item;
    },

    async put(key, bytes, meta) {
      checkKey(key);
      const json = metaJson(meta);
      const refuse = (): false => {
        count('source-cache.refused');
        return false;
      };
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_ITEM_BYTES || json === null) return refuse();
      // Never a secret of this session on disk, whatever the plugin checked.
      if (leaks(new TextDecoder('utf-8').decode(bytes)) || leaks(json)) return refuse();
      const header = JSON.stringify({ format: FORMAT, key, sha256: sha256(bytes), size: bytes.byteLength, meta: JSON.parse(json) as Meta });
      const file = fileOf(key);
      const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
      // Load (recount), write and evict run one at a time per namespace, whichever handle asks.
      return serialized(shared, async () => {
        try {
          if (!recounted || shared.index === null) {
            shared.index = await loadIndex();
            recounted = true;
          }
          await writeFile(tmp, Buffer.concat([Buffer.from(`${header}\n`), bytes]), { mode: 0o600 });
          await rename(tmp, file);
          shared.index.set(file, { size: Buffer.byteLength(header) + 1 + bytes.byteLength, used: Date.now() });
          await evict(shared.index);
          count('source-cache.write');
          return true;
        } catch {
          await rm(tmp, { force: true }).catch(() => {});
          shared.index = null;
          count('source-cache.write-failed');
          return false;
        }
      });
    },
  };
}
