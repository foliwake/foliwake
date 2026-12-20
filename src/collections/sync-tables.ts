// The tables of one source sync (docs/contracts/structured-content.md §5.5): each table file the live or the waiting
// code names is read once through the plugin, kept as a raw table beside the snapshot (`tables/<hex>.json`, never
// under `files/` or `media/`), charged against the snapshot budget, derived under each code and written to the store.
// Live code decides: a table, header, row, limit or store write it cannot use is an error of the sync. Waiting code
// never blocks live: its failures, thrown ones included, are warnings; only cancellation still stops the job.
import { copyFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { bytesDigest, TABLE_LIMITS, type TableLimits } from '@foliwake/tabular-core';

import type { CheckedSession } from '../sources/checked-session.js';
import { JobFailure } from '../sources/job-errors.js';
import type { TableFileResult } from '../sources/plugin-api.js';
import type { Baseline } from '../sources/scope-plan.js';
import { type JobContext, operate } from '../sources/sync-job.js';
import { validateTableFileResult } from '../sources/validate.js';
import type { TableRequest } from './requests.js';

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

async function fileOf(
  job: JobContext,
  session: CheckedSession,
  scanId: string,
  request: TableRequest,
  maxBytes: number,
) {
  const ask = { scanId, path: request.path, maxBytes };
  // A request only the waiting code makes spends the waiting code's requests, never the job's (sync-job.ts).
  const budget = request.live === null ? 'waiting' : 'job';
  return operate<TableFileResult>(
    job,
    'readTableFile',
    (op) => session.call('readTableFile', [ask, op]),
    (value) => validateTableFileResult(value, request.path),
    budget,
  );
}

/** The bytes of a request's table file, or null (reported) when the plugin has none. */
async function bytesOf(
  read: TableRead,
  session: CheckedSession,
  scanId: string,
  request: TableRequest,
  limits: TableLimits,
) {
  const result = await fileOf(read.job, session, scanId, request, limits.maxBytes);
  if (result.kind === 'ready') return result.bytes;
  const code = result.kind === 'missing' ? 'COLLECTION_TABLE_MISSING' : result.diagnostic.code;
  read.failRequest(request, code, result.diagnostic.message);
  return null;
}

/**
 * A request only the waiting code makes cannot stop the sync: a thrown failure (a plugin error, a limit of the
 * operation) is a warning. Cancellation and the job's time limit still stop it.
 */
async function readIsolated(read: TableRead, run: () => Promise<void>, request: TableRequest): Promise<void> {
  if (request.live !== null) return run();
  try {
    await run();
  } catch (error) {
    if (read.job.controller.signal.aborted) throw error;
    const code = error instanceof JobFailure ? error.code : 'COLLECTION_TABLE_INVALID';
    read.failRequest(request, code, error instanceof Error ? error.message : String(error));
  }
}

function planProblems(read: TableRead, plan: TablePlan): void {
  for (const problem of plan.problems) {
    read.report(problem.role, 'COLLECTION_TABLE_INVALID', `collection ${problem.collection}: ${problem.message}`);
  }
  for (const message of plan.codeProblems) read.report('waiting', 'COLLECTION_CONFIG_INVALID', message);
}

/** Reads, keeps, derives and stores the tables of a sync. The session must be open, with `scanId` its scan. */
export async function acquireTables(
  job: JobContext,
  session: CheckedSession,
  scan: { scanId: string; tmp: string; budget: SnapshotBudget },
  plan: TablePlan,
): Promise<TablesOutcome> {
  const read = new TableRead(job, plan, scan.tmp, scan.budget);
  planProblems(read, plan);
  const limits = job.options.tableLimits ?? TABLE_LIMITS;
  const work: Work = { kept: new Map(), upgrades: [] };
  const readable = plan.requests.filter((request) => {
    if (session.has('readTableFile')) return true;
    read.failRequest(request, 'COLLECTION_TABLE_UNSUPPORTED', `plugin "${job.source.plugin}" reads no table files`);
    return false;
  });
  for (const request of readable.filter((r) => r.live !== null)) {
    const bytes = await bytesOf(read, session, scan.scanId, request, limits);
    if (bytes !== null) await keepLive(read, request, bytes, limits, work, bytesDigest(bytes));
  }
  await job.options.tableSeams?.beforeUnions?.();
  // The second read of a shared file is for the waiting code alone: it spends the waiting code's requests.
  const refetch = async (request: TableRequest) => {
    const result = await fileOf(job, session, scan.scanId, { ...request, live: null }, limits.maxBytes);
    if (result.kind !== 'ready') throw new Error(result.diagnostic.message);
    return result.bytes;
  };
  for (const pending of work.upgrades) await upgrade(read, pending, work, refetch);
  for (const request of readable.filter((r) => r.live === null)) {
    const run = async () => {
      const bytes = await bytesOf(read, session, scan.scanId, request, limits);
      if (bytes !== null) await keepWaiting(read, request, bytes, limits, work);
    };
    await readIsolated(read, run, request);
  }
  await deriveKept(read, work);
  return { tables: read.tables, diagnostics: read.diagnostics, versions: read.versions };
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
  return { tables: { ...tables }, diagnostics: [], versions: [], kept: true };
}

/** The final snapshot a sync would select: its files (path → digest), its tables, and the budget. */
export interface FinalSnapshot {
  tmp: string;
  files: Readonly<Record<string, unknown>>;
  tables: TablesOutcome;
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
  const reserved = new Set(job.tables?.requests.map((request) => request.path) ?? []);
  const input = Object.keys(final.files).find((file) => reserved.has(file));
  if (input !== undefined) {
    const why = `${job.redact(input)} is the private table of a collection; it cannot be a page's media`;
    throw new JobFailure('CONTENT_DATA_IS_COLLECTION_INPUT', why, 'rejected');
  }
  let bytes = 0;
  for (const file of Object.keys(final.files)) bytes += await sizeOf(path.join(final.tmp, 'files', ...file.split('/')));
  for (const digest of new Set(Object.values(final.tables.tables))) bytes += await sizeOf(tableFile(final.tmp, digest));
  if (bytes > final.max) {
    throw new JobFailure('SOURCE_LIMIT_EXCEEDED', `the snapshot with its tables has ${bytes} bytes, over ${final.max}`);
  }
}
