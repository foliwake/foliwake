// How a lesson document looks while it is edited: a block is a light form like the October pilot the owner
// approved: a small grey caption with a thin rule under it, the heading as a heading line, grey field
// labels on their own line, an answer per row (text, ☑ / ☐), a light background and an accent bar on the left so a
// block reads as one block, no inner grid lines. No ID is shown: slide and answer IDs are named ranges (stamp.ts).
// Each slide starts on a new page.
// Layout only: the converter reads none of it, so the page a document compiles to does not depend on it.
import { type DocsCell, type DocsCellStyle, type DocsRunStyle, type Points, border, colorOf } from './docs-json.js';

/** Columns of a block form in points: answer text | mark (A4 text width is about 451 pt). */
export const FORM_COLUMNS: readonly number[] = [411, 40];
/** Every cell of a block form: a light background, an accent bar on the left edge, no other lines. */
export function formCellStyle(first: boolean): DocsCellStyle {
  const none = border('FFFFFF', 0);
  const left = first ? border('9FB6D3', 3) : none;
  return { backgroundColor: colorOf('F7F9FC'), borderLeft: left, borderRight: none, borderTop: none, borderBottom: none };
}
const pt = (magnitude: number): Points => ({ magnitude, unit: 'PT' });

/**
 * Inner padding of a block: 10 pt above its first row and below its last, 12 pt after the bar on the left, 2 pt
 * between rows (the paragraphs carry their own space).
 */
export function padForm(rows: DocsCell[][]): DocsCell[][] {
  return rows.map((cells, r) =>
    cells.map((cell) => {
      const padding = { paddingTop: pt(r === 0 ? 10 : 2), paddingBottom: pt(r === rows.length - 1 ? 10 : 2), paddingLeft: pt(12), paddingRight: pt(10) };
      return { ...cell, tableCellStyle: { ...cell.tableCellStyle, ...padding } };
    }),
  );
}
/** Space under the caption line and under a label line. */
export const CAPTION_SPACE = pt(6);
export const LABEL_SPACE = pt(6);
/** The empty paragraph after a block (no space of its own: its line is the gap). */
export const AFTER_BLOCK_SPACE = pt(0);
/** The block caption (`Вопрос (directions)`): small and grey, a thin rule under it. */
export const CAPTION_STYLE: DocsRunStyle = { size: 9, color: '758090' };
export const CAPTION_RULE = border('CCD6DF', 0.5);
/** A field label, on its own line above the value. */
export const LABEL_STYLE: DocsRunStyle = { size: 9, color: '657582' };
/** The heading style of a block's heading field (its line in the form). */
export const FORM_HEADING = 'HEADING_3';
