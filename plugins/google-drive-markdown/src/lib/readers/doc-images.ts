// The images inserted in a Google Docs document of a google-drive-markdown scan (`docs: read`): every usable
// image of the tab downloaded while the page is read (its contentUri lives about 30 minutes), a few at a time,
// and named by its content (`doc-media/<sha-256>.<ext>` beside the document), so equal images are one file
// however often the documents of a folder use them. readMedia serves them by their `doc-media:` handle.
import { createHash } from 'node:crypto';

import { inlineImage, referencedInlineObjects } from '@foliwake/google-docs/convert';
import { SourceFailure } from '@foliwake/google-docs/http';
import { fetchImage } from '@foliwake/google-docs/media';
import type { OperationContext } from 'foliwake/plugin-api';

/** An image of the tab, downloaded and named. */
export type Acquired = { objectId: string; name: string; handle: string; bytes: Uint8Array; mediaType: string };
/** What naming an image needs. */
export type ImageItem = { doc?: { id: string } | null; nativeId: string; path: string };

const MEDIA_FOLDER = 'doc-media';
const HANDLE_PREFIX = 'doc-media:';
/** Images of one document downloaded at once (pages are read DOWNLOADS_AT_ONCE at a time by the engine). */
const IMAGES_AT_ONCE = 4;

/** Whether a media handle names an image of a document (not a file of the folder). */
export const isDocMediaHandle = (handle: string) => handle.startsWith(HANDLE_PREFIX);

/**
 * Every image the tab shows, downloaded now (its contentUri lives about 30 minutes) and named by its content.
 * At most IMAGES_AT_ONCE downloads run at a time (each is a round trip or two to Google, and a lesson has a dozen
 * images); the result keeps the document's order, and a failure is the one of the first image that failed, in
 * that order, whichever finished first. An object that is not a usable image is left to the converter, which
 * reports it where it is.
 */
export async function acquireImages(
  item: ImageItem,
  tab: any,
  tabId: string | null,
  op: OperationContext,
): Promise<Acquired[]> {
  const objectIds = referencedInlineObjects(tab).filter((objectId) => inlineImage(tab, objectId).ok);
  const settled = await inOrder(objectIds, IMAGES_AT_ONCE, (objectId) => acquireImage(item, tab, tabId, objectId, op));
  const failed = settled.find((result) => result?.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  return settled.map((result) => (result as PromiseFulfilledResult<Acquired>).value);
}

/** One image of the tab, downloaded and named by its content. */
async function acquireImage(
  item: ImageItem,
  tab: any,
  tabId: string | null,
  objectId: string,
  op: OperationContext,
): Promise<Acquired> {
  const image = inlineImage(tab, objectId) as { ok: true; contentUri: string };
  const fetched = await fetchImage(op, image.contentUri).catch((error) => {
    const element = `inline object ${objectId}`;
    if (error instanceof SourceFailure && error.origin === null) {
      error.origin = { kind: 'element', document: item.doc?.id ?? item.nativeId, tab: tabId, element, field: null };
    }
    throw error;
  });
  const digest = createHash('sha256').update(fetched.bytes).digest('hex').slice(0, 32);
  const name = `${MEDIA_FOLDER}/${digest}.${fetched.extension}`;
  return { objectId, name, handle: `${HANDLE_PREFIX}${mediaPath(item.path, name)}`, ...fetched };
}

/**
 * `run` over `items`, at most `limit` at a time; the outcomes in the order of `items`. After a failure no
 * further item is started (items start in order, so none before a failed one is left out); the slots of
 * items never started stay empty.
 */
async function inOrder<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<Array<PromiseSettledResult<R> | undefined>> {
  const settled: Array<PromiseSettledResult<R> | undefined> = new Array(items.length);
  let cursor = 0;
  let failed = false;
  const worker = async () => {
    for (let index = cursor++; index < items.length && !failed; index = cursor++) {
      const item = items[index] as T;
      settled[index] = await run(item).then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason) => {
          failed = true;
          return { status: 'rejected' as const, reason };
        },
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return settled;
}

/** The folder-relative path of a media name beside `document`. */
const mediaPath = (document: string, name: string) => {
  const slash = document.lastIndexOf('/');
  return slash < 0 ? name : `${document.slice(0, slash)}/${name}`;
};
