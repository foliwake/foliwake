// The computed properties of an index that show the page image (docs/contracts/releases-delivery.md §3.7): from the
// metadata of the entry alone, with the URLs that pages of the same channel have.
import { prefixedMediaUrl, srcsetText } from '@foliwake/release-formats/media-urls';
import type { QueryComputedProperty } from '@foliwake/release-formats/query-properties';

import type { Channel, ContentEntry, ContentEntryMetadata } from './records.js';

/** How the pictures of an index are served. */
export interface PictureDelivery {
  channel: Channel;
  /** `delivery.assetPrefix` of the code, '' without one. Only live pages have their media under it. */
  assetPrefix: string;
}

type Candidates = NonNullable<ContentEntryMetadata['image_srcset']>;

/** The candidates of an entry, none when it was compiled before entries had them. */
function candidatesOf({ metadata }: ContentEntry, channel: Channel): Readonly<Candidates> {
  const { image, image_srcset: candidates = [], image_cdn: cdn } = metadata;
  const largest = candidates.at(-1);
  if (image === undefined || largest === undefined) return [];
  // The CDN serves live pictures only. A preview has the one stored file, which is as wide as the original.
  const isOutOfReach = channel === 'preview' && cdn !== undefined;
  return isOutOfReach ? [{ width: largest.width, url: image }] : candidates;
}

/** The cell of a computed property; "" for a page without a picture, or without its candidates. */
export function pictureCell(property: QueryComputedProperty, entry: ContentEntry, delivery: PictureDelivery): string {
  const prefix = delivery.channel === 'live' ? delivery.assetPrefix : '';
  switch (property) {
    case 'image.src':
      return prefixedMediaUrl(entry.metadata.image ?? '', prefix);
    case 'image.srcset': {
      const candidates = candidatesOf(entry, delivery.channel);
      return srcsetText(candidates.map(({ width, url }) => ({ width, url: prefixedMediaUrl(url, prefix) })));
    }
  }
}
