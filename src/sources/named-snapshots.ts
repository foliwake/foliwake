// The source snapshots that the publisher's state database still needs (snapshot-gc.ts): those the pages of the
// live release and of the current preview were prepared from, and those of operations that have not finished.
// A finished operation of the past is no reason by itself.
//
// A release entry does not say which snapshot its page came from; the operation that prepared the page does
// (`inputs`). So live is followed back from its newest operation, release by release, until every live page has met
// the publication that made it. Where the chain meets a release this database does not know (a restored backup),
// nothing older can be ruled out: every older live operation counts.
import type { DatabaseSync } from 'node:sqlite';

export interface NamedSnapshots {
  live: Set<string>;
  preview: Set<string>;
  /** Named by an operation that has not finished: it runs, or recovery settles it. */
  unfinished: Set<string>;
}

type Inputs = Record<string, { snapshot?: unknown }> | null;

/** A page the current preview keeps, and the operation that prepared it (null: not recorded here). */
type KeptPage = { page_id: string; prepared_by: { operation: string } | null };

interface LiveOperation {
  kind: string;
  release: string;
  /** The live release it replaced; null: it made release 1, or did not record it. */
  base: string | null;
  isFirst: boolean;
  rollbackTo: string | null;
  /** Migration: the preview release it made live. */
  reviewed: string | null;
  pages: string[];
  inputs: Inputs;
}

interface PreviewOperation {
  /** The pages it prepared. */
  pages: string[];
  inputs: Inputs;
  kept: KeptPage[];
}

const COMMITTED = "('committed', 'invalidation_pending', 'done')";
/** An unknown state counts as not finished. */
const FINISHED = "('committed', 'invalidation_pending', 'done', 'failed', 'conflict', 'superseded', 'noop')";

// One JSON list per row: the body is parsed once, by SQLite, and its page entries never reach this process.
const LIVE_FACTS =
  "json_extract(intent, '$.target.site_release', '$.base.site_release', '$.init', '$.rollback_to', " +
  "'$.migration.preview', '$.pages', '$.inputs')";
const LIVE_OPERATIONS = `SELECT rowid AS id, kind, ${LIVE_FACTS} AS facts FROM operations
  WHERE kind != 'preview' AND state IN ${COMMITTED} AND json_extract(intent, '$.target.site_release') IS NOT NULL
  ORDER BY json_extract(intent, '$.target.generation') DESC, rowid DESC`;

// Recovery found live releases that this database does not know, after the operation `rowid`.
const UNKNOWN_SINCE = `SELECT 1 FROM operations
  WHERE kind = 'recovery_purge' AND rowid > ? AND json_extract(intent, '$.reconciled_through') IS NOT NULL LIMIT 1`;

const PREVIEW_FACTS = "json_extract(intent, '$.pages', '$.inputs', '$.retained', '$.unpreview') AS facts";
const CURRENT_PREVIEW = `SELECT ${PREVIEW_FACTS} FROM operations
  WHERE kind = 'preview' AND state IN ${COMMITTED}
  ORDER BY json_extract(intent, '$.target.generation') DESC, created_at DESC, rowid DESC LIMIT 1`;
// The condition is written as the index of preview releases has it (src/publish/db-schema.ts).
const PREVIEW_OF_RELEASE = `SELECT ${PREVIEW_FACTS} FROM operations
  WHERE kind = 'preview' AND json_extract(intent, '$.target.site_release') = ? AND state IN ${COMMITTED}
  ORDER BY created_at DESC, rowid DESC LIMIT 1`;

const INPUTS_OF = "SELECT json_extract(intent, '$.inputs') AS inputs FROM operations WHERE operation_id = ?";
const UNFINISHED = `SELECT json_extract(intent, '$.inputs') AS inputs FROM operations WHERE state NOT IN ${FINISHED}`;

const parsed = (text: unknown): unknown => (typeof text === 'string' ? JSON.parse(text) : null);
const listOf = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function addInputs(into: Set<string>, inputs: Inputs): void {
  for (const input of Object.values(inputs ?? {})) {
    if (typeof input?.snapshot === 'string') into.add(input.snapshot);
  }
}

function hasOperations(db: DatabaseSync): boolean {
  const table = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'operations'";
  return db.prepare(table).get() !== undefined;
}

// ---------------------------------------------------------------- the preview

function toPreview(row: Record<string, unknown> | undefined): PreviewOperation | null {
  if (row === undefined) return null;
  const [pages, inputs, kept, unpreview] = listOf<unknown>(parsed(row.facts));
  // A page taken out of the preview is among its pages too, but nothing was prepared for it.
  const out = new Set(listOf<string>(unpreview));
  const prepared = listOf<string>(pages).filter((page) => !out.has(page));
  return { pages: prepared, inputs: (inputs ?? null) as Inputs, kept: listOf<KeptPage>(kept) };
}

/** What a preview was built from: its own inputs, and those of the operations that prepared the pages it kept. */
function addPreview(db: DatabaseSync, into: Set<string>, preview: PreviewOperation): void {
  addInputs(into, preview.inputs);
  const preparing = new Set(preview.kept.flatMap((page) => page.prepared_by?.operation ?? []));
  const inputsOf = db.prepare(INPUTS_OF);
  for (const operation of preparing) addInputs(into, parsed(inputsOf.get(operation)?.inputs) as Inputs);
}

// ---------------------------------------------------------------- live

/** The live pages whose publication the walk has not met yet. */
class OpenPages {
  readonly #met = new Set<string>();
  /** The pages live had at the newest migration met so far; null: none met, any page may still be open. */
  #only: Set<string> | null = null;

  has(page: string): boolean {
    return !this.#met.has(page) && (this.#only === null || this.#only.has(page));
  }

  meet(pages: readonly string[]): void {
    for (const page of pages) this.#met.add(page);
  }

  /** Live had exactly these pages at this point of the chain. */
  limitTo(pages: readonly string[]): void {
    this.#only = new Set(pages.filter((page) => this.has(page)));
  }

  areAllMet(): boolean {
    return this.#only !== null && [...this.#only].every((page) => this.#met.has(page));
  }
}

function toLive(row: Record<string, unknown>): LiveOperation {
  const [release, base, init, rollbackTo, reviewed, pages, inputs] = listOf<unknown>(parsed(row.facts));
  return {
    kind: String(row.kind),
    release: String(release),
    base: textOf(base),
    isFirst: Boolean(init),
    rollbackTo: textOf(rollbackTo),
    reviewed: textOf(reviewed),
    pages: listOf<string>(pages),
    inputs: (inputs ?? null) as Inputs,
  };
}

function reviewedPreview(db: DatabaseSync, operation: LiveOperation): PreviewOperation | null {
  return operation.reviewed === null ? null : toPreview(db.prepare(PREVIEW_OF_RELEASE).get(operation.reviewed));
}

/** Everything the operation was built from, whichever of its pages are still live. */
function addOperation(db: DatabaseSync, into: Set<string>, operation: LiveOperation): void {
  addInputs(into, operation.inputs);
  const reviewed = reviewedPreview(db, operation);
  if (reviewed) addPreview(db, into, reviewed);
}

/** The operation's snapshots when it made a page that is still live; its pages are met from here on. */
function visit(db: DatabaseSync, into: Set<string>, operation: LiveOperation, open: OpenPages): void {
  if (operation.kind === 'unpublish') return open.meet(operation.pages);
  if (operation.kind === 'content_publish') {
    if (operation.pages.some((page) => open.has(page))) addInputs(into, operation.inputs);
    return open.meet(operation.pages);
  }
  if (operation.kind !== 'site_migration') return; // code alone, or a rollback: it prepared no page
  open.limitTo(operation.pages);
  const reviewed = reviewedPreview(db, operation);
  if (reviewed === null) return;
  const recorded = reviewed.kept.filter((page) => page.prepared_by !== null).map((page) => page.page_id);
  const made = [...reviewed.pages, ...recorded];
  if (made.some((page) => open.has(page))) addPreview(db, into, reviewed);
  open.meet(made);
}

/** The release whose pages live had before this operation, or, after a full rollback, has again. */
const releaseBehind = (operation: LiveOperation): string | null =>
  operation.kind === 'rollback_full' ? operation.rollbackTo : operation.base;

/** `operations`: the committed live operations, newest first. */
function followLive(db: DatabaseSync, into: Set<string>, operations: readonly LiveOperation[]): void {
  const indexOf = new Map(operations.map((operation, index) => [operation.release, index]));
  const open = new OpenPages();
  let index = 0;
  for (;;) {
    const operation = operations[index]!;
    visit(db, into, operation, open);
    if (operation.isFirst || open.areAllMet()) return;
    const behind = indexOf.get(releaseBehind(operation) ?? '');
    // A release this database does not know. One that is not older cannot be either: the chain only goes back.
    if (behind === undefined || behind <= index) break;
    index = behind;
  }
  for (const older of operations.slice(index + 1)) addOperation(db, into, older);
}

function addLive(db: DatabaseSync, into: Set<string>): void {
  const rows = db.prepare(LIVE_OPERATIONS).all();
  if (rows.length === 0) return;
  const operations = rows.map(toLive);
  const isUnknownSince = db.prepare(UNKNOWN_SINCE).get(rows[0]!.id as number) !== undefined;
  if (isUnknownSince) for (const operation of operations) addOperation(db, into, operation);
  else followLive(db, into, operations);
}

/** An unreadable operation throws: what it names is not known, so nothing may be removed. */
export function namedSnapshots(db: DatabaseSync): NamedSnapshots {
  const named: NamedSnapshots = { live: new Set(), preview: new Set(), unfinished: new Set() };
  if (!hasOperations(db)) return named;
  addLive(db, named.live);
  const preview = toPreview(db.prepare(CURRENT_PREVIEW).get());
  if (preview) addPreview(db, named.preview, preview);
  for (const row of db.prepare(UNFINISHED).all()) addInputs(named.unfinished, parsed(row.inputs) as Inputs);
  return named;
}
