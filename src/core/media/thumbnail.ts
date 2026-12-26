// A small picture of one version of an item, for the dashboard: asked for by item and version, never by hash, and only
// after the access check. Made at the request and kept nowhere: the tag of the answer follows from the original's hash,
// so a browser that still has the picture is answered without a read of the original.
import type { CatalogItem, ItemVersion } from '../../catalog/index.js';
import { storedKeyOf } from '../../files/key-class.js';
import { type ThumbnailProfile, THUMBNAIL_VERSION, encodeThumbnail } from '../../media/thumbnail.js';
import type { Store } from '../../store/types.js';
import { refusal } from '../errors.js';
import type { CoreContext } from '../trpc.js';
import { openMedia } from './access.js';
import { requireItem } from './lookup.js';

export interface ThumbnailRequest {
  site: string;
  /** The id of the item, which a rename never changes. */
  item: string;
  version: number;
  profile: ThumbnailProfile;
}

export interface Thumbnail {
  /** Names the picture: the same original, profile and encoder give the same tag. */
  etag: string;
  /** Its WebP bytes; `signal`: nobody waits for them any more. */
  bytes(signal: AbortSignal): Promise<Buffer>;
}

const versionOf = (item: CatalogItem, n: number): ItemVersion => {
  const version = item.versions.find((each) => each.n === n);
  if (version === undefined) throw refusal('MEDIA_VERSION_UNKNOWN', 'not_found', 'The item has no such version.');
  return version;
};

async function originalOf(store: Store, version: ItemVersion): Promise<Buffer> {
  const { class: keyClass, sha256, ext } = version;
  const found = await store.get(storedKeyOf(keyClass, sha256, `.${ext}`));
  if (found.status === 'ok') return Buffer.from(found.body);
  throw refusal('MEDIA_ORIGINAL_MISSING', 'not_found', 'The storage of this site does not hold the picture any more.');
}

/** The picture of a version for a caller who may read its item; refused as `media.get` refuses the item. */
export async function thumbnailOf(ctx: CoreContext, request: ThumbnailRequest): Promise<Thumbnail> {
  const media = await openMedia(ctx, request.site, 'read');
  const { state } = await media.catalog.read();
  const version = versionOf(requireItem(media, state, `~${request.item}`, 'read'), request.version);
  const etag = `"${THUMBNAIL_VERSION}-${request.profile}-${version.sha256}"`;
  const bytes = (signal: AbortSignal) =>
    encodeThumbnail(() => originalOf(media.store, version), { profile: request.profile, signal });
  return { etag, bytes };
}
