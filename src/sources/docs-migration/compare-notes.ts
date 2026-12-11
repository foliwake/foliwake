// What "the same page" accepts although the HTML differs, each kept as a note of the report:
//   - a heading whose ID differs and nothing else (`<h2 id="ruka-podnyata">` for the Markdown's `<h2>` or
//     `<h2 id="T1-cycle">`): a Google Docs slide's ID is the slug of its heading text unless the author typed one
//     (plugins/google-docs/src/blocks/slug.ts); a link to the old `#id` is a difference of its own line;
//   - a paragraph whose Markdown lines are broken by plain line breaks is one line in the document (a soft line
//     break is a space in Docs): the browser shows the same text.
// Anything else in a hunk is a difference.

/** An accepted difference, with its line (in the Markdown page's body). */
export interface PageNote {
  line: number;
  kind: 'heading-id' | 'line-break';
  markdown: string;
  document: string;
}

const HEADING_ID = /^(<h[1-6]) id="[A-Za-z0-9_-]+"/;
const PREFORMATTED = /<pre[\s>]|<textarea[\s>]/;

/** The notes of a hunk (Markdown lines `left`, document lines `right`, from `at`); null when it holds a difference. */
export function hunkNotes(left: readonly string[], right: readonly string[], at: number): PageNote[] | null {
  const bare = (line: string) => line.replace(HEADING_ID, '$1');
  const stripped = right.map(bare);
  const ids = idNotes(left.map(bare), right, stripped, at);
  if (ids !== null) return ids;
  const joined = (lines: readonly string[]) => lines.join(' ').replace(/\s+/g, ' ').trim();
  if (left.some((line) => PREFORMATTED.test(line)) || joined(left.map(bare)) !== joined(stripped)) return null;
  const headings = right.flatMap((line, k) => (line === stripped[k] ? [] : [note(at + k, 'heading-id', stripped[k] ?? '', line)]));
  return [note(at, 'line-break', left.join('\n'), right.join('\n')), ...headings];
}

/** One note per line when the lines differ only by heading IDs (`left` without its IDs); else null. */
function idNotes(left: readonly string[], right: readonly string[], stripped: readonly string[], at: number): PageNote[] | null {
  if (left.length !== right.length || left.some((line, k) => line !== stripped[k])) return null;
  return right.map((line, k) => note(at + k, 'heading-id', left[k] ?? '', line));
}

const note = (index: number, kind: PageNote['kind'], markdown: string, document: string): PageNote => ({ line: index + 1, kind, markdown, document });
