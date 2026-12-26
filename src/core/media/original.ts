// The original of one version of an item (docs/contracts/media-catalog.md §8, §9): asked for by item and version, never
// by hash, and read only after the access check of `media.get`.
import { OriginalUnavailable, readOriginal as bytesOf } from '../../catalog/index.js';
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

export async function readOriginal(ctx: CoreContext, request: OriginalRequest) {
  const media = await openMedia(ctx, request.site, 'read');
  const { state } = await media.catalog.read();
  const item = requireItem(media, state, `~${request.item}`, 'read');
  const version = requireVersion(item, request.version);
  try {
    return { version, bytes: await bytesOf(media.store, version) };
  } catch (error) {
    throw error instanceof OriginalUnavailable ? unavailable(error) : error;
  }
}

/** Missing or damaged is a "no" for this picture; a storage that did not answer may answer later. */
function unavailable({ why, message }: OriginalUnavailable) {
  const text = `The picture cannot be read: ${message}.`;
  if (why === 'unread') return refusal('MEDIA_ORIGINAL_UNREAD', 'unavailable', text);
  return refusal('MEDIA_ORIGINAL_MISSING', 'not_found', text);
}
