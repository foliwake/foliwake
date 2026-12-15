// The HTML properties of a page's images, and the rule of their alternative text (content-components.md §5.2).
// An author says that a picture is decorative with a space between the brackets, `![ ](picture.jpg)`: any
// Markdown tool shows it as a picture without a description, and nobody leaves it there by forgetting.

import type { Properties } from 'hast';
import { IMAGE_SIZES, type DescribedImage } from '../media/index.js';

/** What CONTENT_IMAGE_ALT_MISSING says. */
export const ALT_MISSING = Object.freeze({
  message: 'The image has no alt text; it is rendered with alt="".',
  fix:
    'Describe the image: `![what the image shows](…)`. ' +
    'If it is only decorative, put a space between the brackets: `![ ](…)`.',
});

/** Neither described nor said to be decorative. */
export const isAltMissing = (alt: string | null | undefined): boolean => !alt;

/** The `alt` of the page: a blank one, the author's word for a decorative picture, is empty. */
const renderedAlt = (alt: string): string => (alt.trim() === '' ? '' : alt);

/**
 * Image properties in the fixed attribute order (decisions §2):
 * [data-field] src srcset sizes width height alt. `src` is the largest
 * variant; width/height are the oriented original dimensions.
 */
export function imageProperties(description: DescribedImage, alt: string, dataField?: string): Properties {
  const properties: Properties = {};
  if (dataField !== undefined) properties.dataField = dataField;
  properties.src = description.src;
  properties.srcSet = description.srcset.map((variant) => `${variant.url} ${variant.width}w`).join(', ');
  properties.sizes = IMAGE_SIZES;
  properties.width = description.width;
  properties.height = description.height;
  properties.alt = renderedAlt(alt);
  return properties;
}
