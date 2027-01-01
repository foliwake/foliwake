// The two tables of a Google Docs lesson that are not content (like Metadata and Section Metadata in EDS):
// `page` (`страница`, the page's fields, see readMetaTable) and `section` (`раздел`, the next slide's
// `:::section-metadata`). The values are plain text (formatting is not kept); the shapes and limits are the
// engine's (page-fields.ts, sections.ts), so an error here is the same error the page would get, but on its row.
import type { Origin } from 'foliwake/plugin-api';

import { plainText } from './doc-model.js';
import type { ReadContext } from './doc-model.js';

export interface PageField {
  name: string;
  value: string | string[];
}
export type MetaTable = { kind: 'page'; fields: PageField[] } | { kind: 'section'; lines: string[] };
export type RowAt = (r: number, field: string | null) => Origin;

interface NamedRow {
  name: string;
  cell: any;
  r: number;
}

const CAPTIONS = new Map([
  ['page', 'page'],
  ['страница', 'page'],
  ['section', 'section'],
  ['раздел', 'section'],
]);
const FIELD_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const SECTION_KEY = /^[a-z][a-z0-9-]*$/;
const RESERVED = new Map([
  ['id', 'the page ID comes from the engine'],
  ['path', 'the address comes from the source rules'],
  ['description', 'the description is the Subtitle paragraph'],
  ['template', 'the template comes from the source rules'],
  ['authoring', 'the dialect is the site default'],
]);
export const PAGE_LIMITS = Object.freeze({ fields: 32, valueChars: 500, listItems: 20 });
export const SECTION_LIMITS = Object.freeze({ keys: 20, valueChars: 200 });

const cellsOf = (row: any): any[] => (Array.isArray(row?.tableCells) ? row.tableCells : []);

/** The kind of a meta table (`page` / `section`), or null for any other table. */
export function metaKindOf(rows: any[]): string | null {
  const first = cellsOf(rows[0]);
  const caption = CAPTIONS.get(plainText(first[0]?.content?.[0]?.paragraph).toLowerCase());
  if (caption === undefined) return null;
  const rest = first.slice(1).map((cell) => cellText(cell));
  return rest.every((text) => text === '') ? caption : null;
}

/**
 * The fields or section lines of a meta table; null when a row has a problem (each is reported).
 *   - `page`: the page's fields. Two columns; the first row is the caption alone (one merged cell, or `page` and
 *     an empty cell); every other row is `field | value`. A value of bulleted items is a list, an empty value an
 *     empty list, else one line of text. `title` sets the page title when it is not the Title paragraph; `id`,
 *     `path`, `description`, `template` and `authoring` come from elsewhere (an error with the place). Anywhere
 *     in the document, at most one.
 *   - `section`: the metadata of the next slide, written as `:::section-metadata` (`key: value` lines). It
 *     stands right before the slide's Heading 2 (convert-document.ts checks that).
 */
export function readMetaTable(
  ctx: ReadContext,
  kind: 'page' | 'section',
  rows: any[],
  rowAt: RowAt,
  collection = false,
): MetaTable | null {
  const state = { ok: true, seen: new Map<string, number>() };
  const named: NamedRow[] = [];
  for (let r = 1; r < rows.length; r += 1) {
    const cells = cellsOf(rows[r]);
    const name = cellText(cells[0]);
    if (name === '' && cells.slice(1).every((c) => cellText(c) === '')) continue;
    const problem = rowShape(cells) ?? nameProblem(kind, name, collection) ?? twice(state.seen, name, r);
    if (problem !== null) {
      state.ok = false;
      ctx.issues.error(rowAt(r, name || null), `Row ${r + 1} of the ${kind} table: ${problem}`, fixOf(kind));
      continue;
    }
    state.seen.set(name, r);
    named.push({ name, cell: cells[1], r });
  }
  const read = kind === 'page' ? pageFields(ctx, named, rowAt, collection) : sectionLines(ctx, named, rowAt);
  return state.ok && read !== null ? read : null;
}

function rowShape(cells: any[]): string | null {
  const span = (c: any) => (c?.tableCellStyle?.columnSpan ?? 1) > 1 || (c?.tableCellStyle?.rowSpan ?? 1) > 1;
  return cells.length === 2 && !cells.some(span) ? null : 'a row is two cells: the name | the value.';
}

function nameProblem(kind: 'page' | 'section', name: string, collection: boolean): string | null {
  if (name === '') return 'the value has no name.';
  if (kind === 'section') {
    return SECTION_KEY.test(name) ? null : `"${name}" is not a section key (lower-case letters, digits and "-").`;
  }
  const reserved = collection ? undefined : RESERVED.get(name);
  if (reserved !== undefined) return `"${name}" cannot be set here: ${reserved}.`;
  if (FIELD_NAME.test(name)) return null;
  return `"${name}" is not a field name (a lower-case letter, then lower-case letters, digits and "_").`;
}

function twice(seen: Map<string, number>, name: string, r: number): string | null {
  const earlier = seen.get(name);
  return earlier === undefined ? null : `"${name}" is given twice (rows ${earlier + 1} and ${r + 1}).`;
}

const fixOf = (kind: 'page' | 'section'): string =>
  kind === 'page'
    ? 'Write one field per row: its name (such as exam) in the left cell, its value in the right one.'
    : 'Write one key per row: its name (such as situation) in the left cell, one line of text in the right one.';

function pageFields(ctx: ReadContext, named: NamedRow[], rowAt: RowAt, collection: boolean): MetaTable | null {
  const fields: PageField[] = [];
  let ok = named.length <= PAGE_LIMITS.fields;
  if (!ok) {
    const message = `The page table has ${named.length} fields (at most ${PAGE_LIMITS.fields}).`;
    ctx.issues.error(rowAt(0, 'page'), message, 'Remove fields.');
  }
  for (const { name, cell, r } of named) {
    const value = valueOf(cell);
    const problem = valueProblem(value, !collection && name === 'title');
    if (problem === null && value !== null) fields.push({ name, value });
    else {
      ok = false;
      ctx.issues.error(rowAt(r, name), `Row ${r + 1} of the page table: ${problem}`, fixOf('page'));
    }
  }
  return ok ? { kind: 'page', fields } : null;
}

function sectionLines(ctx: ReadContext, named: NamedRow[], rowAt: RowAt): MetaTable | null {
  let ok = named.length <= SECTION_LIMITS.keys;
  if (!ok) {
    const message = `The section table has ${named.length} keys (at most ${SECTION_LIMITS.keys}).`;
    ctx.issues.error(rowAt(0, 'section'), message, 'Remove keys.');
  }
  const lines = [];
  for (const { name, cell, r } of named) {
    const value = valueOf(cell);
    const problem = sectionValueProblem(value);
    if (problem === null) lines.push(`${name}: ${value}`);
    else {
      ok = false;
      ctx.issues.error(rowAt(r, name), `Row ${r + 1} of the section table: ${problem}`, fixOf('section'));
    }
  }
  return ok ? { kind: 'section', lines } : null;
}

/** Why a section value cannot be used, or null: it is one line of text within the limit. */
function sectionValueProblem(value: string | string[] | null): string | null {
  if (typeof value !== 'string' || value === '') return 'a section value is one line of text.';
  if (value.length > SECTION_LIMITS.valueChars)
    return `the value has more than ${SECTION_LIMITS.valueChars} characters.`;
  return null;
}

/**
 * A cell's value: its bulleted items as a list, one paragraph as text, nothing as an empty list; several
 * paragraphs that are not items: null (an error).
 */
function valueOf(cell: any): string | string[] | null {
  const content: any[] = Array.isArray(cell?.content) ? cell.content : [];
  const paragraphs = content.filter((e: any) => e?.paragraph && plainText(e.paragraph) !== '');
  if (paragraphs.length === 0) return [];
  if (paragraphs.every((e: any) => e.paragraph.bullet)) return paragraphs.map((e: any) => plainText(e.paragraph));
  return paragraphs.length === 1 && !paragraphs[0].paragraph.bullet ? plainText(paragraphs[0].paragraph) : null;
}

function valueProblem(value: string | string[] | null, title: boolean): string | null {
  if (value === null) return 'a value is one line of text, or bulleted items (a list).';
  if (title && typeof value !== 'string') return 'the title is one line of text.';
  const texts = typeof value === 'string' ? [value] : value;
  if (texts.length > PAGE_LIMITS.listItems) return `a list has at most ${PAGE_LIMITS.listItems} items.`;
  const tooLong = texts.some((t) => [...t].length > PAGE_LIMITS.valueChars);
  return tooLong ? `a value has at most ${PAGE_LIMITS.valueChars} characters.` : null;
}

/** The plain text of a cell (its paragraphs joined by a space). */
function cellText(cell: any): string {
  const content: any[] = Array.isArray(cell?.content) ? cell.content : [];
  const paragraphs = content.filter((e: any) => e?.paragraph);
  return paragraphs
    .map((e: any) => plainText(e.paragraph))
    .join(' ')
    .trim();
}

/** The front matter lines of page fields (YAML: a text as a JSON string, a list as items, an empty list `[]`). */
export function fieldLines(fields: PageField[]): string[] {
  return fields.flatMap(({ name, value }) => {
    if (typeof value === 'string') return [`${name}: ${JSON.stringify(value)}`];
    if (value.length === 0) return [`${name}: []`];
    return [`${name}:`, ...value.map((item) => `  - ${JSON.stringify(item)}`)];
  });
}
