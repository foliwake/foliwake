// `foliwake drive strip-ids`: removes the visible IDs from lesson documents `drive to-docs` uploaded before
// slide IDs became slugs (`{#intro}` ending slide headings, an ID column `ID | answer | mark` in answer rows).
// Like EDS, a slide's ID is the slug of its heading text (plugins/google-docs/src/blocks/slug.ts);
// an author may type `{#id}`; named ranges are not written any more (`drive stamp-ids` is the older way).
// For each document, run by the owner with the OAuth client the documents were uploaded with (drive.file):
//   1. read it and compile its page (before);
//   2. plan the edits (stamp-edits.ts, no named ranges): every visible `{#id}` and every ID column goes, except
//      an answer whose ID its text or place would not give (vocabulary `idValues`, else `a<n>`): its ID stays,
//      typed at the end of its text (` {#left}`), because answer IDs carry meaning (progress, the blocks' logic);
//   3. build the batchUpdate requests and apply THEM to a local copy (docs-requests.ts; a dry run checks exactly
//      what --apply sends), compile it: the page must be the same EXCEPT the slide IDs that become slugs (each
//      reported old → new); any other difference, or a link of the page to an old slide ID, stops the run before
//      anything is written (links from other pages to `…#old-id` cannot be seen here);
//   4. --apply: the requests run first on a Drive copy of the document (a folder of its own, deleted afterwards),
//      read back and checked the same way: Google may apply a request otherwise than the local check assumes (on
//      2026-11-21 one document changed although the local check passed); a difference stops the run with the
//      document untouched and writes a diagnostic beside the ledger (strip-diagnostics.ts);
//      Deleting a column makes Google drop the inline styles of the merged cells it moves, so the batch puts them
//      back right after each table's column requests (style-restore.ts);
//   5. then ONE batchUpdate on the document at the revision read (requiredRevisionId), the requests ordered from
//      the end of the document backwards so none moves an index a later one uses; read again and checked the same
//      way; recorded in the ledger (`--ledger`), so a rerun skips it (and never strips an `{#id}` an author types
//      later).
// Without --apply nothing is written (a dry run). Pure planning helpers are exported for the tests.
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { ensureFolder } from './bulk-drive.js';
import { applyRequests } from './docs-requests.js';
import { narrowRequests, splitIdTables } from './id-columns.js';
import { recordDifference } from './strip-diagnostics.js';
import { withStyleRestores } from './style-restore.js';
import {
  type FetchLike,
  type OAuthClient,
  authorize,
  batchUpdate,
  copyDocument,
  deleteFile,
  readDocument,
} from './google.js';
import { firstTabId } from './stamp.js';
import {
  type IdDeletion,
  type IdEdits,
  columnRequests,
  deleteRequest,
  idColumnTables,
  idEdits,
} from './stamp-edits.js';
import {
  type Page,
  type PageRun,
  type StampTarget,
  changeOf,
  compilationOf,
  contentOf,
  pageOf,
  revisionOf,
  tokenOf,
} from './stamp-ids.js';

type Json = Record<string, any>;

export interface StripOptions {
  targets: (token: () => Promise<string>, fetchImpl: FetchLike) => Promise<StampTarget[]>;
  codeRoot: string;
  apply: boolean;
  /** the JSON file that records the stripped documents (read always, written with --apply) */
  ledger: string;
  client: OAuthClient;
  log: (line: string) => void;
  /** test seams */
  fetchImpl?: FetchLike;
  authorizeImpl?: typeof authorize;
  now?: () => number;
}

export type StripStatus =
  | 'stripped'
  | 'would-strip'
  | 'nothing-to-do'
  | 'done-before'
  | 'cannot-read'
  | 'differs'
  | 'failed';

/** A slide whose ID changes: its visible `{#from}` goes, the slug `to` of its heading text is its ID. */
export interface Rename {
  from: string;
  to: string;
}

export interface StripResult {
  target: StampTarget;
  status: StripStatus;
  /** visible IDs deleted (or to delete) */
  removed: number;
  /** ID columns deleted (or to delete) */
  columns: number;
  /** ID columns only emptied (or to empty): their table holds an image (id-columns.ts) */
  emptied: number;
  /** answers whose ID stays typed at the end of their text */
  kept: number;
  renamed: Rename[];
  detail: string | null;
}

export interface StripReport {
  results: StripResult[];
  /** why the run stopped early (a page that would change otherwise, or changed); null: it went through */
  stopped: string | null;
}

interface Ledger {
  version: 1;
  documents: Record<string, { label: string; revision: string; at: string; renamed: Rename[] }>;
}

interface Run extends PageRun {
  options: StripOptions;
  token: () => Promise<string>;
  fetch: FetchLike;
  ledger: Ledger;
  /** the Drive folder the check copies go to (made on the first --apply) */
  checkFolder?: string;
}

/** Strips every target in turn; stops at the first page that would change otherwise. */
export async function stripIds(options: StripOptions): Promise<StripReport> {
  const fetch = options.fetchImpl ?? globalThis.fetch;
  const run: Run = {
    options,
    compilation: await compilationOf(options.codeRoot),
    token: tokenOf(options, fetch),
    fetch,
    pictures: new Map(),
    ledger: await readLedger(options.ledger),
  };
  const targets = await options.targets(run.token, fetch);
  const mode = options.apply ? 'their visible IDs are removed' : 'dry run, nothing is written';
  options.log(`${targets.length} documents; ${mode}.`);
  const report: StripReport = { results: [], stopped: null };
  for (const [i, target] of targets.entries()) {
    const result = await stripOne(run, target);
    report.results.push(result);
    logResult(options.log, result, `[${i + 1}/${targets.length}]`);
    if (result.status === 'differs') {
      report.stopped = `${target.label}: ${result.detail}`;
      break;
    }
  }
  return report;
}

function logResult(log: (line: string) => void, result: StripResult, counter: string): void {
  const emptied = result.emptied > 0 ? ` (+${result.emptied} emptied: images)` : '';
  const columns = `${result.columns} ID columns${emptied}`;
  const counts = `${result.removed} visible IDs, ${columns}, ${result.kept} answer IDs kept`;
  log(`${counter} ${result.status.padEnd(13)} ${result.target.label} (${counts})`);
  if (result.renamed.length > 0) log(`    slide IDs: ${result.renamed.map((r) => `${r.from} → ${r.to}`).join(', ')}`);
  if (result.detail) log(`    ${result.detail}`);
}

/** One document; never throws (a failure is its result). */
async function stripOne(run: Run, target: StampTarget): Promise<StripResult> {
  const counts = { removed: 0, columns: 0, emptied: 0, kept: 0 };
  const result: StripResult = { target, status: 'failed', ...counts, renamed: [], detail: null };
  if (run.ledger.documents[target.id]) return set(result, 'done-before', null);
  try {
    await stripDocument(run, target, result);
  } catch (error) {
    set(result, 'failed', error instanceof Error ? error.message : String(error));
  }
  return result;
}

function set(result: StripResult, status: StripStatus, detail: string | null): StripResult {
  return Object.assign(result, { status, detail });
}

async function stripDocument(run: Run, target: StampTarget, result: StripResult): Promise<void> {
  const document = await readDocument(await run.token(), target.id, run.fetch);
  const prepared = await prepare(run, document, result);
  if (prepared === null) return;
  const { before, requests, renamed } = prepared;
  if (!run.options.apply) return void set(result, 'would-strip', null);
  const onCopy = await checkOnCopy(run, target, before, requests, renamed);
  if (onCopy !== null) return void set(result, 'differs', onCopy);
  await batchUpdate(await run.token(), target.id, requests, revisionOf(document), run.fetch);
  set(result, 'stripped', null);
  const now = await readDocument(await run.token(), target.id, run.fetch);
  const written = await checkedChange(run, before, now);
  if (written.change !== null || !sameRenames(written.renamed, renamed)) {
    const why = written.change ?? 'other slide IDs than planned';
    return void set(result, 'differs', `the page changed (${why}); undo it in the document's version history`);
  }
  await record(run, target, revisionOf(now), renamed);
}

/**
 * Reads a document's page, plans its requests and applies them to a local copy (the very requests --apply sends):
 * null when there is nothing to send or the page would change (the result says which).
 */
async function prepare(
  run: PageRun,
  document: Json,
  result: StripResult,
): Promise<{ before: Page; requests: unknown[]; renamed: Rename[] } | null> {
  const before = await pageOf(run, document);
  if ('problem' in before) return stop(result, 'cannot-read', before.problem);
  const plan = await planOf(run, document, before);
  if ('problem' in plan) return stop(result, 'cannot-read', plan.problem);
  const counts = { removed: plan.edits.deletes.length, columns: plan.tables.size, emptied: plan.emptied.length };
  Object.assign(result, { ...counts, kept: plan.keep.length });
  if (plan.edits.deletes.length === 0 && plan.tables.size === 0) return stop(result, 'nothing-to-do', null);
  const requests = batchOf(plan, document);
  const local = await checkedChange(run, before, applyRequests(document, requests));
  result.renamed = local.renamed;
  if (local.change === null) return { before, requests, renamed: local.renamed };
  return stop(result, 'differs', `nothing written: the page would change (${local.change})`);
}

function stop(result: StripResult, status: StripStatus, detail: string | null): null {
  set(result, status, detail);
  return null;
}

const CHECK_FOLDER = 'Foliwake strip-ids checks (safe to delete)';

/**
 * The requests run first on a Drive copy of the document (in a folder of its own, outside the source), read back
 * and checked like the document will be: Google may treat a request otherwise than the local check assumes
 * (merged cells when a column goes). The copy is deleted afterwards. Returns why the document must not be
 * written (null: the copy came out right).
 */
async function checkOnCopy(
  run: Run,
  target: StampTarget,
  before: Page,
  requests: readonly unknown[],
  renamed: readonly Rename[],
): Promise<string | null> {
  const token = await run.token();
  run.checkFolder ??= await ensureFolder(token, 'root', CHECK_FOLDER, run.fetch);
  const copyId = await copyDocument(token, target.id, `${target.id} check`, run.checkFolder, run.fetch);
  try {
    const copy = await readDocument(token, copyId, run.fetch);
    const same = changeOf(before, await pageOf(run, copy));
    if (same !== null) return `nothing written: a Drive copy does not read like the document (${same})`;
    await batchUpdate(token, copyId, requests, revisionOf(copy), run.fetch);
    const after = await readDocument(token, copyId, run.fetch);
    const tried = await checkedChange(run, before, after);
    if (tried.change === null && sameRenames(tried.renamed, renamed)) return null;
    const line = tried.change ?? 'other slide IDs than planned';
    const local = applyRequests(copy, requests);
    const difference = { documentId: target.id, label: target.label, line, requests, before: copy, after, local };
    const details = await recordDifference(diagnosticsDir(run.options), difference, run.options.now?.() ?? Date.now());
    return `nothing written: on a Drive copy Google changed the page (${line})${details}`;
  } finally {
    await deleteFile(token, copyId, run.fetch).catch((error: unknown) => {
      run.options.log(`    the check copy ${copyId} was not deleted (${String(error)}); delete it by hand`);
    });
  }
}

/** Where the diagnostics of copies that came out otherwise go: beside the ledger. */
const diagnosticsDir = (options: StripOptions): string =>
  path.join(path.dirname(options.ledger), 'strip-ids-diagnostics');

/** What one document needs: the visible IDs to delete, the ID columns to delete, the answer IDs to keep typed. */
export interface StripPlan {
  edits: IdEdits;
  tables: Map<Json, number[]>;
  /** tables with an image: their ID column stays, emptied and narrowed (id-columns.ts) */
  emptied: Json[];
  keep: Array<{ end: number; id: string }>;
}

/**
 * The edits: every visible ID and ID column, then (from a copy without them) the answers whose ID would change
 * keep it, typed at the end of their text.
 */
async function planOf(run: PageRun, document: Json, before: Page): Promise<StripPlan | { problem: string }> {
  const content = contentOf(document);
  const found = idEdits(content, before.ids, firstTabId(document));
  if (found.problem !== null) return { problem: found.problem };
  const { deleted, emptied } = splitIdTables(idColumnTables(content, before.ids));
  const all: StripPlan = { edits: { ...found, ranges: [] }, tables: deleted, emptied, keep: [] };
  const after = await pageOf(run, applyRequests(document, batchOf(all, document)));
  if ('problem' in after) return { problem: `without its visible IDs: ${after.problem}` };
  return keepAnswers(all, before.ids, after.ids);
}

/** The plan with every answer whose ID would change keeping it (typed at the end of its text). */
export function keepAnswers(plan: StripPlan, before: Page['ids'], after: Page['ids']): StripPlan | { problem: string } {
  if (before.length !== after.length) return { problem: 'without its visible IDs the reader finds other answers' };
  const lost = new Set(
    before.flatMap((slot, i) => (slot.kind === 'opt' && slot.from === 'text' && after[i]?.id !== slot.id ? [i] : [])),
  );
  const keep = [...lost].map((i) => ({ end: before[i]?.end as number, id: before[i]?.id as string }));
  const deletes = plan.edits.deletes.filter((d) => !(lost.has(d.slot) && !d.cell));
  const typed = keep.filter((k) => plan.edits.deletes.some((d) => d.cell && before[d.slot]?.end === k.end));
  return { ...plan, edits: { ...plan.edits, deletes }, keep: typed };
}

/** The whole batch for a document: its requests, and the text styles Google drops put back (style-restore.ts). */
const batchOf = (plan: StripPlan, document: Json): unknown[] =>
  withStyleRestores(document, stripRequests(plan, firstTabId(document)), firstTabId(document));

/**
 * The batchUpdate requests, from the end of the document backwards: a request changes only indexes after its
 * own, so each one's indexes are still those of the document read. A table's column requests (at its start)
 * come after the edits inside it.
 */
export function stripRequests(plan: StripPlan, tabId: string | null): unknown[] {
  const tab = tabId === null ? {} : { tabId };
  const keyed: Array<[number, unknown[]]> = [
    ...plan.edits.deletes.map((d: IdDeletion): [number, unknown[]] => [d.startIndex, [deleteRequest(d)]]),
    ...plan.keep.map(({ end, id }): [number, unknown[]] => [
      end - 1,
      [{ insertText: { location: { index: end - 1, ...tab }, text: ` {#${id}}` } }],
    ]),
    ...[...plan.tables].map(([table, rows]): [number, unknown[]] => [
      table.startIndex as number,
      columnRequests(new Map([[table, rows]]), tabId),
    ]),
    ...plan.emptied.map((table): [number, unknown[]] => [table.startIndex as number, narrowRequests(table, tabId)]),
  ];
  return keyed.sort(([a], [b]) => b - a).flatMap(([, requests]) => requests);
}

/**
 * How a document's page differs from `before` other than by slide IDs, and which slide IDs changed: the slide
 * headings are compared in order, and the old IDs are put back in the Markdown before it is compiled.
 */
async function checkedChange(
  run: PageRun,
  before: Page,
  document: Json,
): Promise<{ change: string | null; renamed: Rename[] }> {
  const was = before.ids.filter((s) => s.kind === 'slide').map((s) => s.id ?? '');
  let renamed: Rename[] = [];
  const back = (markdown: string, ids: Page['ids']): string => {
    const now = ids.filter((s) => s.kind === 'slide').map((s) => s.id ?? '');
    if (now.length !== was.length) return markdown;
    renamed = now.flatMap((to, i) => (to !== was[i] ? [{ from: was[i] ?? '', to }] : []));
    return slideIdsReplaced(markdown, now, was);
  };
  const after = await pageOf(run, document, back);
  if (!('problem' in after) && after.ids.filter((s) => s.kind === 'slide').length !== was.length)
    return { change: 'the number of slides', renamed: [] };
  return { change: changeOf(before, after) ?? brokenLink(before, renamed), renamed };
}

/** A link of the page itself to a slide ID that changes (the rewritten compile cannot see it); null: none. */
export function brokenLink(before: Pick<Page, 'body'>, renamed: readonly Rename[]): string | null {
  const linked = renamed.find((r) => before.body.includes(`href="#${r.from}"`));
  return linked ? `a link to #${linked.from}, whose slide ID would become ${linked.to}` : null;
}

/** The Markdown with the k-th slide heading's `{#now[k]}` written `{#was[k]}`. */
export function slideIdsReplaced(markdown: string, now: readonly string[], was: readonly string[]): string {
  let k = 0;
  return markdown
    .split('\n')
    .map((line) => {
      const match = /^## .* \{#([A-Za-z][A-Za-z0-9_-]*)\}$/.exec(line);
      if (!match || k >= now.length || match[1] !== now[k]) return line;
      const out = `${line.slice(0, line.length - match[1].length - 4)} {#${was[k]}}`;
      k += 1;
      return out;
    })
    .join('\n');
}

const sameRenames = (a: readonly Rename[], b: readonly Rename[]): boolean => JSON.stringify(a) === JSON.stringify(b);

async function readLedger(file: string): Promise<Ledger> {
  const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (text === null) return { version: 1, documents: {} };
  const ledger = JSON.parse(text) as Ledger;
  if (ledger.version !== 1 || typeof ledger.documents !== 'object')
    throw new Error(`${file} is not a strip-ids ledger`);
  return ledger;
}

/** Records a stripped document (written at once, through a temporary file, so an interrupted run resumes). */
async function record(run: Run, target: StampTarget, revision: string, renamed: Rename[]): Promise<void> {
  const at = new Date(run.options.now?.() ?? Date.now()).toISOString();
  run.ledger.documents[target.id] = { label: target.label, revision, at, renamed };
  const file = run.options.ledger;
  await writeFile(`${file}.tmp`, `${JSON.stringify(run.ledger, null, 2)}\n`);
  await rename(`${file}.tmp`, file);
}
