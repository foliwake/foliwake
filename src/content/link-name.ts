// Whether a link of a page has a name that a screen reader can say: text, or a picture with a description.

import type { Link, LinkReference } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';
import { markdownAlt } from './image-alt.js';

/** What CONTENT_LINK_UNNAMED says. */
export const LINK_UNNAMED = Object.freeze({
  message: 'The link has no text: a screen reader cannot say where it leads.',
  fix: 'Write text inside the link, or describe its picture: `[![where the link leads](…)](…)`.',
});

/**
 * No text and only decorative pictures. A picture whose description is missing is reported as such, and that
 * advice gives the link its name; a resolved reference (`reference-resolve.ts`) always shows a name or a value.
 */
export function isLinkUnnamed(link: Link | LinkReference): boolean {
  let named = false;
  visitParents(link, (node) => {
    if (node === link) return;
    if (node.type === 'image' || node.type === 'imageReference') {
      const alt = markdownAlt(node.alt);
      if (alt.missing || alt.text !== '') named = true;
    } else if ('value' in node) {
      if (node.value.trim() !== '') named = true;
    }
  });
  return !named;
}
