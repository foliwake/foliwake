// A block form of a Google Docs lesson (what `drive to-docs` writes, a light form like the October pilot) → the
// field values of one block. Its layout (shading, borders, sizes, colours) is never read; its shape is on
// formChunks, its caption is read by form-caption.ts. An empty row is skipped; any other row that fits no shape
// is an error of that row.
import type { Origin } from 'foliwake/plugin-api';

import { blockLines, fieldOf, problemFix, rowProblem, variantOf } from './block-table.js';
import type { BlockDefinition, Chunk } from './block-table.js';
import { cellParagraphs } from './fields.js';
import type { CellParagraph } from './fields.js';
import { captionOf, captionOfCell, hasImage } from './form-caption.js';
import { plainText } from './doc-model.js';
import type { ReadContext, Segment } from './doc-model.js';
import { takeMark } from './inline.js';

export { captionOf };

export type RowAt = (r: number, field: string | null) => Origin;
export type Values = Map<string, { paragraphs: CellParagraph[]; at: Origin; row: number }>;

const ID = /^\{?#?([A-Za-z][A-Za-z0-9_-]{0,63})\}?$/;
const HEADING = /^HEADING_[1-6]$/;

const cellsOf = (row: any): any[] => (Array.isArray(row?.tableCells) ? row.tableCells : []);

/**
 * Whether a row is one merged cell (alone, or spanning the cells listed after it). Docs answers a merged row
 * either as one cell or as a first cell with its columnSpan followed by the cells it covers; both are read.
 */
function isMerged(row: any): boolean {
  const cells = cellsOf(row);
  return cells.length === 1 || (cells.length > 1 && (cells[0]?.tableCellStyle?.columnSpan ?? 1) >= cells.length);
}

/**
 * Whether a table is a block form: more than one column, its first row merged. A one-column table (a box of
 * text) stays an ordinary table.
 */
export function isForm(table: any, rows: any[]): boolean {
  const declared = Number.isInteger(table?.columns) ? table.columns : 0;
  const columns = Math.max(declared, ...rows.map((r) => cellsOf(r).length));
  const spans = (cellsOf(rows[0])[0]?.tableCellStyle?.columnSpan ?? 1) > 1;
  return rows.length > 0 && isMerged(rows[0]) && (columns > 1 || spans);
}

/** The non-empty paragraphs of a cell, as Docs elements. */
const paragraphsOf = (cell: any): any[] =>
  (Array.isArray(cell?.content) ? cell.content : []).filter(
    (e: any) => (e?.paragraph && plainText(e.paragraph) !== '') || hasImage(e),
  );

const CAPTION_FIX =
  'Write the block (its name or label) in the first row, then its variant or argument in parentheses.';

/**
 * The block of a form. Its shape:
 *   - the first row is one merged cell, the caption (form-caption.ts): the block by its name or its label, then
 *     its variant or argument;
 *   - every other merged row is a field: its first line is the field's label (any language, or its name), the
 *     lines under it are the value. A row whose first line is in a heading style is the block's heading field;
 *   - after the label row of an answers field come its answer rows, two cells each: the answer's text (the
 *     paragraphs under the first are its explanation) and its mark ☑ / ☐ (or [x] / [ ]). The answer's ID is
 *     invisible (a named range on its text, ids.ts); documents written before 2026-11-20 have a third cell first,
 *     the visible ID (or empty), which is still read.
 */
export function formChunks(
  ctx: ReadContext,
  rows: any[],
  rowAt: RowAt,
  blocks: ReadonlyMap<string, BlockDefinition> | null,
): Chunk[] {
  const caption = captionOfCell(cellsOf(rows[0])[0]);
  const named = captionOf(blocks, caption);
  if ('problem' in named) {
    ctx.issues.error(rowAt(0, 'block'), named.problem, CAPTION_FIX);
    return [];
  }
  const word = variantOf(ctx, named.definition, named.word.trim(), rowAt(0, 'block'));
  if (word === null) return [];
  const values = formValues(ctx, rows, rowAt, named.definition);
  return values === null ? [] : blockLines(ctx, named.definition, word, values, rowAt(0, 'block'));
}

const ROW_SHAPE = 'a block row is one merged cell (a field) or, under an answers label, two cells: answer | ☑ or ☐.';

/** The value paragraphs of each field; null when a row has a problem (each is reported). */
function formValues(ctx: ReadContext, rows: any[], rowAt: RowAt, definition: BlockDefinition): Values | null {
  const values: Values = new Map();
  const state = { ok: true, answers: null as CellParagraph[] | null, count: 0 };
  const fail = (r: number, message: string, fix: string) => {
    state.ok = false;
    ctx.issues.error(rowAt(r, null), `Row ${r + 1}: ${message}`, fix);
  };
  for (let r = 1; r < rows.length; r += 1) {
    const row = rows[r];
    if (isMerged(row)) {
      state.answers = fieldRow(ctx, row, r, rowAt, definition, values, fail);
      continue;
    }
    if (cellsOf(row).every((c) => paragraphsOf(c).length === 0)) continue;
    if (![2, 3].includes(cellsOf(row).length) || state.answers === null) {
      fail(r, ROW_SHAPE, problemFix(definition));
      continue;
    }
    state.count += 1;
    const answer = answerParagraphs(ctx, row, rowAt(r, null), state.count);
    if (answer === null) state.ok = false;
    else state.answers.push(...answer);
  }
  return state.ok ? values : null;
}

/** The label of a field row: its first line's text without a trailing colon. */
const labelText = (first: any): string => plainText(first.paragraph).replace(/:$/, '').trim();

/** One merged row: a field and its value. Returns the field's paragraphs when its answer rows may follow. */
function fieldRow(
  ctx: ReadContext,
  row: any,
  r: number,
  rowAt: RowAt,
  definition: BlockDefinition,
  values: Values,
  fail: (r: number, message: string, fix: string) => void,
): CellParagraph[] | null {
  const cell = cellsOf(row)[0];
  const [first, ...rest] = paragraphsOf(cell);
  if (!first) return null;
  const heading = HEADING.test(first.paragraph?.paragraphStyle?.namedStyleType ?? '');
  const field = heading ? nextHeading(definition, values) : fieldOf(definition, labelText(first));
  const label = heading ? (field?.name ?? '') : labelText(first);
  if (heading && !field) {
    const message = `a line in a heading style, but block "${definition.name}" has no heading field.`;
    fail(r, message, 'Format the line as normal text, under a field label.');
    return null;
  }
  const problem = rowProblem(definition, label, field, values);
  if (problem !== null || !field) {
    fail(r, problem ?? '', problemFix(definition));
    return null;
  }
  const at = rowAt(r, field.name);
  const paragraphs = cellParagraphs(ctx, { content: heading ? [first, ...rest] : rest }, at);
  values.set(field.name, { paragraphs, at, row: r });
  return field.type === 'choices' ? paragraphs : null;
}

/**
 * The heading field a heading line fills: the first heading field after the fields already given (a block with
 * several headings, like `casualty-fix` prompt / question1 / question2, has them in definition order).
 */
function nextHeading(definition: BlockDefinition, values: Values) {
  const given = [...values.keys()].map((name) => definition.fields.findIndex((f) => f.name === name));
  const after = Math.max(-1, ...given);
  return definition.fields.find((f, i) => i > after && f.type === 'heading');
}

const ANSWER_FIX = 'Write the answer in the left cell and ☑ or ☐ in the right one.';

/**
 * The paragraphs of one answer row as the answers field reads them: `[x] text {#id}`, its explanation under it.
 * The row is `answer | mark`, or `ID | answer | mark` (written before the IDs became invisible).
 */
function answerParagraphs(ctx: ReadContext, row: any, at: Origin, n: number): CellParagraph[] | null {
  const cells = cellsOf(row);
  const [idCell, textCell, markCell] = cells.length === 3 ? cells : [null, ...cells];
  const markText = plainText(paragraphsOf(markCell)[0]?.paragraph);
  const mark = takeMark([textSegment(markText)]);
  const markLeft = mark.segments
    .map((s) => (s.kind === 'text' ? s.text : ''))
    .join('')
    .trim();
  const idText = plainText(paragraphsOf(idCell)[0]?.paragraph);
  const id = idText === '' ? null : ID.exec(idText)?.[1];
  const [answer, ...whys] = cellParagraphs(ctx, textCell, at);
  const markBad = mark.correct === null || markLeft !== '';
  const problems = [
    markBad ? `the mark of answer ${n} is not ☑ (correct) or ☐ (not correct).` : null,
    id === undefined ? `"${idText}" (answer ${n}) is not an ID: a letter, then letters, digits, "-" or "_".` : null,
    answer === undefined ? `answer ${n} has no text.` : null,
  ].filter((p) => p !== null);
  for (const problem of problems) {
    ctx.issues.error(at, `Answer row: ${problem}`, ANSWER_FIX);
  }
  if (problems.length > 0 || !answer) return null;
  const idSegments = id ? [textSegment(` {#${id}}`)] : [];
  const segments = [textSegment(mark.correct ? '[x] ' : '[ ] '), ...answer.segments, ...idSegments];
  const first = { segments, level: null, end: answer.end ?? null };
  return [first, ...whys.map((why) => ({ segments: why.segments, level: 1 }))];
}

const textSegment = (text: string): Segment => ({
  kind: 'text',
  text,
  bold: false,
  italic: false,
  link: null,
  code: false,
});
