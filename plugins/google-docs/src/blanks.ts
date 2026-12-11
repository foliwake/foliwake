// Blanks at the edges of document text, removed or kept apart in linear time.
// Patterns such as `[ \t]*\u000b[ \t]*`, `[ \t]+$` or `^(\s*)([\s\S]*?)(\s*)$` are quadratic: the engine
// retries a long run of blanks from each of its characters (a paragraph of 50 000 spaces took 20 s).
// These loops read each character at most twice and give the same results.

const isSpaceOrTab = (char: string | undefined): boolean => char === ' ' || char === '\t';
const isWhitespace = (char: string | undefined): boolean => char !== undefined && /\s/.test(char);

/** `text` without the characters that pass `test` at its start (when `start`) and at its end (when `end`). */
function trimmed(text: string, test: (char: string | undefined) => boolean, start: boolean, end: boolean): string {
  let from = 0;
  let to = text.length;
  if (start) {
    while (from < to && test(text[from])) {
      from += 1;
    }
  }
  if (end) {
    while (to > from && test(text[to - 1])) {
      to -= 1;
    }
  }
  return text.slice(from, to);
}

/** `text` with each vertical tab (a soft line break) and the spaces and tabs around it as a hard break. */
export function hardBreaks(text: string): string {
  const lines = text.split('\u000b');
  const last = lines.length - 1;
  return lines.map((line, i) => trimmed(line, isSpaceOrTab, i > 0, i < last)).join('\\\n');
}

/** `text` with the spaces and tabs at the start and end of each line removed. */
export function trimmedLines(text: string): string {
  return text
    .split('\n')
    .map((line) => trimmed(line, isSpaceOrTab, true, true))
    .join('\n');
}

/** The whitespace before, the text, and the whitespace after (all of a blank text is "before"). */
export function spaceAround(text: string): [string, string, string] {
  const core = trimmed(text, isWhitespace, true, true);
  const lead = core === '' ? text : text.slice(0, text.length - trimmed(text, isWhitespace, true, false).length);
  return [lead, core, text.slice(lead.length + core.length)];
}
