// The tables of one source sync (docs/contracts/structured-content.md §5.5): each table file the live, the waiting or
// the prepared code (`sync --code`) names is read once through the plugin, kept as a raw table beside the snapshot
// (`tables/<hex>.json`, never under `files/` or `media/`), charged against the snapshot budget, derived under each
// code and written to the store. Live code decides: a table, header, row, limit or store write it cannot use is an
// error of the sync. Other code never blocks live: its failures, thrown ones included, are warnings; only
// cancellation still stops the job.
import { copyFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { bytesDigest, type ColumnRequest, TABLE_LIMITS, type TableLimits } from '@foliwake/tabular-core';

import type { CheckedSession } from '../sources/checked-session.js';
import { JobFailure } from '../sources/job-errors.js';
import type { TableFileResult } from '../sources/plugin-api.js';
import type { Baseline } from '../sources/scope-plan.js';
import { type JobContext, operate } from '../sources/sync-job.js';
import { validateTableFileResult } from '../sources/validate-table.js';
import { tableLabel, type TableRequest, unionColumns } from './requests.js';
import { InputFailure, problemOf, type TableInput, tabOf } from './sheet-input.js';

import {
  type RoleVersion,
  type SnapshotBudget,
  TABLES_DIR,
  TableRead,
  type TablePlan,
  type TablesOutcome,
  tableFile,
} from './table-read.js';
import { deriveKept, keepLive, keepWaiting, upgrade, type Work } from './table-passes.js';

export { TABLES_DIR, tableFile };
export type { RoleVersion, SnapshotBudget, TablePlan, TablesOutcome };

export async function fileOf(
  job: JobContext,
  session: CheckedSession,
  scanId: string,
  request: TableRequest,
  maxBytes: number,
): Promise<TableInput> {
  const ask = { scanId, path: request.path, maxBytes };
  // A request live code does not make spends the waiting code's requests, never the job's (sync-job.ts).
  const budget = request.live === null ? 'waiting' : 'job';
  return operate<TableFileResult>(
    job,
    'readTableFile',
    (op) => session.call('readTableFile', [ask, op]),
    (value) => validateTableFileResult(value, request.path),
    budget,
  );
}

/** A table's input: a file's bytes, or a Sheet tab's typed table read with `columns` (sheet-input.ts). */
function inputOf(
  job: JobContext,
  session: CheckedSession,
  scan: { scanId: string; limits: TableLimits },
  request: TableRequest,
  columns: ColumnRequest[],
): Promise<TableInput> {
  if (request.format === 'sheet') return tabOf(job, session, scan, request, columns);
  return fileOf(job, session, scan.scanId, request, scan.limits.maxBytes);
}

/** The input of a request (its file, or its tab with `columns`), or null (reported) when the plugin has none. */
async function bytesOf(
  read: TableRead,
  session: CheckedSession,
  scan: { scanId: string; limits: TableLimits; pin?: string | null },
  request: TableRequest,
  columns: ColumnRequest[],
) {
  const result = await inputOf(read.job, session, scan, request, columns);
  if (request.redirect && result.kind === 'ready' && result.revision && scan.pin && result.revision !== scan.pin) {
    read.failRequest(request, 'SOURCE_INVALID_OUTPUT', 'The table revision differs from the scan revision.');
    return null;
  }
  if (result.kind === 'ready') return { bytes: result.bytes, marked: result.revision !== null };
  const { code, message, detail } = problemOf(result);
  read.failRequest(request, code, message, detail);
  return null;
}

/**
 * A request live code does not make cannot stop the sync: a thrown failure (a plugin error, a limit of the
 * operation) is a warning. Cancellation and the job's time limit still stop it.
 */
async function readIsolated(read: TableRead, run: () => Promise<void>, request: TableRequest): Promise<void> {
  if (request.live !== null) return run();
  try {
    await run();
  } catch (error) {
    if (read.job.controller.signal.aborted) throw error;
    const code = error instanceof JobFailure ? error.code : 'COLLECTION_TABLE_INVALID';
    const detail = error instanceof JobFailure ? { retryable: error.retryable, retryAfterMs: error.retryAfterMs } : {};
    read.failRequest(request, code, error instanceof Error ? error.message : String(error), detail);
  }
}

/**
 * The Sheet tabs kept from a read without a revision marker (§5.6 fallback): each is identified by its digest alone
 * and no consistency of its read is claimed. A warning per kept tab, whichever read was kept; their keys go into
 * the snapshot manifest.
 */
function unmarkedTabs(read: TableRead, work: Work): string[] {
  const why = 'the source gave no revision for it; it is identified by its digest, and the read is not checked';
  const keys: string[] = [];
  for (const [key, kept] of work.kept) {
    if (kept.served.format !== 'sheet' || kept.marked !== false) continue;
    read.note('SOURCE_REVISION_MISSING', `${tableLabel(kept.served)}: ${why} against a revision`);
    keys.push(key);
  }
  return keys.sort();
}

/** Records whether the read kept for `request` had a revision marker. */
function markKept(work: Work, request: TableRequest, marked: boolean): void {
  const kept = work.kept.get(request.key);
  if (kept) kept.marked = marked;
}

/** Whether the plugin reads this kind of table: a file (`readTableFile`) or a Sheet tab (`readTable`). */
function readableBy(read: TableRead, session: CheckedSession, request: TableRequest): boolean {
  const sheet = request.format === 'sheet';
  if (session.has(sheet ? 'readTable' : 'readTableFile')) return true;
  const what = sheet ? 'Google Sheets' : 'table files';
  read.failRequest(request, 'COLLECTION_TABLE_UNSUPPORTED', `plugin "${read.job.source.plugin}" reads no ${what}`);
  return false;
}

function planProblems(read: TableRead, plan: TablePlan): void {
  for (const problem of plan.problems) {
    read.report(problem.role, 'COLLECTION_TABLE_INVALID', `collection ${problem.collection}: ${problem.message}`);
  }
  for (const { role, message } of plan.codeProblems) read.report(role, 'COLLECTION_CONFIG_INVALID', message);
}

/** Reads, keeps, derives and stores the tables of a sync. The session must be open, with `scanId` its scan. */
export async function acquireTables(
  job: JobContext,
  session: CheckedSession,
  scan: { scanId: string; tmp: string; budget: SnapshotBudget; revision?: string | null; consistency?: string },
  plan: TablePlan,
): Promise<TablesOutcome> {
  const read = new TableRead(job, plan, scan.tmp, scan.budget);
  planProblems(read, plan);
  const limits = job.options.tableLimits ?? TABLE_LIMITS;
  const work: Work = { kept: new Map(), upgrades: [] };
  const readable = plan.requests.filter((request) => readableBy(read, session, request));
  const pin = scan.consistency === 'immutable-revision' ? (scan.revision ?? null) : null;
  const reading = { scanId: scan.scanId, limits, pin };
  for (const request of readable.filter((r) => r.live !== null)) {
    const input = await bytesOf(read, session, reading, request, request.live!);
    if (input === null) continue;
    await keepLive(read, request, input.bytes, limits, work, bytesDigest(input.bytes));
    markKept(work, request, input.marked);
  }
  await job.options.tableSeams?.beforeUnions?.();
  // The second read of a shared table is for the waiting code alone: it spends the waiting code's requests.
  const refetch = async (request: TableRequest) => {
    const result = await inputOf(job, session, reading, { ...request, live: null }, unionColumns(request));
    if (result.kind !== 'ready') throw new InputFailure(problemOf(result));
    if (request.redirect && pin && result.revision && result.revision !== pin) {
      throw new Error('The table revision differs from the scan revision.');
    }
    return { bytes: result.bytes, marked: result.revision !== null };
  };
  for (const pending of work.upgrades) await upgrade(read, pending, work, refetch);
  for (const request of readable.filter((r) => r.live === null)) {
    const run = async () => {
      const input = await bytesOf(read, session, reading, request, unionColumns(request));
      if (input === null) return;
      await keepWaiting(read, request, input.bytes, limits, work);
      markKept(work, request, input.marked);
    };
    await readIsolated(read, run, request);
  }
  const unmarked = unmarkedTabs(read, work);
  await deriveKept(read, work);
  const { tables, diagnostics, versions } = read;
  return { tables, diagnostics, versions, ...(unmarked.length > 0 ? { unmarked } : {}) };
}

/** A sync that read only named items keeps the raw tables of its base snapshot, charged against its budget. */
export async function keepBaseTables(baseline: Baseline, tmp: string, budget: SnapshotBudget): Promise<TablesOutcome> {
  const tables = baseline.manifest.tables ?? {};
  const baseDir = path.dirname(baseline.filesDir);
  let bytes = 0;
  if (Object.keys(tables).length > 0) await mkdir(path.join(tmp, TABLES_DIR), { recursive: true });
  for (const digest of new Set(Object.values(tables))) {
    bytes += (await stat(tableFile(baseDir, digest))).size;
    if (budget.used() + bytes > budget.max) {
      throw new JobFailure('SOURCE_LIMIT_EXCEEDED', `the snapshot with its kept tables exceeds ${budget.max} bytes`);
    }
    await copyFile(tableFile(baseDir, digest), tableFile(tmp, digest));
  }
  const unmarked = baseline.manifest.tables_without_revision;
  return { tables: { ...tables }, diagnostics: [], versions: [], kept: true, ...(unmarked ? { unmarked } : {}) };
}

/** The final snapshot a sync would select: its files (path → digest), its tables, and the budget. */
export interface FinalSnapshot {
  tmp: string;
  files: Readonly<Record<string, unknown>>;
  tables: TablesOutcome | null;
  max: number;
}

async function sizeOf(file: string): Promise<number> {
  return (await stat(file)).size;
}

/**
 * The last check before selection, after the link closure read every page it needed: no file of the snapshot is a
 * collection input (CONTENT_DATA_IS_COLLECTION_INPUT: a page's media never holds one, whichever way it came), and its
 * files with its distinct raw tables fit `maxSnapshotBytes` (SOURCE_LIMIT_EXCEEDED).
 */
export async function checkFinalSnapshot(job: JobContext, final: FinalSnapshot): Promise<void> {
  const files = job.tables?.requests.filter((request) => request.format !== 'sheet') ?? [];
  const reserved = new Set(files.map((request) => request.path));
  const input = Object.keys(final.files).find((file) => reserved.has(file) || job.documents?.rootOf(file));
  if (input !== undefined) {
    const why = `${job.redact(input)} is a private collection input; it cannot be a page's media`;
    throw new JobFailure('CONTENT_DATA_IS_COLLECTION_INPUT', why, 'rejected');
  }
  let bytes = 0;
  for (const file of Object.keys(final.files)) bytes += await sizeOf(path.join(final.tmp, 'files', ...file.split('/')));
  for (const digest of new Set(Object.values(final.tables?.tables ?? {})))
    bytes += await sizeOf(tableFile(final.tmp, digest));
  if (bytes > final.max) {
    throw new JobFailure('SOURCE_LIMIT_EXCEEDED', `the snapshot with its tables has ${bytes} bytes, over ${final.max}`);
  }
}
