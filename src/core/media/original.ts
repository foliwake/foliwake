// The original of one version of an item (docs/contracts/media-catalog.md §8, §9): asked for by item and version, never
// by hash, and read only after the access check of `media.get`.
import { type ItemVersion, OriginalUnavailable, readOriginal as bytesOf } from '../../catalog/index.js';
import type { Store } from '../../store/types.js';
import { refusal } from '../errors.js';
import type { CoreContext } from '../trpc.js';
import { openMedia } from './access.js';
import { requireItem, requireVersion } from './lookup.js';

export interface OriginalRequest {
  site: string;
  /** The id of the item, which a rename never changes. */
  item: string;
  version: number;
}

export interface OriginalFile {
  /** A name to save it under. */
  name: string;
  bytes: Buffer;
}

/** `signal`: aborted when nobody waits for the file any more. */
export async function readOriginal(
  ctx: CoreContext,
  request: OriginalRequest,
  signal?: AbortSignal,
): Promise<OriginalFile> {
  const media = await openMedia(ctx, request.site, 'read');
  const { state } = await media.catalog.read();
  const item = requireItem(media, state, `~${request.item}`, 'read');
  const version = requireVersion(item, request.version);
  return { name: fileNameOf(item.path, version), bytes: await originalBytes(media.store, version, signal) };
}

/** `signs/left-arm`, version 2 → `left-arm-v2.png`. A path holds `a-z 0-9 _ - /` only, so the name is safe anywhere. */
const fileNameOf = (path: string, { n, ext }: ItemVersion): string => `${path.split('/').at(-1)}-v${n}.${ext}`;

/** The original of a version the caller may read; refused when the store lost it or holds other bytes. */
export async function originalBytes(store: Store, version: ItemVersion, signal?: AbortSignal): Promise<Buffer> {
  try {
    return await bytesOf(store, version, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw error instanceof OriginalUnavailable ? unavailable(error) : error;
  }
}

const NO_DOWNLOADS_YET = 'This item is a file to download, not a picture; it cannot be read by its item yet.';

/** Missing or damaged is a "no" for this picture; a storage that did not answer may answer later. */
function unavailable({ why, message }: OriginalUnavailable) {
  const text = `The picture cannot be read: ${message}.`;
  if (why === 'download') return refusal('MEDIA_KIND_UNSUPPORTED', 'refused', NO_DOWNLOADS_YET);
  if (why === 'unread') return refusal('MEDIA_ORIGINAL_UNREAD', 'unavailable', text);
  return refusal('MEDIA_ORIGINAL_MISSING', 'not_found', text);
}
