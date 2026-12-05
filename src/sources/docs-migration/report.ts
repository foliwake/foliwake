// The text of a `foliwake drive to-docs` report, one line per fact: every difference (the first MAX_SHOWN, then a
// count), each picture the document carries re-encoded (other bytes, the same pixels) with what that means, and the
// notes (accepted differences: generated heading IDs, line breaks in a paragraph).
import type { Difference, PageNote, PictureNote } from './compare.js';
import type { ToDocsReport } from './to-docs.js';

const MAX_SHOWN = 20;
const short = (name: string) => `${name.slice(0, 13)}…`;

const NOTE_TEXT: Record<PageNote['kind'], string> = {
  'heading-id': 'a slide heading without {#id} gets the document\'s heading ID (an anchor on the page)',
  'line-break': 'a line break inside a paragraph is a space in the document (the browser shows the same text)',
};
const NOTES_SHOWN = 3;

function noteLines(notes: PageNote[]): string[] {
  const lines: string[] = [];
  for (const kind of Object.keys(NOTE_TEXT) as Array<PageNote['kind']>) {
    const mine = notes.filter((n) => n.kind === kind);
    if (mine.length === 0) continue;
    lines.push(`Note: ${mine.length} × ${NOTE_TEXT[kind]}:`);
    lines.push(...mine.slice(0, NOTES_SHOWN).map((n) => `  body line ${n.line}: ${n.document.split('\n')[0]?.slice(0, 100)}`));
    if (mine.length > NOTES_SHOWN) lines.push(`  … and ${mine.length - NOTES_SHOWN} more.`);
  }
  return lines;
}

export function differenceLines(
  what: string,
  found: Difference[],
  pictures: PictureNote[],
  notes: PageNote[] = [],
): string[] {
  const head = found.length === 0 ? [`${what}: the same page.`] : [`${what}: the pages differ in ${found.length} place${found.length === 1 ? '' : 's'}.`];
  const shown = found.slice(0, MAX_SHOWN).map((d) => {
    const why = d.pictures ? `\n    Pictures: ${d.pictures}` : '';
    return `  ${d.field} line ${d.line}:\n    Markdown: ${d.markdown}\n    Document: ${d.document}${why}`;
  });
  const more = found.length > MAX_SHOWN ? [`  … and ${found.length - MAX_SHOWN} more.`] : [];
  return [...head, ...shown, ...more, ...pictureLines(pictures), ...noteLines(notes)];
}

function pictureLines(pictures: PictureNote[]): string[] {
  if (pictures.length === 0) return [];
  const lines = pictures.map((p) => `  body line ${p.line}: ${short(p.markdown)} → ${short(p.document)} (${p.detail})`);
  const head = `${pictures.length} distinct picture${pictures.length === 1 ? ' was' : 's were'} re-encoded by Google: the same picture, other bytes. The page will publish the document's bytes, so the picture's media name (sha256-…) changes; what readers see does not.`;
  return [head, ...lines];
}

export function reportLines(report: ToDocsReport): string[] {
  const lines: string[] = [];
  if (report.problems.length > 0) lines.push('The lesson cannot move as it is:', ...report.problems.map((p) => `  - ${p}`));
  if (report.problems.length === 0 || report.local.length > 0) {
    lines.push(...differenceLines('Local check (the document as this tool writes it)', report.local, report.pictures.local, report.notes.local));
  }
  if (report.docx) lines.push(`Word file: ${report.docx}`);
  if (report.stamped !== null) lines.push(`IDs stamped on the uploaded document (invisible named ranges): ${report.stamped}.`);
  if (report.revisionId !== null) lines.push(`Document ${report.documentId} is at revision ${report.revisionId}.`);
  lines.push(...inPlaceLines(report));
  if (report.remote !== null) {
    lines.push(...differenceLines(remoteName(report), report.remote, report.pictures.remote, report.notes.remote));
  }
  if (report.archived) lines.push(`Markdown file moved to ${report.archived}. The next sync lets the document take over the page.`);
  return lines;
}

/** The document read back: uploaded, or written in place (--replace-content), or left as it was. */
function remoteName(report: ToDocsReport): string {
  if (report.inPlace === null) return `Uploaded document ${report.documentId}`;
  return report.inPlace.written ? `Document ${report.documentId} as written` : `Document ${report.documentId}`;
}

/** --replace-content: whether the document was written, and its revisions before and after. */
function inPlaceLines(report: ToDocsReport): string[] {
  const done = report.inPlace;
  if (!done?.written) return [];
  const id = report.documentId;
  const revisions = `revision ${done.revisionBefore} → ${done.revisionAfter ?? 'not read back'}`;
  return [`Document ${id} written in place (the same file ID; ${revisions}; Drive keeps the earlier version).`];
}
