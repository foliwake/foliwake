// The styled text and images of one Google Docs paragraph as model segments (doc-model.ts): text runs with
// bold, italic (from the run, else the paragraph's named style: text-marks.ts), safe links and monospace code,
// and inline images. Content that would be lost is an error, layout without text a warning. Pure: no I/O.
import type { Origin } from 'foliwake/plugin-api';

import { inlineImage } from '../convert.js';
import { inheritedMarks, rawMarks, resolveMarks } from '../text-marks.js';
import type { Marks, RawMarks } from '../text-marks.js';
import { isTemporaryAccessUrl } from '../urls.js';
import type { ImageSegment, ReadContext, Segment, TextSegment } from './doc-model.js';

const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:']);
/** Fonts read as code: a monospace run is inline code (`sign:2.1`, the lines of a drawing). */
const MONOSPACE = new RegExp(
  '^(courier new|courier|roboto mono|source code pro|consolas|inconsolata|ubuntu mono|ibm plex mono|' +
    'jetbrains mono|fira code|fira mono|space mono|pt mono|cousine|noto sans mono|menlo|monaco)$',
  'i',
);
const CHIPS: Record<string, string> = {
  person: 'person chip',
  richLink: 'smart chip (rich link)',
  dateElement: 'date chip',
  dropdown: 'dropdown chip',
  equation: 'equation',
  footnoteReference: 'footnote',
};

interface Run {
  segment: TextSegment;
  raw: RawMarks;
}

/** The styled text and images of one paragraph; problems reported at `at`. */
export function readSegments(ctx: ReadContext, paragraph: any, at: Origin): { segments: Segment[]; hr: boolean } {
  const segments: Segment[] = [];
  let hr = false;
  const runs: Run[] = [];
  const elements = Array.isArray(paragraph?.elements) ? paragraph.elements : [];
  for (const [i, pe] of elements.entries()) {
    if (pe?.textRun) {
      const text = textOf(ctx, pe.textRun, i === elements.length - 1, at);
      if (text === '') continue;
      const segment = { kind: 'text' as const, text, ...styleOf(ctx, pe.textRun.textStyle ?? {}, at) };
      segments.push(segment);
      runs.push({ segment, raw: rawMarks(pe.textRun.textStyle, text) });
    } else if (pe?.inlineObjectElement) {
      const image = imageOf(ctx, pe.inlineObjectElement.inlineObjectId, at);
      if (image) segments.push(image);
    } else if (pe?.horizontalRule) hr = true;
    else if (pe?.pageBreak || pe?.columnBreak) {
      ctx.issues.warn(at, 'Page and column breaks are layout only; they are not carried over.', null, 'break');
    } else if (pe?.autoText) {
      ctx.issues.warn(at, 'Automatic text (such as page numbers) is not carried over.', null, 'autotext');
    } else unsupported(ctx, pe, at);
  }
  withMarks(runs, inheritedMarks(ctx.tab, paragraph));
  return { segments, hr };
}

/** Bold and italic of the runs resolved against the paragraph's named style (text-marks.ts). */
function withMarks(runs: Run[], inherited: Marks): void {
  const marks = resolveMarks(
    runs.map((r) => r.raw),
    inherited,
  );
  runs.forEach((run, i) => Object.assign(run.segment, marks[i]));
}

const PRIVATE_USE_MESSAGE =
  'This paragraph contains a private-use character (U+E000 or U+E001) that cannot be published.';

function textOf(ctx: ReadContext, textRun: any, last: boolean, at: Origin): string {
  let content = typeof textRun.content === 'string' ? textRun.content : '';
  if (last && content.endsWith('\n')) content = content.slice(0, -1);
  content = content.replace(/\n/g, '\u000b');
  if (!/[]/.test(content)) return content;
  ctx.issues.error(at, PRIVATE_USE_MESSAGE, 'Delete the invisible character from the paragraph.');
  return '';
}

function styleOf(ctx: ReadContext, style: any, at: Origin): Omit<TextSegment, 'kind' | 'text'> {
  if (style.strikethrough) {
    const message = 'Strikethrough formatting is not carried over; the text is published without it.';
    ctx.issues.warn(at, message, null, 'strike');
  }
  const font = style.weightedFontFamily?.fontFamily;
  const code = typeof font === 'string' && MONOSPACE.test(font.trim());
  return { bold: style.bold === true, italic: style.italic === true, link: linkOf(ctx, style.link, at), code };
}

const INTERNAL_LINK_MESSAGE =
  'Links to headings, bookmarks or tabs are not supported; their text is published without the link.';
const UNSAFE_LINK_MESSAGE =
  'A link uses an unsupported scheme or a temporary Google access URL; its text is published without the link.';

function linkOf(ctx: ReadContext, link: any, at: Origin): string | null {
  if (!link || typeof link !== 'object') return null;
  if (typeof link.url !== 'string' || link.url === '') {
    ctx.issues.warn(at, INTERNAL_LINK_MESSAGE, 'Link to a page URL instead.', 'internal-link');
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
  ctx.issues.warn(at, UNSAFE_LINK_MESSAGE, 'Use http, https, mailto or tel links to permanent addresses.');
  return null;
}

/** Whether a link goes to the site itself (one of its hosts, http or https): then it is kept as a root path. */
function isSiteUrl(ctx: ReadContext, url: URL): boolean {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return (ctx.siteHosts ?? []).includes(url.hostname.toLowerCase());
}

function imageOf(ctx: ReadContext, objectId: unknown, at: Origin): ImageSegment | null {
  const found =
    typeof objectId === 'string'
      ? inlineImage(ctx.tab, objectId)
      : { ok: false as const, why: 'an inline object without an ID' };
  if (!found.ok) {
    const fix = 'Replace it with an inserted image (Insert → Image), or remove it.';
    ctx.issues.error(at, `This paragraph contains ${found.why}, which cannot be published.`, fix);
    return null;
  }
  const resolved = ctx.images.get(objectId as string);
  if (!resolved) {
    ctx.issues.error(at, 'An image of this paragraph was not acquired.', 'Sync again.');
    return null;
  }
  const id = objectId as string;
  if (!ctx.imageOrigins.has(id)) ctx.imageOrigins.set(id, at);
  return { kind: 'image', objectId: id, alt: found.alt, name: resolved.name };
}

function unsupported(ctx: ReadContext, pe: any, at: Origin): void {
  const key = Object.keys(pe ?? {}).find((k) => !['startIndex', 'endIndex'].includes(k)) ?? 'unknown';
  const what = CHIPS[key] ?? `"${key}" element`;
  const fix =
    key === 'footnoteReference'
      ? 'Move the footnote text into the paragraph.'
      : 'Replace it with plain text or a normal link.';
  ctx.issues.error(at, `This paragraph contains a ${what}, which is not supported.`, fix);
}
