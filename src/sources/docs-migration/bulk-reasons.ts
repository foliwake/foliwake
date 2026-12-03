// What the summary of a `drive to-docs --tree` run counts across pages: every reason a page is not done (a problem
// of the convention, a field that differs), with its line numbers left out so equal reasons add up, and the
// accepted differences (notes) by kind.
import type { ToDocsReport } from './to-docs.js';

const LINE = /\b(?:line|body\.content\[)\s?\d+\]?(?: (?:table row|quote|paragraph|heading \d|list item) ?\d*)?:?\s*/g;
const QUOTED = /"[^"]*"/g;
const INDEX = /\(index \d+\)\s*/g;

/** The reasons of one page: its problems, then each field and body hunk that differs, without line numbers. */
export function reasonsOf(lesson: ToDocsReport): string[] {
  const differences = [...lesson.local, ...(lesson.remote ?? [])].map((d) => `the ${d.field} differs`);
  return [...lesson.problems.map(reasonText), ...new Set(differences)];
}

/** A problem without its place: `line 66: a … ("x")` → `a … ("…")`. */
export function reasonText(problem: string): string {
  return problem.replace(INDEX, '').replace(LINE, '').replace(QUOTED, '"…"').trim();
}

/** The notes of one page by kind (local and remote checks together). */
export function noteCounts(lesson: ToDocsReport): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const note of [...lesson.notes.local, ...lesson.notes.remote]) counts[note.kind] = (counts[note.kind] ?? 0) + 1;
  return counts;
}
