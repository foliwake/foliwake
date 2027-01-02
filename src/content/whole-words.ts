// A text with the words in braces that a line break divides put together again, for the search for marks of closed blocks
// (access-signs.ts): `{ac`, a line break, `cess=club.read}` is a mark that its author broke by mistake.
import type { Span } from './written-text.js';

export interface SearchedText {
  text: string;
  /** Where a part of `text` is in the text it was made from. */
  spanOf: (part: Span) => Span;
}

/** A brace and what it holds, to its end or to the next brace: so each character is read once. */
const BRACE = /\{[^{}]*/g;
/** Line breaks between two letters, with the blanks, the backslash and the signs of quotes around them. */
const BREAKS_IN_WORD = /(?<=\p{L})[ \t>]*\\?[\n\r][ \t\n\r>]*(?=\p{L})/gu;

/** What is left out, in order: the line breaks inside the words of each brace. */
function breaksOf(text: string): Span[] {
  return [...text.matchAll(BRACE)].flatMap(({ 0: held, index: brace }) =>
    [...held.matchAll(BREAKS_IN_WORD)].map(({ 0: { length }, index }) => {
      const start = brace + index;
      return { start, end: start + length };
    }),
  );
}

/** `text` without those breaks; null when it has none. */
export function withWholeWords(text: string): SearchedText | null {
  const breaks = breaksOf(text);
  if (breaks.length === 0) return null;
  const parts: string[] = [];
  const places: number[] = [];
  const keep = (start: number, end: number): void => {
    parts.push(text.slice(start, end));
    for (let at = start; at < end; at += 1) places.push(at);
  };
  let next = 0;
  for (const { start, end } of breaks) {
    keep(next, start);
    next = end;
  }
  keep(next, text.length);
  return { text: parts.join(''), spanOf: ({ start, end }) => ({ start: places[start], end: places[end - 1] + 1 }) };
}
