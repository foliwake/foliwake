// The inline content of one paragraph of a tab (convert.ts): text runs with their marks and safe links,
// inline images, horizontal rules, and a warning or an error for everything else a paragraph can hold.
import type { Origin } from 'foliwake/plugin-api';

import { escapeText, renderSegments } from './convert-render.js';
import type { RenderSegment, TextSegment } from './convert-types.js';
import { issue, warnOnce, type Writer } from './convert-writer.js';
import { inlineImage } from './inline-objects.js';
import { inheritedMarks, rawMarks, resolveMarks, type RawMarks } from './text-marks.js';
import { isTemporaryAccessUrl } from './urls.js';

const SOFT_BREAK = '\u000b';
const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:']);

/** What the elements Google calls by these keys are, in messages. */
export const CHIPS: Record<string, string> = {
  person: 'person chip',
  richLink: 'smart chip (rich link)',
  dateElement: 'date chip',
  dropdown: 'dropdown chip',
  equation: 'equation',
  footnoteReference: 'footnote',
};

const PRIVATE_USE_MESSAGE =
  'This paragraph contains a private-use character (U+E000 or U+E001) that cannot be published.';
const TEMPORARY_LINK_MESSAGE =
  'A link points to a temporary Google access URL (for example an image download link); ' +
  'its text is published without the link.';
const INTERNAL_LINK_MESSAGE =
  'Links to headings, bookmarks or tabs are not supported; their text is published without the link.';

/** A paragraph's Markdown, whether it is only a horizontal rule, and whether it has no text. */
export interface InlineResult {
  text: string;
  hr: boolean;
  empty: boolean;
}

interface State {
  segments: RenderSegment[];
  runs: Array<{ segment: { bold: boolean; italic: boolean }; raw: RawMarks }>;
  hr: boolean;
}

/** The inline content of one paragraph, rendered; its problems are recorded at `at`. */
export function inline(w: Writer, paragraph: any, at: Origin, mode: { heading: boolean }): InlineResult {
  const state: State = { segments: [], runs: [], hr: false };
  const elements = Array.isArray(paragraph.elements) ? paragraph.elements : [];
  for (const [i, pe] of elements.entries()) {
    const last = i === elements.length - 1;
    if (pe?.textRun) textRun(w, state, pe, last, at);
    else if (pe?.inlineObjectElement) inlineObject(w, state, pe, at);
    else if (pe?.horizontalRule) {
      state.hr = true;
    } else if (pe?.pageBreak || pe?.columnBreak) {
      warnOnce(w, 'break', at, 'Page and column breaks are layout only; they are not carried over.');
    } else if (pe?.autoText) {
      warnOnce(w, 'autotext', at, 'Automatic text (such as page numbers) is not carried over.');
    } else unsupportedElement(w, pe, at);
  }
  const marks = resolveMarks(
    state.runs.map((r) => r.raw),
    inheritedMarks(w.tab, paragraph),
  );
  state.runs.forEach((run, i) => Object.assign(run.segment, marks[i]));
  const rendered = renderSegments(state.segments, mode.heading);
  for (const problem of rendered.problems) {
    issue(w.errors, 'SOURCE_UNSUPPORTED', at, problem.message, problem.fix);
  }
  const text = rendered.text;
  const empty = text.replace(/\\\n/g, '').trim() === '';
  if (state.hr && !empty) {
    warnOnce(w, 'hr-text', at, 'A horizontal line inside a paragraph with text is not carried over.');
  }
  return { text, hr: state.hr && empty, empty };
}

/** A text run: its text (soft breaks kept), its link and its own mark fields. */
function textRun(w: Writer, state: State, pe: any, last: boolean, at: Origin): void {
  let content = typeof pe.textRun.content === 'string' ? pe.textRun.content : '';
  if (last && content.endsWith('\n')) content = content.slice(0, -1);
  content = content.replace(/\n/g, SOFT_BREAK);
  if (content === '') return;
  if (/[]/.test(content)) {
    issue(
      w.errors,
      'SOURCE_UNSUPPORTED',
      at,
      PRIVATE_USE_MESSAGE,
      'Delete the invisible character from the paragraph.',
    );
    return;
  }
  const style = pe.textRun.textStyle ?? {};
  if (style.strikethrough) {
    warnOnce(w, 'strike', at, 'Strikethrough formatting is not carried over; the text is published without it.');
  }
  const link = linkOf(w, style.link, at);
  const segment: TextSegment = { kind: 'text', text: content, bold: false, italic: false, link };
  state.segments.push(segment);
  state.runs.push({ segment, raw: rawMarks(style, content) });
}

/** An inline object: an acquired image, or an error. */
function inlineObject(w: Writer, state: State, pe: any, at: Origin): void {
  const id = pe.inlineObjectElement.inlineObjectId;
  const image =
    typeof id === 'string' ? inlineImage(w.tab, id) : { ok: false as const, why: 'an inline object without an ID' };
  if (!image.ok) {
    const message = `This paragraph contains ${image.why}, which cannot be published.`;
    issue(
      w.errors,
      'SOURCE_UNSUPPORTED',
      at,
      message,
      'Replace it with an inserted image (Insert → Image), or remove it.',
    );
    return;
  }
  const resolved = w.images.get(id);
  if (!resolved) {
    issue(w.errors, 'SOURCE_INVALID_OUTPUT', at, 'An image of this paragraph was not acquired.', 'Sync again.');
    return;
  }
  if (!w.imageOrigins.has(id)) w.imageOrigins.set(id, at);
  state.segments.push({ kind: 'image', markdown: `![${escapeText(image.alt)}](${resolved.name})` });
}

/** The error for a paragraph element this converter does not support (a chip, an equation, a footnote …). */
function unsupportedElement(w: Writer, pe: any, at: Origin): void {
  const key = Object.keys(pe ?? {}).find((k) => !['startIndex', 'endIndex'].includes(k)) ?? 'unknown';
  const what = CHIPS[key] ?? `"${key}" element`;
  const fix =
    key === 'footnoteReference'
      ? 'Move the footnote text into the paragraph.'
      : 'Replace it with plain text or a normal link.';
  issue(w.errors, 'SOURCE_UNSUPPORTED', at, `This paragraph contains a ${what}, which is not supported.`, fix);
}

/** The safe link of a text run, or null (with a warning when the run has a link that is not published). */
function linkOf(w: Writer, link: any, at: Origin): string | null {
  if (!link || typeof link !== 'object') return null;
  if (typeof link.url === 'string' && link.url !== '') {
    let parsed;
    try {
      parsed = new URL(link.url);
    } catch {
      parsed = null;
    }
    if (parsed && SAFE_SCHEMES.has(parsed.protocol) && isTemporaryAccessUrl(link.url)) {
      const fix = 'Link to a page or a permanent address instead.';
      issue(w.warnings, 'SOURCE_UNSUPPORTED', at, TEMPORARY_LINK_MESSAGE, fix);
      return null;
    }
    if (parsed && SAFE_SCHEMES.has(parsed.protocol)) return link.url;
    const message = 'A link uses an unsupported scheme; its text is published without the link.';
    issue(w.warnings, 'SOURCE_UNSUPPORTED', at, message, 'Use http, https, mailto or tel links.');
    return null;
  }
  warnOnce(w, 'internal-link', at, INTERNAL_LINK_MESSAGE, 'Link to a page URL instead.');
  return null;
}
