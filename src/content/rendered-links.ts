// The links of a page in its HTML, before the sanitizer: how one is written, which links to files of the media catalog
// are really there (catalog-links.ts), and that no link is inside another.
import type { Element, ElementContent, Nodes as HastNodes, Properties, Root as HastRoot } from 'hast';
import type { Link } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';

import { dataLinkMark, dataLinkProperties } from './data-link-html.js';
import { checkLinkUrl } from './urls.js';

/** What the generator remembers of an `<a>`; hast data is never written into HTML. */
type LinkMemory = { catalogOccurrence?: string };

/** The `<a>` of a checked link; that of a link to a file of the catalog remembers which one of the page it is. */
export function linkHast(node: Link, children: ElementContent[]): Element {
  const checked = checkLinkUrl(node.url);
  if (!checked.ok) throw new Error('Generator bug: unsafe link reached the renderer');
  const properties: Properties = { href: checked.href };
  if (node.title !== null && node.title !== undefined) properties.title = node.title;
  Object.assign(properties, dataLinkProperties(node));
  const link: Element = { type: 'element', tagName: 'a', properties, children };
  const occurrence = dataLinkMark(node)?.occurrence;
  if (occurrence !== undefined) link.data = { catalogOccurrence: occurrence } as Element['data'];
  return link;
}

/** Whether a link of the HTML stands by itself, or inside the text of another one. */
export type RenderedPlace = 'alone' | 'nested';

const isLink = (node: HastNodes): boolean => node.type === 'element' && node.tagName === 'a';

/** The occurrences of catalog links that the HTML has. */
export function renderedCatalogLinks(html: HastRoot): Map<string, RenderedPlace> {
  const found = new Map<string, RenderedPlace>();
  visitParents(html, 'element', (node, ancestors) => {
    const occurrence = (node.data as LinkMemory | undefined)?.catalogOccurrence;
    if (occurrence !== undefined) found.set(occurrence, ancestors.some(isLink) ? 'nested' : 'alone');
  });
  return found;
}

/**
 * Throws when an `<a>` has an `<a>` ancestor (content-components.md §5.1,
 * CONTENT_LINK_NESTED). page.ts and the Markdown-field check reject nested
 * links before rendering, and no component emits `<a>` of its own, so this
 * is a generator bug if it fires. The sanitizer does not remove nested links.
 */
export function assertNoNestedLinks(node: HastNodes, insideLink = false): void {
  if (isLink(node) && insideLink) throw new Error('Generator bug: a link inside a link reached the renderer');
  if (!('children' in node)) return;
  for (const child of node.children) assertNoNestedLinks(child, insideLink || isLink(node));
}
