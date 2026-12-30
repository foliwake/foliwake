// Native lazy loading of content images (moved out of render.ts, which re-exports it): which images of a rendered
// page load eagerly and which lazily.
import type { Element, Nodes as HastNodes, Root as HastRoot, RootContent as HastRootContent } from 'hast';
import type { ImageLoading } from '../media/resize.js';

// A page section wrapper (sections.ts wrapInSections): a root `<section data-section>`.
function isPageSection(node: HastRootContent): node is Element {
  return node.type === 'element' && node.tagName === 'section' && node.properties['data-section'] !== undefined;
}

/** Every <img> below `node`, in document order. */
export function imagesOf(node: HastNodes, out: Element[] = []): Element[] {
  if (node.type === 'element' && node.tagName === 'img') out.push(node);
  if ('children' in node) for (const child of node.children) imagesOf(child, out);
  return out;
}

/**
 * Native lazy loading of content images (site setting `media.loading`, default `lazy`), in place.
 * The eager images: those of the first section of the page (the first `<section data-section>`,
 * `authoring: blocks-v3`); on a page without sections, the first image only. Every other image
 * gets `loading="lazy" decoding="async"`; the first image of the page, when eager, gets
 * `fetchpriority="high"`. Attributes go after `alt`, so the earlier order is unchanged.
 * `eager` adds nothing. Depends on the tree only: the same page renders the same HTML.
 */
export function applyImageLoading(hast: HastRoot, loading: ImageLoading = 'lazy'): void {
  if (loading === 'eager') return;
  const all = imagesOf(hast);
  if (all.length === 0) return;
  const firstSection = hast.children.find(isPageSection);
  const eager = new Set(firstSection ? imagesOf(firstSection) : all.slice(0, 1));
  for (const img of all) {
    if (eager.has(img)) continue;
    img.properties.loading = 'lazy';
    img.properties.decoding = 'async';
  }
  if (eager.has(all[0])) all[0].properties.fetchPriority = 'high';
}
