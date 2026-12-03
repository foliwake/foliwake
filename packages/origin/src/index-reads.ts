// Immutable index objects (parsed) and sitemaps (bytes) by digest, for one handler (query-index.md §4).
import { digestBytes } from '@foliwake/versioned-repository/canonical';
import { type IndexObject, indexKey, parseIndexObject, sitemapKey } from '@foliwake/release-formats/indexes';
import { Unavailable } from './errors.js';
import { HEAP_BYTES_PER_RECORD_BYTE } from './read-limits.js';
import { type ReadState, readObject } from './release-reads.js';

/** Kept in origin memory per handler, by digest (bounded by their stored bytes). */
const INDEX_CACHE_BYTES = 64 * 1024 * 1024;

export interface IndexCache {
  entries: Map<string, { value: IndexObject | Buffer; bytes: number }>;
  /** Stored bytes of all entries together; with a limit, the memory they hold. */
  bytes: number;
  /** Replaces INDEX_CACHE_BYTES, and counts a parsed index by the memory it holds. */
  limitBytes: number | null;
}

export interface IndexReadState extends ReadState {
  indexCache: IndexCache;
}

function rememberIndexObject(
  cache: IndexCache,
  key: string,
  value: IndexObject | Buffer,
  bytes: number,
): void {
  const limit = cache.limitBytes ?? INDEX_CACHE_BYTES;
  const isParsed = !Buffer.isBuffer(value);
  const cost = cache.limitBytes !== null && isParsed ? bytes * HEAP_BYTES_PER_RECORD_BYTE : bytes;
  // Bounded: the oldest entries go first once the total would exceed the bound.
  for (const [oldKey, entry] of cache.entries) {
    if (cache.bytes + cost <= limit) break;
    cache.entries.delete(oldKey);
    cache.bytes -= entry.bytes;
  }
  if (cost <= limit) {
    cache.entries.set(key, { value, bytes: cost });
    cache.bytes += cost;
  }
}

// The index object of a manifest entry: read, digest-checked and parsed (503 otherwise), then cached.
export async function readIndexObject(
  state: IndexReadState,
  target: string,
  digest: string,
): Promise<IndexObject> {
  const cacheKey = `index:${digest}`;
  const cached = state.indexCache.entries.get(cacheKey);
  if (cached && !Buffer.isBuffer(cached.value)) return cached.value;
  const result = await readObject(state, indexKey(digest, state.layout.prefix as '' | 'preview/'));
  if (result.status !== 'ok') throw new Unavailable(`index ${target} (${digest}) is missing`);
  if (digestBytes(result.body) !== digest) {
    throw new Unavailable(`index ${target} (${digest}) failed its digest check`);
  }
  const index = parseIndexObject(result.body);
  if (!index) throw new Unavailable(`index ${target} (${digest}) is not a foliwake-index/1 object`);
  rememberIndexObject(state.indexCache, cacheKey, index, result.body.length);
  return index;
}

// The sitemap bytes of a manifest entry: read and digest-checked (503 otherwise), then cached.
export async function readSitemap(state: IndexReadState, digest: string): Promise<Buffer> {
  const cacheKey = `sitemap:${digest}`;
  const cached = state.indexCache.entries.get(cacheKey);
  if (cached && Buffer.isBuffer(cached.value)) return cached.value;
  const result = await readObject(state, sitemapKey(digest, state.layout.prefix as '' | 'preview/'));
  if (result.status !== 'ok') throw new Unavailable(`sitemap ${digest} is missing`);
  if (digestBytes(result.body) !== digest) throw new Unavailable(`sitemap ${digest} failed its digest check`);
  rememberIndexObject(state.indexCache, cacheKey, result.body, result.body.length);
  return result.body;
}
