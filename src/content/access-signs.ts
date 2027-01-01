// Where the source of a page has a mark of a closed block, on a site with `readers`: on the line that opens a block, or
// anywhere else. The source is read as its author reads it (source-fold.ts), so what only looks like a mark is one.
//
// A page shows a mark as text in four places only: inline code, a code fence whose closing line is there, behind a
// backslash (`\{access=…}`), and the front matter, which has checks of its own.
import type { Code, Nodes, Root } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import { markerTextOf, withoutPrefixes } from './block-opener.js';
import { type FoldedSource, foldSource } from './source-fold.js';

/** A part of a text, by its offsets. */
export interface Span {
  start: number;
  end: number;
}

export interface AccessSign {
  /** The line from its `:::` on, or the mark itself where it stands elsewhere. */
  text: string;
  position: SourcePosition;
  /** Whether its line begins with `:::`. */
  onOpener: boolean;
  /** Whether it stands in code that does not show it as text: an indented one, or a fence that is not closed. */
  inOpenCode: boolean;
}

interface SignedSource {
  tree: Root;
  text: string;
  right: string;
  /** Places that are refused already, each with an error of its own. */
  told: readonly Span[];
}

const LINE_BREAK = /\r\n|\n|\r/g;
const FENCE = /^(`{3,}|~{3,})[ \t]*$/;
const FENCE_OPENER = /^ {0,3}(`{3,}|~{3,})[^`]*$/;
/** How far from its brace the right of a misspelled mark is looked for. */
const NEAR = 80;

interface Patterns {
  /** On an opening line: any brace, `access=`, `access:` and the right alone. */
  onOpener: RegExp;
  /** Anywhere: `{access`, a brace with the right near it, and `access=` or `access:` with the right. */
  anywhere: RegExp;
}

function patternsOf(right: string): Patterns {
  const name = `${right.replace(/[.-]/g, '\\$&')}(?![\\w-])`;
  const anywhere = [
    '\\{(?:\\s*!)?\\s*access(?![\\w-])',
    `\\{(?!\\s*#)[^{}\\n]{0,${NEAR}}?(?<![\\w-])${name}`,
    `(?<![\\w-])access\\s*[=:](?:\\s*!)?[\\s"'“”‘’]*${name}`,
  ];
  return {
    onOpener: new RegExp(`\\{|\\baccess\\s*[=:]|(?<![\\w-])${name}`),
    anywhere: new RegExp(anywhere.join('|'), 'g'),
  };
}

/** Whether a word of an opening line is a mark, or a part of one. */
export const isRightWord = (word: string, right: string): boolean =>
  patternsOf(right).onOpener.test(foldSource(word).text);

/** Whether the closing line of a fence is there, and no line in it that looks like the beginning of another one. */
function isClosedFence({ value }: Code, source: string): boolean {
  const lines = source.split(LINE_BREAK);
  const fence = FENCE.exec(withoutPrefixes(lines.at(-1) ?? ''))?.[1];
  const opening = /^(`{3,}|~{3,})/.exec(source)?.[1];
  if (lines.length < 2 || fence === undefined || opening === undefined) return false;
  if (fence[0] !== opening[0] || fence.length < opening.length) return false;
  const content = value === '' ? [] : value.split(LINE_BREAK);
  // Without a closing line the last line is a part of the content, however much it looks like one.
  if (content.length > 0 && lines.length !== content.length + 2) return false;
  return !content.some((line) => {
    const inner = FENCE_OPENER.exec(line)?.[1];
    return inner !== undefined && inner[0] === opening[0] && inner.length >= opening.length;
  });
}

interface CodeOfPage {
  /** Code that shows a mark as text. */
  shown: Span[];
  /** The same without inline code: a line that begins with `:::` is never a part of one. */
  blocks: Span[];
  /** All other code. */
  open: Span[];
}

/** A ```component fence is no code: the page shows what it describes. */
const isComponent = ({ lang }: Code): boolean => lang?.toLowerCase() === 'component';

function codeOf({ tree, text, told }: SignedSource): CodeOfPage {
  const inline: Span[] = [];
  const blocks: Span[] = [...told];
  const fences: Span[] = [];
  const open: Span[] = [];
  visitParents(tree, (node: Nodes) => {
    const [start, end] = [node.position?.start.offset, node.position?.end.offset];
    if (start === undefined || end === undefined) return;
    if (node.type === 'inlineCode') inline.push({ start, end });
    else if (node.type === 'yaml') blocks.push({ start, end });
    else if (node.type === 'code' && !isComponent(node)) {
      const source = text.slice(start, end);
      // What stands behind the opening fence, on its line, is not shown.
      if (isClosedFence(node, source)) fences.push({ start: start + source.search(/[\r\n]/), end });
      else open.push({ start, end });
    }
  });
  const isFenceOpen = open.some(({ start }) => /^(?:```|~~~)/.test(text.slice(start, start + 3)));
  // With one fence that is not closed nobody can say which lines the others were meant to hold.
  (isFenceOpen ? open : blocks).push(...fences);
  return { shown: [...inline, ...blocks], blocks, open };
}

/** Tells for places in their order whether one of `ranges` holds them whole; ranges do not overlap. */
function holderOf(ranges: readonly Span[]): (start: number, end: number) => boolean {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  let at = 0;
  return (start, end) => {
    while (at < sorted.length && sorted[at].end <= start) at += 1;
    return at < sorted.length && sorted[at].start <= start && end <= sorted[at].end;
  };
}

interface Line {
  /** Its first and its last character in the folded text. */
  start: number;
  end: number;
  /** Where its `:::` is; null: it does not begin with it, or a backslash makes it text. */
  marker: number | null;
}

function linesOf({ text, escaped }: FoldedSource): Line[] {
  const ends = [...text.matchAll(LINE_BREAK)].map(({ 0: sign, index }) => ({ end: index, next: index + sign.length }));
  let start = 0;
  return [...ends, { end: text.length, next: text.length }].map(({ end, next }) => {
    const line = { start, end, marker: markerIn(text.slice(start, end), start, escaped) };
    start = next;
    return line;
  });
}

function markerIn(line: string, start: number, escaped: ReadonlySet<number>): number | null {
  const marker = markerTextOf(line);
  if (marker === null) return null;
  const at = start + marker.column - 1;
  return [at, at + 1, at + 2].some((sign) => escaped.has(sign)) ? null : at;
}

/** Whether the author wrote a backslash for a mark between two places of the folded text, to show it as text. */
function isEscaped({ text, escaped }: FoldedSource, start: number, end: number): boolean {
  if (text[start] === '{') return escaped.has(start);
  for (let at = start; at < end; at += 1) if (escaped.has(at)) return true;
  return false;
}

/** The marks of a page that it does not show as text, at most one for each line, in their order. */
export function accessSigns(page: SignedSource): AccessSign[] {
  const folded = foldSource(page.text);
  const patterns = patternsOf(page.right);
  const lines = linesOf(folded);
  const isMarked = ({ marker, end }: Line): boolean =>
    marker !== null && patterns.onOpener.test(folded.text.slice(marker, end));
  const strays = [...folded.text.matchAll(patterns.anywhere)].map(({ 0: { length }, index }): Span => ({
    start: index,
    end: index + length,
  }));
  if (strays.length === 0 && !lines.some(isMarked)) return [];

  const code = codeOf(page);
  const [isShown, isInBlock, isInOpen] = [holderOf(code.shown), holderOf(code.blocks), holderOf(code.open)];
  const sourceOf = ({ start, end }: Span): Span => ({ start: folded.offsets[start], end: folded.offsets[end] });
  const isStray = (span: Span): boolean => {
    const { start, end } = sourceOf(span);
    return !isShown(start, end) && !isEscaped(folded, span.start, span.end);
  };
  const signOf = (line: Line, strayMarks: readonly Span[]): Span | null => {
    if (line.marker === null) return strayMarks.find(isStray) ?? null;
    const opener = { start: line.marker, end: line.end };
    const { start, end } = sourceOf(opener);
    return isMarked(line) && !isInBlock(start, end) ? opener : null;
  };

  const signs: AccessSign[] = [];
  let next = 0;
  for (const [index, line] of lines.entries()) {
    const first = next;
    while (next < strays.length && strays[next].start < line.end) next += 1;
    const sign = signOf(line, strays.slice(first, next));
    if (sign === null) continue;
    const { start, end } = sourceOf(sign);
    signs.push({
      text: page.text.slice(start, end),
      position: { line: index + 1, column: start - folded.offsets[line.start] + 1 },
      onOpener: line.marker !== null,
      inOpenCode: isInOpen(start, start + 1),
    });
  }
  return signs;
}
