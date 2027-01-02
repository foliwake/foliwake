// Where a page has a mark of a closed block, on a site with `readers`. The text is read as its author reads it
// (source-fold.ts), so what only looks like a mark is one.
//
// A mark as an author writes it, `{access=…` or `{access:…`, is found everywhere, in code too: whether a code fence was
// meant to end where it does, nobody can tell. Only a backslash outside code, `\{access=…}`, shows it as text. What is a
// mark with a mistake in it (no braces, no equals sign, the right alone behind a block's name) is found the same way,
// but in code it is only told, since code is full of such words.
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import { markerTextOf } from './block-opener.js';
import { type FoldedSource, foldSource } from './source-fold.js';
import { type SearchedText, withWholeWords } from './whole-words.js';
import type { Span, WrittenText } from './written-text.js';

export interface AccessSign {
  /** The line from its `:::` on, or the mark itself where it stands elsewhere. */
  text: string;
  position: SourcePosition;
  /** Whether its line begins with `:::`. */
  onOpener: boolean;
  inCode: boolean;
  /** Whether it is written as a mark is; false: with a mistake. */
  isMark: boolean;
}

const LINE_BREAK = /\r\n|\n|\r/g;

/** A word and every spelling that is one letter away from it, as an expression. */
function spellingsOf(word: string): string {
  const spellings = Array.from({ length: word.length + 1 }, (_, at) => {
    const [before, after] = [word.slice(0, at), word.slice(at)];
    const missing = before + after.slice(1);
    const other = `${before}\\p{L}${after.slice(1)}`;
    const extra = `${before}\\p{L}${after}`;
    const swapped = before + after.slice(0, 2).split('').reverse().join('') + after.slice(2);
    return [extra, other, swapped, missing];
  });
  return `(?:${[...new Set([word, ...spellings.flat()])].join('|')})`;
}

const ACCESS = spellingsOf('access');
const MARK = new RegExp(`\\{[\\s!]*${ACCESS}\\s*[=:]`, 'gu');

interface Patterns {
  /** Anywhere: the right behind a brace, behind `access=`, or behind `access` in other brackets. */
  anywhere: RegExp;
  /** On an opening line: a brace with `access`, `access=`, `access:` and the right alone. */
  onOpener: RegExp;
}

function patternsOf(right: string): Patterns {
  const name = `${right.replace(/\./g, '\\.')}(?![\\w-])`;
  const alone = `(?<![\\w-])${name}`;
  const anywhere = [
    // Not an anchor, `{#club.read}`, nor another key, `{user: club.read}`.
    `\\{(?!\\s*#|\\s*[\\w-]+\\s*:)[^{}\\n]{0,80}?(?:${alone}|${ACCESS}[-_]?${name})`,
    // Not in the query of an address, `?access=club.read`.
    `(?<![\\w?&-])${ACCESS}\\s*[=:]*=[^\\w]{0,9}${name}`,
    `[([]\\s*${ACCESS}[^\\w]{1,9}${name}`,
  ];
  const onOpener = [`\\{[^{\\p{L}\\d]*${ACCESS}`, `(?<![\\w-])${ACCESS}\\s*[=:]`, alone];
  return { anywhere: new RegExp(anywhere.join('|'), 'gu'), onOpener: new RegExp(onOpener.join('|'), 'u') };
}

/** Whether a word of an opening line is a mark, or a part of one. */
export const isRightWord = (word: string, right: string): boolean =>
  patternsOf(right).onOpener.test(foldSource(word).text);

/** Tells for spans in their order whether one of `ranges` holds them whole; ranges are in order and do not overlap. */
function holderOf(ranges: readonly Span[]): (span: Span) => boolean {
  let at = 0;
  return ({ start, end }) => {
    while (at < ranges.length && ranges[at].end <= start) at += 1;
    return at < ranges.length && ranges[at].start <= start && end <= ranges[at].end;
  };
}

interface Line extends Span {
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

/** Whether the author wrote a backslash for a mark, to show it as text. */
function isEscaped({ text, escaped }: FoldedSource, { start, end }: Span): boolean {
  if (text[start] === '{') return escaped.has(start);
  for (let at = start; at < end; at += 1) if (escaped.has(at)) return true;
  return false;
}

/** What `pattern` finds in a text as it is and, where a line break divides a word in braces, in the whole words. */
function spansOf(pattern: RegExp, text: string, whole: SearchedText | null): Span[] {
  const matchesIn = (searched: string): Span[] =>
    [...searched.matchAll(pattern)].map(({ 0: { length }, index: start }) => ({ start, end: start + length }));
  const spans = matchesIn(text);
  if (whole === null) return spans;
  const all = [...spans, ...matchesIn(whole.text).map(whole.spanOf)];
  return all.sort((a, b) => a.start - b.start);
}

interface Found extends Span, Omit<AccessSign, 'text' | 'position'> {}

/** Whether a page may show it: in code, with a mistake in it. */
export const isOnlyTold = ({ inCode, isMark }: Pick<AccessSign, 'inCode' | 'isMark'>): boolean => inCode && !isMark;

/** The sign that a line is told for: one that stops the page first. */
const chosenOf = (found: readonly Found[]): Found | undefined => found.find((each) => !isOnlyTold(each)) ?? found[0];

/** The signs of a text, at most one for each line, in their order. */
export function accessSigns({ text, code, position }: WrittenText, right: string): AccessSign[] {
  const folded = foldSource(text);
  const whole = withWholeWords(folded.text);
  const patterns = patternsOf(right);
  const sourceOf = ({ start, end }: Span): Span => ({ start: folded.offsets[start], end: folded.offsets[end] });

  const matchesOf = (pattern: RegExp, isMark: boolean): Found[] => {
    const isInCode = holderOf(code);
    const found = spansOf(pattern, folded.text, whole).map((span): Found => {
      return { ...span, onOpener: false, inCode: isInCode(sourceOf(span)), isMark };
    });
    return found.filter((each) => each.inCode || !isEscaped(folded, each));
  };
  const strays = [...matchesOf(MARK, true), ...matchesOf(patterns.anywhere, false)].sort((a, b) => a.start - b.start);

  const isOpenerInCode = holderOf(code);
  const openerOf = ({ marker, end }: Line, own: readonly Found[]): Found[] => {
    if (marker === null || !patterns.onOpener.test(folded.text.slice(marker, end))) return [];
    const opener = { start: marker, end };
    const isMark = own.some((each) => each.isMark);
    return [{ ...opener, onOpener: true, inCode: isOpenerInCode(sourceOf(opener)), isMark }];
  };

  const signs: AccessSign[] = [];
  let next = 0;
  for (const [index, line] of linesOf(folded).entries()) {
    const first = next;
    while (next < strays.length && strays[next].start < line.end) next += 1;
    const own = strays.slice(first, next);
    const sign = chosenOf([...openerOf(line, own), ...own]);
    if (sign === undefined) continue;
    const { start, end } = sourceOf(sign);
    const { onOpener, inCode, isMark } = sign;
    const place = { line: index + 1, column: start - folded.offsets[line.start] + 1 };
    signs.push({ text: text.slice(start, end), position: position ?? place, onOpener, inCode, isMark });
  }
  return signs;
}
