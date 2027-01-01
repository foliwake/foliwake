// The mark of a closed block typed in a document: `:::explanation {access=club.read}` as a line, or a line that ends with
// `{access=club.read}`. A document cannot close a block, and its text is escaped, so the mark would be published as text
// and what stands below it for everybody. Such a line is an error. In a code run (a monospaced font, where the
// document is read with them) it stays text.
import type { RenderProblem, RenderSegment } from './convert-types.js';

const LINE_BREAK = /[\n\u000b]/;
/** `{access` on a line that begins as the opening line of a block does. */
const ON_OPENER = /^\s*:{2,}.*\{(?:\s*!)?\s*access(?![\w-])/;
const AT_END = /\{(?:\s*!)?\s*access\s*[=:][^{}]*\}\s*$/;
const UNSEEN = /[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** The Cyrillic letters that look like those of `access`. */
const LOOK_ALIKES: Readonly<Record<string, string>> = { а: 'a', с: 'c', е: 'e', ѕ: 's' };

const PROBLEM: RenderProblem = {
  message:
    'This paragraph has the mark of a closed block, `{access=…}`. A block of a Google Docs document cannot be closed ' +
    'for some readers, so what it is meant for would be shown to everybody.',
  fix:
    'Remove the mark, or keep the page in Markdown. ' +
    'In a lesson of a Drive folder a monospaced font shows it as text.',
};

/** The line as its author reads it. */
const folded = (line: string): string =>
  line
    .normalize('NFKD')
    .replace(UNSEEN, '')
    .toLowerCase()
    .replace(/[асеѕ]/g, (letter) => LOOK_ALIKES[letter] ?? letter);

/** What stands for code and pictures: nothing that a mark is written with. */
const OTHER = '\u0000';

/** The problem of a paragraph with such a line; none otherwise. */
export function accessMarkProblems(segments: readonly RenderSegment[]): RenderProblem[] {
  const text = segments.map((s) => (s.kind === 'text' && !s.code ? s.text : OTHER)).join('');
  if (!/[{｛]/.test(text)) return [];
  const lines = text.split(LINE_BREAK).map(folded);
  return lines.some((line) => ON_OPENER.test(line) || AT_END.test(line)) ? [PROBLEM] : [];
}
