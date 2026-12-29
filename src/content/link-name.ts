// Whether a link of a page has a name that a screen reader can say: text, or a picture with a description.

import type { Link, LinkReference, Nodes, Root } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import { aboutLink } from './data-link-html.js';
import { markdownAlt } from './image-alt.js';
import type { ReferenceNode } from './reference-resolve.js';

/** What CONTENT_LINK_UNNAMED says: a warning, the link is rendered all the same. */
export const LINK_UNNAMED = Object.freeze({
  code: 'CONTENT_LINK_UNNAMED',
  message: 'The link has no text: a screen reader cannot say where it leads.',
  fix: 'Write text inside the link, or describe its picture: `[![where the link leads](…)](…)`.',
});

/** The same in the text of a lesson, where a picture is refused. */
export const LESSON_LINK_UNNAMED = Object.freeze({ ...LINK_UNNAMED, fix: 'Write text inside the link.' });

const termFix = (ref: string): string =>
  `Write text between the brackets, or write \`${ref}\` in backquotes instead of the link: it shows its own name.`;

/**
 * No text and only decorative pictures. A picture whose description is missing is reported as such, and that
 * advice gives the link its name; a reference inside the link (`reference-resolve.ts`) shows a name or a value.
 */
export function isLinkUnnamed(link: Link | LinkReference | ReferenceNode): boolean {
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

type Report = (
  code: string,
  position: SourcePosition,
  message: string,
  fix: string | null,
  extra: { asset?: string },
) => unknown;

/** A term with an address, written `[text](kind:value)`: it is rendered as a link around the text of the author. */
const isTermLink = ({ data }: ReferenceNode): boolean =>
  data.render === 'term' && data.href !== null && data.text === null;

/** What to do about an unnamed link; null: the node is no link, or it has a name. */
function fixOf(node: Nodes | ReferenceNode): string | null {
  if (node.type === 'reference') return isTermLink(node) && isLinkUnnamed(node) ? termFix(node.value) : null;
  if (node.type !== 'link' && node.type !== 'linkReference') return null;
  return isLinkUnnamed(node) ? LINK_UNNAMED.fix : null;
}

/** Reports each unnamed link of a page, those inside its blocks too, once its references are resolved. */
export function reportUnnamedLinks(tree: Root, report: Report): void {
  visitParents(tree, (node) => {
    const fix = fixOf(node);
    if (fix === null) return;
    const { line = 1, column = 1 } = node.position?.start ?? {};
    const about = node.type === 'link' ? aboutLink(node) : {};
    report(LINK_UNNAMED.code, { line, column }, LINK_UNNAMED.message, fix, about);
  });
}
