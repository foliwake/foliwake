// The `<img>` of a picture in the body of a page (content-components.md §4.2), and the mark of one that may stand for
// its page (page-picture.ts). The mark is on the node only: the HTML never has it.
import { srcsetText } from '@foliwake/release-formats/media-urls';
import type { Element, Properties } from 'hast';

import { IMAGE_SIZES, type DescribedImage } from '../media/index.js';

/** A picture at one place of a page. */
export interface PlacedImage extends DescribedImage {
  /** This place may give the page its image. Absent: it may not. */
  standsForPage?: boolean;
}

declare module 'hast' {
  interface ElementData {
    /** On an `<img>` that may stand for its page: the picture. */
    pagePicture?: DescribedImage;
  }
}

/**
 * Image properties in the fixed attribute order (decisions §2):
 * [data-field] src srcset sizes width height alt. `src` is the largest
 * variant; width/height are the oriented original dimensions. A vector
 * picture is one file for every size, without srcset and sizes.
 */
function imageProperties(description: DescribedImage, alt: string, dataField?: string): Properties {
  const properties: Properties = {};
  if (dataField !== undefined) properties.dataField = dataField;
  properties.src = description.src;
  if (!description.isVector) {
    properties.srcSet = srcsetText(description.srcset);
    properties.sizes = IMAGE_SIZES;
  }
  properties.width = description.width;
  properties.height = description.height;
  properties.alt = alt;
  return properties;
}

/** Makes `element`, an empty `<img>`, the picture. */
export function fillImage(element: Element, image: PlacedImage, alt: string, dataField?: string): void {
  element.properties = imageProperties(image, alt, dataField);
  if (image.standsForPage) element.data = { pagePicture: image };
}

/** The `<img>` of a picture; `dataField` names the component field it is in. */
export function imageElement(image: PlacedImage, alt: string, dataField?: string): Element {
  const element: Element = { type: 'element', tagName: 'img', properties: {}, children: [] };
  fillImage(element, image, alt, dataField);
  return element;
}
