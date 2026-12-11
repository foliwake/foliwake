// The value cell of one block-table row → the Markdown of that field, by the field's type in the site's block
// definition (ReadPageRequest.blocks). A cell is a list of paragraphs (some bulleted, some one image); each
// type reads them its own way and reports what it cannot use at the row. Pure.
import type { Origin } from 'foliwake/plugin-api';

import { codeOf, imageMarkdown, plainOf, renderInline, takeId, takeMark } from './inline.js';
import { endOf, isBlankText, isEmpty, readSegments } from './doc-model.js';
import type { ReadContext, Segment } from './doc-model.js';
import { optionIds } from './ids.js';
import type { IdField } from './ids.js';

export type FieldDefinition = {
  name: string;
  type: string;
  level: number | null;
  format: string | null;
  itemQuote: string | null;
} & IdField;

/** `level`: the bullet nesting, null when not bulleted; `end`: the paragraph's end index (its invisible ID). */
export interface CellParagraph {
  segments: Segment[];
  level: number | null;
  end?: number | null;
}

const NESTED_TABLE_MESSAGE = 'A block table cell may contain only text, lists and images (no nested tables).';

/** The paragraphs of a cell (empty ones dropped); a nested table is an error. */
export function cellParagraphs(ctx: ReadContext, cell: any, at: Origin): CellParagraph[] {
  const out: CellParagraph[] = [];
  for (const element of Array.isArray(cell?.content) ? cell.content : []) {
    if (!element?.paragraph) {
      ctx.issues.error(at, NESTED_TABLE_MESSAGE, 'Move the nested content out of the table.');
      continue;
    }
    const { segments } = readSegments(ctx, element.paragraph, at);
    if (isEmpty(segments)) continue;
    const bullet = element.paragraph.bullet;
    const level = bullet ? (Number.isInteger(bullet.nestingLevel) ? bullet.nestingLevel : 0) : null;
    out.push({ segments, level, end: endOf(element) });
  }
  return out;
}

/**
 * The Markdown chunks (each a list of lines, written with a blank line between them) of one field.
 * `word`: the block's variant or argument (an answer's ID may depend on it).
 */
export function fieldMarkdown(
  ctx: ReadContext,
  field: FieldDefinition,
  paragraphs: CellParagraph[],
  at: Origin,
  word = '',
): string[][] {
  switch (field.type) {
    case 'heading':
      return headingField(ctx, field, paragraphs, at);
    case 'text':
      return paragraphs.map((p) => lines(ctx, textOf(ctx, field, p.segments, at)));
    case 'quote':
      return [quoteLines(paragraphs.map((p) => inline(ctx, p.segments, at)))];
    case 'list':
      return [paragraphs.map((p) => `- ${oneLine(itemOf(ctx, field, p.segments, at))}`)];
    case 'choices':
      return [choicesLines(ctx, field, paragraphs, at, word)];
    case 'image':
      return imageField(ctx, paragraphs, at);
    default:
      ctx.issues.error(
        at,
        `The field type "${field.type}" is not supported in Google Docs.`,
        'Write this block in Markdown.',
      );
      return [];
  }
}

/**
 * Inline Markdown of a field's paragraph, written as body text is: an inserted picture inside the text is
 * `![alt](media)`, so a small picture (a plant label) can stand in a caption, a list item or an answer.
 */
function inline(ctx: ReadContext, segments: Segment[], at: Origin): string {
  const { text, problems } = renderInline(segments);
  for (const problem of problems) {
    ctx.issues.error(at, problem.message, problem.fix);
  }
  return text;
}

/**
 * One paragraph of a text field. A paragraph that is only one picture would read as an image field's picture,
 * not as this field's text (the engine tells them apart by that shape), so it is an error here.
 */
function textOf(ctx: ReadContext, field: FieldDefinition, segments: Segment[], at: Origin): string {
  if (field.format === 'code') return codeOf(codeSegments(ctx, segments, at));
  if (isLoneImage(segments)) {
    const fix = 'Write text next to the picture, or put the picture in an image field.';
    ctx.issues.error(at, 'A paragraph of a text field is only a picture.', fix);
  }
  return inline(ctx, segments, at);
}

/** One item of a list field. */
function itemOf(ctx: ReadContext, field: FieldDefinition, segments: Segment[], at: Origin): string {
  return field.format === 'code' ? codeOf(codeSegments(ctx, segments, at)) : inline(ctx, segments, at);
}

/**
 * The segments of a `format: code` field: one code span holds text only, so a picture there is an error (it
 * would otherwise be dropped without a word).
 */
function codeSegments(ctx: ReadContext, segments: Segment[], at: Origin): Segment[] {
  if (hasImage(segments)) {
    const fix = 'Remove the picture from this field.';
    ctx.issues.error(at, 'A picture stands in a code field; code holds text only.', fix);
  }
  return segments;
}

const hasImage = (segments: Segment[]): boolean => segments.some((s) => s.kind === 'image');

/** Whether segments are one picture and no visible text (isBlankText: the engine's rule). */
const isLoneImage = (segments: Segment[]): boolean => {
  const pictures = segments.filter((s) => s.kind === 'image').length;
  return pictures === 1 && segments.every((s) => s.kind === 'image' || isBlankText(s));
};

const lines = (_ctx: ReadContext, text: string): string[] => text.split('\n');

/** A hard break inside a list item or quote line is written as a space. */
const oneLine = (text: string): string => text.replace(/\\\n/g, ' ').replace(/\n/g, ' ');

function quoteLines(paragraphs: string[]): string[] {
  return paragraphs.flatMap((text, i) => [...(i > 0 ? ['>'] : []), ...text.split('\n').map((l) => `> ${l}`)]);
}

function headingField(ctx: ReadContext, field: FieldDefinition, paragraphs: CellParagraph[], at: Origin): string[][] {
  if (paragraphs.length > 1) {
    ctx.issues.error(at, 'A heading field holds one paragraph.', 'Join the text into one paragraph.');
  }
  const [first] = paragraphs;
  if (!first) return [];
  // A block's heading is its title (a slide outline, a question's prompt): pictures stay out of it.
  if (hasImage(first.segments)) {
    ctx.issues.error(at, 'A picture stands in a heading field.', 'Move the picture to a text or image field.');
  }
  const { text, problems } = renderInline(first.segments, { heading: true });
  for (const problem of problems) {
    ctx.issues.error(at, problem.message, problem.fix);
  }
  return [[`${'#'.repeat(field.level ?? 2)} ${text}`]];
}

/**
 * Answers: each top-level paragraph (bulleted or not) is an answer that starts with `[x]` or `[ ]` and may end
 * with `{#id}`; a nested bullet under it is its explanation (`itemQuote`). IDs: ids.ts.
 */
function choicesLines(
  ctx: ReadContext,
  field: FieldDefinition,
  paragraphs: CellParagraph[],
  at: Origin,
  word: string,
): string[] {
  const items: Array<{ answer: ReturnType<typeof answerOf>; whys: string[] }> = [];
  for (const paragraph of paragraphs) {
    if (paragraph.level !== null && paragraph.level > 0) {
      const lines = whyLines(ctx, field, paragraph, items.length, at);
      items[items.length - 1]?.whys.push(...lines);
      continue;
    }
    items.push({ answer: answerOf(ctx, paragraph, items.length + 1, at), whys: [] });
  }
  const answers = items.map(({ answer }) => ({ visible: answer.id, end: answer.end, text: answer.plain }));
  const ids = optionIds(ctx, field, word, answers, at);
  return items.flatMap(({ answer, whys }, i) => {
    const id = ids[i] ?? null;
    return [`- [${answer.correct ? 'x' : ' '}] ${answer.text}${id === null ? '' : ` {#${id}}`}`, ...whys];
  });
}

function answerOf(ctx: ReadContext, paragraph: CellParagraph, n: number, at: Origin) {
  const marked = takeMark(paragraph.segments);
  if (marked.correct === null) {
    const message = `Answer ${n} does not start with [x] (correct) or [ ] (not correct).`;
    ctx.issues.error(at, message, 'Type [x] or [ ] before the answer text.');
  }
  const { id, segments: rest, loose } = takeId(marked.segments);
  if (loose) {
    const message = `The ID at the end of answer ${n} is not a usable {#id}.`;
    ctx.issues.error(at, message, 'Write it as plain text, like {#a1} or {#left}.');
  }
  const text = oneLine(inline(ctx, rest, at));
  return { correct: marked.correct === true, text, plain: plainOf(rest), id, end: paragraph.end ?? null };
}

const MISPLACED_WHY_MESSAGE = 'An indented list item stands where no answer explanation is allowed.';
const MISPLACED_WHY_FIX = 'Remove the indentation, or put the explanation under an answer.';

function whyLines(
  ctx: ReadContext,
  field: FieldDefinition,
  paragraph: CellParagraph,
  answers: number,
  at: Origin,
): string[] {
  if (field.itemQuote === null || answers === 0) {
    ctx.issues.error(at, MISPLACED_WHY_MESSAGE, MISPLACED_WHY_FIX);
    return [];
  }
  return [`  > ${oneLine(inline(ctx, paragraph.segments, at))}`];
}

const IMAGE_FIELD_MESSAGE =
  'An image field holds images, each in its own paragraph, optionally followed by one caption paragraph.';
const IMAGE_FIELD_FIX = 'Put each image on its own line; write its caption in the line below it.';

/** Images: each paragraph that is one image; the text paragraph right after an image is its caption. */
function imageField(ctx: ReadContext, paragraphs: CellParagraph[], at: Origin): string[][] {
  const images: Array<{ alt: string; name: string; caption: string | null }> = [];
  for (const { segments } of paragraphs) {
    const pictures = segments.filter((s) => s.kind === 'image');
    const text = plainOf(segments);
    const last = images[images.length - 1];
    if (pictures.length === 1 && text === '') {
      const [picture] = pictures;
      if (picture?.kind === 'image') images.push({ alt: picture.alt, name: picture.name, caption: null });
    } else if (pictures.length === 0 && last && last.caption === null) last.caption = text;
    else ctx.issues.error(at, IMAGE_FIELD_MESSAGE, IMAGE_FIELD_FIX);
  }
  return images.map((image) => [imageMarkdown(image.alt, image.name, image.caption)]);
}
