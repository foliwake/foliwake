// One cell of a component table (convert-table.ts): its plain text (paragraphs joined by line breaks), its
// single image if any, and whether it had formatting or links (which component fields do not carry).
import type { Origin } from 'foliwake/plugin-api';

import { CHIPS } from './convert-paragraph.js';
import { issue, type Writer } from './convert-writer.js';
import { inlineImage } from './inline-objects.js';

/** The content of a component table cell. */
export interface CellContent {
  text: string;
  image: { name: string; alt: string } | null;
  formatted: boolean;
}

const NESTED_MESSAGE = 'A component table cell may contain only text or one image (no nested tables).';

/**
 * Plain text of a table cell (paragraphs joined by line breaks) and its
 * single image, if any.
 */
export function cellText(w: Writer, cell: any, at: Origin): CellContent {
  const parts = [];
  const content: CellContent = { text: '', image: null, formatted: false };
  for (const element of Array.isArray(cell?.content) ? cell.content : []) {
    if (!element?.paragraph) {
      issue(w.errors, 'SOURCE_UNSUPPORTED', at, NESTED_MESSAGE, 'Move the nested content out of the table.');
      continue;
    }
    let text = '';
    for (const pe of element.paragraph.elements ?? []) {
      if (pe?.textRun) text += runText(content, pe);
      else if (pe?.inlineObjectElement) cellImage(w, content, pe, at);
      else unsupportedElement(w, pe, at);
    }
    parts.push(text);
  }
  // The lookbehind: a long run of empty lines in the middle is not retried from each line break.
  content.text = parts.join('\n').replace(/^\n+|(?<!\n)\n+$/g, '');
  return content;
}

/** The text of a run (line breaks kept); notes whether it is formatted. */
function runText(content: CellContent, pe: any): string {
  const style = pe.textRun.textStyle ?? {};
  if (style.bold || style.italic || style.link || style.strikethrough) content.formatted = true;
  return String(pe.textRun.content ?? '')
    .replace(/\n$/, '')
    .replace(/[\n\u000b]/g, '\n');
}

/** The cell's image: an acquired inline image, at most one per cell. */
function cellImage(w: Writer, content: CellContent, pe: any, at: Origin): void {
  const id = pe.inlineObjectElement.inlineObjectId;
  const found =
    typeof id === 'string' ? inlineImage(w.tab, id) : { ok: false as const, why: 'an inline object without an ID' };
  const resolved = typeof id === 'string' ? w.images.get(id) : undefined;
  if (!found.ok) {
    const message = `A component table cell contains ${found.why}, which cannot be published.`;
    issue(w.errors, 'SOURCE_UNSUPPORTED', at, message, 'Use an inserted image.');
  } else if (!resolved) {
    issue(w.errors, 'SOURCE_INVALID_OUTPUT', at, 'An image of this table cell was not acquired.', 'Sync again.');
  } else if (content.image) {
    const message = 'A component table cell may contain at most one image.';
    issue(w.errors, 'SOURCE_UNSUPPORTED', at, message, 'Keep one image per row.');
  } else {
    content.image = { name: resolved.name, alt: found.alt };
    if (typeof id === 'string' && !w.imageOrigins.has(id)) w.imageOrigins.set(id, at);
  }
}

/** The error for a cell element that is neither text nor an image. */
function unsupportedElement(w: Writer, pe: any, at: Origin): void {
  const key = Object.keys(pe ?? {}).find((k) => !['startIndex', 'endIndex'].includes(k)) ?? 'unknown';
  const message = `A component table cell contains a ${CHIPS[key] ?? `"${key}" element`}, which is not supported.`;
  issue(w.errors, 'SOURCE_UNSUPPORTED', at, message, 'Use plain text.');
}
