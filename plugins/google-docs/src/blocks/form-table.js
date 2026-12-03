// A block form of a Google Docs lesson (what `drive to-docs` writes, a light form like the October pilot) → the
// field values of one block. Its layout (shading, borders, sizes, colours) is never read; its shape is:
//   - the first row is one merged cell, the caption: the block by its name or its label in any language of the
//     site's definition (case and spacing ignored), then its variant or argument as after `:::name`, in
//     parentheses or after a middle dot: `Вопрос (directions)`, `Вопрос · directions`, `Сцена (garden-tools/T1-up)`.
//     A variant may also be its label in any language: `Вопрос (лампы теплицы)` (block-table.js).
//     A label two blocks share is an error: write the block's name;
//   - every other merged row is a field: its first line is the field's label (any language, or its name), the
//     lines under it are the value. A row whose first line is in a heading style is the block's heading field;
//   - after the label row of an answers field come its answer rows, two cells each: the answer's text (the
//     paragraphs under the first are its explanation) and its mark ☑ / ☐ (or [x] / [ ]). The answer's ID is
//     invisible (a named range on its text, ids.js); documents written before 2026-11-20 have a third cell first,
//     the visible ID (or empty), which is still read.
// Docs answers a merged row either as one cell or as a first cell with its columnSpan followed by the cells it
// covers; both are read. An empty row is skipped; any other row is an error of that row. Sidekick's edit link
// («✎») in the caption is read as if it were not there (edit-link.js).
import { blockLines, fieldOf, problemFix, rowProblem, variantOf } from './block-table.js';
import { cellParagraphs } from './fields.js';
import { captionText } from './edit-link.js';
import { plainText } from './doc-model.js';
import { takeMark } from './inline.js';

/**
 * @typedef {import('foliwake/plugin-api').Origin} Origin
 * @typedef {import('./doc-model.js').ReadContext} ReadContext
 * @typedef {import('./doc-model.js').Segment} Segment
 * @typedef {import('./fields.js').CellParagraph} CellParagraph
 * @typedef {import('./block-table.js').BlockDefinition} BlockDefinition
 * @typedef {import('./block-table.js').Chunk} Chunk
 * @typedef {(r: number, field: string | null) => Origin} RowAt
 * @typedef {Map<string, { paragraphs: CellParagraph[], at: Origin, row: number }>} Values
 */

const ID = /^\{?#?([A-Za-z][A-Za-z0-9_-]{0,63})\}?$/;
const HEADING = /^HEADING_[1-6]$/;

/** @param {any} row @returns {any[]} */
const cellsOf = (row) => (Array.isArray(row?.tableCells) ? row.tableCells : []);

/** Whether a row is one merged cell (alone, or spanning the cells listed after it). @param {any} row */
function isMerged(row) {
  const cells = cellsOf(row);
  return cells.length === 1 || (cells.length > 1 && (cells[0]?.tableCellStyle?.columnSpan ?? 1) >= cells.length);
}

/**
 * Whether a table is a block form: more than one column, its first row merged. A one-column table (a box of
 * text) stays an ordinary table.
 * @param {any} table @param {any[]} rows
 */
export function isForm(table, rows) {
  const columns = Math.max(Number.isInteger(table?.columns) ? table.columns : 0, ...rows.map((r) => cellsOf(r).length));
  const spans = (cellsOf(rows[0])[0]?.tableCellStyle?.columnSpan ?? 1) > 1;
  return rows.length > 0 && isMerged(rows[0]) && (columns > 1 || spans);
}

/** The non-empty paragraphs of a cell, as Docs elements. @param {any} cell @returns {any[]} */
const paragraphsOf = (cell) =>
  (Array.isArray(cell?.content) ? cell.content : []).filter((/** @type {any} */ e) => e?.paragraph && plainText(e.paragraph) !== '' || hasImage(e));

/** @param {any} element */
const hasImage = (element) => (element?.paragraph?.elements ?? []).some((/** @type {any} */ pe) => pe?.inlineObjectElement);

/**
 * The caption of a form: the first paragraph of its first cell with text or an image, Sidekick's edit link not
 * counted as text (a cell whose first line is the link alone is read from its next line).
 * @param {any} cell
 */
function captionOfCell(cell) {
  const content = Array.isArray(cell?.content) ? cell.content : [];
  const hasText = (/** @type {any} */ e) => e?.paragraph && captionText(e.paragraph) !== '';
  const first = content.find((/** @type {any} */ e) => hasText(e) || hasImage(e));
  return captionText(first?.paragraph);
}

/**
 * The block of a form.
 * @param {ReadContext} ctx @param {any[]} rows @param {RowAt} rowAt @param {ReadonlyMap<string, BlockDefinition> | null} blocks
 * @returns {Chunk[]}
 */
export function formChunks(ctx, rows, rowAt, blocks) {
  const caption = captionOfCell(cellsOf(rows[0])[0]);
  const named = captionOf(blocks, caption);
  if ('problem' in named) {
    ctx.issues.error(rowAt(0, 'block'), named.problem, 'Write the block (its name or label) in the first row, then its variant or argument in parentheses.');
    return [];
  }
  const word = variantOf(ctx, named.definition, named.word.trim(), rowAt(0, 'block'));
  if (word === null) return [];
  const values = formValues(ctx, rows, rowAt, named.definition);
  return values === null ? [] : blockLines(ctx, named.definition, word, values, rowAt(0, 'block'));
}

/**
 * The block and word a caption names: the whole caption, else before ` · ` / `(…)`.
 * @param {ReadonlyMap<string, BlockDefinition> | null} blocks @param {string} caption
 * @returns {{ definition: BlockDefinition, word: string } | { problem: string }}
 */
export function captionOf(blocks, caption) {
  if (blocks === null) return { problem: 'This document has a block table, but the site gives no block definitions to read it with.' };
  const tries = [[caption, ''], ...splitsOf(caption)];
  for (const [name, word] of tries) {
    const found = blocksNamed(blocks, name ?? '');
    if (found.length > 1) return { problem: `"${name}" names more than one block (${found.map((b) => b.name).join(', ')}); write the block's name.` };
    if (found.length === 1) return { definition: /** @type {BlockDefinition} */ (found[0]), word: word ?? '' };
  }
  const known = [...blocks.keys()].sort().join(', ');
  return { problem: `"${caption}" names no block of the site (its blocks: ${known}).` };
}

/**
 * Every split of a caption into block and word: at a ` · `, or at a `(` whose `)` ends the caption. The longest
 * block part comes first, so a block label that itself holds ` · ` or parentheses (`Note (teacher) (takeaway)`)
 * keeps them, whatever the word (a variant's label may have several words).
 * @param {string} caption @returns {Array<[string, string]>}
 */
function splitsOf(caption) {
  /** @type {Array<[string, string]>} */
  const splits = [];
  for (let at = caption.length - 1; at > 0; at -= 1) {
    const split = splitAt(caption, at);
    if (split !== null && split[0] !== '' && split[1] !== '') splits.push(split);
  }
  return splits;
}

/** The caption split at one character, when it is a delimiter. @param {string} caption @param {number} at */
function splitAt(caption, at) {
  const name = caption.slice(0, at).trim();
  if (caption[at] === '·') return /** @type {[string, string]} */ ([name, caption.slice(at + 1).trim()]);
  if (caption[at] !== '(' || !caption.endsWith(')')) return null;
  return /** @type {[string, string]} */ ([name, caption.slice(at + 1, -1).trim()]);
}

/** @param {ReadonlyMap<string, BlockDefinition>} blocks @param {string} text */
function blocksNamed(blocks, text) {
  const norm = (/** @type {string} */ s) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const wanted = norm(text);
  return [...blocks.values()].filter((b) => [b.name, ...Object.values(b.labels)].some((n) => norm(n) === wanted));
}

/**
 * The value paragraphs of each field; null when a row has a problem (each is reported).
 * @param {ReadContext} ctx @param {any[]} rows @param {RowAt} rowAt @param {BlockDefinition} definition
 * @returns {Values | null}
 */
function formValues(ctx, rows, rowAt, definition) {
  /** @type {Values} */
  const values = new Map();
  const state = { ok: true, answers: /** @type {CellParagraph[] | null} */ (null), count: 0 };
  const fail = (/** @type {number} */ r, /** @type {string} */ message, /** @type {string} */ fix) => {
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
      const shape = 'a block row is one merged cell (a field) or, under an answers label, two cells: answer | ☑ or ☐.';
      fail(r, shape, problemFix(definition));
      continue;
    }
    state.count += 1;
    const answer = answerParagraphs(ctx, row, rowAt(r, null), state.count);
    if (answer === null) state.ok = false;
    else state.answers.push(...answer);
  }
  return state.ok ? values : null;
}

/**
 * One merged row: a field and its value. Returns the field's paragraphs when its answer rows may follow.
 * @param {ReadContext} ctx @param {any} row @param {number} r @param {RowAt} rowAt @param {BlockDefinition} definition
 * @param {Values} values @param {(r: number, message: string, fix: string) => void} fail
 * @returns {CellParagraph[] | null}
 */
function fieldRow(ctx, row, r, rowAt, definition, values, fail) {
  const cell = cellsOf(row)[0];
  const [first, ...rest] = paragraphsOf(cell);
  if (!first) return null;
  const heading = HEADING.test(first.paragraph?.paragraphStyle?.namedStyleType ?? '');
  const field = heading ? nextHeading(definition, values) : fieldOf(definition, plainText(first.paragraph).replace(/:$/, '').trim());
  const label = heading ? (field?.name ?? '') : plainText(first.paragraph).replace(/:$/, '').trim();
  if (heading && !field) {
    fail(r, `a line in a heading style, but block "${definition.name}" has no heading field.`, 'Format the line as normal text, under a field label.');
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
 * @param {BlockDefinition} definition @param {Values} values
 */
function nextHeading(definition, values) {
  const given = [...values.keys()].map((name) => definition.fields.findIndex((f) => f.name === name));
  const after = Math.max(-1, ...given);
  return definition.fields.find((f, i) => i > after && f.type === 'heading');
}

/**
 * The paragraphs of one answer row as the answers field reads them: `[x] text {#id}`, its explanation under it.
 * The row is `answer | mark`, or `ID | answer | mark` (written before the IDs became invisible).
 * @param {ReadContext} ctx @param {any} row @param {Origin} at @param {number} n
 * @returns {CellParagraph[] | null}
 */
function answerParagraphs(ctx, row, at, n) {
  const cells = cellsOf(row);
  const [idCell, textCell, markCell] = cells.length === 3 ? cells : [null, ...cells];
  const markText = plainText(paragraphsOf(markCell)[0]?.paragraph);
  const mark = takeMark([textSegment(markText)]);
  const markLeft = mark.segments.map((s) => (s.kind === 'text' ? s.text : '')).join('').trim();
  const idText = plainText(paragraphsOf(idCell)[0]?.paragraph);
  const id = idText === '' ? null : ID.exec(idText)?.[1];
  const [answer, ...whys] = cellParagraphs(ctx, textCell, at);
  const problems = [
    mark.correct === null || markLeft !== '' ? `the mark of answer ${n} is not ☑ (correct) or ☐ (not correct).` : null,
    id === undefined ? `"${idText}" (answer ${n}) is not an ID: a letter, then letters, digits, "-" or "_".` : null,
    answer === undefined ? `answer ${n} has no text.` : null,
  ].filter((p) => p !== null);
  for (const problem of problems) ctx.issues.error(at, `Answer row: ${problem}`, 'Write the answer in the left cell and ☑ or ☐ in the right one.');
  if (problems.length > 0 || !answer) return null;
  const segments = [textSegment(mark.correct ? '[x] ' : '[ ] '), ...answer.segments, ...(id ? [textSegment(` {#${id}}`)] : [])];
  const first = { segments, level: null, end: answer.end ?? null };
  return [first, ...whys.map((why) => ({ segments: why.segments, level: 1 }))];
}

/** @param {string} text @returns {Segment} */
const textSegment = (text) => ({ kind: 'text', text, bold: false, italic: false, link: null, code: false });
