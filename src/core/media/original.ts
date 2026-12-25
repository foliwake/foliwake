// The original of one version of an item (docs/contracts/media-catalog.md §8, §9): asked for by item and version, never
// by hash, and read only after the access check of `media.get`.
import { type ItemVersion, objectKeyOf } from '../../catalog/index.js';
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
  const version: ItemVersion = requireVersion(item, request.version);
  const found = await media.store.get(objectKeyOf(version));
  if (found.status === 'ok') return { version, bytes: found.body };
  throw refusal('MEDIA_ORIGINAL_MISSING', 'not_found', 'The storage of this site does not hold the picture any more.');
}
