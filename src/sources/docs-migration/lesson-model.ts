// A Markdown lesson (blocks-v3) → the Google Docs document an author would write by the block-table convention:
// Title (the `# …` heading) and Subtitle (front matter `description`), a Heading 2 per slide (every slide but the
// first on a new page; its `{#id}` is not written but recorded in `ids` and stamped as a named range after the
// upload, stamp.ts — authors never see IDs), paragraphs and lists as they are, and
// each `:::name word` block as a block table (lesson-blocks.ts) followed by an empty paragraph; a GFM table as a
// Docs table and a quote as indented paragraphs (lesson-tables.ts); the front matter fields without a place of their
// own in a `page` table at the end, and a `:::section-metadata` as a `section` table before its slide (lesson-page.ts).
// The `---` before a slide is not written: the reader puts it back before every Heading 2 but the first. What
// the convention cannot carry (a `---` without a slide after it, code blocks, `id` or `path` in front matter) is a
// problem: the lesson stays in Markdown. The page is parsed as the engine parses it (GFM tables, page.ts).
import { createHash } from 'node:crypto';

import type { Heading, List, Root, RootContent } from 'mdast';
import remarkFrontmatter from 'remark-frontmatter';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

import { linesWithMarks } from '../../content/access-marks.js';
import type { BlockOpener } from '../../content/block-opener.js';
import { blockMarkerOf } from '../../content/site-blocks.js';
import type { BlockPack } from '../../content/pack.js';
import { remarkTables } from '../../content/tables.js';
import { BULLETS, NUMBERS, type DocsDocument, type DocsElement, type DocsParagraph, documentOf, onNewPage, paragraph, styled, textRun } from './docs-json.js';
import { AFTER_BLOCK_SPACE } from './layout.js';
import { type BlockContext, blockTable } from './lesson-blocks.js';
import { type LessonImage, lineOf, runsOf } from './lesson-inline.js';
import { frontMatterOf, headingText, pageTable, sectionTable } from './lesson-page.js';
import { docsTable, quoteParagraphs } from './lesson-tables.js';
import type { WantedId } from './stamp.js';

export interface LessonDocument {
  document: DocsDocument;
  /** the images the document inserts, by inline object ID (URLs as the lesson writes them) */
  images: LessonImage[];
  /** what the document cannot carry, each with its line; empty: the lesson can move */
  problems: string[];
  /** the ID of every slide heading and answer, in document order (null: none; a slide then keeps Google's) */
  ids: WantedId[];
}

const SECTION_METADATA = 'section-metadata';
const parser = unified().use(remarkParse).use(remarkFrontmatter, ['yaml']).use(remarkTables).freeze();

/**
 * The Docs form of a lesson; `lang`: its language (row labels), `pack`: the site's blocks, `siteUrl`: the site's
 * address a root link (`/lessons/x`) is written under (null: such a link is a problem).
 */
export function lessonDocument(text: string, pack: BlockPack, lang: string, siteUrl: string | null = null): LessonDocument {
  const tree = parser.parse(text) as Root;
  const ctx: BlockContext = { text, lang, pack, problems: [], images: [], inlineObjects: {}, siteUrl, ids: [] };
  for (const line of linesWithMarks(tree, text)) {
    ctx.problems.push(`line ${line}: a closed block (\`{access=…}\`) cannot be written in Google Docs`);
  }
  const yaml = tree.children[0]?.type === 'yaml' ? tree.children[0].value : '';
  const front = frontMatterOf(yaml, ctx.problems);
  const content = bodyOf(ctx, tree.children, pack, front.description);
  if (!content.some((e) => 'paragraph' in e && e.paragraph.paragraphStyle.namedStyleType === 'TITLE')) {
    ctx.problems.push('line 1: the lesson has no `# title` heading (the document Title)');
  }
  const h1 = tree.children.find((n): n is Heading => n.type === 'heading' && n.depth === 1);
  const page = pageTable(front, h1 ? headingText(h1) : null, ctx.problems);
  const document = documentOf(front.title ?? 'lesson', page ? [...content, page] : content, ctx.inlineObjects);
  return { document, images: ctx.images, problems: ctx.problems, ids: ctx.ids };
}

/** The document body; blocks become tables. */
function bodyOf(ctx: BlockContext, nodes: RootContent[], pack: BlockPack, description: string | null): DocsElement[] {
  const out: DocsElement[] = [];
  let slides = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i] as RootContent;
    const opener = openerOf(ctx, node);
    if (opener?.name === SECTION_METADATA) {
      const end = nodes.findIndex((n, j) => j > i && isCloser(ctx, n));
      out.push(...sectionOf(ctx, nodes.slice(i + 1, end < 0 ? nodes.length : end), node, nodes[end + 1]));
      i = end < 0 ? nodes.length : end;
      continue;
    }
    if (opener) {
      const end = nodes.findIndex((n, j) => j > i && isCloser(ctx, n));
      if (end < 0) ctx.problems.push(`${lineOf(node)}: block ":::${opener.name}" is not closed`);
      out.push(...blockOf(ctx, pack, opener, nodes.slice(i + 1, end < 0 ? nodes.length : end), node));
      i = end < 0 ? nodes.length : end;
      continue;
    }
    const slide = node.type === 'heading' && node.depth === 2;
    if (slide) slides += 1;
    const elements = topLevel(ctx, node, nodes[i + 1], description);
    const afterSection = isCloser(ctx, nodes[i - 1]);
    out.push(...(slide && slides > 1 && !afterSection ? elements.map(newPageOf) : elements));
  }
  return out;
}

/**
 * A `:::section-metadata` block: an empty paragraph that starts a new page (layout only, the reader skips it), then
 * the section table, which must stand right before its slide's Heading 2.
 */
function sectionOf(ctx: BlockContext, owned: RootContent[], at: RootContent, next: RootContent | undefined): DocsElement[] {
  const lines = owned.flatMap((node) => {
    const { start, end } = node.position ?? {};
    return start?.offset === undefined || end?.offset === undefined ? [] : ctx.text.slice(start.offset, end.offset).split('\n');
  });
  if (next?.type !== 'heading' || next.depth !== 2) ctx.problems.push(`${lineOf(at)}: a :::section-metadata that is not right before a slide heading (a Heading 2)`);
  return [onNewPage(paragraph([])), sectionTable(lines, ctx.problems, lineOf(at))];
}

/** A slide after the first starts on a new page (layout only). */
const newPageOf = (element: DocsElement): DocsElement => ('paragraph' in element ? onNewPage(element) : element);

function openerOf(ctx: BlockContext, node: RootContent | undefined): BlockOpener | null {
  const marker = node === undefined ? null : blockMarkerOf(node, ctx.text);
  return marker?.kind === 'open' ? marker : null;
}

function isCloser(ctx: BlockContext, node: RootContent | undefined): boolean {
  return node !== undefined && blockMarkerOf(node, ctx.text)?.kind === 'close';
}

function blockOf(ctx: BlockContext, pack: BlockPack, opener: BlockOpener, owned: RootContent[], at: RootContent): DocsElement[] {
  const block = pack.blocks.get(opener.name);
  if (!block) {
    ctx.problems.push(`${lineOf(at)}: the site has no block "${opener.name}"`);
    return [];
  }
  const tableOf = blockTable(ctx, block, opener.word, owned, at);
  return tableOf ? [tableOf, styled(paragraph([]), { spaceBelow: AFTER_BLOCK_SPACE })] : [];
}

/** One node outside blocks. */
function topLevel(ctx: BlockContext, node: RootContent, next: RootContent | undefined, description: string | null): DocsElement[] {
  switch (node.type) {
    case 'yaml':
      return [];
    case 'heading':
      return headingOf(ctx, node, description);
    case 'thematicBreak':
      if (!startsSlide(ctx, next)) ctx.problems.push(`${lineOf(node)}: a \`---\` that does not start a slide (a Heading 2)`);
      return [];
    case 'blockquote':
      return quoteParagraphs(ctx, node, next);
    case 'table':
      return [docsTable(ctx, node)];
    case 'paragraph':
      return [paragraph(runsOf(ctx, node.children, true))];
    case 'list':
      return listOf(ctx, node, 0);
    default:
      ctx.problems.push(`${lineOf(node)}: a ${node.type} outside blocks cannot be written in Google Docs`);
      return [];
  }
}

/** Whether a node starts a slide: a Heading 2, or the `:::section-metadata` before one. */
function startsSlide(ctx: BlockContext, node: RootContent | undefined): boolean {
  return (node?.type === 'heading' && node.depth === 2) || openerOf(ctx, node)?.name === SECTION_METADATA;
}

function headingOf(ctx: BlockContext, node: Heading, description: string | null): DocsElement[] {
  if (node.depth === 2) return [slideHeading(ctx, node)];
  const runs = runsOf(ctx, node.children, true);
  if (node.depth !== 1) return [paragraph(runs, `HEADING_${node.depth}`)];
  const subtitle = description === null ? [] : [paragraph([textRun(description)], 'SUBTITLE')];
  return [paragraph(runs, 'TITLE'), ...subtitle];
}

const ID_SUFFIX = /[ \t]*\{#([A-Za-z][A-Za-z0-9_-]{0,63})\}[ \t]*$/;

/**
 * A slide heading without its `{#id}` (recorded in ctx.ids). Without one it gets a stand-in heading ID, which
 * Google replaces with its own on import.
 */
function slideHeading(ctx: BlockContext, node: Heading): DocsParagraph {
  const runs = runsOf(ctx, node.children, true);
  const last = runs[runs.length - 1];
  const match = last && 'textRun' in last ? ID_SUFFIX.exec(last.textRun.content) : null;
  ctx.ids.push({ kind: 'slide', id: match?.[1] ?? null });
  if (!match || !last || !('textRun' in last)) return styled(paragraph(runs, 'HEADING_2'), { headingId: headingIdOf(node) });
  const rest = last.textRun.content.slice(0, match.index);
  const text = rest === '' ? runs.slice(0, -1) : [...runs.slice(0, -1), { textRun: { ...last.textRun, content: rest } }];
  return paragraph(text, 'HEADING_2');
}

/**
 * The ID a slide heading without `{#id}` gets from Google Docs (`h.` and letters); Google gives its own on import,
 * this one stands in for it in the local check: the page anchors the heading with it (`h-…`).
 */
function headingIdOf(node: Heading): string {
  const where = `${node.position?.start.line ?? 0}:${headingText(node)}`;
  return `h.${createHash('sha256').update(where).digest('hex').slice(0, 12)}`;
}

function listOf(ctx: BlockContext, list: List, level: number): DocsElement[] {
  const listId = list.ordered ? NUMBERS : BULLETS;
  return list.children.flatMap((item) =>
    item.children.flatMap((child) => {
      if (child.type === 'paragraph') return [paragraph(runsOf(ctx, child.children, true), 'NORMAL_TEXT', { listId, nestingLevel: level })];
      if (child.type === 'list') return listOf(ctx, child, level + 1);
      ctx.problems.push(`${lineOf(child)}: a ${child.type} inside a list item cannot be written in Google Docs`);
      return [];
    }),
  );
}
