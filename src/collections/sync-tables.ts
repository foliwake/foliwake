// The tables of one source sync (docs/contracts/structured-content.md §5.5): each table file the live or the waiting
// code names is read once through the plugin, kept as a raw table beside the snapshot (`tables/<hex>.json`, never
// under `files/` or `media/`), charged against the snapshot budget, derived under each code and written to the store.
// Live code decides: a table, header, row, limit or store write it cannot use is an error of the sync. Waiting code
// never blocks live: its failures, thrown ones included, are warnings; only cancellation still stops the job.
import { copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type CollectionSite,
  type ColumnRequest,
  type Derived,
  derive,
  type RawTable,
  readTable,
  TABLE_LIMITS,
  type TableLimits,
  tableBytes,
  tableDigest,
  TabularError,
} from '@foliwake/tabular-core';

import type { Digest } from '../shared/canonical.js';
import type { CheckedSession } from '../sources/checked-session.js';
import { JobFailure } from '../sources/job-errors.js';
import type { SourceDiagnostic, TableFileResult } from '../sources/plugin-api.js';
import type { Baseline } from '../sources/scope-plan.js';
import { type JobContext, diag, operate } from '../sources/sync-job.js';
import { validateTableFileResult } from '../sources/validate.js';
import { type CodeRole, type RequestProblem, type TableRequest, unionColumns } from './requests.js';

/** The folder of a snapshot that holds its raw tables. */
export const TABLES_DIR = 'tables';

/** The requests of a sync, captured before its session opens (the plugin is told the paths in create()). */
export interface TablePlan {
  live: CollectionSite | null;
  waiting: CollectionSite | null;
  requests: TableRequest[];
  problems: RequestProblem[];
  /** Why the waiting code's collections could not be read. */
  codeProblems: string[];
}

/** A version derived by the sync, with the code it was derived for. */
export interface RoleVersion {
  role: CodeRole;
  derived: Derived;
}

export interface TablesOutcome {
  /** Source path → table digest: the snapshot manifest's `tables`. */
  tables: Record<string, Digest>;
  diagnostics: SourceDiagnostic[];
  derived: RoleVersion[];
  /** True when the tables were kept from the base snapshot (a scoped sync). */
  kept?: boolean;
}

/** The snapshot budget the raw tables share with the pages and media of the sync. */
export interface SnapshotBudget {
  used(): number;
  max: number;
}

const WAITING = 'the code waiting in preview';

/** The file of a raw table in a snapshot folder. */
export function tableFile(snapshotDir: string, digest: string): string {
  return path.join(snapshotDir, TABLES_DIR, `${digest.slice('sha256:'.length)}.json`);
}

class TableRead {
  readonly diagnostics: SourceDiagnostic[] = [];
  readonly derived: RoleVersion[] = [];
  readonly tables: Record<string, Digest> = {};
  private keptBytes = 0;
  private readonly kept = new Map<string, number>();

  constructor(
    readonly job: JobContext,
    private readonly plan: TablePlan,
    private readonly tmp: string,
    readonly budget: SnapshotBudget,
  ) {}

  report(role: CodeRole, code: string, message: string): void {
    const severity = role === 'live' ? 'error' : 'warning';
    const text = role === 'live' ? message : `${WAITING}: ${message}`;
    this.diagnostics.push(diag(this.job.source, 'readTableFile', code, this.job.redact(text), { severity }));
  }

  /** A failure of a request: an error for each live collection, a warning for each waiting one. */
  failRequest(request: TableRequest, code: string, message: string): void {
    for (const role of new Set(request.wanted.map((w) => w.role))) {
      const names = request.wanted.filter((w) => w.role === role).map((w) => w.name);
      this.report(role, code, `collection ${names.join(', ')}: ${request.path}: ${message}`);
    }
  }

  /** Bytes the snapshot can still take: its budget less pages, media and the tables kept so far. */
  room(): number {
    return this.budget.max - this.budget.used() - this.keptBytes;
  }

  /** Keeps a raw table once per digest for `file`; false (and nothing kept) when it would pass `room`. */
  async keep(file: string, table: RawTable, room = this.room()): Promise<boolean> {
    const digest = tableDigest(table);
    if (!this.kept.has(digest)) {
      const bytes = tableBytes(table);
      if (bytes.byteLength > room) return false;
      await mkdir(path.join(this.tmp, TABLES_DIR), { recursive: true });
      await writeFile(tableFile(this.tmp, digest), bytes);
      this.keptBytes += bytes.byteLength;
      this.kept.set(digest, bytes.byteLength);
    }
    this.tables[file] = digest;
    return true;
  }

  /** The bytes replacing the table of `file` frees: none while another path keeps the same table. */
  freedBy(file: string): number {
    const digest = this.tables[file]!;
    const shared = Object.entries(this.tables).some(([other, d]) => other !== file && d === digest);
    return shared ? 0 : this.kept.get(digest)!;
  }

  /** Drops the table of `file`, and its bytes when no other path keeps it. */
  async release(file: string): Promise<void> {
    const digest = this.tables[file]!;
    const freed = this.freedBy(file);
    delete this.tables[file];
    if (freed === 0) return;
    await rm(tableFile(this.tmp, digest), { force: true });
    this.keptBytes -= freed;
    this.kept.delete(digest);
  }

  deriveAll(request: TableRequest, table: RawTable): void {
    for (const wanted of request.wanted) {
      const site = this.plan[wanted.role]!;
      const collection = site.collections.get(wanted.name)!;
      try {
        const options = { signal: this.job.controller.signal };
        const derived = derive(table, site.models.get(collection.model)!, collection, options);
        this.derived.push({ role: wanted.role, derived });
      } catch (error) {
        if (!(error instanceof TabularError)) throw error;
        this.report(wanted.role, error.code, `collection ${wanted.name}: ${error.message}`);
      }
    }
  }
}

/** The request as the live code alone makes it. */
function liveOnly(request: TableRequest): TableRequest {
  return { ...request, waiting: null, wanted: request.wanted.filter((w) => w.role === 'live') };
}

function parsed(
  job: JobContext,
  bytes: Uint8Array,
  request: TableRequest,
  columns: ColumnRequest[],
  limits: TableLimits,
) {
  return readTable(bytes, request.format, columns, limits, { signal: job.controller.signal });
}

/** A shared table whose union with the waiting code's columns is kept only if the budget allows (pass 2). */
interface Upgrade {
  request: TableRequest;
  union: RawTable;
}

/** What a request kept, and for which codes: the live columns alone, or every column it asked. */
interface Kept {
  table: RawTable;
  served: TableRequest;
}

interface Work {
  kept: Map<string, Kept>;
  upgrades: Upgrade[];
}

/** The raw table of `columns`, or the refusal of the file (a TabularError, returned). */
function parseFor(
  read: TableRead,
  request: TableRequest,
  bytes: Uint8Array,
  columns: ColumnRequest[],
  limits: TableLimits,
) {
  try {
    return parsed(read.job, bytes, request, columns, limits);
  } catch (error) {
    if (!(error instanceof TabularError)) throw error;
    return error;
  }
}

function noRoom(read: TableRead): string {
  return `the raw table does not fit the snapshot's ${read.budget.max} bytes`;
}

/**
 * Pass 1, a request of the live code: its live columns alone are read and kept first, so no waiting column can take
 * the room a live table needs. A shared request also prepares its union for pass 2.
 */
async function keepLive(read: TableRead, request: TableRequest, bytes: Uint8Array, limits: TableLimits, work: Work) {
  const live = liveOnly(request);
  const table = parseFor(read, live, bytes, request.live!, limits);
  if (table instanceof TabularError) return read.failRequest(live, table.code, table.message);
  if (!(await read.keep(request.path, table))) return read.failRequest(live, 'SOURCE_LIMIT_EXCEEDED', noRoom(read));
  work.kept.set(request.path, { table, served: live });
  if (request.waiting === null) return;
  const union = parseFor(read, request, bytes, unionColumns(request), limits);
  if (union instanceof TabularError) {
    read.report('waiting', union.code, `${request.path}: ${union.message}; read with the live columns alone`);
    return;
  }
  work.upgrades.push({ request, union });
}

/** Pass 2: a shared table becomes the union only when the room left after every live table allows it. */
async function upgrade(read: TableRead, { request, union }: Upgrade, work: Work): Promise<void> {
  const room = read.room() + read.freedBy(request.path);
  const live = work.kept.get(request.path)!;
  await read.release(request.path);
  if (await read.keep(request.path, union, room)) {
    work.kept.set(request.path, { table: union, served: request });
    return;
  }
  // The live table goes back into the room it just freed.
  await read.keep(request.path, live.table, Number.POSITIVE_INFINITY);
  const why = `${noRoom(read)} with the columns of the waiting code too; read with the live columns alone`;
  read.report('waiting', 'SOURCE_LIMIT_EXCEEDED', `${request.path}: ${why}`);
}

/** Pass 3: a table only the waiting code names, in the room that is left. */
async function keepWaiting(read: TableRead, request: TableRequest, bytes: Uint8Array, limits: TableLimits, work: Work) {
  const table = parseFor(read, request, bytes, unionColumns(request), limits);
  if (table instanceof TabularError) return read.failRequest(request, table.code, table.message);
  if (!(await read.keep(request.path, table))) return read.failRequest(request, 'SOURCE_LIMIT_EXCEEDED', noRoom(read));
  work.kept.set(request.path, { table, served: request });
}

async function fileOf(
  job: JobContext,
  session: CheckedSession,
  scanId: string,
  request: TableRequest,
  maxBytes: number,
) {
  const ask = { scanId, path: request.path, maxBytes };
  return operate<TableFileResult>(
    job,
    'readTableFile',
    (op) => session.call('readTableFile', [ask, op]),
    (value) => validateTableFileResult(value, request.path),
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

/** Versions go to the store before anything is selected; a waiting version that cannot be written is a warning. */
async function writeVersions(read: TableRead): Promise<void> {
  const write = read.job.options.collectionVersions;
  if (!write) return;
  for (const { role, derived } of read.derived) {
    try {
      await write(derived);
    } catch (error) {
      if (role === 'live' || read.job.controller.signal.aborted) throw error;
      const why = error instanceof Error ? error.message : String(error);
      read.report('waiting', 'COLLECTION_VERSION_UNWRITTEN', `version ${derived.version.id} was not stored: ${why}`);
    }
  }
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
    if (bytes !== null) await keepLive(read, request, bytes, limits, work);
  }
  for (const pending of work.upgrades) await upgrade(read, pending, work);
  for (const request of readable.filter((r) => r.live === null)) {
    const run = async () => {
      const bytes = await bytesOf(read, session, scan.scanId, request, limits);
      if (bytes !== null) await keepWaiting(read, request, bytes, limits, work);
    };
    await readIsolated(read, run, request);
  }
  for (const { table, served } of work.kept.values()) read.deriveAll(served, table);
  await writeVersions(read);
  return { tables: read.tables, diagnostics: read.diagnostics, derived: read.derived };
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
  return { tables: { ...tables }, diagnostics: [], derived: [], kept: true };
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
