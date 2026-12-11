// Images of a document read for an author's view (plugin API `readItem` / `openMedia`): not downloaded
// while the page is read, but named by an opaque handle and fetched when a browser asks for one. The rules
// for the handle's contentUri are described at rememberViewImage.
import { createHash } from 'node:crypto';

/** How long a handle can be opened: shorter than the ~30 minutes Google keeps a contentUri valid. */
export const HANDLE_TTL_MS = 25 * 60 * 1000;
/** Handles kept at most (the oldest go first); a lesson has a dozen images. */
const MAX_HANDLES = 4096;
/** CSS pixels per point: Docs gives an image's size in points (1 pt = 1/72 in, 1 px = 1/96 in). */
const PX_PER_PT = 96 / 72;

const handles = new Map<string, { contentUri: string; expiresAt: number }>();

const keyOf = (sourceId: string, nativeId: string, handle: string) => JSON.stringify([sourceId, nativeId, handle]);

/** The handle of an image of a document at a revision: opaque, stable while the document does not change. */
export function viewHandle(nativeId: string, objectId: string, revision: string | null): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([nativeId, objectId, revision]))
    .digest('hex');
  return `view:${digest.slice(0, 40)}`;
}

/**
 * Remembers where a handle's image is, until HANDLE_TTL_MS from `now`.
 *
 * The handle's contentUri is a capability URL that Google keeps valid for about 30 minutes. It stays in
 * this process's memory only (never in a result, handle, log line or the engine's state), for at most
 * HANDLE_TTL_MS, bound to the source and the document whose page named it. Process memory is a cache:
 * after a restart or an expiry the view is simply read again, which hands out new handles.
 */
export function rememberViewImage(
  {
    sourceId,
    nativeId,
    handle,
    contentUri,
  }: { sourceId: string; nativeId: string; handle: string; contentUri: string },
  now: number = Date.now(),
): void {
  for (const [key, kept] of handles) {
    if (kept.expiresAt <= now) handles.delete(key);
  }
  const key = keyOf(sourceId, nativeId, handle);
  handles.delete(key);
  handles.set(key, { contentUri, expiresAt: now + HANDLE_TTL_MS });
  while (handles.size > MAX_HANDLES) {
    handles.delete(handles.keys().next().value as string);
  }
}

/** The contentUri behind a handle of this source and document, or null when unknown or expired. */
export function viewImageUri(
  sourceId: string,
  nativeId: string,
  handle: string,
  now: number = Date.now(),
): string | null {
  const key = keyOf(sourceId, nativeId, handle);
  const kept = handles.get(key);
  if (!kept) return null;
  if (kept.expiresAt > now) return kept.contentUri;
  handles.delete(key);
  return null;
}

/** Tests only: forget every handle. */
export function forgetViewImages(): void {
  handles.clear();
}

/** A Docs dimension in points as whole CSS pixels, or null. */
function pixels(dimension: any): number | null {
  if (dimension?.unit !== 'PT' || typeof dimension.magnitude !== 'number') return null;
  const value = Math.round(dimension.magnitude * PX_PER_PT);
  return value > 0 && value <= 100_000 ? value : null;
}

/**
 * The size an inline image is shown at in the document, in whole CSS pixels, or null when Docs gives none.
 * @param tab the Docs API `documentTab`
 */
export function inlineImageSize(tab: any, objectId: string): { width: number; height: number } | null {
  const size = tab?.inlineObjects?.[objectId]?.inlineObjectProperties?.embeddedObject?.size;
  const width = pixels(size?.width);
  const height = pixels(size?.height);
  return width === null || height === null ? null : { width, height };
}
