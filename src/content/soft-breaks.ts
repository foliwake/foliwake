// Soft line breaks of a plain-text block field, joined into one line.
//
// Each line break, with the spaces and tabs around it, becomes one space. As one pattern
// (`[ \t]*\n[ \t]*`) that is quadratic: the engine retries a long run of blanks from each of
// its blanks. Here the text is split at the breaks and each line loses its edge blanks once.

const LINE_BREAK = /\r\n|\n|\r/;

const isBlank = (char: string | undefined): boolean => char === ' ' || char === '\t';

function blanksTrimmed(line: string, start: boolean, end: boolean): string {
  let from = 0;
  let to = line.length;
  if (start) while (from < to && isBlank(line[from])) from += 1;
  if (end) while (to > from && isBlank(line[to - 1])) to -= 1;
  return line.slice(from, to);
}

/** `value` with every line break and the spaces and tabs around it replaced by one space. */
export function softBreaksAsSpaces(value: string): string {
  const lines = value.split(LINE_BREAK);
  const last = lines.length - 1;
  return lines.map((line, i) => blanksTrimmed(line, i > 0, i < last)).join(' ');
}
