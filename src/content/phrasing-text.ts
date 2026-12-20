// The plain text of inline Markdown (a link's text, the alt text of a reference shown as a picture): every text and
// code value in document order, without markup.
import type { PhrasingContent } from 'mdast';

/** The plain text of phrasing content. */
export function plainText(children: readonly PhrasingContent[]): string {
  return children.map(plainTextOf).join('');
}

function plainTextOf(node: PhrasingContent): string {
  if ('value' in node) return String(node.value);
  if ('children' in node) return plainText(node.children as PhrasingContent[]);
  return '';
}
