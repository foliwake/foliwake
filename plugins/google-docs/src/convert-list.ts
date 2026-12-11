// Bulleted and numbered lists of a tab (convert.ts): one run of consecutive list paragraphs written as one
// Markdown list, nested by the items' nesting levels, with markers that keep neighbouring lists apart.
import type { Origin } from 'foliwake/plugin-api';

import { inline } from './convert-paragraph.js';
import { emit, warnOnce, type Writer } from './convert-writer.js';

/** A list paragraph of the tab body and where it is. */
export interface ListItem {
  element: any;
  at: Origin;
}

const SKIPPED_LEVEL_MESSAGE =
  'A list item is indented more than one level below the previous item; it is published one level deeper only.';

/** Whether the list's glyph at `level` numbers its items. */
function isOrdered(w: Writer, listId: string, level: number): boolean {
  const glyph = w.tab?.lists?.[listId]?.listProperties?.nestingLevels?.[level]?.glyphType;
  return typeof glyph === 'string' && glyph !== 'NONE' && glyph !== 'GLYPH_TYPE_UNSPECIFIED';
}

/**
 * The item marker: `1.`/`1)` for numbered items and `-`/`*` for bulleted top-level items, alternating with
 * `toggle` so two lists in a row stay two Markdown lists; nested bulleted items always `-`.
 */
function markerOf(ordered: boolean, level: number, toggle: number): string {
  if (ordered) return toggle % 2 === 0 ? '1.' : '1)';
  if (level === 0) return toggle % 2 === 0 ? '-' : '*';
  return '-';
}

/** Writes one run of list paragraphs; `toggle` counts the lists written before it. */
export function renderList(w: Writer, run: ListItem[], toggle: number): void {
  const stack: Array<{ col: number; ordered: boolean; listId: string }> = [];
  let topListId: string | null = null;
  for (const { element, at } of run) {
    const paragraph = element.paragraph;
    const bullet = paragraph.bullet;
    const listId = typeof bullet.listId === 'string' ? bullet.listId : '';
    let level = Number.isInteger(bullet.nestingLevel) ? bullet.nestingLevel : 0;
    if (level > stack.length) {
      warnOnce(w, 'list-skip', at, SKIPPED_LEVEL_MESSAGE);
      level = stack.length;
    }
    const ordered = isOrdered(w, listId, level);
    if (level === 0 && topListId !== null && topListId !== listId) toggle += 1; // another list: a new Markdown list
    if (level === 0) topListId = listId;
    stack.length = level;
    const parentCol = level === 0 ? 0 : (stack[level - 1]?.col ?? 0);
    const marker = markerOf(ordered, level, toggle);
    const col = parentCol + marker.length + 1;
    stack.push({ col, ordered, listId });
    const { text, empty } = inline(w, paragraph, at, { heading: false });
    if (empty) continue;
    const indent = ' '.repeat(parentCol);
    const itemLines = text.split('\n');
    const continuation = itemLines.slice(1).map((l) => `${' '.repeat(col)}${l}`);
    emit(w, [`${indent}${marker} ${itemLines[0]}`, ...continuation], at);
  }
}
