// The body of a Google Docs lesson as Markdown chunks (convert-document.ts writes them): slides at each Heading 2,
// paragraphs, quotes and lists as convert.ts writes them, block tables (block-table.ts) and the `page` and
// `section` meta tables (meta-tables.ts), kept in a BodyState for the front matter and the next slide. Pure.
import type { Origin } from 'foliwake/plugin-api';

import { escapeText } from '../convert.js';
import { tableChunks } from './block-table.js';
import type { BlockDefinition, Chunk } from './block-table.js';
import { originOf } from './doc-model.js';
import type { Part, ReadContext, Segment } from './doc-model.js';
import { slideId } from './ids.js';
import { renderInline, takeId } from './inline.js';
import { metaKindOf, readMetaTable } from './meta-tables.js';
import type { PageField } from './meta-tables.js';

export interface BodyState {
  slides: number;
  section: { lines: string[]; at: Origin } | null;
  fields: { fields: PageField[]; at: Origin } | null;
  collection: boolean;
}

type ItemPart = Extract<Part, { kind: 'item' }>;
type HeadingPart = Extract<Part, { kind: 'heading' }>;
type TablePart = Extract<Part, { kind: 'table' }>;

/** The text of segments (images left out), spaces collapsed. */
export const plainSegments = (segments: Segment[]): string =>
  segments
    .map((s) => (s.kind === 'text' ? s.text : ''))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();

/** The chunks of the body parts, in order; list items and quote paragraphs in a row are one chunk each. */
export function bodyChunks(
  ctx: ReadContext,
  parts: Part[],
  blocks: ReadonlyMap<string, BlockDefinition> | null,
  titlePart: Part | null,
  state: BodyState,
): Chunk[] {
  const chunks: Chunk[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] as Part;
    if (state.section !== null && !isSlide(part, titlePart) && !isSectionTable(part)) sectionMisplaced(ctx, state);
    const run = part.kind === 'item' || part.kind === 'quote' ? runOf(parts, i, part.kind) : null;
    if (run !== null) {
      chunks.push(part.kind === 'item' ? listChunk(ctx, run as ItemPart[], state.collection) : quoteChunk(ctx, run));
      i += run.length - 1;
    } else chunks.push(...partChunks(ctx, part, blocks, part === titlePart, state));
  }
  if (state.section !== null) sectionMisplaced(ctx, state);
  return chunks;
}

/** Whether a part is a slide heading (a Heading 2 that is not the page title). */
const isSlide = (part: Part, titlePart: Part | null): boolean =>
  part.kind === 'heading' && part.level === 2 && part !== titlePart;

/** Whether a part is a section table (a second one before the same heading is reported as such). */
const isSectionTable = (part: Part): boolean =>
  part.kind === 'table' && metaKindOf(part.table.tableRows ?? []) === 'section';

/** A section table not followed by its slide's heading: an error. */
function sectionMisplaced(ctx: ReadContext, state: BodyState): void {
  const at = (state.section as NonNullable<BodyState['section']>).at;
  const message = 'A section table must stand right before the Heading 2 of its slide.';
  ctx.issues.error(at, message, 'Move the table directly above the slide heading (or remove it).');
  state.section = null;
}

function partChunks(
  ctx: ReadContext,
  part: Part,
  blocks: ReadonlyMap<string, BlockDefinition> | null,
  isTitle: boolean,
  state: BodyState,
): Chunk[] {
  switch (part.kind) {
    case 'title':
      return isTitle || state.collection ? [{ lines: [`# ${escapeText(part.text)}`], at: part.at }] : [];
    case 'subtitle':
      return state.collection ? [{ lines: [escapeText(part.text)], at: part.at }] : [];
    case 'heading':
      return headingChunks(ctx, part, isTitle, state);
    case 'paragraph':
      return [{ lines: inlineLines(ctx, part.segments, part.at), at: part.at }];
    case 'hr':
      if (state.collection) return [{ lines: ['---'], at: part.at }];
      ctx.issues.warn(part.at, 'Horizontal lines are not carried over: each slide starts at a Heading 2.', null, 'hr');
      return [];
    case 'table':
      return metaKindOf(part.table.tableRows ?? []) === null
        ? tableChunks(ctx, part, blocks)
        : metaChunks(ctx, part, state);
    default:
      return [];
  }
}

const LOOSE_ID_MESSAGE = 'The heading ends with braces that are not a usable {#id}.';
const LOOSE_ID_FIX = 'Write the ID as plain text at the end, like {#T1-cycle}.';

/** A heading; a Heading 2 is a slide (with `---` before every one but the first) and always has an ID. */
function headingChunks(ctx: ReadContext, part: HeadingPart, isTitle: boolean, state: BodyState): Chunk[] {
  const { id, segments, loose } = state.collection
    ? { id: null, segments: part.segments, loose: false }
    : takeId(part.segments);
  if (loose) ctx.issues.error(part.at, LOOSE_ID_MESSAGE, LOOSE_ID_FIX);
  const { text, problems } = renderInline(segments, { heading: true });
  for (const problem of problems) {
    ctx.issues.error(part.at, problem.message, problem.fix);
  }
  const slide = !state.collection && part.level === 2 && !isTitle;
  const anchor = slide ? slideId(ctx, part, id, plainSegments(segments)) : id;
  const line = `${'#'.repeat(isTitle ? 1 : part.level)} ${text}${anchor === null ? '' : ` {#${anchor}}`}`;
  if (!slide) return [{ lines: [line], at: part.at }];
  if (anchor === null) {
    ctx.issues.error(part.at, 'This slide heading has no ID.', 'End the heading with an ID such as {#T1-cycle}.');
  }
  state.slides += 1;
  const rule = state.slides > 1 ? [{ lines: ['---'], at: part.at }] : [];
  const section = state.section === null ? [] : [sectionChunk(state.section)];
  state.section = null;
  return [...rule, ...section, { lines: [line], at: part.at }];
}

/** The `:::section-metadata` of a slide, from the section table before its heading. */
function sectionChunk(section: { lines: string[]; at: Origin }): Chunk {
  return { lines: [':::section-metadata', '', ...section.lines, '', ':::'], at: section.at };
}

/** A `page` table (kept for the front matter) or a `section` table (kept for the next slide heading): no chunks. */
function metaChunks(ctx: ReadContext, part: TablePart, state: BodyState): Chunk[] {
  const rows = part.table.tableRows ?? [];
  const kind = metaKindOf(rows) as 'page' | 'section';
  if (state.collection && kind === 'section') {
    ctx.issues.error(
      part.at,
      'Collection documents do not support section tables.',
      'Use a field heading and its content.',
    );
    return [];
  }
  const where = part.at.kind === 'element' ? part.at.element : 'table';
  const rowAt = (r: number, field: string | null) => originOf(ctx, `${where} row ${r + 1}`, field);
  const read = readMetaTable(ctx, kind, rows, rowAt, state.collection);
  const taken = kind === 'page' ? state.fields : state.section;
  if (taken !== null) {
    const twice =
      kind === 'page'
        ? 'The document has more than one page table.'
        : 'Two section tables stand before one slide heading.';
    ctx.issues.error(part.at, twice, kind === 'page' ? 'Keep one page table.' : 'Merge them into one table.');
    return [];
  }
  if (read?.kind === 'page') state.fields = { fields: read.fields, at: part.at };
  if (read?.kind === 'section') state.section = { lines: read.lines, at: part.at };
  return [];
}

function inlineLines(ctx: ReadContext, segments: Segment[], at: Origin): string[] {
  const { text, problems } = renderInline(segments);
  for (const problem of problems) {
    ctx.issues.error(at, problem.message, problem.fix);
  }
  return text.split('\n');
}

/** The parts of one kind from `start` on (list items, or quote paragraphs). */
function runOf(parts: Part[], start: number, kind: string): Part[] {
  const run = [];
  for (let i = start; i < parts.length && parts[i]?.kind === kind; i += 1) {
    run.push(parts[i] as Part);
  }
  return run;
}

/** Indented paragraphs in a row: one quote, a `>` line between its paragraphs. */
function quoteChunk(ctx: ReadContext, run: Part[]): Chunk {
  const lines = run.flatMap((part, i) => {
    const text = part.kind === 'quote' ? inlineLines(ctx, part.segments, part.at) : [];
    return [...(i > 0 ? ['>'] : []), ...text.map((l) => (l === '' ? '>' : `> ${l}`))];
  });
  return { lines, at: run[0]?.at ?? originOf(ctx, 'body') };
}

/** A bulleted or numbered list, nested by the items' levels (a level skipped is published one level deeper). */
function listChunk(ctx: ReadContext, run: ItemPart[], collection: boolean): Chunk {
  const columns: number[] = [];
  const lines = [];
  for (const item of run) {
    const level = Math.min(item.level, columns.length);
    columns.length = level;
    const parent = level === 0 ? 0 : (columns[level - 1] ?? 0);
    const marker = item.ordered ? `${orderedStart(ctx, item, collection)}.` : '-';
    columns.push(parent + marker.length + 1);
    const [first = '', ...rest] = inlineLines(ctx, item.segments, item.at);
    const indent = ' '.repeat(parent + marker.length + 1);
    lines.push(`${' '.repeat(parent)}${marker} ${first}`, ...rest.map((l) => `${indent}${l}`));
  }
  return { lines, at: run[0]?.at ?? originOf(ctx, 'body') };
}

function orderedStart(ctx: ReadContext, item: ItemPart, collection: boolean): number {
  if (!collection) return 1;
  const start = ctx.tab?.lists?.[item.listId]?.listProperties?.nestingLevels?.[item.level]?.startNumber ?? 1;
  if (Number.isInteger(start) && start >= 0 && start <= 999_999_999) return start;
  ctx.issues.error(item.at, 'The numbered list starts outside the range supported by Markdown.');
  return 1;
}
