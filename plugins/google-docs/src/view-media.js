// Images of a document read for an author's view (plugin API `readItem` / `openMedia`): not downloaded
// while the page is read, but named by an opaque handle and fetched when a browser asks for one.
//
// The handle's contentUri is a capability URL that Google keeps valid for about 30 minutes. It stays in
// this process's memory only (never in a result, handle, log line or the engine's state), for at most
// HANDLE_TTL_MS, bound to the source and the document whose page named it. Process memory is a cache:
// after a restart or an expiry the view is simply read again, which hands out new handles.
import { createHash } from 'node:crypto';

/** How long a handle can be opened: shorter than the ~30 minutes Google keeps a contentUri valid. */
export const HANDLE_TTL_MS = 25 * 60 * 1000;
/** Handles kept at most (the oldest go first); a lesson has a dozen images. */
const MAX_HANDLES = 4096;
/** CSS pixels per point: Docs gives an image's size in points (1 pt = 1/72 in, 1 px = 1/96 in). */
const PX_PER_PT = 96 / 72;

/** @type {Map<string, { contentUri: string, expiresAt: number }>} */
const handles = new Map();

/** @param {string} sourceId @param {string} nativeId @param {string} handle */
const keyOf = (sourceId, nativeId, handle) => JSON.stringify([sourceId, nativeId, handle]);

/**
 * The handle of an image of a document at a revision: opaque, stable while the document does not change.
 * @param {string} nativeId @param {string} objectId @param {string | null} revision
 */
export function viewHandle(nativeId, objectId, revision) {
  const digest = createHash('sha256').update(JSON.stringify([nativeId, objectId, revision])).digest('hex');
  return `view:${digest.slice(0, 40)}`;
}

/**
 * Remembers where a handle's image is, until HANDLE_TTL_MS from `now`.
 * @param {{ sourceId: string, nativeId: string, handle: string, contentUri: string }} image
 * @param {number} [now]
 */
export function rememberViewImage({ sourceId, nativeId, handle, contentUri }, now = Date.now()) {
  for (const [key, kept] of handles) if (kept.expiresAt <= now) handles.delete(key);
  const key = keyOf(sourceId, nativeId, handle);
  handles.delete(key);
  handles.set(key, { contentUri, expiresAt: now + HANDLE_TTL_MS });
  while (handles.size > MAX_HANDLES) handles.delete(/** @type {string} */ (handles.keys().next().value));
}

/**
 * The contentUri behind a handle of this source and document, or null when unknown or expired.
 * @param {string} sourceId @param {string} nativeId @param {string} handle @param {number} [now]
 * @returns {string | null}
 */
export function viewImageUri(sourceId, nativeId, handle, now = Date.now()) {
  const key = keyOf(sourceId, nativeId, handle);
  const kept = handles.get(key);
  if (!kept) return null;
  if (kept.expiresAt > now) return kept.contentUri;
  handles.delete(key);
  return null;
}

/** Tests only: forget every handle. */
export function forgetViewImages() {
  handles.clear();
}

/**
 * The size an inline image is shown at in the document, in whole CSS pixels, or null when Docs gives none.
 * @param {any} tab the Docs API `documentTab` @param {string} objectId
 * @returns {{ width: number, height: number } | null}
 */
export function inlineImageSize(tab, objectId) {
  const size = tab?.inlineObjects?.[objectId]?.inlineObjectProperties?.embeddedObject?.size;
  const pixels = (/** @type {any} */ dimension) => {
    if (dimension?.unit !== 'PT' || typeof dimension.magnitude !== 'number') return null;
    const value = Math.round(dimension.magnitude * PX_PER_PT);
    return value > 0 && value <= 100_000 ? value : null;
  };
  const width = pixels(size?.width);
  const height = pixels(size?.height);
  return width === null || height === null ? null : { width, height };
}
