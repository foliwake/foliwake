// The Worker's response cache: a named Cloudflare cache of this location, on the Worker's own hostname so
// that tag purges of the zone reach it. An entry's metadata travels in one header of its own.
import { waitUntil } from 'cloudflare:workers';
import { FRESH_MS } from '@foliwake/origin/response-cache';

const CACHE_NAME = 'foliwake-responses';
const ENTRY_HEADER = 'X-Entry';
const ONE_DAY_SECONDS = 86400;
// The origin's bound on a mutable entry (§8.6.3); the cache keeps it no longer.
const FRESH_SECONDS = FRESH_MS / 1000;
// A cache copy is a read of its own, so a burst of misses for different assets is limited here.
const MAX_COPIES_AT_ONCE_PER_ISOLATE = 4;
// A copy is held whole until its hash is proved. With the origin's caches and one record being read
// (WORKER_READ_LIMITS, 104 MiB at worst) this fits the isolate's 128 MiB. A larger file is not cached.
const MAX_COPY_BYTES_AT_ONCE_PER_ISOLATE = 16 * 1024 * 1024;

function isValidEntry(entry) {
  const hasClosedFlag = typeof entry?.closed === 'boolean';
  const hasExpiry = entry?.freshUntil === null || Number.isFinite(entry?.freshUntil);
  const hasHeaders = typeof entry?.headers === 'object' && entry.headers !== null;
  return hasClosedFlag && hasExpiry && hasHeaders && Array.isArray(entry?.tags);
}

function storedResponse({ status, headers, body, freshUntil, closed, tags, retryWithToken }) {
  const isImmutable = freshUntil === null;
  const storedHeaders = {
    'Cache-Control': `public, s-maxage=${isImmutable ? ONE_DAY_SECONDS : FRESH_SECONDS}`,
    [ENTRY_HEADER]: JSON.stringify({ headers, freshUntil, closed, tags, retryWithToken }),
  };
  if (tags.length > 0) storedHeaders['Cache-Tag'] = tags.join(',');
  return new Response(body, { status, headers: storedHeaders });
}

export function createEdgeCache(cacheHost) {
  const urlOf = (key) => `https://${cacheHost}/__response-cache/${key}`;
  const copiesInProgress = new Set();
  let copyBytesInProgress = 0;

  function hasRoomForCopy(key, size) {
    const isAtCountLimit = copiesInProgress.size >= MAX_COPIES_AT_ONCE_PER_ISOLATE;
    const isOverByteLimit = copyBytesInProgress + size > MAX_COPY_BYTES_AT_ONCE_PER_ISOLATE;
    return !copiesInProgress.has(key) && !isAtCountLimit && !isOverByteLimit;
  }

  /** The cached response and its validated entry, or null. Malformed is a miss, never a public answer. */
  async function lookup(key) {
    const cache = await caches.open(CACHE_NAME);
    const response = await cache.match(urlOf(key));
    if (!response) return null;
    const entry = JSON.parse(response.headers.get(ENTRY_HEADER));
    return isValidEntry(entry) ? { response, entry } : null;
  }

  // One chain, so an entry a publication overtook is removed only after its own write. If this is
  // interrupted, the entry's expiry still bounds it.
  async function storeThenVerify(key, response, stillCurrent) {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(urlOf(key), response);
    if (!stillCurrent) return;
    const isCurrent = await stillCurrent().catch(() => false);
    if (!isCurrent) await cache.delete(urlOf(key));
  }

  return {
    lookup,

    // The ResponseCache interface of src/origin/response-cache.ts.
    async match(key) {
      try {
        const found = await lookup(key);
        if (!found) return null;
        return { status: found.response.status, ...found.entry, body: found.response.body ?? Buffer.alloc(0) };
      } catch (error) {
        console.error('cache match failed', error);
        return null;
      }
    },
    put(key, cached, stillCurrent) {
      const writing = storeThenVerify(key, storedResponse(cached), stillCurrent);
      waitUntil(writing.catch((error) => console.error('cache put failed', error)));
    },
    // A failed check rejects readBody, so nothing reaches the cache: its put never sees a stream that fails.
    putFromStream(key, entry, readBody) {
      const size = Number(entry.headers['Content-Length']);
      if (!hasRoomForCopy(key, size)) return;
      copiesInProgress.add(key);
      copyBytesInProgress += size;
      const copying = readBody()
        .then((body) => storeThenVerify(key, storedResponse({ ...entry, body })))
        .catch((error) => console.error('cache copy failed', error))
        .finally(() => {
          copiesInProgress.delete(key);
          copyBytesInProgress -= size;
        });
      waitUntil(copying);
    },
  };
}
