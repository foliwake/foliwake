// Immutable index objects (parsed) and sitemaps (bytes) by digest, for one handler (query-index.md §4).
import { digestBytes } from '@foliwake/versioned-repository/canonical';
import { type IndexObject, indexKey, parseIndexObject, sitemapKey } from '@foliwake/release-formats/indexes';
import { type BoundedMap, memoryOfRecord } from './bounded-map.js';
import { Unavailable } from './errors.js';
import { type ReadState, readObject, sharedRead } from './release-reads.js';

export interface IndexReadState extends ReadState {
  /** Indexes (parsed) and sitemaps (bytes) by digest, counted by the memory they hold. */
  indexCache: BoundedMap<IndexObject | Buffer>;
}

// The index object of a manifest entry: read, digest-checked and parsed (503 otherwise), then cached.
export async function readIndexObject(state: IndexReadState, target: string, digest: string): Promise<IndexObject> {
  const cacheKey = `index:${digest}`;
  const cached = state.indexCache.get(cacheKey);
  if (cached && !Buffer.isBuffer(cached)) return cached;
  return sharedRead(state, cacheKey, () => readAndKeepIndex(state, cacheKey, target, digest));
}

async function readAndKeepIndex(
  state: IndexReadState,
  cacheKey: string,
  target: string,
  digest: string,
): Promise<IndexObject> {
  const result = await readObject(state, indexKey(digest, state.layout.prefix as '' | 'preview/'));
  if (result.status !== 'ok') throw new Unavailable(`index ${target} (${digest}) is missing`);
  if (digestBytes(result.body) !== digest) {
    throw new Unavailable(`index ${target} (${digest}) failed its digest check`);
  }
  const index = parseIndexObject(result.body);
  if (!index) throw new Unavailable(`index ${target} (${digest}) is not a foliwake-index/1 object`);
  state.indexCache.set(cacheKey, index, memoryOfRecord(result.body.length));
  return index;
}

// The sitemap bytes of a manifest entry: read and digest-checked (503 otherwise), then cached.
export async function readSitemap(state: IndexReadState, digest: string): Promise<Buffer> {
  const cacheKey = `sitemap:${digest}`;
  const cached = state.indexCache.get(cacheKey);
  if (cached && Buffer.isBuffer(cached)) return cached;
  return sharedRead(state, cacheKey, () => readAndKeepSitemap(state, cacheKey, digest));
}

async function readAndKeepSitemap(state: IndexReadState, cacheKey: string, digest: string): Promise<Buffer> {
  const result = await readObject(state, sitemapKey(digest, state.layout.prefix as '' | 'preview/'));
  if (result.status !== 'ok') throw new Unavailable(`sitemap ${digest} is missing`);
  if (digestBytes(result.body) !== digest) throw new Unavailable(`sitemap ${digest} failed its digest check`);
  state.indexCache.set(cacheKey, result.body, result.body.length);
  return result.body;
}
