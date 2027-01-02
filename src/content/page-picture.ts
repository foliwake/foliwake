// The page image of a page that names none (content-components.md §2.2, `pageImage: first`): the first picture of its
// body that may stand for it. The choice belongs to a place, not to a file: the same file may be decorative at one
// place and content at the next. Every place says so where its picture is looked up (page-images.ts); a picture that
// is not marked, such as an inline reference, is never chosen.
import type { Root } from 'hast';

import type { DescribedImage } from '../media/index.js';
import { type MarkdownAlt, isDecorative } from './image-alt.js';
import type { PlacedImage } from './image-html.js';
import { imagesOf } from './image-loading.js';
import type { FoundImage } from './image-lookup.js';
import type { PageResult } from './page.js';

/** The picture found for a place, with the alt text that the author wrote there. */
export function placedImage({ description, isStandIn }: FoundImage, written: MarkdownAlt): PlacedImage {
  // Social networks, for which most pages have an image, show no vector picture; a page can still name one.
  const mayStand = !isStandIn && !isDecorative(written) && !description.isVector;
  return { ...description, standsForPage: mayStand };
}

/** Records the page image of a page: its URL, the largest variant, and its candidates: none of a vector picture. */
export function setPageImage(result: PageResult, picture: DescribedImage): void {
  result.image = picture.src;
  result.imageSrcset = picture.srcset;
}

/** The first picture of a finished body, in document order, that may stand for the page; null without one. */
export function firstPagePicture(body: Root): DescribedImage | null {
  for (const image of imagesOf(body)) {
    if (image.data?.pagePicture !== undefined) return image.data.pagePicture;
  }
  return null;
}
