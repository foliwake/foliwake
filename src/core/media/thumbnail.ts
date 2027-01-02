// A small picture of one version of an item, for the dashboard: asked for by item and version, never by hash, and only
// after the access check. Made at the request and kept nowhere: the tag of the answer follows from the original's hash,
// so a browser that still has the picture is answered without a read of the original.
import { type ItemVersion, isPictureVersion } from '../../catalog/index.js';
import { type ThumbnailProfile, THUMBNAIL_VERSION, thumbnailBytes, thumbnailExtension } from '../../media/thumbnail.js';
import { refusal } from '../errors.js';
import type { CoreContext } from '../trpc.js';
import { openMedia } from './access.js';
import { requireItem, requireVersion } from './lookup.js';
import { originalBytes } from './original.js';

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
  /** What it is: a WebP picture, or an SVG, which is shown itself. */
  ext: '.webp' | '.svg';
  /** Its bytes; `signal`: nobody waits for them any more. */
  bytes(signal: AbortSignal): Promise<Buffer>;
}

const NOT_A_PICTURE = 'This item is not a picture, so there is no small picture of it.';

/** Before the tag is made: a browser that sends a matching one would be told that it has the picture. */
function requirePicture(version: ItemVersion): void {
  if (!isPictureVersion(version)) throw refusal('MEDIA_KIND_UNSUPPORTED', 'refused', NOT_A_PICTURE);
}

/** The picture of a version for a caller who may read its item; refused as `media.get` refuses the item. */
export async function thumbnailOf(ctx: CoreContext, request: ThumbnailRequest): Promise<Thumbnail> {
  const media = await openMedia(ctx, request.site, 'read');
  const { state } = await media.catalog.read();
  const version = requireVersion(requireItem(media, state, `~${request.item}`, 'read'), request.version);
  requirePicture(version);
  const etag = `"${THUMBNAIL_VERSION}-${request.profile}-${version.sha256}"`;
  const ext = `.${version.ext}`;
  const bytes = (signal: AbortSignal) =>
    thumbnailBytes(() => originalBytes(media.store, version, signal), { profile: request.profile, ext, signal });
  return { etag, ext: thumbnailExtension(ext), bytes };
}
