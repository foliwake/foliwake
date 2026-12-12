// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// The summary of a body: the plain text of its first paragraph with text, shortened at a word. Pages
// use it as their description and the article list under each title.
import type { HtmlNode } from './html.js';

/** The plain text of `list` (a line break reads as a space). */
const plainText = (list: HtmlNode[]): string =>
  list.map((n) => (n.type === 'text' ? n.value : n.name === 'br' ? ' ' : plainText(n.children))).join('');

/** Plain text of the first paragraph with text, at most 200 characters (cut at a word, "…"). */
export function summaryOf(nodes: HtmlNode[]): string | null {
  for (const node of nodes) {
    if (node.type !== 'element' || node.name !== 'p') continue;
    const plain = plainText(node.children).replace(/[\s]+/gu, ' ').trim();
    if (plain === '') continue;
    if (plain.length <= 200) return plain;
    const cut = plain.slice(0, 200);
    const space = cut.lastIndexOf(' ');
    return `${(space > 120 ? cut.slice(0, space) : cut).replace(/[\s,;:.–—-]+$/u, '')}…`;
  }
  return null;
}
