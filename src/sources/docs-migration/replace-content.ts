// `foliwake drive to-docs --doc <ID> --replace-content`: the Markdown lesson written into an EXISTING Google Docs
// document in place: the same Drive file ID, so the same page (identity "file-id"), and its version history kept.
//   1. The document is read as the Drive folder reader reads it (suggestions left out) and its page is compared
//      with the Markdown's: those differences are what the write changes, printed before anything is written.
//      The same page (still at the revision checked, step 3): nothing is written.
//   2. Refused: a document with suggestions (read with them inline; a rewrite would drop them), a document not at
//      --if-revision (the revision a dry run printed), one with more than one tab (only the first is checked, the
//      write replaces all), one whose page cannot be compiled (what the write changes would not be known).
//   3. Read again before the write, or before answering that it is the same page: another revision than the one
//      checked refuses (someone edited it since); so does a read with suggestions at another revision.
//      Drive's files.update takes no revision precondition: an edit in the second between stays a risk.
//   4. Drive files.update writes the Word file (google.ts replaceWithDocx), then the document is read back and
//      compared with the Markdown: any difference fails the run (to-docs.ts). A failure after the write is
//      reported (written, not verified), never thrown away.
// What the rewrite does not keep (limitations.md): comment anchors may detach (the commented text is replaced),
// named ranges, the pictures' bytes (Google re-encodes them).
import type { Comparison } from './compare.js';
import { type FetchLike, readDocument, readImages, replaceWithDocx } from './google.js';
import { differenceLines } from './report.js';

type Json = Record<string, any>;

export interface InPlaceRun {
  token: string;
  /** the document's Drive file ID (--doc) */
  id: string;
  /** the Word file to write: the form the local check passed */
  docx: Uint8Array;
  /** --if-revision: the revision the document must be at; null: the one this run reads */
  ifRevision: string | null;
  /** the differences of a document's page against the Markdown's (its problems: `problems`) */
  compare: (document: Json, images: Map<string, Uint8Array>, problems: string[]) => Promise<Comparison>;
  /** --save-images: keeps the written document's pictures as Google serves them; null: not kept */
  keepImages: ((images: Map<string, Uint8Array>) => Promise<void>) | null;
  fetchImpl: FetchLike;
  log: (line: string) => void;
}

export interface InPlaceReport {
  /** the revision checked before the write; null: Google gave none */
  revisionBefore: string | null;
  /** the revision read back after the write; null: nothing was written */
  revisionAfter: string | null;
  /** what the write changes: the page of the document before against the Markdown's */
  before: Comparison | null;
  /** the Word file was sent to Drive (written, or with its answer lost) */
  sent: boolean;
  /** Drive answered that it was written */
  written: boolean;
}

export interface InPlaceResult {
  report: InPlaceReport;
  /** the document after the write (or as it is, when nothing was written) against the Markdown; null: refused */
  after: Comparison | null;
  /** why nothing was written; null: written, or nothing to write */
  refused: string | null;
}

/** Checks, then writes the Word file into the document; never writes a document it refuses. */
export async function replaceInPlace(run: InPlaceRun): Promise<InPlaceResult> {
  const report: InPlaceReport = {
    revisionBefore: null,
    revisionAfter: null,
    before: null,
    sent: false,
    written: false,
  };
  const current = await readDocument(run.token, run.id, run.fetchImpl);
  report.revisionBefore = revisionOf(current);
  const refusal = await refusalOf(run, current, report.revisionBefore);
  if (refusal !== null) return { report, after: null, refused: refusal };
  const uncompared = await compareBefore(run, current, report);
  if (uncompared !== null) return { report, after: null, refused: uncompared };
  // Read again before either answer: the page compared must still be the document's.
  const changed = await changedSince(run, report.revisionBefore);
  if (changed !== null) return { report, after: null, refused: changed };
  if (report.before?.differences.length === 0) {
    run.log(`Document ${run.id} already compiles to the Markdown's page: nothing written.`);
    return { report, after: report.before, refused: null };
  }
  report.sent = true;
  const failed = await write(run);
  if (failed !== null) return { report, after: null, refused: failed };
  report.written = true;
  return readBack(run, report);
}

/** Writes the Word file; why it may not have been written (the answer lost: unknown), or null. */
async function write(run: InPlaceRun): Promise<string | null> {
  try {
    await replaceWithDocx(run.token, run.id, run.docx, run.fetchImpl);
    return null;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return `${why}; whether document ${run.id} was written is not known: look at its version history`;
  }
}

/** The written document read back and compared; a failure to read it is reported, not thrown. */
async function readBack(run: InPlaceRun, report: InPlaceReport): Promise<InPlaceResult> {
  try {
    const written = await readDocument(run.token, run.id, run.fetchImpl);
    report.revisionAfter = revisionOf(written);
    const images = await readImages(written, run.fetchImpl);
    await run.keepImages?.(images);
    const problems: string[] = [];
    const after = await run.compare(written, images, problems);
    return { report, after, refused: problems.length > 0 ? `the written document: ${problems.join('; ')}` : null };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    const check = 'check it with drive check, roll back from its version history if needed';
    return { report, after: null, refused: `document ${run.id} was written, but not read back (${why}): ${check}` };
  }
}

const revisionOf = (document: Json): string | null =>
  typeof document.revisionId === 'string' ? document.revisionId : null;

/** Why the document may not be written as it is: no revision, not --if-revision, other tabs, open suggestions. */
async function refusalOf(run: InPlaceRun, current: Json, revision: string | null): Promise<string | null> {
  if (revision === null) return `Google Docs gave no revision of document ${run.id}: it cannot be checked, not written`;
  if (run.ifRevision !== null && revision !== run.ifRevision) {
    return `document ${run.id} is at revision ${revision}, not ${run.ifRevision} (--if-revision): it changed since`;
  }
  const tabs = tabCount(current.tabs);
  if (tabs > 1) return `document ${run.id} has ${tabs} tabs: only the first is checked, the write replaces them all`;
  const inline = await readDocument(run.token, run.id, run.fetchImpl, 'SUGGESTIONS_INLINE');
  if (revisionOf(inline) !== revision) return changedWhileReading(run.id, revision, revisionOf(inline));
  const open = suggestionIds(inline).size;
  if (open === 0) return null;
  return `document ${run.id} has ${open} open suggestion${open === 1 ? '' : 's'}: accept or reject them first`;
}

/** Every tab of a document, nested ones (childTabs) included. */
function tabCount(tabs: unknown): number {
  if (!Array.isArray(tabs)) return 0;
  return tabs.reduce((n: number, tab: Json) => n + 1 + tabCount(tab?.childTabs), 0);
}

/**
 * The document's page now against the Markdown's, printed: what the write will change (report.before). A refusal
 * when the document cannot be compared (it does not compile): what the write changes is then not known.
 */
async function compareBefore(run: InPlaceRun, current: Json, report: InPlaceReport): Promise<string | null> {
  const images = await readImages(current, run.fetchImpl);
  const problems: string[] = [];
  const before = await run.compare(current, images, problems);
  if (problems.length > 0) {
    const what = `document ${run.id} now cannot be compared with the Markdown (${problems.join('; ')})`;
    return `${what}: what the write changes is not known; fix it or check it with drive check`;
  }
  report.before = before;
  const now = `Document ${run.id} now (revision ${report.revisionBefore})`;
  const what = `${now} against the Markdown, what the write changes`;
  for (const line of differenceLines(what, before.differences, before.pictures, before.notes)) run.log(line);
  return null;
}

/** Why not to write: the document is at another revision than the one checked; null: the same one. */
async function changedSince(run: InPlaceRun, revision: string | null): Promise<string | null> {
  const now = revisionOf(await readDocument(run.token, run.id, run.fetchImpl));
  if (now === revision) return null;
  const revisions = `revision ${revision} → ${now}`;
  return `document ${run.id} changed since it was checked (${revisions}): nothing written; run again`;
}

/** The refusal when the document read with its suggestions is at another revision than the one read first. */
const changedWhileReading = (id: string, first: string | null, inline: string | null): string =>
  `document ${id} changed while it was read (revision ${first} → ${inline}): nothing written; run again`;

/** The IDs of the suggestions a document read with SUGGESTIONS_INLINE carries anywhere. */
export function suggestionIds(document: unknown): Set<string> {
  const ids = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (value === null || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (/^suggested[A-Z]/.test(key)) idsOf(child).forEach((id) => ids.add(id));
      visit(child);
    }
  };
  visit(document);
  return ids;
}

/**
 * A suggestion field's IDs: one (suggestedInsertionId of a list or a positioned object), a list of them
 * (suggestedInsertionIds), or a map keyed by them (…Changes).
 */
function idsOf(value: unknown): string[] {
  if (typeof value === 'string') return value === '' ? [] : [value];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (value !== null && typeof value === 'object') return Object.keys(value);
  return [];
}
