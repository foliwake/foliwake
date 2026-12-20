// The tables of one source sync (docs/contracts/structured-content.md §5.5): each table file the live or the waiting
// code names is read once through the plugin, kept as a raw table beside the snapshot (`tables/<hex>.json`, never
// under `files/` or `media/`), charged against the snapshot budget, derived under each code and written to the store.
// Live code decides: a table, header, row, limit or store write it cannot use is an error of the sync. Waiting code
// never blocks live: its failures, thrown ones included, are warnings; only cancellation still stops the job.
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises';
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

const liveFirst = (a: TableRequest, b: TableRequest): number => Number(a.live === null) - Number(b.live === null);

class TableRead {
  readonly diagnostics: SourceDiagnostic[] = [];
  readonly derived: RoleVersion[] = [];
  readonly tables: Record<string, Digest> = {};
  private keptBytes = 0;
  private readonly kept = new Set<string>();

  constructor(
    readonly job: JobContext,
    private readonly plan: TablePlan,
    private readonly tmp: string,
    private readonly budget: SnapshotBudget,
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

  /** Keeps a raw table once per digest, charged against the snapshot budget; false when it does not fit. */
  async keep(request: TableRequest, table: RawTable): Promise<boolean> {
    const digest = tableDigest(table);
    if (!this.kept.has(digest)) {
      const bytes = tableBytes(table);
      if (this.budget.used() + this.keptBytes + bytes.byteLength > this.budget.max) {
        this.failRequest(
          request,
          'SOURCE_LIMIT_EXCEEDED',
          `the raw table does not fit the snapshot's ${this.budget.max} bytes`,
        );
        return false;
      }
      await mkdir(path.join(this.tmp, TABLES_DIR), { recursive: true });
      await writeFile(tableFile(this.tmp, digest), bytes);
      this.keptBytes += bytes.byteLength;
      this.kept.add(digest);
    }
    this.tables[request.path] = digest;
    return true;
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

function errorCode(error: unknown): string {
  return error instanceof TabularError ? error.code : 'COLLECTION_TABLE_INVALID';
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

/**
 * The raw table of a request and the request it serves: the union of both codes' columns; when that fails and the
 * live code alone would not, the live columns alone (the waiting failure is a warning). Null when the live code
 * cannot use the file.
 */
function tableOf(read: TableRead, request: TableRequest, bytes: Uint8Array, limits: TableLimits) {
  try {
    return { table: parsed(read.job, bytes, request, unionColumns(request), limits), served: request };
  } catch (error) {
    if (!(error instanceof TabularError)) throw error;
    if (request.live === null || request.waiting === null) {
      read.failRequest(request, error.code, error.message);
      return null;
    }
    const live = liveOnly(request);
    try {
      const table = parsed(read.job, bytes, live, request.live, limits);
      read.report('waiting', error.code, `${request.path}: ${error.message}; read with the live columns alone`);
      return { table, served: live };
    } catch (again) {
      if (!(again instanceof TabularError)) throw again;
      read.failRequest(live, errorCode(again), again.message);
      return null;
    }
  }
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

async function readOne(
  read: TableRead,
  session: CheckedSession,
  scanId: string,
  request: TableRequest,
  limits: TableLimits,
) {
  const result = await fileOf(read.job, session, scanId, request, limits.maxBytes);
  if (result.kind !== 'ready') {
    const code = result.kind === 'missing' ? 'COLLECTION_TABLE_MISSING' : result.diagnostic.code;
    read.failRequest(request, code, result.diagnostic.message);
    return;
  }
  const found = tableOf(read, request, result.bytes, limits);
  if (found === null) return;
  if (await read.keep(found.served, found.table)) read.deriveAll(found.served, found.table);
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
  for (const request of [...plan.requests].sort(liveFirst)) {
    if (!session.has('readTableFile')) {
      read.failRequest(request, 'COLLECTION_TABLE_UNSUPPORTED', `plugin "${job.source.plugin}" reads no table files`);
      continue;
    }
    await readIsolated(read, () => readOne(read, session, scan.scanId, request, limits), request);
  }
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

/**
 * A collection input is private: a page's media that holds one is refused (CONTENT_DATA_IS_COLLECTION_INPUT), so its
 * bytes never reach a selected snapshot's files/ nor a release's media/. The render refuses the link too; this
 * catches a plugin that offered the file anyway, and media kept from the base snapshot.
 */
export function reservedMediaProblems(job: JobContext, plan: TablePlan, written: ReadonlyMap<string, unknown>) {
  const reserved = new Set(plan.requests.map((request) => request.path));
  return [...written.keys()]
    .filter((file) => reserved.has(file))
    .map((file) => {
      const message = `${file} is the private table of a collection; it cannot be a page's media`;
      return diag(job.source, 'readMedia', 'CONTENT_DATA_IS_COLLECTION_INPUT', job.redact(message));
    });
}
