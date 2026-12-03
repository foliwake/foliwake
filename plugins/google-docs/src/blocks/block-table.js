// A table of a Google Docs lesson → a blocks-v3 block (`:::name word` … `:::`) or an ordinary GFM table.
//
// A table whose first row is one merged cell is a block form (form-table.js: what `drive to-docs` writes).
// The older block table has two columns. Its first row is `block | <name> [word]` (the word: the block's variant or its
// argument, as after `:::name`; a variant may also be its label in any language, case and spacing ignored, as
// `variantOf` reads it); every other row is `<field label> | <value>`, in any order. A label is the
// field's label in the site's block definition (any language) or the field's name, without regard to case.
// The fields are written in the order of the definition (blocks-v3 binds content to fields by order), so an
// author may order the rows freely. An unknown label, a field given twice, merged cells, a nested table, a
// value without a label: an error of that row, the page is not published. `section` and `page` tables are read
// by meta-tables.js (their caption stands alone in the first row). Any other table is an ordinary table (GFM).
// Sidekick's edit link («✎») next to the block name is read as if it were not there (edit-link.js).
import { captionText } from './edit-link.js';
import { cellParagraphs, fieldMarkdown } from './fields.js';
import { formChunks, isForm } from './form-table.js';
import { originOf, plainText } from './doc-model.js';
import { renderInline } from './inline.js';
import { readSegments } from './doc-model.js';

/**
 * @typedef {import('foliwake/plugin-api').Origin} Origin
 * @typedef {import('./doc-model.js').ReadContext} ReadContext
 * @typedef {import('./fields.js').FieldDefinition} FieldDefinition
 * @typedef {Readonly<Record<string, string>>} Texts
 * @typedef {{ name: string, labels: Texts, argument: { name: string } | null,
 *   variants: readonly string[] | null, variantLabels?: Readonly<Record<string, Texts>> | null,
 *   fields: ReadonlyArray<FieldDefinition & { labels: Texts }> }} BlockDefinition
 * @typedef {{ lines: string[], at: Origin }} Chunk
 */

const KINDS = new Map([['block', 'block'], ['блок', 'block'], ['section', 'section'], ['page', 'page']]);
const NAME_WORD = /^([a-z][a-z0-9-]{0,31})(?:[ \t]+(.+))?$/;

/**
 * The Markdown chunks of one table: the block (opener, fields in definition order, closer) or a GFM table.
 * @param {ReadContext} ctx
 * @param {{ table: any, index: number, at: Origin }} part
 * @param {ReadonlyMap<string, BlockDefinition> | null} blocks  the site's block definitions (null: none given)
 * @returns {Chunk[]}
 */
export function tableChunks(ctx, part, blocks) {
  const rows = Array.isArray(part.table.tableRows) ? part.table.tableRows : [];
  const head = plainText(rows[0]?.tableCells?.[0]?.content?.[0]?.paragraph).toLowerCase();
  const kind = KINDS.get(head);
  const rowAt = (/** @type {number} */ r, /** @type {string | null} */ field) => originOf(ctx, `${part.at.kind === 'element' ? part.at.element : 'table'} row ${r + 1}`, field);
  if (kind === undefined && isForm(part.table, rows)) return formChunks(ctx, rows, rowAt, blocks);
  if (kind === undefined) return [gfmTable(ctx, rows, part.at)];
  if (kind !== 'block') {
    ctx.issues.error(part.at, `The first row of a ${kind} table is "${kind}" alone.`, `Leave the rest of the first row empty (or merge it), then one row per ${kind === 'page' ? 'field' : 'key'}: name | value.`);
    return [];
  }
  if (!shapeOk(ctx, rows, rowAt)) return [];
  return blockChunks(ctx, rows, rowAt, blocks);
}

/**
 * Two unmerged cells in every row.
 * @param {ReadContext} ctx @param {any[]} rows @param {(r: number, field: string | null) => Origin} rowAt
 */
function shapeOk(ctx, rows, rowAt) {
  let ok = true;
  for (const [r, row] of rows.entries()) {
    const cells = Array.isArray(row?.tableCells) ? row.tableCells : [];
    const span = (/** @type {any} */ c) => (c?.tableCellStyle?.rowSpan ?? 1) > 1 || (c?.tableCellStyle?.columnSpan ?? 1) > 1;
    if (cells.length === 2 && !cells.some(span)) continue;
    ok = false;
    ctx.issues.error(rowAt(r, null), `Row ${r + 1} of the block table must have exactly two unmerged cells: field | value.`, 'Split merged cells and keep two columns.');
  }
  return ok;
}

/**
 * @param {ReadContext} ctx @param {any[]} rows @param {(r: number, field: string | null) => Origin} rowAt
 * @param {ReadonlyMap<string, BlockDefinition> | null} blocks
 * @returns {Chunk[]}
 */
function blockChunks(ctx, rows, rowAt, blocks) {
  const opener = captionText(rows[0].tableCells[1]?.content?.[0]?.paragraph);
  const match = NAME_WORD.exec(opener);
  const definition = match ? blocks?.get(match[1] ?? '') : undefined;
  if (!match || !definition) {
    ctx.issues.error(rowAt(0, 'block'), blockProblem(opener, match, blocks), 'Write the block name (and its variant or argument) in the second cell of the first row.');
    return [];
  }
  const word = variantOf(ctx, definition, (match[2] ?? '').trim(), rowAt(0, 'block'));
  if (word === null) return [];
  const values = rowValues(ctx, rows, rowAt, definition);
  if (values === null) return [];
  return blockLines(ctx, definition, word, values, rowAt(0, 'block'));
}

/**
 * The block's Markdown: opener, the fields given in definition order, closer.
 * @param {ReadContext} ctx @param {BlockDefinition} definition @param {string} word
 * @param {ReadonlyMap<string, { paragraphs: import('./fields.js').CellParagraph[], at: Origin }>} values
 * @param {Origin} at
 * @returns {Chunk[]}
 */
export function blockLines(ctx, definition, word, values, at) {
  /** @type {Chunk[]} */
  const chunks = [{ lines: [`:::${definition.name}${word === '' ? '' : ` ${word}`}`], at }];
  for (const field of definition.fields) {
    const value = values.get(field.name);
    if (!value) continue;
    for (const lines of fieldMarkdown(ctx, field, value.paragraphs, value.at, word)) chunks.push({ lines, at: value.at });
  }
  chunks.push({ lines: [':::'], at });
  return chunks;
}

// Author text quoted in an error: at most this many characters. A whole cell could be 100 000 characters,
// and every message is read again by the redaction of temporary URLs.
const QUOTED_MAX = 200;

/** `text` in double quotes, cut to QUOTED_MAX characters (an ellipsis marks the cut). @param {string} text */
const quoted = (text) => `"${text.length > QUOTED_MAX ? `${text.slice(0, QUOTED_MAX)}…` : text}"`;

/**
 * @param {string} opener @param {RegExpExecArray | null} match @param {ReadonlyMap<string, BlockDefinition> | null} blocks
 */
function blockProblem(opener, match, blocks) {
  if (blocks === null) return 'This document has a block table, but the site gives no block definitions to read it with.';
  if (!match)
    return `${quoted(opener)} is not a block name (lowercase letters, digits and "-", then an optional word).`;
  const known = [...blocks.keys()].sort().join(', ');
  return `The site has no block "${match[1]}" (its blocks: ${known}).`;
}

/** A name or label as compared: lower case, spaces collapsed. @param {string} text */
const folded = (text) => text.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The variant a word names: a variant's name, else the variant whose label (any language) it is, case and spacing
 * ignored. A block with an argument takes one word as it is (argumentOf). Null when the word names no variant or
 * several, which is reported with the block's variants and their labels.
 * @param {ReadContext} ctx @param {BlockDefinition} definition @param {string} word @param {Origin} at
 * @returns {string | null}
 */
export function variantOf(ctx, definition, word, at) {
  if (definition.argument !== null) return argumentOf(ctx, definition, word, at);
  if (word === '') return word;
  const byName = definition.variants?.find((variant) => folded(variant) === folded(word));
  if (byName !== undefined) return byName;
  const byLabel = variantsLabelled(definition, word);
  if (byLabel.length === 1) return /** @type {string} */ (byLabel[0]);
  const fix = 'Write one of its variants, by name or label, after the block name.';
  ctx.issues.error(at, variantProblem(definition, word, byLabel), fix);
  return null;
}

/**
 * The argument of a block that takes one: a single word, as after `:::name` (the engine checks its pattern); null
 * for several words, which is reported.
 * @param {ReadContext} ctx @param {BlockDefinition} definition @param {string} word @param {Origin} at
 * @returns {string | null}
 */
function argumentOf(ctx, definition, word, at) {
  if (!/\s/.test(word)) return word;
  const message = `${quoted(word)} is not an argument of block "${definition.name}": an argument is one word.`;
  ctx.issues.error(at, message, `Write the argument without spaces, as after \`:::${definition.name}\`.`);
  return null;
}

/** The variants whose label (any language) is the word. @param {BlockDefinition} definition @param {string} word */
function variantsLabelled(definition, word) {
  const labels = definition.variantLabels ?? {};
  return (definition.variants ?? []).filter((variant) =>
    Object.values(labels[variant] ?? {}).some((label) => folded(label) === folded(word)),
  );
}

/** @param {BlockDefinition} definition @param {string} word @param {string[]} labelled */
function variantProblem(definition, word, labelled) {
  const block = `block "${definition.name}"`;
  if (labelled.length > 1)
    return `${quoted(word)} is the label of several variants of ${block} (${labelled.join(', ')}).`;
  if (!definition.variants) return `${quoted(word)} is not a variant of ${block} (it takes no word).`;
  return `${quoted(word)} is not a variant of ${block} (its variants: ${variantList(definition)}).`;
}

/**
 * The variants with their labels: `multiple (несколько ответов / several answers)`.
 * @param {BlockDefinition} definition
 */
function variantList(definition) {
  const labels = definition.variantLabels ?? {};
  const named = (/** @type {string} */ variant) => {
    const texts = Object.values(labels[variant] ?? {});
    return texts.length === 0 ? variant : `${variant} (${texts.join(' / ')})`;
  };
  return (definition.variants ?? []).filter((variant) => variant !== '').map(named).join(', ');
}

/**
 * The value paragraphs of each named row; null when a row has a problem (each is reported).
 * @param {ReadContext} ctx @param {any[]} rows @param {(r: number, field: string | null) => Origin} rowAt
 * @param {BlockDefinition} definition
 */
function rowValues(ctx, rows, rowAt, definition) {
  /** @type {Map<string, { paragraphs: import('./fields.js').CellParagraph[], at: Origin, row: number }>} */
  const values = new Map();
  let ok = true;
  for (let r = 1; r < rows.length; r += 1) {
    const [labelCell, valueCell] = rows[r].tableCells;
    const label = plainText(labelCell?.content?.find((/** @type {any} */ e) => e?.paragraph)?.paragraph).replace(/:$/, '').trim();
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

/**
 * @param {BlockDefinition} definition @param {string} label @param {FieldDefinition | undefined} field
 * @param {Map<string, { row: number }>} values
 */
export function rowProblem(definition, label, field, values) {
  if (label === '') return 'the value has no field label.';
  if (!field) return `${quoted(label)} is not a field of block "${definition.name}".`;
  const earlier = values.get(field.name);
  return earlier ? `the field "${label}" is given twice (rows ${earlier.row + 1} and this one).` : null;
}

/** @param {BlockDefinition} definition */
export function problemFix(definition) {
  const labels = definition.fields.map((f) => Object.values(f.labels)[0] ?? f.name);
  return `Label each row with one field of the block: ${labels.join(', ')}.`;
}

/** @param {BlockDefinition} definition @param {string} label */
export function fieldOf(definition, label) {
  const wanted = label.toLowerCase();
  return definition.fields.find((f) => f.name === wanted || Object.values(f.labels).some((l) => l.trim().toLowerCase() === wanted));
}

/**
 * An ordinary table as GFM: the first row is the header, cells are inline text (paragraphs joined by a space).
 * @param {ReadContext} ctx @param {any[]} rows @param {Origin} at
 * @returns {Chunk}
 */
function gfmTable(ctx, rows, at) {
  const width = Math.max(1, ...rows.map((r) => (Array.isArray(r?.tableCells) ? r.tableCells.length : 0)));
  const cellText = (/** @type {any} */ cell) => {
    const parts = (Array.isArray(cell?.content) ? cell.content : []).filter((/** @type {any} */ e) => e?.paragraph);
    const texts = parts.map((/** @type {any} */ e) => renderInline(readSegments(ctx, e.paragraph, at).segments).text);
    return texts.join(' ').replace(/\\\n|\n/g, ' ').trim();
  };
  const line = (/** @type {any} */ row) => {
    const cells = Array.from({ length: width }, (_, i) => cellText(row?.tableCells?.[i]));
    return `| ${cells.join(' | ')} |`;
  };
  const [head, ...body] = rows;
  return { lines: [line(head), `|${' --- |'.repeat(width)}`, ...body.map(line)], at };
}
