// The inline content of site block fields (site-blocks.ts): which inline nodes a field takes, and its HTML.
// Text, bold, italic, code and inline references everywhere; images inside text too, except in heading
// fields. An image is rendered as an empty <img> that page.ts fills once the image is checked and described,
// as it fills an image field's <figure> (page-images.ts placeSiteImages). A data link (page-data.ts) is allowed where
// images are, never in a heading field; page-data.ts has checked it before blocks are read, so it renders as is.

import type { Element, ElementContent } from 'hast';
import type { Image, PhrasingContent } from 'mdast';
import { mdastToHast } from './render.js';
import { DATA_LINK, isDataLinkNode } from './data-link-html.js';
import { notAllowedProblem } from './data-not-allowed.js';
import type { SiteBlockImage } from './site-blocks.js';

export const INLINE: ReadonlySet<string> = new Set(['text', 'strong', 'emphasis', 'inlineCode', 'reference']);
// Text-like fields also take images inside their text; a heading field does not (it is the block's title).
export const INLINE_WITH_IMAGES: ReadonlySet<string> = new Set([...INLINE, 'image', DATA_LINK]);
// Marks the <img> of an image inside text until prepareBlock hands it to page.ts (never in the output).
const IMAGE_SLOT = 'dataFoliwakeImageSlot';

function toPlain(children: readonly PhrasingContent[]): string {
  return children
    .map((c) => ('value' in c ? String(c.value) : 'children' in c ? toPlain(c.children as PhrasingContent[]) : ''))
    .join('');
}

/** Whether inline content holds no text and no image (an image alone is content: a picture answer). */
export function isBlank(children: readonly PhrasingContent[]): boolean {
  return toPlain(children).trim() === '' && !hasImage(children);
}

function hasImage(children: readonly PhrasingContent[]): boolean {
  return children.some((c) => c.type === 'image' || ('children' in c && hasImage(c.children as PhrasingContent[])));
}

/** What a node `findForeign` found is told as: `where` it stands, and what is `allowed` there. */
export function foreignProblem(
  foreign: PhrasingContent,
  where: string,
  allowed: ReadonlySet<string>,
): { message: string; fix: string | null } {
  const notAllowed = notAllowedProblem(foreign);
  // Where the field takes data links, only the site's settings stand in the way.
  if (notAllowed && allowed.has(DATA_LINK)) return notAllowed;
  if (notAllowed || isDataLinkNode(foreign)) {
    return { message: `A data link is not allowed in ${where}; put it in a text or list field.`, fix: null };
  }
  const supported = allowed.has('image') ? 'text, bold, italic, code, images' : 'text, bold, italic, code';
  return { message: `"${foreign.type}" is not supported in ${where} yet (supported: ${supported}).`, fix: null };
}

export function findForeign(
  children: readonly PhrasingContent[],
  allowed: ReadonlySet<string>,
): PhrasingContent | null {
  for (const child of children) {
    if (!allowed.has(child.type) && !isAllowedDataLink(child, allowed)) return child;
    if ('children' in child) {
      const inner = findForeign(child.children as PhrasingContent[], allowed);
      if (inner) return inner;
    }
  }
  return null;
}

function isAllowedDataLink(node: PhrasingContent, allowed: ReadonlySet<string>): boolean {
  return allowed.has(DATA_LINK) && isDataLinkNode(node);
}

/** The hast of a paragraph's inline content (the generic renderer's own handlers). */
function phrasing(children: PhrasingContent[]): ElementContent[] {
  const root = mdastToHast({ type: 'root', children: [{ type: 'paragraph', children }] });
  const p = root.children.find((c): c is Element => c.type === 'element' && c.tagName === 'p');
  return p ? p.children : [];
}

/**
 * Inline content as hast, each image an empty <img> listed in `images` for page.ts to
 * fill once the image is checked and described (the renderer's own image handler
 * needs that description, which does not exist yet while blocks are prepared).
 */
export function phrasingWithImages(
  children: readonly PhrasingContent[],
  owner: { component: string; field: string },
  images: SiteBlockImage[],
): ElementContent[] {
  const found: Image[] = [];
  const content = phrasing(withImageSlots(structuredClone(children as PhrasingContent[]), found));
  for (const img of slotImages(content)) {
    const slot = Number(img.properties[IMAGE_SLOT]);
    delete img.properties[IMAGE_SLOT];
    images.push({ kind: 'inline', element: img, image: found[slot], ...owner });
  }
  return content;
}

/** Each image replaced by a node the renderer writes as `<img data-foliwake-image-slot="n">` (hName/hProperties). */
function withImageSlots(children: PhrasingContent[], found: Image[]): PhrasingContent[] {
  return children.map((child) => {
    if (child.type === 'image') {
      found.push(child);
      const data = { hName: 'img', hProperties: { [IMAGE_SLOT]: String(found.length - 1) } };
      return { type: 'imageSlot', children: [], data, position: child.position } as unknown as PhrasingContent;
    }
    if (!('children' in child)) return child;
    return { ...child, children: withImageSlots(child.children as PhrasingContent[], found) } as PhrasingContent;
  });
}

/** The marked <img> elements of rendered inline content, in document order. */
function slotImages(nodes: readonly ElementContent[], out: Element[] = []): Element[] {
  for (const node of nodes) {
    if (node.type !== 'element') continue;
    if (node.tagName === 'img' && node.properties[IMAGE_SLOT] !== undefined) out.push(node);
    slotImages(node.children, out);
  }
  return out;
}
