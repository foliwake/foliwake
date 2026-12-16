// Serves a cached public asset as a stream, never held in memory, however many requests want it at once.
// Only assets the origin already proved committed are in this cache; anything else goes on to the origin.
import { assetKeyOf, cacheControlForUrl } from '@foliwake/origin/asset-urls';
import { assetCacheKey } from '@foliwake/origin/response-cache';
import { rangesOnlyAbove } from '@foliwake/release-formats/data-files';

// A format whose large files are sent in parts only: the origin tells them by size, before it asks any cache.
const isDecidedByOrigin = (assetKey) => rangesOnlyAbove(/\.[a-z0-9]+$/.exec(assetKey)?.[0] ?? '') !== null;

const isReadMethod = (method) => method === 'GET' || method === 'HEAD';

function responseHeadersOf(entry, url) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(entry.headers)) headers.set(name, String(value));
  const cacheControl = headers.get('Cache-Control');
  if (cacheControl !== null) headers.set('Cache-Control', cacheControlForUrl(cacheControl, url));
  headers.set('X-Cache', 'HIT');
  return headers;
}

/** A Response for a cached asset, or null when the origin should answer. */
export async function assetFromCache(request, pathname, { site, edgeCache, isEmergencyDenied, maxAssetBytes }) {
  const assetKey = assetKeyOf(pathname);
  if (!assetKey || !isReadMethod(request.method)) return null;
  if (request.headers.has('Range')) return null; // answered by the origin from the store, never from the cache
  if (isDecidedByOrigin(assetKey)) return null;
  if (isEmergencyDenied(pathname)) return null; // the origin answers 403

  try {
    const found = await edgeCache.lookup(assetCacheKey(site, assetKey));
    if (!found) return null;
    const { response, entry } = found;
    const isPublicAsset = entry.freshUntil === null && entry.closed === false;
    if (!isPublicAsset) return null;
    // Kept before the ceiling was lowered. The origin answers, after the eligibility proof.
    if (Number(entry.headers['Content-Length']) > maxAssetBytes) {
      await response.body?.cancel();
      return null;
    }

    const headers = responseHeadersOf(entry, request.url);
    if (request.headers.get('If-None-Match') === entry.headers.ETag) {
      headers.delete('Content-Length');
      return new Response(null, { status: 304, headers });
    }
    const body = request.method === 'HEAD' ? null : response.body;
    return new Response(body, { status: response.status, headers });
  } catch (error) {
    console.error('asset cache failed', error);
    return null;
  }
}
