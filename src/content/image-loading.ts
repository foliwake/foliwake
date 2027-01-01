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

// The placement mark excludes decorations, stand-ins and inline references, even if the file is large.
function substantial(image: Element): boolean {
  const picture = image.data?.pagePicture;
  return picture !== undefined && picture.width >= 480 && picture.height >= 180;
}

/** Keep the opening eager and promote at most one content picture in reading order. */
export function applyImageLoading(hast: HastRoot, loading: ImageLoading = 'lazy'): void {
  if (loading === 'eager') return;
  const all = imagesOf(hast);
  if (all.length === 0) return;
  const [first, second] = hast.children.filter(isPageSection);
  const opening = first ? imagesOf(first) : all.slice(0, 1);
  const eligible = first ? opening : all;
  const lead = eligible.find(substantial) ?? (second && imagesOf(second).find(substantial));
  const eager = new Set(opening);
  for (const img of all) {
    if (img === lead) img.properties.fetchPriority = 'high';
    else if (!eager.has(img)) {
      img.properties.loading = 'lazy';
      img.properties.decoding = 'async';
    }
  }
}
