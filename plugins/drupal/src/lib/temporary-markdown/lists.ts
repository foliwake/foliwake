// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// Bulleted and numbered lists (nested, `start` number) as Markdown list items; an item with
// paragraphs, quotations or media makes the list loose (blank lines between items).
import { checkAttributes } from './attributes.js';
import { blocks } from './blocks.js';
import { ASCII_WS } from './elements.js';
import { attr, type ElementNode } from './html.js';
import { describe, problem, warn, type Conversion } from './report.js';

/** The first number of an ordered list (1 without `start`), or null after a reported problem. */
function startNumber(c: Conversion, el: ElementNode): number | null {
  const start = attr(el, 'start');
  if (start === null) return 1;
  if (!/^\d{1,9}$/.test(start)) {
    problem(c, el, '<ol>', `the start attribute of <ol> must be a number from 0 to 999999999, not "${start}"`);
    return null;
  }
  return Number(start);
}

/** Whether a list item holds block content (the list is then loose). */
const holdsBlocks = (item: ElementNode): boolean =>
  item.children.some(
    (n) => n.type === 'element' && (n.name === 'p' || n.name === 'blockquote' || n.name === 'drupal-media'),
  );

/** The items of a list, each as its blocks' Markdown, and whether the list is loose. */
function itemsOf(c: Conversion, el: ElementNode): { items: string[][]; loose: boolean } {
  const items: string[][] = [];
  let loose = false;
  for (const child of el.children) {
    if (child.type === 'text') {
      if (child.value.replace(ASCII_WS, '') !== '') {
        const message = `text directly inside ${describe(el)} (outside a list item) is not supported`;
        problem(c, child, describe(el), message, 'DRUPAL_HTML_MALFORMED');
      }
      continue;
    }
    if (child.name !== 'li') {
      const message = `${describe(child)} directly inside ${describe(el)} is not supported (only list items)`;
      problem(c, child, describe(child), message, 'DRUPAL_HTML_MALFORMED');
      continue;
    }
    if (!checkAttributes(c, child)) continue;
    if (holdsBlocks(child)) loose = true;
    const inner = blocks(c, child.children, child);
    items.push(inner.map((b) => b.markdown));
  }
  return { items, loose };
}

/** One item: its marker before the first line, the following lines indented by the marker's width. */
function itemText(marker: string, body: string): string {
  if (body === '') return marker.trimEnd();
  const pad = ' '.repeat(marker.length);
  return body
    .split('\n')
    .map((l, k) => (k === 0 ? marker + l : l === '' ? '' : pad + l))
    .join('\n');
}

/**
 * A list as Markdown (null after a reported problem).
 * `alternate`: use '*' / ')' instead of '-' / '.'.
 */
export function renderList(c: Conversion, el: ElementNode, alternate: boolean): string | null {
  const ordered = el.name === 'ol';
  const number = ordered ? startNumber(c, el) : 1;
  if (number === null) return null;
  const { items, loose } = itemsOf(c, el);
  if (items.length === 0) {
    warn(c, el, describe(el), `an empty ${describe(el)} was skipped`);
    return null;
  }
  const lines = [];
  for (const [i, item] of items.entries()) {
    const marker = ordered ? `${number + i}${alternate ? ')' : '.'} ` : `${alternate ? '*' : '-'} `;
    lines.push(itemText(marker, item.join(loose ? '\n\n' : '\n')));
  }
  return lines.join(loose ? '\n\n' : '\n');
}
