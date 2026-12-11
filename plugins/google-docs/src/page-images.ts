// The images of one page, acquired while the page is read: each inline image the tab references is fetched
// (media.ts) and named next to the page document; the bytes are kept for readMedia, never downloaded again.
import type { OperationContext } from 'foliwake/plugin-api';

import { inlineImage, referencedInlineObjects } from './convert.js';
import { fetchImage, mediaBaseName } from './media.js';
import { SourceFailure } from './source-failure.js';

/** One acquired image: its inline object, media name, opaque handle and bytes. */
export interface AcquiredImage {
  objectId: string;
  name: string;
  handle: string;
  bytes: Uint8Array;
  mediaType: string;
}

/** Where an image of the page is read from: the page, its document and tab, and the media folder. */
export interface ImagePlace {
  nativeId: string;
  documentId: string;
  tabId: string | null;
  mediaDir: string;
}

/** One image's bytes; a failure without origin gets the image's inline object as its origin. */
async function fetchPageImage(op: OperationContext, contentUri: string, place: ImagePlace, objectId: string) {
  try {
    return await fetchImage(op, contentUri);
  } catch (error) {
    if (error instanceof SourceFailure && error.origin === null) {
      const element = `inline object ${objectId}`;
      error.origin = { kind: 'element', document: place.documentId, tab: place.tabId, element, field: null };
    }
    throw error;
  }
}

/** Every referenced inline image of the tab content, fetched in order, and the media names by inline object. */
export async function acquireImages(op: OperationContext, content: Record<string, any>, place: ImagePlace) {
  const names = new Map<string, { name: string }>();
  const acquired: AcquiredImage[] = [];
  for (const objectId of referencedInlineObjects(content)) {
    const image = inlineImage(content, objectId);
    if (!image.ok) continue; // the converter reports it with its location
    const fetched = await fetchPageImage(op, image.contentUri, place, objectId);
    const base = mediaBaseName(place.nativeId, objectId);
    const name = `${place.mediaDir}/${base}.${fetched.extension}`;
    names.set(objectId, { name });
    acquired.push({ objectId, name, handle: `img_${base}`, bytes: fetched.bytes, mediaType: fetched.mediaType });
  }
  return { names, acquired };
}
