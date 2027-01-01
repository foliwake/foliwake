// A Google Docs lesson (one tab) → Foliwake Markdown in the blocks-v3 dialect, with a line-range LocationMap
// back to the document (`@foliwake/google-docs/blocks`). The model (doc-model.ts) is read first, then written:
// the front matter here, the body by document-body.ts, the block tables by block-table.ts against the site's
// block definitions. Pure: no I/O.
import type { Origin } from 'foliwake/plugin-api';

import type { BlockDefinition, Chunk } from './block-table.js';
import { bodyChunks, plainSegments } from './document-body.js';
import type { BodyState } from './document-body.js';
import { originOf, readBody } from './doc-model.js';
import type { Issues, Part, ReadContext } from './doc-model.js';
import { warnUnused } from './ids.js';
import type { IdSlot } from './ids.js';
import { namedIds } from './named-ids.js';
import { takeId } from './inline.js';
import { fieldLines } from './meta-tables.js';
import type { PageField } from './meta-tables.js';

export interface Issue {
  code: string;
  message: string;
  fix: string | null;
  origin: Origin;
}

export interface DocumentInput {
  documentId: string;
  tabId: string | null;
  tab: any;
  /** Inline object ID → media name. */
  images: ReadonlyMap<string, { name: string }>;
  /** The site's block definitions (null: none). */
  blocks: readonly BlockDefinition[] | null;
  /** The title when the document has no Title or Heading 1. */
  fallbackTitle: string;
  /** The site's default dialect: blocks-v3 is named when it differs. */
  authoringDefault: string | null;
  /** The site's own hosts: links to them are kept as root paths. */
  siteHosts?: readonly string[] | null;
}

export interface DocumentOutput {
  markdown: string;
  ranges: Array<{ fromLine: number; toLine: number; origin: Origin }>;
  warnings: Issue[];
  errors: Issue[];
  imageOrigins: Map<string, Origin>;
  /**
   * Every slide heading and answer in document order: its ID and where the ID came from (what `drive to-docs`
   * stamps as named ranges).
   */
  ids: IdSlot[];
}

export type CollectionDocumentInput = Omit<DocumentInput, 'fallbackTitle' | 'authoringDefault'>;

/**
 * The lesson as Markdown. Outside tables the document is an ordinary document:
 *   - Title → the page title (front matter `title` and the `# …` heading); Subtitle → front matter `description`;
 *   - every Heading 2 is a slide: `---` before each one but the first; its ID is a trailing `{#id}` of the
 *     heading text, else its invisible ID (a named range `fw1:slide:<id>`, named-ids.ts, still read), else a
 *     slug of the heading text like EDS (`## Лейка полна` → `{#leyka-polna}`, slug.ts), never a position
 *     (ids.ts); answers: a typed `{#id}`, a named range `fw1:opt:<id>`, the block's vocabulary, else `a<n>`;
 *   - paragraphs, bold, italic, monospace (inline code), links, lists and images as convert.ts writes them; a
 *     paragraph indented from the margin (Format → Increase indent) is a quote, indented paragraphs in a row one
 *     quote; a link to the site's own host (ReadPageRequest `siteHosts`) is its root path (`/lessons/x`);
 *   - a `page` table: the page's fields in the front matter; a `section` table right before a Heading 2: that
 *     slide's `:::section-metadata` (meta-tables.ts).
 * Horizontal lines are dropped with a warning (slides start at Heading 2).
 */
export function convertDocument(input: DocumentInput): DocumentOutput {
  return convert(input, false);
}

/** Converts headings, body and explicit metadata for a collection document rather than a page. */
export function convertCollectionDocument(input: CollectionDocumentInput): DocumentOutput {
  return convert({ ...input, fallbackTitle: '', authoringDefault: null }, true);
}

function convert(input: DocumentInput, collection: boolean): DocumentOutput {
  const { warnings, errors, issues } = collector();
  const ctx: ReadContext = {
    documentId: input.documentId,
    tabId: input.tabId,
    tab: input.tab,
    images: input.images,
    issues,
    imageOrigins: new Map(),
    siteHosts: input.siteHosts ?? [],
  };
  if (!collection) ctx.named = namedIds(input.tab, input.tabId);
  ctx.slots = [];
  const parts = readBody(ctx);
  const blocks = input.blocks === null ? null : new Map(input.blocks.map((b) => [b.name, b]));
  if (!collection) ctx.typedIds = typedIds(parts);
  const head = collection ? null : headOf(ctx, parts, input.fallbackTitle);
  const state: BodyState = { slides: 0, section: null, fields: null, collection };
  const body = bodyChunks(ctx, parts, blocks, head?.titlePart ?? null, state);
  const front = head
    ? frontMatter(ctx, head, input.authoringDefault, state.fields?.fields ?? [])
    : collectionMetadata(state.fields);
  const { markdown, ranges } = written(front ? [front, ...body] : body);
  if (!collection) warnUnused(ctx, originOf(ctx, 'named ranges'));
  return { markdown, ranges, warnings, errors, imageOrigins: ctx.imageOrigins, ids: ctx.slots };
}

function collectionMetadata(fields: BodyState['fields']): Chunk | null {
  if (!fields?.fields.length) return null;
  return { lines: ['---', ...fieldLines(fields.fields), '---'], at: fields.at };
}

/** Every `{#id}` typed at the end of a heading, so no slug takes one. */
function typedIds(parts: Part[]): Set<string> {
  const typed = parts.flatMap((p) => (p.kind === 'heading' ? [takeId(p.segments).id] : []));
  return new Set(typed.filter((id) => id !== null));
}

function collector(): { warnings: Issue[]; errors: Issue[]; issues: Issues } {
  const warnings: Issue[] = [];
  const errors: Issue[] = [];
  const once = new Set();
  const issues: Issues = {
    error: (origin, message, fix = null) => errors.push({ code: 'SOURCE_UNSUPPORTED', message, fix, origin }),
    warn: (origin, message, fix = null, key) => {
      if (key !== undefined && once.has(key)) return;
      if (key !== undefined) once.add(key);
      warnings.push({ code: 'SOURCE_UNSUPPORTED', message, fix, origin });
    },
  };
  return { warnings, errors, issues };
}

const NO_TITLE_MESSAGE =
  'The document has no paragraph in the Title (or Heading 1) style; a page needs one main heading.';
const EXTRA_SUBTITLE_MESSAGE = 'The document has more than one Subtitle; the Subtitle is the page description.';

interface Head {
  title: string;
  description: string | null;
  titlePart: Part | null;
}

/** The page title (the one Title, else the one Heading 1) and description (the Subtitle). */
function headOf(ctx: ReadContext, parts: Part[], fallbackTitle: string): Head {
  const titles = parts.filter((p) => p.kind === 'title' || (p.kind === 'heading' && p.level === 1));
  const subtitles = parts.filter((p) => p.kind === 'subtitle');
  if (titles.length === 0) {
    ctx.issues.error(originOf(ctx, 'body'), NO_TITLE_MESSAGE, 'Format the lesson title with the Title style.');
  }
  for (const extra of titles.slice(1)) {
    const message =
      `The document has ${titles.length} paragraphs in the Title or Heading 1 style; ` + 'a page needs exactly one.';
    ctx.issues.error(extra.at, message, 'Use Heading 2 for slides and Heading 3 inside them.');
  }
  for (const extra of subtitles.slice(1)) {
    ctx.issues.error(extra.at, EXTRA_SUBTITLE_MESSAGE, 'Keep one Subtitle.');
  }
  const [titlePart] = titles;
  const title =
    titlePart?.kind === 'title'
      ? titlePart.text
      : titlePart?.kind === 'heading'
        ? plainSegments(titlePart.segments)
        : fallbackTitle;
  const [subtitle] = subtitles;
  return { title, description: subtitle?.kind === 'subtitle' ? subtitle.text : null, titlePart: titlePart ?? null };
}

/** The front matter: the title (the page table's `title`, else the Title), the description, the page fields. */
function frontMatter(
  ctx: ReadContext,
  head: { title: string; description: string | null },
  authoringDefault: string | null,
  fields: PageField[],
): Chunk {
  const title = fields.find((f) => f.name === 'title')?.value;
  const lines = ['---', `title: ${JSON.stringify(typeof title === 'string' ? title : head.title)}`];
  if (head.description !== null) lines.push(`description: ${JSON.stringify(head.description)}`);
  lines.push(...fieldLines(fields.filter((f) => f.name !== 'title')));
  if (authoringDefault !== 'blocks-v3') lines.push('authoring: blocks-v3');
  lines.push('---');
  return { lines, at: originOf(ctx, 'document title') };
}

/** The chunks as Markdown, a blank line between chunks, with the line range of each. */
function written(chunks: Chunk[]): { markdown: string; ranges: DocumentOutput['ranges'] } {
  const lines: string[] = [];
  const ranges: DocumentOutput['ranges'] = [];
  for (const [i, chunk] of chunks.entries()) {
    if (chunk.lines.length === 0) continue;
    if (i > 0) lines.push('');
    ranges.push({ fromLine: lines.length + 1, toLine: lines.length + chunk.lines.length, origin: chunk.at });
    lines.push(...chunk.lines);
  }
  return { markdown: `${lines.join('\n')}\n`, ranges };
}
