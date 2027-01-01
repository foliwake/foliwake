// The lines that open and close a block: `:::name [word] [{access=…}]` … `:::`. Every reader of blocks takes them from
// here. A last word that begins with `{access` is always the block's mark (access-marks.ts), never its word.

/** What an opening line says: the block, its word (a variant or an argument; '' without one) and its mark as written. */
export interface BlockOpener {
  name: string;
  word: string;
  mark: string | null;
}

/** How a mark begins. */
export const MARK_START = '{access';

const OPENER = /^:::([a-z][a-z0-9-]*)((?:[ \t]+\S+){0,2})[ \t]*$/;
const CLOSER = /^:::[ \t]*$/;
const BLANKS = /[ \t]+/;
// Indentation, and the prefixes of quotes (`>:::` is one too) and list items (which need a space).
const PREFIX = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*[ \t]*/;

/** The opening line `line` is, or null. */
export function blockOpenerOf(line: string): BlockOpener | null {
  const match = OPENER.exec(line);
  if (!match) return null;
  const words = match[2].split(BLANKS).filter((word) => word !== '');
  const mark = words.at(-1)?.startsWith(MARK_START) ? (words.pop() ?? null) : null;
  if (words.length > 1) return null;
  return { name: match[1], word: words[0] ?? '', mark };
}

export const isBlockCloser = (line: string): boolean => CLOSER.test(line);

/** A source line without its indentation and the signs of quotes and list items. */
export const withoutPrefixes = (line: string): string => line.slice(PREFIX.exec(line)?.[0].length ?? 0);

/** What a source line holds from its first `:::` on, also in a list or a quote; null when it does not begin with it. */
export function markerTextOf(line: string): { text: string; column: number } | null {
  const start = PREFIX.exec(line)?.[0].length ?? 0;
  const text = line.slice(start);
  return text.startsWith(':::') ? { text, column: start + 1 } : null;
}
