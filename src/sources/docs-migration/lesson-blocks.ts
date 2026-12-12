// One `:::name word` block of a Markdown lesson as a Google Docs block form (layout.ts), a three-column table:
//   - one merged row, the caption `<block label> (<word>)` (form-table.js reads it);
//   - per field the block uses, one merged row: the field's label (in the lesson's language) on its own line, then
//     the value; a block's first heading field (a question's prompt) is its heading line alone, without a label.
//     Every later heading field is labelled: the reader gives an unlabelled heading line to the first heading field
//     after those already given (form-table.js nextHeading), so `dsl` alt alone would become button, a question's
//     option-drawings alone its scheme;
//   - an answers field: its label row, then one row per answer, `text | ☑ or ☐`; an answer's explanation is the
//     next paragraph of its text cell. The answer's `{#id}` is not written: it is recorded (ctx.ids) and stamped on
//     the answer's text as a named range (stamp.ts).
// The block's content is bound to its fields the way blocks-v3 reads it: in definition order, each field taking
// the following nodes of its kind (pack.ts tokenClassOf). Content no field takes is a problem.
import type { List, ListItem, Paragraph, RootContent } from 'mdast';

import { type BlockPack, type PackBlock, type PackField, type TokenClass, tokenClassOf } from '../../content/pack.js';
import { BULLETS, type DocsCell, type DocsParagraph, type DocsRun, type DocsTable, type DocsTextRun, NUMBERS } from './docs-json.js';
import { cell, mergedRow, paragraph, styled, table, textRun } from './docs-json.js';
import { CAPTION_RULE, CAPTION_SPACE, CAPTION_STYLE, FORM_COLUMNS, FORM_HEADING, LABEL_SPACE, LABEL_STYLE } from './layout.js';
import { formCellStyle, padForm } from './layout.js';
import { type InlineContext, lineOf, runsOf } from './lesson-inline.js';
import type { WantedId } from './stamp.js';

export interface BlockContext extends InlineContext {
  /** the lesson's source text (markers and task marks are read from it) */
  text: string;
  /** the language of the lesson: labels are written in it (else English, else the field name) */
  lang: string;
  /** the site's blocks (a caption names a block by a label only when no other block has it) */
  pack: BlockPack;
  /** the IDs of the slide headings and answers written so far, in document order (stamped after the upload) */
  ids: WantedId[];
}

const TASK = /^\[[ xX]\] /;
const MARK = /^\[([ xX])\] /;
const ID_SUFFIX = /[ \t]*\{#([A-Za-z][A-Za-z0-9_-]{0,63})\}[ \t]*$/;
const COLUMNS = FORM_COLUMNS.length;

/** The block form of one block, or null (its problems reported). */
export function blockTable(ctx: BlockContext, block: PackBlock, word: string, owned: RootContent[], at: RootContent): DocsTable | null {
  const bound = bindFields(ctx, block, owned);
  if (bound === null) return null;
  const rows = [...bound].flatMap(([field, nodes]) => fieldRows(ctx, block, field, nodes));
  if (rows.length === 0) ctx.problems.push(`${lineOf(at)}: block "${block.name}" has no content`);
  return table(padForm([captionRow(ctx, block, word), ...rows]), FORM_COLUMNS);
}

/** A row of one cell across the form. */
const formRow = (content: DocsParagraph[]): DocsCell[] => mergedRow(content, COLUMNS, formCellStyle(true), formCellStyle(false));

/** The caption: the block's name, then `(word)`, small and grey, a thin rule under it. */
function captionRow(ctx: BlockContext, block: PackBlock, word: string): DocsCell[] {
  const caption = word === '' ? captionName(ctx, block) : `${captionName(ctx, block)} (${word})`;
  const line = paragraph([textRun(caption, CAPTION_STYLE)]);
  return formRow([styled(line, { borderBottom: CAPTION_RULE, spaceBelow: CAPTION_SPACE })]);
}

/** The block's label in the lesson's language when it names only this block, else the block's name. */
function captionName(ctx: BlockContext, block: PackBlock): string {
  const label = block.labels[ctx.lang] ?? block.labels.en;
  if (label === undefined) return block.name;
  const wanted = label.trim().toLowerCase();
  const names = (b: PackBlock) => [b.name, ...Object.values(b.labels)].map((n) => n.trim().toLowerCase());
  const others = [...ctx.pack.blocks.values()].filter((b) => b !== block && names(b).includes(wanted));
  return others.length === 0 ? label : block.name;
}

/** The rows of one field: a heading line; or the label, then the value; or the label, then a row per answer. */
function fieldRows(ctx: BlockContext, block: PackBlock, field: PackField, nodes: RootContent[]): DocsCell[][] {
  const label = styled(paragraph([textRun(labelOf(ctx, block, field), LABEL_STYLE)]), { spaceBelow: LABEL_SPACE });
  const bareHeading = field.type === 'heading' && isFirstHeading(block, field);
  if (bareHeading) return [formRow(cellOf(ctx, field, nodes).map(asHeading))];
  if (field.type !== 'choices') return [formRow([label, ...cellOf(ctx, field, nodes)])];
  const answers = nodes.flatMap((node) => (node.type === 'list' ? node.children.map((item) => answerRow(ctx, item)) : []));
  return [formRow([label]), ...answers];
}

/** Whether the field is the block's first heading field: the only one an unlabelled heading line is read as. */
const isFirstHeading = (block: PackBlock, field: PackField): boolean =>
  block.fields.find((f) => f.type === 'heading') === field;

/** A paragraph as the form's heading line. */
const asHeading = (p: DocsParagraph): DocsParagraph => ({ paragraph: { ...p.paragraph, paragraphStyle: { namedStyleType: FORM_HEADING } } });

/** One answer: its text (and explanation), its mark ☑ / ☐; its ID is recorded, not written. */
function answerRow(ctx: BlockContext, item: ListItem): DocsCell[] {
  const [first, ...rest] = item.children;
  const runs = first?.type === 'paragraph' ? runsOf(ctx, first.children, false) : [];
  const { mark, id, text } = splitAnswer(runs);
  if (mark === null) ctx.problems.push(`${lineOf(item)}: an answer does not start with [x] or [ ]`);
  const whys = rest.flatMap((child) => listItemRest(ctx, child)).map((why) => paragraph(why));
  ctx.ids.push({ kind: 'opt', id });
  return [cell([paragraph(text), ...whys], formCellStyle(true)), cell([paragraph([textRun(mark ? '☑' : '☐')])], formCellStyle(false))];
}

/** An answer's runs without its leading `[x] ` / `[ ] ` and trailing `{#id}`. */
function splitAnswer(runs: DocsRun[]): { mark: boolean | null; id: string | null; text: DocsRun[] } {
  const text = [...runs];
  const head = text[0];
  const markMatch = head && 'textRun' in head ? MARK.exec(head.textRun.content) : null;
  if (head && 'textRun' in head && markMatch) text[0] = withContent(head, head.textRun.content.slice(markMatch[0].length));
  const tail = text[text.length - 1];
  const idMatch = tail && 'textRun' in tail ? ID_SUFFIX.exec(tail.textRun.content) : null;
  if (tail && 'textRun' in tail && idMatch) text[text.length - 1] = withContent(tail, tail.textRun.content.slice(0, idMatch.index));
  const mark = markMatch ? markMatch[1] !== ' ' : null;
  return { mark, id: idMatch?.[1] ?? null, text: text.filter((r) => !('textRun' in r) || r.textRun.content !== '') };
}

const withContent = (run: DocsTextRun, content: string): DocsTextRun => ({ textRun: { ...run.textRun, content } });

/** The field's label in the lesson's language, else in English, else its name. */
function labelOf(ctx: BlockContext, block: PackBlock, field: PackField): string {
  const labels = block.authoring.fields[field.name]?.label ?? {};
  return labels[ctx.lang] ?? labels.en ?? field.name;
}

/** The token class of a node of block content, as site-blocks.ts classifies it (null: no field reads it). */
function classOf(ctx: BlockContext, node: RootContent): TokenClass | null {
  if (node.type === 'heading') return node.depth >= 2 && node.depth <= 4 ? (`h${node.depth}` as TokenClass) : null;
  if (node.type === 'blockquote') return 'quote';
  if (node.type === 'paragraph') {
    const parts = node.children.filter((c) => !(c.type === 'text' && c.value.trim() === ''));
    return parts.length === 1 && parts[0]?.type === 'image' ? 'image' : 'paragraph';
  }
  if (node.type === 'list' && !node.ordered) return node.children.every((item) => isTask(ctx, item)) ? 'tasks' : 'bullets';
  return null;
}

function isTask(ctx: BlockContext, item: ListItem): boolean {
  const first = item.children[0];
  const start = first?.position?.start.offset;
  return first?.type === 'paragraph' && start !== undefined && TASK.test(ctx.text.slice(start, start + 4));
}

/** Field → the nodes it takes, in definition order; null when some content fits no field. */
function bindFields(ctx: BlockContext, block: PackBlock, owned: RootContent[]): Map<PackField, RootContent[]> | null {
  const bound = new Map<PackField, RootContent[]>();
  let next = 0;
  for (const field of block.fields) {
    const taken: RootContent[] = [];
    while (next < owned.length && (field.max === null || taken.length < field.max)) {
      const node = owned[next] as RootContent;
      if (classOf(ctx, node) !== tokenClassOf(field)) break;
      taken.push(node);
      next += 1;
    }
    if (taken.length > 0) bound.set(field, taken);
  }
  const rest = owned[next];
  if (rest === undefined) return bound;
  ctx.problems.push(`${lineOf(rest)}: this content of block "${block.name}" fits none of its fields in order`);
  return null;
}

/** The value cell of a field: its nodes as Docs paragraphs. */
function cellOf(ctx: BlockContext, field: PackField, nodes: RootContent[]): DocsParagraph[] {
  return nodes.flatMap((node) => {
    if (node.type === 'heading' || node.type === 'paragraph') return imageOrText(ctx, node.children as Paragraph['children'], field);
    if (node.type === 'blockquote') return node.children.flatMap((child) => (child.type === 'paragraph' ? [paragraph(runsOf(ctx, child.children, false))] : []));
    if (node.type === 'list') return listParagraphs(ctx, node);
    return [];
  });
}

/** A paragraph; an image with a title is the image, then its caption as the next paragraph. */
function imageOrText(ctx: BlockContext, children: Paragraph['children'], field: PackField): DocsParagraph[] {
  const image = field.type === 'image' ? children.find((c) => c.type === 'image') : undefined;
  const runs: DocsRun[] = runsOf(ctx, children, false);
  if (!image || image.type !== 'image' || !image.title) return [paragraph(runs)];
  return [paragraph(runs), paragraph([textRun(image.title)])];
}

/** What follows an item's first paragraph: an explanation (a quote), as the runs of its paragraphs; else a problem. */
function listItemRest(ctx: BlockContext, child: ListItem['children'][number]): DocsRun[][] {
  if (child.type === 'blockquote') {
    const whys = child.children.filter((c): c is Paragraph => c.type === 'paragraph');
    return whys.map((why) => runsOf(ctx, why.children, false));
  }
  ctx.problems.push(`${lineOf(child)}: a ${child.type} inside a list item of a block cannot be written in Google Docs`);
  return [];
}

/** List items as bullets; an answer's explanation (a quote inside the item) as a nested bullet. */
function listParagraphs(ctx: BlockContext, list: List): DocsParagraph[] {
  const listId = list.ordered ? NUMBERS : BULLETS;
  return list.children.flatMap((item) =>
    item.children.flatMap((child) => {
      if (child.type === 'paragraph') return [paragraph(runsOf(ctx, child.children, false), 'NORMAL_TEXT', { listId, nestingLevel: 0 })];
      return listItemRest(ctx, child).map((runs) => paragraph(runs, 'NORMAL_TEXT', { listId, nestingLevel: 1 }));
    }),
  );
}
