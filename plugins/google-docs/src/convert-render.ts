// The Markdown of a paragraph's inline segments: author text escaped, style runs merged into emphasis, links
// grouped, code spans, and the check that the emphasis can be written in Markdown at all. Pure: no I/O.
import { accessMarkProblems } from './access-mark.js';
import { hardBreaks, spaceAround, trimmedLines } from './blanks.js';
import type { RenderProblem, RenderSegment } from './convert-types.js';

const ESCAPE = /[!-/:-@[-`{-~]/g; // every ASCII punctuation character

// Emphasis delimiters are written as <mark><run>, where <mark> is OPEN_MARK or CLOSE_MARK (private-use
// characters that never occur in escaped text; text runs are cleaned of them). See checkDelimiters.
const OPEN_MARK = '';
const CLOSE_MARK = '';
const MARKS = /[]/g;
const stripMarks = (text: string): string => text.replace(MARKS, '');
const isSpace = (c: string | undefined): boolean => c === undefined || /\s/u.test(c);
const isPunct = (c: string | undefined): boolean => c !== undefined && /[\p{P}\p{S}]/u.test(c);
const PUNCTUATION_EDGE: RenderProblem = {
  message:
    'Bold or italic formatting starts or ends at punctuation directly next to a letter or digit ' +
    '(for example a bold "!" right after "Hello"). Markdown cannot express this; ' +
    'it would be published as literal * characters.',
  fix:
    'Remove the bold/italic from the punctuation mark, ' + 'or apply it to the whole word including the punctuation.',
};
const TOUCHING_STYLES: RenderProblem = {
  message:
    'Two different bold/italic styles meet without a space between them ' +
    '(for example "Hel" in bold followed by "lo" in italic). Markdown cannot express this boundary; ' +
    'it would be published as literal * characters.',
  fix: 'Use one style for the whole word, or put a space between the differently formatted parts.',
};

type TextRun = Array<{ text: string; bold: boolean; italic: boolean; code?: boolean }>;

/** Backslash-escapes every ASCII punctuation character (CommonMark §2.4). */
export function escapeText(text: string): string {
  return text.replace(ESCAPE, (c: string) => `\\${c}`);
}

/** A link destination inside `<…>`: characters that would end or break it are percent-encoded. */
function linkDestination(url: string): string {
  return url.replace(/[<>\\\u0000-\u001f\u007f]/g, (c: string) => encodeURIComponent(c));
}

/** The segments with neighbouring text runs of the same marks, link and code merged (text runs copied). */
function mergedSegments(segments: RenderSegment[]): RenderSegment[] {
  const merged: RenderSegment[] = [];
  for (const segment of segments) {
    const previous = merged[merged.length - 1];
    if (
      segment.kind === 'text' &&
      previous?.kind === 'text' &&
      previous.bold === segment.bold &&
      previous.italic === segment.italic &&
      previous.link === segment.link &&
      (previous.code ?? false) === (segment.code ?? false)
    ) {
      previous.text += segment.text;
    } else merged.push(segment.kind === 'text' ? { ...segment } : segment);
  }
  return merged;
}

/**
 * Markdown of a paragraph's segments: merged style runs, links grouped,
 * whitespace kept outside emphasis markers, soft breaks as hard breaks (or
 * spaces in headings).
 */
export function renderSegments(
  segments: RenderSegment[],
  heading: boolean,
): { text: string; problems: RenderProblem[] } {
  const problems: RenderProblem[] = accessMarkProblems(segments);
  const merged = mergedSegments(segments);
  let out = '';
  for (let i = 0; i < merged.length;) {
    const segment = merged[i] as RenderSegment;
    if (segment.kind === 'text' && segment.link !== null) {
      const url = segment.link;
      const run = [];
      while (i < merged.length) {
        const s = merged[i] as RenderSegment;
        if (s.kind !== 'text' || s.link !== url) break;
        run.push(s);
        i += 1;
      }
      const inner = styledRun(run);
      const [lead, core, tail] = spaceAround(inner);
      out += core === '' ? inner : `${lead}[${core}](<${linkDestination(url)}>)${tail}`;
      continue;
    }
    if (segment.kind === 'image') {
      out += segment.markdown;
      i += 1;
      continue;
    }
    const run = [];
    for (let s = merged[i]; s?.kind === 'text' && s.link === null; s = merged[++i]) {
      run.push(s);
    }
    out += styledRun(run);
  }
  out = heading ? out.replace(/\u000b/g, ' ') : hardBreaks(out);
  // No leading indentation (it could start a code block) and no trailing spaces (they could make a hard break).
  out = trimmedLines(out).replace(/^(?:\\\n)+|(?:\\\n)+$/g, '');
  problems.push(...checkDelimiters(out));
  return { text: stripMarks(out), problems };
}

/**
 * The emphasis problems of the final (still marked) Markdown. It applies CommonMark's delimiter-run rules
 * (spec 0.31, "Emphasis and strong emphasis"): an opener must be left-flanking, a closer right-flanking,
 * and two delimiter runs must never touch (they would fuse into one run with a different meaning). Every
 * literal "*" in text is escaped, so the marked runs are the only delimiters. A violation means the
 * formatting cannot be written in Markdown: it is reported, never published as literal markers.
 */
function checkDelimiters(text: string): RenderProblem[] {
  const found: RenderProblem[] = [];
  const add = (p: RenderProblem) => {
    if (!found.includes(p)) found.push(p);
  };
  for (let i = 0; i < text.length; i += 1) {
    const mark = text[i];
    if (mark !== OPEN_MARK && mark !== CLOSE_MARK) continue;
    let end = i + 1;
    while (text[end] === '*') {
      end += 1;
    }
    const before = text[i - 1];
    const after = text[end];
    // A neighbouring delimiter run: the runs would fuse.
    if (before === '*' || after === OPEN_MARK || after === CLOSE_MARK) {
      add(TOUCHING_STYLES);
      continue;
    }
    const p = before === '\n' ? undefined : before;
    const q = after === '\n' ? undefined : after;
    const left = !isSpace(q) && (!isPunct(q) || isSpace(p) || isPunct(p));
    const right = !isSpace(p) && (!isPunct(p) || isSpace(q) || isPunct(q));
    if (mark === OPEN_MARK ? !left : !right) add(PUNCTUATION_EDGE);
  }
  return found;
}

/**
 * Text segments in a row (the same link or none): each stretch of the same bold/italic is one emphasis, code
 * spans inside it included (`**Метка `sign:1.26`**`, not `**Метка** **`sign:1.26`**`,
 * which reads differently).
 */
function styledRun(run: TextRun): string {
  let out = '';
  for (let i = 0; i < run.length;) {
    const first = run[i] as TextRun[number];
    let raw = '';
    for (let s = run[i]; s && s.bold === first.bold && s.italic === first.italic; s = run[++i]) {
      raw += piece(s.text, s.code ?? false);
    }
    const [lead, core, tail] = spaceAround(raw);
    out += core === '' ? raw : `${lead}${emphasized(core, first.bold, first.italic)}${tail}`;
  }
  return out;
}

/** One piece of a run: escaped text, or a code span with the whitespace around it kept outside. */
function piece(text: string, code: boolean): string {
  const [lead, core, tail] = spaceAround(text);
  return code && core !== '' ? `${lead}${inlineCode(core)}${tail}` : escapeText(text);
}

function emphasized(markdown: string, bold: boolean, italic: boolean): string {
  if (!bold && !italic) return markdown;
  const marker = bold && italic ? '***' : bold ? '**' : '*';
  return `${OPEN_MARK}${marker}${markdown}${CLOSE_MARK}${marker}`;
}

/**
 * A CommonMark code span of `text`: a backtick fence longer than any run inside, padded with a space when the
 * text starts or ends with a backtick. Soft breaks become spaces (a code span is one line).
 */
export function inlineCode(text: string): string {
  const flat = text.replace(/[\n\u000b]/g, ' ');
  const longest = Math.max(0, ...[...flat.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  const pad = flat.startsWith('`') || flat.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${flat}${pad}${fence}`;
}
