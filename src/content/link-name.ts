// Whether a link of a page has a name that a screen reader can say: text, or a picture with a description.

import type { Link, LinkReference, Root } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import { markdownAlt } from './image-alt.js';

/** What CONTENT_LINK_UNNAMED says: a warning, the link is rendered all the same. */
export const LINK_UNNAMED = Object.freeze({
  code: 'CONTENT_LINK_UNNAMED',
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

type Report = (code: string, position: SourcePosition, message: string, fix?: string | null) => unknown;

/** Reports each unnamed link of a page, those inside its blocks too. */
export function reportUnnamedLinks(tree: Root, report: Report): void {
  visitParents(tree, (node) => {
    if ((node.type !== 'link' && node.type !== 'linkReference') || !isLinkUnnamed(node)) return;
    const { line = 1, column = 1 } = node.position?.start ?? {};
    report(LINK_UNNAMED.code, { line, column }, LINK_UNNAMED.message, LINK_UNNAMED.fix);
  });
}
