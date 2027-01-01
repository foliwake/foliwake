// A table of a Google Docs lesson → a blocks-v3 block (`:::name word` … `:::`) or an ordinary GFM table.
// A table whose first row is one merged cell is a block form (form-table.ts); `section` and `page` tables are
// read by meta-tables.ts; the older two-column block table is read here (see tableChunks); any other table is
// an ordinary table (GFM). Sidekick's edit link («✎») next to the block name is ignored (edit-link.ts).
import type { Origin } from 'foliwake/plugin-api';

import { accessMarkProblems } from '../access-mark.js';
import { quoted, variantOf } from './block-variants.js';
import { captionText } from './edit-link.js';
import { cellParagraphs, fieldMarkdown } from './fields.js';
import type { CellParagraph, FieldDefinition } from './fields.js';
import { formChunks, isForm } from './form-table.js';
import { originOf, plainText } from './doc-model.js';
import type { ReadContext, Segment } from './doc-model.js';
import { renderInline } from './inline.js';
import { readSegments } from './doc-model.js';

export { variantOf };

export type Texts = Readonly<Record<string, string>>;
export interface BlockDefinition {
  name: string;
  labels: Texts;
  argument: { name: string } | null;
  variants: readonly string[] | null;
  variantLabels?: Readonly<Record<string, Texts>> | null;
  fields: ReadonlyArray<FieldDefinition & { labels: Texts }>;
}
export interface Chunk {
  lines: string[];
  at: Origin;
}
type RowAt = (r: number, field: string | null) => Origin;

const KINDS = new Map([
  ['block', 'block'],
  ['блок', 'block'],
  ['section', 'section'],
  ['page', 'page'],
]);
const NAME_WORD = /^([a-z][a-z0-9-]{0,31})(?:[ \t]+(.+))?$/;

/**
 * The Markdown chunks of one table: the block (opener, fields in definition order, closer) or a GFM table.
 * `blocks`: the site's block definitions (null: none given).
 *
 * The older block table has two columns. Its first row is `block | <name> [word]` (the word: the block's variant
 * or its argument, as after `:::name`; a variant may also be its label in any language, case and spacing ignored,
 * as `variantOf` reads it); every other row is `<field label> | <value>`, in any order. A label is the field's
 * label in the site's block definition (any language) or the field's name, without regard to case. The fields are
 * written in the order of the definition (blocks-v3 binds content to fields by order), so an author may order the
 * rows freely. An unknown label, a field given twice, merged cells, a nested table, a value without a label: an
 * error of that row, the page is not published.
 */
export function tableChunks(
  ctx: ReadContext,
  part: { table: any; index: number; at: Origin },
  blocks: ReadonlyMap<string, BlockDefinition> | null,
): Chunk[] {
  const rows = Array.isArray(part.table.tableRows) ? part.table.tableRows : [];
  const head = plainText(rows[0]?.tableCells?.[0]?.content?.[0]?.paragraph).toLowerCase();
  const kind = KINDS.get(head);
  const where = part.at.kind === 'element' ? part.at.element : 'table';
  const rowAt = (r: number, field: string | null) => originOf(ctx, `${where} row ${r + 1}`, field);
  if (kind === undefined && isForm(part.table, rows)) return formChunks(ctx, rows, rowAt, blocks);
  if (kind === undefined) return [gfmTable(ctx, rows, part.at)];
  if (kind !== 'block') {
    const fix =
      'Leave the rest of the first row empty (or merge it), then one row per ' +
      `${kind === 'page' ? 'field' : 'key'}: name | value.`;
    ctx.issues.error(part.at, `The first row of a ${kind} table is "${kind}" alone.`, fix);
    return [];
  }
  if (!shapeOk(ctx, rows, rowAt)) return [];
  return blockChunks(ctx, rows, rowAt, blocks);
}

/** Two unmerged cells in every row. */
function shapeOk(ctx: ReadContext, rows: any[], rowAt: RowAt): boolean {
  let ok = true;
  for (const [r, row] of rows.entries()) {
    const cells: any[] = Array.isArray(row?.tableCells) ? row.tableCells : [];
    const span = (c: any) => (c?.tableCellStyle?.rowSpan ?? 1) > 1 || (c?.tableCellStyle?.columnSpan ?? 1) > 1;
    if (cells.length === 2 && !cells.some(span)) continue;
    ok = false;
    const message = `Row ${r + 1} of the block table must have exactly two unmerged cells: field | value.`;
    ctx.issues.error(rowAt(r, null), message, 'Split merged cells and keep two columns.');
  }
  return ok;
}

function blockChunks(
  ctx: ReadContext,
  rows: any[],
  rowAt: RowAt,
  blocks: ReadonlyMap<string, BlockDefinition> | null,
): Chunk[] {
  const opener = captionText(rows[0].tableCells[1]?.content?.[0]?.paragraph);
  const match = NAME_WORD.exec(opener);
  const definition = match ? blocks?.get(match[1] ?? '') : undefined;
  if (!match || !definition) {
    const fix = 'Write the block name (and its variant or argument) in the second cell of the first row.';
    ctx.issues.error(rowAt(0, 'block'), blockProblem(opener, match, blocks), fix);
    return [];
  }
  const word = variantOf(ctx, definition, (match[2] ?? '').trim(), rowAt(0, 'block'));
  if (word === null) return [];
  const values = rowValues(ctx, rows, rowAt, definition);
  if (values === null) return [];
  return blockLines(ctx, definition, word, values, rowAt(0, 'block'));
}

/** The block's Markdown: opener, the fields given in definition order, closer. */
export function blockLines(
  ctx: ReadContext,
  definition: BlockDefinition,
  word: string,
  values: ReadonlyMap<string, { paragraphs: CellParagraph[]; at: Origin }>,
  at: Origin,
): Chunk[] {
  const chunks: Chunk[] = [{ lines: [`:::${definition.name}${word === '' ? '' : ` ${word}`}`], at }];
  for (const field of definition.fields) {
    const value = values.get(field.name);
    if (!value) continue;
    for (const lines of fieldMarkdown(ctx, field, value.paragraphs, value.at, word)) {
      chunks.push({ lines, at: value.at });
    }
  }
  chunks.push({ lines: [':::'], at });
  return chunks;
}

function blockProblem(
  opener: string,
  match: RegExpExecArray | null,
  blocks: ReadonlyMap<string, BlockDefinition> | null,
): string {
  if (blocks === null) {
    return 'This document has a block table, but the site gives no block definitions to read it with.';
  }
  if (!match) {
    return `${quoted(opener)} is not a block name (lowercase letters, digits and "-", then an optional word).`;
  }
  const known = [...blocks.keys()].sort().join(', ');
  return `The site has no block "${match[1]}" (its blocks: ${known}).`;
}

/** The value paragraphs of each named row; null when a row has a problem (each is reported). */
function rowValues(
  ctx: ReadContext,
  rows: any[],
  rowAt: RowAt,
  definition: BlockDefinition,
): Map<string, { paragraphs: CellParagraph[]; at: Origin; row: number }> | null {
  const values = new Map<string, { paragraphs: CellParagraph[]; at: Origin; row: number }>();
  let ok = true;
  for (let r = 1; r < rows.length; r += 1) {
    const [labelCell, valueCell] = rows[r].tableCells;
    const label = labelOf(labelCell);
    const paragraphs = cellParagraphs(ctx, valueCell, rowAt(r, label || null));
    if (label === '' && paragraphs.length === 0) continue;
    const field = fieldOf(definition, label);
    const problem = rowProblem(definition, label, field, values);
    if (problem !== null || !field) {
      ok = false;
      ctx.issues.error(rowAt(r, label || null), `Row ${r + 1}: ${problem}`, problemFix(definition));
      continue;
    }
    values.set(field.name, { paragraphs, at: rowAt(r, field.name), row: r });
  }
  return ok ? values : null;
}

/** The field label of a row: the text of the label cell's first paragraph, without a trailing colon. */
function labelOf(labelCell: any): string {
  const first = labelCell?.content?.find((e: any) => e?.paragraph);
  return plainText(first?.paragraph).replace(/:$/, '').trim();
}

export function rowProblem(
  definition: BlockDefinition,
  label: string,
  field: FieldDefinition | undefined,
  values: Map<string, { row: number }>,
): string | null {
  if (label === '') return 'the value has no field label.';
  if (!field) return `${quoted(label)} is not a field of block "${definition.name}".`;
  const earlier = values.get(field.name);
  return earlier ? `the field "${label}" is given twice (rows ${earlier.row + 1} and this one).` : null;
}

export function problemFix(definition: BlockDefinition): string {
  const labels = definition.fields.map((f) => Object.values(f.labels)[0] ?? f.name);
  return `Label each row with one field of the block: ${labels.join(', ')}.`;
}

export function fieldOf(definition: BlockDefinition, label: string): (FieldDefinition & { labels: Texts }) | undefined {
  const wanted = label.toLowerCase();
  const labelled = (l: string) => l.trim().toLowerCase() === wanted;
  return definition.fields.find((f) => f.name === wanted || Object.values(f.labels).some(labelled));
}

/** An ordinary table as GFM: the first row is the header, cells are inline text (paragraphs joined by a space). */
function gfmTable(ctx: ReadContext, rows: any[], at: Origin): Chunk {
  const width = Math.max(1, ...rows.map((r) => (Array.isArray(r?.tableCells) ? r.tableCells.length : 0)));
  const cellText = (cell: any) => {
    const parts = (Array.isArray(cell?.content) ? cell.content : []).filter((e: any) => e?.paragraph);
    const segments = parts.map((e: any) => readSegments(ctx, e.paragraph, at).segments);
    for (const { message, fix } of segments.flatMap(accessMarkProblems)) ctx.issues.error(at, message, fix);
    const texts = segments.map((each: Segment[]) => renderInline(each).text);
    return texts
      .join(' ')
      .replace(/\\\n|\n/g, ' ')
      .trim();
  };
  const line = (row: any) => {
    const cells = Array.from({ length: width }, (_, i) => cellText(row?.tableCells?.[i]));
    return `| ${cells.join(' | ')} |`;
  };
  const [head, ...body] = rows;
  return { lines: [line(head), `|${' --- |'.repeat(width)}`, ...body.map(line)], at };
}
