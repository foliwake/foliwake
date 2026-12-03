// The value cell of one block-table row → the Markdown of that field, by the field's type in the site's block
// definition (ReadPageRequest.blocks). A cell is a list of paragraphs (some bulleted, some one image); each
// type reads them its own way and reports what it cannot use at the row. Pure.
import { codeOf, imageMarkdown, plainOf, renderInline, takeId, takeMark } from './inline.js';
import { endOf, isBlankText, isEmpty, readSegments } from './doc-model.js';
import { optionIds } from './ids.js';

/**
 * @typedef {import('foliwake/plugin-api').Origin} Origin
 * @typedef {import('./doc-model.js').Segment} Segment
 * @typedef {import('./doc-model.js').ReadContext} ReadContext
 * @typedef {{ name: string, type: string, level: number | null, format: string | null, itemQuote: string | null }
 *   & import('./ids.js').IdField} FieldDefinition
 * @typedef {{ segments: Segment[], level: number | null, end?: number | null }} CellParagraph
 *   `level`: the bullet nesting, null when not bulleted; `end`: the paragraph's end index (its invisible ID)
 */

/**
 * The paragraphs of a cell (empty ones dropped); a nested table is an error.
 * @param {ReadContext} ctx @param {any} cell @param {Origin} at
 * @returns {CellParagraph[]}
 */
export function cellParagraphs(ctx, cell, at) {
  /** @type {CellParagraph[]} */
  const out = [];
  for (const element of Array.isArray(cell?.content) ? cell.content : []) {
    if (!element?.paragraph) {
      ctx.issues.error(at, 'A block table cell may contain only text, lists and images (no nested tables).', 'Move the nested content out of the table.');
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
 * @param {ReadContext} ctx @param {FieldDefinition} field @param {CellParagraph[]} paragraphs @param {Origin} at
 * @param {string} [word]  the block's variant or argument (an answer's ID may depend on it)
 * @returns {string[][]}
 */
export function fieldMarkdown(ctx, field, paragraphs, at, word = '') {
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
      ctx.issues.error(at, `The field type "${field.type}" is not supported in Google Docs.`, 'Write this block in Markdown.');
      return [];
  }
}

/**
 * Inline Markdown of a field's paragraph, written as body text is: an inserted picture inside the text is
 * `![alt](media)`, so a small picture (a plant label) can stand in a caption, a list item or an answer.
 * @param {ReadContext} ctx @param {Segment[]} segments @param {Origin} at
 */
function inline(ctx, segments, at) {
  const { text, problems } = renderInline(segments);
  for (const problem of problems) ctx.issues.error(at, problem.message, problem.fix);
  return text;
}

/**
 * One paragraph of a text field. A paragraph that is only one picture would read as an image field's picture,
 * not as this field's text (the engine tells them apart by that shape), so it is an error here.
 * @param {ReadContext} ctx @param {FieldDefinition} field @param {Segment[]} segments @param {Origin} at
 */
function textOf(ctx, field, segments, at) {
  if (field.format === 'code') return codeOf(codeSegments(ctx, segments, at));
  if (isLoneImage(segments)) {
    const fix = 'Write text next to the picture, or put the picture in an image field.';
    ctx.issues.error(at, 'A paragraph of a text field is only a picture.', fix);
  }
  return inline(ctx, segments, at);
}

/**
 * One item of a list field.
 * @param {ReadContext} ctx @param {FieldDefinition} field @param {Segment[]} segments @param {Origin} at
 */
function itemOf(ctx, field, segments, at) {
  return field.format === 'code' ? codeOf(codeSegments(ctx, segments, at)) : inline(ctx, segments, at);
}

/**
 * The segments of a `format: code` field: one code span holds text only, so a picture there is an error (it
 * would otherwise be dropped without a word).
 * @param {ReadContext} ctx @param {Segment[]} segments @param {Origin} at
 */
function codeSegments(ctx, segments, at) {
  if (hasImage(segments)) {
    const fix = 'Remove the picture from this field.';
    ctx.issues.error(at, 'A picture stands in a code field; code holds text only.', fix);
  }
  return segments;
}

/** @param {Segment[]} segments */
const hasImage = (segments) => segments.some((s) => s.kind === 'image');

/**
 * Whether segments are one picture and no visible text (isBlankText: the engine's rule).
 * @param {Segment[]} segments
 */
const isLoneImage = (segments) => {
  const pictures = segments.filter((s) => s.kind === 'image').length;
  return pictures === 1 && segments.every((s) => s.kind === 'image' || isBlankText(s));
};

/** @param {ReadContext} _ctx @param {string} text */
const lines = (_ctx, text) => text.split('\n');

/** A hard break inside a list item or quote line is written as a space. @param {string} text */
const oneLine = (text) => text.replace(/\\\n/g, ' ').replace(/\n/g, ' ');

/** @param {string[]} paragraphs */
function quoteLines(paragraphs) {
  return paragraphs.flatMap((text, i) => [...(i > 0 ? ['>'] : []), ...text.split('\n').map((l) => `> ${l}`)]);
}

/**
 * @param {ReadContext} ctx @param {FieldDefinition} field @param {CellParagraph[]} paragraphs @param {Origin} at
 * @returns {string[][]}
 */
function headingField(ctx, field, paragraphs, at) {
  if (paragraphs.length > 1) ctx.issues.error(at, 'A heading field holds one paragraph.', 'Join the text into one paragraph.');
  const [first] = paragraphs;
  if (!first) return [];
  // A block's heading is its title (a slide outline, a question's prompt): pictures stay out of it.
  if (hasImage(first.segments)) {
    ctx.issues.error(at, 'A picture stands in a heading field.', 'Move the picture to a text or image field.');
  }
  const { text, problems } = renderInline(first.segments, { heading: true });
  for (const problem of problems) ctx.issues.error(at, problem.message, problem.fix);
  return [[`${'#'.repeat(field.level ?? 2)} ${text}`]];
}

/**
 * Answers: each top-level paragraph (bulleted or not) is an answer that starts with `[x]` or `[ ]` and may end
 * with `{#id}`; a nested bullet under it is its explanation (`itemQuote`). IDs: ids.js.
 * @param {ReadContext} ctx @param {FieldDefinition} field @param {CellParagraph[]} paragraphs @param {Origin} at
 * @param {string} word
 */
function choicesLines(ctx, field, paragraphs, at, word) {
  /** @type {Array<{ answer: ReturnType<typeof answerOf>, whys: string[] }>} */
  const items = [];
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

/** @param {ReadContext} ctx @param {CellParagraph} paragraph @param {number} n @param {Origin} at */
function answerOf(ctx, paragraph, n, at) {
  const marked = takeMark(paragraph.segments);
  if (marked.correct === null) {
    ctx.issues.error(at, `Answer ${n} does not start with [x] (correct) or [ ] (not correct).`, 'Type [x] or [ ] before the answer text.');
  }
  const { id, segments: rest, loose } = takeId(marked.segments);
  if (loose) ctx.issues.error(at, `The ID at the end of answer ${n} is not a usable {#id}.`, 'Write it as plain text, like {#a1} or {#left}.');
  const text = oneLine(inline(ctx, rest, at));
  return { correct: marked.correct === true, text, plain: plainOf(rest), id, end: paragraph.end ?? null };
}

/**
 * @param {ReadContext} ctx @param {FieldDefinition} field @param {CellParagraph} paragraph @param {number} answers
 * @param {Origin} at
 */
function whyLines(ctx, field, paragraph, answers, at) {
  if (field.itemQuote === null || answers === 0) {
    ctx.issues.error(at, 'An indented list item stands where no answer explanation is allowed.', 'Remove the indentation, or put the explanation under an answer.');
    return [];
  }
  return [`  > ${oneLine(inline(ctx, paragraph.segments, at))}`];
}

/**
 * Images: each paragraph that is one image; the text paragraph right after an image is its caption.
 * @param {ReadContext} ctx @param {CellParagraph[]} paragraphs @param {Origin} at
 * @returns {string[][]}
 */
function imageField(ctx, paragraphs, at) {
  /** @type {Array<{ alt: string, name: string, caption: string | null }>} */
  const images = [];
  for (const { segments } of paragraphs) {
    const pictures = segments.filter((s) => s.kind === 'image');
    const text = plainOf(segments);
    const last = images[images.length - 1];
    if (pictures.length === 1 && text === '') {
      const [picture] = pictures;
      if (picture?.kind === 'image') images.push({ alt: picture.alt, name: picture.name, caption: null });
    } else if (pictures.length === 0 && last && last.caption === null) last.caption = text;
    else ctx.issues.error(at, 'An image field holds images, each in its own paragraph, optionally followed by one caption paragraph.', 'Put each image on its own line; write its caption in the line below it.');
  }
  return images.map((image) => [imageMarkdown(image.alt, image.name, image.caption)]);
}
