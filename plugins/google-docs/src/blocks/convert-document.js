// A Google Docs lesson (one tab) → Foliwake Markdown in the blocks-v3 dialect, with a line-range LocationMap
// back to the document. The model (doc-model.js) is read first, then written here; the block tables are
// written by block-table.js against the site's block definitions. Pure: no I/O.
//
// Outside tables the document is an ordinary document:
//   - Title → the page title (front matter `title` and the `# …` heading); Subtitle → front matter `description`;
//   - every Heading 2 is a slide: `---` before each one but the first; its ID is a trailing `{#id}` of the
//     heading text, else its invisible ID (a named range `fw1:slide:<id>`, named-ids.js, still read), else a
//     slug of the heading text like EDS (`## Лейка полна` → `{#leyka-polna}`, slug.js), never a position
//     (ids.js); answers: a typed `{#id}`, a named range `fw1:opt:<id>`, the block's vocabulary, else `a<n>`;
//   - paragraphs, bold, italic, monospace (inline code), links, lists and images as convert.js writes them; a
//     paragraph indented from the margin (Format → Increase indent) is a quote, indented paragraphs in a row one
//     quote; a link to the site's own host (ReadPageRequest `siteHosts`) is its root path (`/lessons/x`);
//   - a `page` table: the page's fields in the front matter; a `section` table right before a Heading 2: that
//     slide's `:::section-metadata` (meta-tables.js).
// Horizontal lines are dropped with a warning (slides start at Heading 2).
import { escapeText } from '../convert.js';
import { tableChunks } from './block-table.js';
import { originOf, readBody } from './doc-model.js';
import { slideId, warnUnused } from './ids.js';
import { namedIds } from './named-ids.js';
import { renderInline, takeId } from './inline.js';
import { fieldLines, metaKindOf, readMetaTable } from './meta-tables.js';

/**
 * @typedef {import('foliwake/plugin-api').Origin} Origin
 * @typedef {import('./doc-model.js').Part} Part
 * @typedef {import('./doc-model.js').ReadContext} ReadContext
 * @typedef {import('./block-table.js').BlockDefinition} BlockDefinition
 * @typedef {import('./block-table.js').Chunk} Chunk
 * @typedef {{ code: string, message: string, fix: string | null, origin: Origin }} Issue
 * @typedef {import('./meta-tables.js').PageField} PageField
 * @typedef {{ slides: number, section: { lines: string[], at: Origin } | null, fields: { fields: PageField[], at: Origin } | null }} BodyState
 *
 * @typedef {object} DocumentInput
 * @property {string} documentId
 * @property {string | null} tabId
 * @property {any} tab
 * @property {ReadonlyMap<string, { name: string }>} images  inline object ID → media name
 * @property {readonly BlockDefinition[] | null} blocks  the site's block definitions (null: none)
 * @property {string} fallbackTitle  the title when the document has no Title or Heading 1
 * @property {string | null} authoringDefault  the site's default dialect: blocks-v3 is named when it differs
 * @property {readonly string[] | null} [siteHosts]  the site's own hosts: links to them are kept as root paths
 *
 * @typedef {object} DocumentOutput
 * @property {string} markdown
 * @property {Array<{ fromLine: number, toLine: number, origin: Origin }>} ranges
 * @property {Issue[]} warnings
 * @property {Issue[]} errors
 * @property {Map<string, Origin>} imageOrigins
 * @property {import('./ids.js').IdSlot[]} ids  every slide heading and answer in document order: its ID and where
 *   the ID came from (what `drive to-docs` stamps as named ranges)
 */

/**
 * @param {DocumentInput} input
 * @returns {DocumentOutput}
 */
export function convertDocument(input) {
  const { warnings, errors, issues } = collector();
  /** @type {ReadContext} */
  const ctx = { documentId: input.documentId, tabId: input.tabId, tab: input.tab, images: input.images, issues, imageOrigins: new Map(), siteHosts: input.siteHosts ?? [] };
  ctx.named = namedIds(input.tab, input.tabId);
  ctx.slots = [];
  const parts = readBody(ctx);
  const blocks = input.blocks === null ? null : new Map(input.blocks.map((b) => [b.name, b]));
  const head = headOf(ctx, parts, input.fallbackTitle);
  ctx.typedIds = typedIds(parts);
  /** @type {BodyState} */
  const state = { slides: 0, section: null, fields: null };
  const body = bodyChunks(ctx, parts, blocks, head.titlePart, state);
  const front = frontMatter(ctx, head, input.authoringDefault, state.fields?.fields ?? []);
  const { markdown, ranges } = written([front, ...body]);
  warnUnused(ctx, originOf(ctx, 'named ranges'));
  return { markdown, ranges, warnings, errors, imageOrigins: ctx.imageOrigins, ids: ctx.slots };
}

/** Every `{#id}` typed at the end of a heading, so no slug takes one. @param {Part[]} parts */
function typedIds(parts) {
  return new Set(parts.flatMap((p) => (p.kind === 'heading' ? [takeId(p.segments).id] : [])).filter((id) => id !== null));
}

function collector() {
  /** @type {Issue[]} */
  const warnings = [];
  /** @type {Issue[]} */
  const errors = [];
  const once = new Set();
  /** @type {import('./doc-model.js').Issues} */
  const issues = {
    error: (origin, message, fix = null) => errors.push({ code: 'SOURCE_UNSUPPORTED', message, fix, origin }),
    warn: (origin, message, fix = null, key) => {
      if (key !== undefined && once.has(key)) return;
      if (key !== undefined) once.add(key);
      warnings.push({ code: 'SOURCE_UNSUPPORTED', message, fix, origin });
    },
  };
  return { warnings, errors, issues };
}

/**
 * The page title (the one Title, else the one Heading 1) and description (the Subtitle).
 * @param {ReadContext} ctx @param {Part[]} parts @param {string} fallbackTitle
 */
function headOf(ctx, parts, fallbackTitle) {
  const titles = parts.filter((p) => p.kind === 'title' || (p.kind === 'heading' && p.level === 1));
  const subtitles = parts.filter((p) => p.kind === 'subtitle');
  if (titles.length === 0) {
    ctx.issues.error(originOf(ctx, 'body'), 'The document has no paragraph in the Title (or Heading 1) style; a page needs one main heading.', 'Format the lesson title with the Title style.');
  }
  for (const extra of titles.slice(1)) ctx.issues.error(extra.at, `The document has ${titles.length} paragraphs in the Title or Heading 1 style; a page needs exactly one.`, 'Use Heading 2 for slides and Heading 3 inside them.');
  for (const extra of subtitles.slice(1)) ctx.issues.error(extra.at, 'The document has more than one Subtitle; the Subtitle is the page description.', 'Keep one Subtitle.');
  const [titlePart] = titles;
  const title = titlePart?.kind === 'title' ? titlePart.text : titlePart?.kind === 'heading' ? plain(titlePart) : fallbackTitle;
  const [subtitle] = subtitles;
  return { title, description: subtitle?.kind === 'subtitle' ? subtitle.text : null, titlePart: titlePart ?? null };
}

/** @param {Extract<Part, { kind: 'heading' }>} part */
const plain = (part) => plainSegments(part.segments);

/** The text of segments (images left out), spaces collapsed. @param {import('./doc-model.js').Segment[]} segments */
const plainSegments = (segments) => segments.map((s) => (s.kind === 'text' ? s.text : '')).join('').replace(/\s+/g, ' ').trim();

/**
 * The front matter: the title (the page table's `title`, else the Title), the description, the page fields.
 * @param {ReadContext} ctx @param {{ title: string, description: string | null }} head @param {string | null} authoringDefault
 * @param {PageField[]} fields
 * @returns {Chunk}
 */
function frontMatter(ctx, head, authoringDefault, fields) {
  const title = fields.find((f) => f.name === 'title')?.value;
  const lines = ['---', `title: ${JSON.stringify(typeof title === 'string' ? title : head.title)}`];
  if (head.description !== null) lines.push(`description: ${JSON.stringify(head.description)}`);
  lines.push(...fieldLines(fields.filter((f) => f.name !== 'title')));
  if (authoringDefault !== 'blocks-v3') lines.push('authoring: blocks-v3');
  lines.push('---');
  return { lines, at: originOf(ctx, 'document title') };
}

/**
 * @param {ReadContext} ctx @param {Part[]} parts @param {ReadonlyMap<string, BlockDefinition> | null} blocks
 * @param {Part | null} titlePart @param {BodyState} state
 * @returns {Chunk[]}
 */
function bodyChunks(ctx, parts, blocks, titlePart, state) {
  /** @type {Chunk[]} */
  const chunks = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = /** @type {Part} */ (parts[i]);
    if (state.section !== null && !isSlide(part, titlePart) && !isSectionTable(part)) sectionMisplaced(ctx, state);
    const run = part.kind === 'item' || part.kind === 'quote' ? runOf(parts, i, part.kind) : null;
    if (run !== null) {
      chunks.push(part.kind === 'item' ? listChunk(ctx, /** @type {ItemPart[]} */ (run)) : quoteChunk(ctx, run));
      i += run.length - 1;
    } else chunks.push(...partChunks(ctx, part, blocks, part === titlePart, state));
  }
  if (state.section !== null) sectionMisplaced(ctx, state);
  return chunks;
}

/** @typedef {Extract<Part, { kind: 'item' }>} ItemPart */

/** Whether a part is a slide heading (a Heading 2 that is not the page title). @param {Part} part @param {Part | null} titlePart */
const isSlide = (part, titlePart) => part.kind === 'heading' && part.level === 2 && part !== titlePart;

/** Whether a part is a section table (a second one before the same heading is reported as such). @param {Part} part */
const isSectionTable = (part) => part.kind === 'table' && metaKindOf(part.table.tableRows ?? []) === 'section';

/** A section table not followed by its slide's heading: an error. @param {ReadContext} ctx @param {BodyState} state */
function sectionMisplaced(ctx, state) {
  const at = /** @type {NonNullable<BodyState['section']>} */ (state.section).at;
  ctx.issues.error(at, 'A section table must stand right before the Heading 2 of its slide.', 'Move the table directly above the slide heading (or remove it).');
  state.section = null;
}

/**
 * @param {ReadContext} ctx @param {Part} part @param {ReadonlyMap<string, BlockDefinition> | null} blocks
 * @param {boolean} isTitle @param {BodyState} state
 * @returns {Chunk[]}
 */
function partChunks(ctx, part, blocks, isTitle, state) {
  switch (part.kind) {
    case 'title':
      return isTitle ? [{ lines: [`# ${escapeText(part.text)}`], at: part.at }] : [];
    case 'subtitle':
      return [];
    case 'heading':
      return headingChunks(ctx, part, isTitle, state);
    case 'paragraph':
      return [{ lines: inlineLines(ctx, part.segments, part.at), at: part.at }];
    case 'hr':
      ctx.issues.warn(part.at, 'Horizontal lines are not carried over: each slide starts at a Heading 2.', null, 'hr');
      return [];
    case 'table':
      return metaKindOf(part.table.tableRows ?? []) === null ? tableChunks(ctx, part, blocks) : metaChunks(ctx, part, state);
    default:
      return [];
  }
}

/**
 * A heading; a Heading 2 is a slide (with `---` before every one but the first) and always has an ID.
 * @param {ReadContext} ctx @param {Extract<Part, { kind: 'heading' }>} part @param {boolean} isTitle
 * @param {BodyState} state
 * @returns {Chunk[]}
 */
function headingChunks(ctx, part, isTitle, state) {
  const { id, segments, loose } = takeId(part.segments);
  if (loose) ctx.issues.error(part.at, 'The heading ends with braces that are not a usable {#id}.', 'Write the ID as plain text at the end, like {#T1-cycle}.');
  const { text, problems } = renderInline(segments, { heading: true });
  for (const problem of problems) ctx.issues.error(part.at, problem.message, problem.fix);
  const slide = part.level === 2 && !isTitle;
  const anchor = slide ? slideId(ctx, part, id, plainSegments(segments)) : id;
  const line = `${'#'.repeat(isTitle ? 1 : part.level)} ${text}${anchor === null ? '' : ` {#${anchor}}`}`;
  if (part.level !== 2 || isTitle) return [{ lines: [line], at: part.at }];
  if (anchor === null) ctx.issues.error(part.at, 'This slide heading has no ID.', 'End the heading with an ID such as {#T1-cycle}.');
  state.slides += 1;
  const rule = state.slides > 1 ? [{ lines: ['---'], at: part.at }] : [];
  const section = state.section === null ? [] : [{ lines: [':::section-metadata', '', ...state.section.lines, '', ':::'], at: state.section.at }];
  state.section = null;
  return [...rule, ...section, { lines: [line], at: part.at }];
}

/**
 * A `page` table (kept for the front matter) or a `section` table (kept for the next slide heading): no chunks.
 * @param {ReadContext} ctx @param {Extract<Part, { kind: 'table' }>} part @param {BodyState} state
 * @returns {Chunk[]}
 */
function metaChunks(ctx, part, state) {
  const rows = part.table.tableRows ?? [];
  const kind = /** @type {'page' | 'section'} */ (metaKindOf(rows));
  const where = part.at.kind === 'element' ? part.at.element : 'table';
  const rowAt = (/** @type {number} */ r, /** @type {string | null} */ field) => originOf(ctx, `${where} row ${r + 1}`, field);
  const read = readMetaTable(ctx, kind, rows, rowAt);
  const taken = kind === 'page' ? state.fields : state.section;
  if (taken !== null) {
    const twice = kind === 'page' ? 'The document has more than one page table.' : 'Two section tables stand before one slide heading.';
    ctx.issues.error(part.at, twice, kind === 'page' ? 'Keep one page table.' : 'Merge them into one table.');
    return [];
  }
  if (read?.kind === 'page') state.fields = { fields: read.fields, at: part.at };
  if (read?.kind === 'section') state.section = { lines: read.lines, at: part.at };
  return [];
}

/** @param {ReadContext} ctx @param {import('./doc-model.js').Segment[]} segments @param {Origin} at */
function inlineLines(ctx, segments, at) {
  const { text, problems } = renderInline(segments);
  for (const problem of problems) ctx.issues.error(at, problem.message, problem.fix);
  return text.split('\n');
}

/** The parts of one kind from `start` on (list items, or quote paragraphs). @param {Part[]} parts @param {number} start @param {string} kind */
function runOf(parts, start, kind) {
  const run = [];
  for (let i = start; i < parts.length && parts[i]?.kind === kind; i += 1) run.push(/** @type {Part} */ (parts[i]));
  return run;
}

/**
 * Indented paragraphs in a row: one quote, a `>` line between its paragraphs.
 * @param {ReadContext} ctx @param {Part[]} run
 * @returns {Chunk}
 */
function quoteChunk(ctx, run) {
  const lines = run.flatMap((part, i) => {
    const text = part.kind === 'quote' ? inlineLines(ctx, part.segments, part.at) : [];
    return [...(i > 0 ? ['>'] : []), ...text.map((l) => (l === '' ? '>' : `> ${l}`))];
  });
  return { lines, at: run[0]?.at ?? originOf(ctx, 'body') };
}

/**
 * A bulleted or numbered list, nested by the items' levels (a level skipped is published one level deeper).
 * @param {ReadContext} ctx @param {Array<Extract<Part, { kind: 'item' }>>} run
 * @returns {Chunk}
 */
function listChunk(ctx, run) {
  /** @type {number[]} */
  const columns = [];
  const lines = [];
  for (const item of run) {
    const level = Math.min(item.level, columns.length);
    columns.length = level;
    const parent = level === 0 ? 0 : (columns[level - 1] ?? 0);
    const marker = item.ordered ? '1.' : '-';
    columns.push(parent + marker.length + 1);
    const [first = '', ...rest] = inlineLines(ctx, item.segments, item.at);
    lines.push(`${' '.repeat(parent)}${marker} ${first}`, ...rest.map((l) => `${' '.repeat(parent + marker.length + 1)}${l}`));
  }
  return { lines, at: run[0]?.at ?? originOf(ctx, 'body') };
}

/**
 * The chunks as Markdown, a blank line between chunks, with the line range of each.
 * @param {Chunk[]} chunks
 */
function written(chunks) {
  /** @type {string[]} */
  const lines = [];
  /** @type {DocumentOutput['ranges']} */
  const ranges = [];
  for (const [i, chunk] of chunks.entries()) {
    if (chunk.lines.length === 0) continue;
    if (i > 0) lines.push('');
    ranges.push({ fromLine: lines.length + 1, toLine: lines.length + chunk.lines.length, origin: chunk.at });
    lines.push(...chunk.lines);
  }
  return { markdown: `${lines.join('\n')}\n`, ranges };
}
