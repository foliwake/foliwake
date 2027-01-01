// A shared cache for finished live responses, kept by the runtime (the Worker's edge cache). A hit
// needs no store read, so cached pages keep working while the store is down. Publishing purges entries
// by tag; each entry also holds an absolute expiry, anchored before the request read anything, so
// a failed purge or a late write can serve old content for at most FRESH_MS. Entries hold the
// origin's own headers; send() applies access headers on the way out.
import { createHash } from 'node:crypto';
import type { OutgoingHttpHeaders } from 'node:http';

import { isDownloadOnly } from '@foliwake/release-formats/download-only';

// Raise when stored bytes or headers would change without a new release: a deployment that renders
// differently must not keep serving what an earlier one stored.
// v5: plain/2 (X-Code-Release, code release in the ETag); v6: compose/4 (import map);
// v7: `fw:` Cache-Tag headers, live delivery settings (asset prefix, CSP, canonical link);
// v8: compose/5 (site chrome: header and footer fragments, part of the page ETag).
// v9: site head settings and the page image (icons, social preview; `head` in the page ETag).
// v10: page identity on composed pages (X-Page-Id, Content-Language); the page ETag is unchanged.
// v11: a cached page can still give a header or footer picture high priority, bypassing composition.
const CACHE_FORMAT = 'v11';
// Assets alone: v10: the kinds registry's delivery (a GeoJSON or text data file has no `Accept-Ranges` header).
const ASSET_CACHE_FORMAT = 'v10';
// Files that are only downloaded (`.fwdl`) alone, so that a change of their headers drops no image or data file: an
// entry made before they had their policy is under the asset format, and is never looked for.
const DOWNLOAD_CACHE_FORMAT = 'download-v1';

/** How long a mutable entry may be served at most, counted from before its release was read. */
export const FRESH_MS = 5 * 60 * 1000;

export interface CachedResponse {
  retryWithToken?: boolean;
  status: number;
  headers: OutgoingHttpHeaders;
  /** A stream when the cache can hand one over, so that many hits at once hold no bodies in memory. */
  body: Buffer | ReadableStream<Uint8Array>;
  /** Epoch milliseconds after which the entry must not be served; null for an immutable asset. */
  freshUntil: number | null;
  /** The route needed a service token: a hit needs one too. */
  closed: boolean;
  /** Purge tags (pathTag, mutableTag). */
  tags: string[];
}

export interface ResponseCache {
  /** Null on a miss. A failing cache must answer null: it can only cost speed, never a response. */
  match(key: string): Promise<CachedResponse | null>;
  /**
   * Best effort, and never delays the response. After the write, asks `stillCurrent` and removes the
   * entry unless it answers true, a failure included. This removes most entries a publication overtook.
   * It can be interrupted, so the guarantee stays `freshUntil`.
   */
  put(key: string, response: CachedResponse, stillCurrent?: () => Promise<boolean>): void;
  /**
   * Stores an asset that is being streamed to its reader, from a read of its own: copying one stream for
   * two readers would hold the bytes the slower one has not taken. `readBody` gives the whole file once it
   * is proved, and rejects if it is not, and then nothing is stored. It holds the file in memory, so the
   * cache may decline without calling it. Best effort, like `put`.
   */
  putFromStream?(
    key: string,
    response: Omit<CachedResponse, 'body'>,
    readBody: () => Promise<Buffer>,
  ): void;
}

/** The key of a mutable route. */
export function routeCacheKey(site: string, route: string, query = ''): string {
  return `${CACHE_FORMAT}/route/${encodeURIComponent(site)}${route}${query ? `?${query}` : ''}`;
}

/** The key of an immutable asset, which keeps its address for as long as it exists. */
export function assetCacheKey(site: string, key: string): string {
  const format = isDownloadOnly(key) ? DOWNLOAD_CACHE_FORMAT : ASSET_CACHE_FORMAT;
  return `${format}/asset/${encodeURIComponent(site)}/${key}`;
}

/** The tag of every mutable entry of a site. */
export function mutableTag(site: string): string {
  return `fw:${encodeURIComponent(site)}:mutable`;
}

/** The tag of a logical path, shared by its page and plain representations; hashed to bound its length. */
export function pathTag(site: string, path: string): string {
  return `fw:${encodeURIComponent(site)}:p:${createHash('sha256').update(path).digest('hex').slice(0, 40)}`;
}
