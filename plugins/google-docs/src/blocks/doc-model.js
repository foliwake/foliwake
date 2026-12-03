// A Google Docs tab (Docs API v1 JSON) read into a small document model: title, subtitle, headings, paragraphs,
// list items, horizontal lines and tables, each paragraph as styled text segments and images. The model keeps
// where each part is (an element origin) and knows nothing of Markdown: markdown.js writes it, block-table.js
// reads the tables. Bold and italic come from the run, else the paragraph's named style (text-marks.js).
// Pure: no I/O. Author content that would be lost is an error; layout that carries no text is a warning, as in
// convert.js.
import { inlineImage } from '../convert.js';
import { inheritedMarks, rawMarks, resolveMarks } from '../text-marks.js';
import { isTemporaryAccessUrl } from '../urls.js';

/**
 * @typedef {import('foliwake/plugin-api').Origin} Origin
 * @typedef {{ kind: 'text', text: string, bold: boolean, italic: boolean, link: string | null, code: boolean }} TextSegment
 * @typedef {{ kind: 'image', objectId: string, alt: string, name: string }} ImageSegment
 * @typedef {TextSegment | ImageSegment} Segment
 *
 * @typedef {{ kind: 'title' | 'subtitle', text: string, at: Origin }
 *   | { kind: 'heading', level: number, segments: Segment[], end: number | null, at: Origin }
 *   | { kind: 'paragraph', segments: Segment[], at: Origin }
 *   | { kind: 'quote', segments: Segment[], at: Origin }
 *   | { kind: 'item', level: number, ordered: boolean, listId: string, segments: Segment[], at: Origin }
 *   | { kind: 'hr', at: Origin }
 *   | { kind: 'table', table: any, index: number, at: Origin }} Part
 *
 * @typedef {object} Issues  What the reading found (convert.js Issue).
 * @property {(at: Origin, message: string, fix?: string | null) => void} error
 * @property {(at: Origin, message: string, fix?: string | null, once?: string) => void} warn
 *
 * @typedef {object} ReadContext
 * @property {string} documentId
 * @property {string | null} tabId
 * @property {any} tab
 * @property {ReadonlyMap<string, { name: string }>} images  inline object ID → media name
 * @property {Issues} issues
 * @property {Map<string, Origin>} imageOrigins  inline object ID → where the document shows it first (filled here)
 * @property {readonly string[]} [siteHosts]  the site's own hosts: a link to one of them is kept as a root path
 * @property {import('./named-ids.js').NamedIds} [named]  the tab's invisible IDs (named ranges); absent: none
 * @property {ReadonlySet<string>} [typedIds]  every `{#id}` typed at the end of a heading of the tab (a slug takes none)
 * @property {import('./ids.js').IdSlot[]} [slots]  every slide heading and answer, with where its ID came from (filled)
 */

const HEADINGS = /** @type {Record<string, number>} */ ({ HEADING_1: 1, HEADING_2: 2, HEADING_3: 3, HEADING_4: 4, HEADING_5: 5, HEADING_6: 6 });
const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:']);
/** A normal paragraph indented at least this far from the margin (points) is a quote (Format → Increase indent). */
export const QUOTE_INDENT = 18;
/** Fonts read as code: a monospace run is inline code (`sign:2.1`, the lines of a drawing). */
const MONOSPACE = /^(courier new|courier|roboto mono|source code pro|consolas|inconsolata|ubuntu mono|ibm plex mono|jetbrains mono|fira code|fira mono|space mono|pt mono|cousine|noto sans mono|menlo|monaco)$/i;
const CHIPS = /** @type {Record<string, string>} */ ({
  person: 'person chip',
  richLink: 'smart chip (rich link)',
  dateElement: 'date chip',
  dropdown: 'dropdown chip',
  equation: 'equation',
  footnoteReference: 'footnote',
});

/**
 * The origin of a part of the tab.
 * @param {ReadContext} ctx @param {string} element @param {string | null} [field]
 * @returns {Origin}
 */
export const originOf = (ctx, element, field = null) => ({ kind: 'element', document: ctx.documentId, tab: ctx.tabId, element, field });

/**
 * The parts of the tab body, in document order.
 * @param {ReadContext} ctx
 * @returns {Part[]}
 */
export function readBody(ctx) {
  const content = Array.isArray(ctx.tab?.body?.content) ? ctx.tab.body.content : [];
  /** @type {Part[]} */
  const parts = [];
  for (const [i, element] of content.entries()) {
    const at = (/** @type {string} */ kind) => originOf(ctx, `body.content[${i}] ${kind}${Number.isInteger(element?.startIndex) ? ` (index ${element.startIndex})` : ''}`);
    const part = readElement(ctx, element, i, at);
    if (part) parts.push(part);
  }
  warnDropped(ctx);
  return parts;
}

/**
 * One structural element as a part, or null (a section break, a dropped table of contents, an empty paragraph).
 * @param {ReadContext} ctx @param {any} element @param {number} index @param {(kind: string) => Origin} at
 * @returns {Part | null}
 */
function readElement(ctx, element, index, at) {
  if (element?.sectionBreak) return null;
  if (element?.table) return { kind: 'table', table: element.table, index, at: at('table') };
  if (element?.tableOfContents) {
    ctx.issues.warn(at('table of contents'), 'The table of contents is generated by Google Docs and is not carried over.', null, 'toc');
    return null;
  }
  if (!element?.paragraph) {
    ctx.issues.error(at('element'), 'This document element is not supported.', 'Remove it or replace it with text.');
    return null;
  }
  return readParagraphPart(ctx, element.paragraph, at, endOf(element));
}

/** The end index of a structural element (null when the document gives none). @param {any} element */
export const endOf = (element) => (Number.isInteger(element?.endIndex) ? element.endIndex : null);

/**
 * @param {ReadContext} ctx @param {any} paragraph @param {(kind: string) => Origin} at @param {number | null} end
 * @returns {Part | null}
 */
function readParagraphPart(ctx, paragraph, at, end) {
  if (Array.isArray(paragraph.positionedObjectIds) && paragraph.positionedObjectIds.length > 0) {
    ctx.issues.error(at('paragraph'), 'This paragraph has a floating (positioned) image or drawing, which cannot be published.', 'Set the image to "In line with text", or remove it.');
  }
  const style = paragraph.paragraphStyle?.namedStyleType;
  if (style === 'TITLE' || style === 'SUBTITLE') {
    const kind = style === 'TITLE' ? 'title' : 'subtitle';
    const text = plainText(paragraph);
    return text === '' ? null : { kind, text, at: at(kind) };
  }
  const level = typeof style === 'string' ? HEADINGS[style] : undefined;
  const where = at(level !== undefined ? `heading ${level}` : paragraph.bullet ? 'list item' : 'paragraph');
  const { segments, hr } = readSegments(ctx, paragraph, where);
  if (hr && isEmpty(segments)) return { kind: 'hr', at: where };
  if (isEmpty(segments)) return null;
  if (level !== undefined) return { kind: 'heading', level, segments, end, at: where };
  if (paragraph.bullet) return listItem(ctx, paragraph, segments, where);
  if (indentOf(paragraph) >= QUOTE_INDENT) return { kind: 'quote', segments, at: at('quote') };
  return { kind: 'paragraph', segments, at: where };
}

/** The paragraph's indent from the start margin, in points (other units: 0). @param {any} paragraph */
function indentOf(paragraph) {
  const indent = paragraph.paragraphStyle?.indentStart;
  return indent?.unit === 'PT' && typeof indent.magnitude === 'number' ? indent.magnitude : 0;
}

/**
 * @param {ReadContext} ctx @param {any} paragraph @param {Segment[]} segments @param {Origin} at
 * @returns {Part}
 */
function listItem(ctx, paragraph, segments, at) {
  const listId = typeof paragraph.bullet.listId === 'string' ? paragraph.bullet.listId : '';
  const level = Number.isInteger(paragraph.bullet.nestingLevel) ? paragraph.bullet.nestingLevel : 0;
  const glyph = ctx.tab?.lists?.[listId]?.listProperties?.nestingLevels?.[level]?.glyphType;
  const ordered = typeof glyph === 'string' && glyph !== 'NONE' && glyph !== 'GLYPH_TYPE_UNSPECIFIED';
  return { kind: 'item', level, ordered, listId, segments, at };
}

/**
 * Whether a segment is text with nothing visible: whitespace by `String.prototype.trim`, which counts a no-break
 * space as whitespace. The engine reads block paragraphs by the same rule (site-blocks.ts classify), so a
 * paragraph the converter calls a lone picture is the one the engine binds to an image field.
 * @param {Segment} segment
 */
export const isBlankText = (segment) => segment.kind === 'text' && segment.text.trim() === '';

/** Whether segments hold no text and no image. @param {Segment[]} segments */
export const isEmpty = (segments) => segments.every(isBlankText);

/** The plain text of a paragraph (no styles, no images), whitespace collapsed. @param {any} paragraph */
export function plainText(paragraph) {
  const elements = Array.isArray(paragraph?.elements) ? paragraph.elements : [];
  const text = elements.map((/** @type {any} */ e) => (typeof e?.textRun?.content === 'string' ? e.textRun.content : '')).join('');
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The styled text and images of one paragraph; problems reported at `at`.
 * @param {ReadContext} ctx @param {any} paragraph @param {Origin} at
 * @returns {{ segments: Segment[], hr: boolean }}
 */
export function readSegments(ctx, paragraph, at) {
  /** @type {Segment[]} */
  const segments = [];
  let hr = false;
  /** @type {Array<{ segment: TextSegment, raw: import('../text-marks.js').RawMarks }>} */
  const runs = [];
  const elements = Array.isArray(paragraph?.elements) ? paragraph.elements : [];
  for (const [i, pe] of elements.entries()) {
    if (pe?.textRun) {
      const text = textOf(ctx, pe.textRun, i === elements.length - 1, at);
      if (text === '') continue;
      const segment = { kind: /** @type {const} */ ('text'), text, ...styleOf(ctx, pe.textRun.textStyle ?? {}, at) };
      segments.push(segment);
      runs.push({ segment, raw: rawMarks(pe.textRun.textStyle, text) });
    } else if (pe?.inlineObjectElement) {
      const image = imageOf(ctx, pe.inlineObjectElement.inlineObjectId, at);
      if (image) segments.push(image);
    } else if (pe?.horizontalRule) hr = true;
    else if (pe?.pageBreak || pe?.columnBreak) ctx.issues.warn(at, 'Page and column breaks are layout only; they are not carried over.', null, 'break');
    else if (pe?.autoText) ctx.issues.warn(at, 'Automatic text (such as page numbers) is not carried over.', null, 'autotext');
    else unsupported(ctx, pe, at);
  }
  withMarks(runs, inheritedMarks(ctx.tab, paragraph));
  return { segments, hr };
}

/**
 * Bold and italic of the runs resolved against the paragraph's named style (text-marks.js).
 * @param {Array<{ segment: TextSegment, raw: import('../text-marks.js').RawMarks }>} runs
 * @param {import('../text-marks.js').Marks} inherited
 */
function withMarks(runs, inherited) {
  const marks = resolveMarks(runs.map((r) => r.raw), inherited);
  runs.forEach((run, i) => Object.assign(run.segment, marks[i]));
}

/** @param {ReadContext} ctx @param {any} textRun @param {boolean} last @param {Origin} at */
function textOf(ctx, textRun, last, at) {
  let content = typeof textRun.content === 'string' ? textRun.content : '';
  if (last && content.endsWith('\n')) content = content.slice(0, -1);
  content = content.replace(/\n/g, '\u000b');
  if (!/[]/.test(content)) return content;
  ctx.issues.error(at, 'This paragraph contains a private-use character (U+E000 or U+E001) that cannot be published.', 'Delete the invisible character from the paragraph.');
  return '';
}

/**
 * @param {ReadContext} ctx @param {any} style @param {Origin} at
 * @returns {Omit<TextSegment, 'kind' | 'text'>}
 */
function styleOf(ctx, style, at) {
  if (style.strikethrough) ctx.issues.warn(at, 'Strikethrough formatting is not carried over; the text is published without it.', null, 'strike');
  const font = style.weightedFontFamily?.fontFamily;
  const code = typeof font === 'string' && MONOSPACE.test(font.trim());
  return { bold: style.bold === true, italic: style.italic === true, link: linkOf(ctx, style.link, at), code };
}

/** @param {ReadContext} ctx @param {any} link @param {Origin} at @returns {string | null} */
function linkOf(ctx, link, at) {
  if (!link || typeof link !== 'object') return null;
  if (typeof link.url !== 'string' || link.url === '') {
    ctx.issues.warn(at, 'Links to headings, bookmarks or tabs are not supported; their text is published without the link.', 'Link to a page URL instead.', 'internal-link');
    return null;
  }
  let parsed = null;
  try {
    parsed = new URL(link.url);
  } catch {
    parsed = null;
  }
  if (parsed && isSiteUrl(ctx, parsed)) return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  if (parsed && SAFE_SCHEMES.has(parsed.protocol) && !isTemporaryAccessUrl(link.url)) return link.url;
  ctx.issues.warn(at, 'A link uses an unsupported scheme or a temporary Google access URL; its text is published without the link.', 'Use http, https, mailto or tel links to permanent addresses.');
  return null;
}

/** Whether a link goes to the site itself (one of its hosts, http or https): then it is kept as a root path. */
function isSiteUrl(/** @type {ReadContext} */ ctx, /** @type {URL} */ url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return (ctx.siteHosts ?? []).includes(url.hostname.toLowerCase());
}

/** @param {ReadContext} ctx @param {unknown} objectId @param {Origin} at @returns {ImageSegment | null} */
function imageOf(ctx, objectId, at) {
  const found = typeof objectId === 'string' ? inlineImage(ctx.tab, objectId) : { ok: /** @type {const} */ (false), why: 'an inline object without an ID' };
  if (!found.ok) {
    ctx.issues.error(at, `This paragraph contains ${found.why}, which cannot be published.`, 'Replace it with an inserted image (Insert → Image), or remove it.');
    return null;
  }
  const resolved = ctx.images.get(/** @type {string} */ (objectId));
  if (!resolved) {
    ctx.issues.error(at, 'An image of this paragraph was not acquired.', 'Sync again.');
    return null;
  }
  const id = /** @type {string} */ (objectId);
  if (!ctx.imageOrigins.has(id)) ctx.imageOrigins.set(id, at);
  return { kind: 'image', objectId: id, alt: found.alt, name: resolved.name };
}

/** @param {ReadContext} ctx @param {any} pe @param {Origin} at */
function unsupported(ctx, pe, at) {
  const key = Object.keys(pe ?? {}).find((k) => !['startIndex', 'endIndex'].includes(k)) ?? 'unknown';
  const what = CHIPS[key] ?? `"${key}" element`;
  const fix = key === 'footnoteReference' ? 'Move the footnote text into the paragraph.' : 'Replace it with plain text or a normal link.';
  ctx.issues.error(at, `This paragraph contains a ${what}, which is not supported.`, fix);
}

/** Headers and footers are not part of a page. @param {ReadContext} ctx */
function warnDropped(ctx) {
  for (const kind of ['headers', 'footers']) {
    const map = ctx.tab?.[kind];
    if (map && typeof map === 'object' && Object.keys(map).length > 0) ctx.issues.warn(originOf(ctx, kind), `Page ${kind} are not part of the published page.`, null, kind);
  }
}
