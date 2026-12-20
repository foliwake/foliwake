// The tables of one source sync (docs/contracts/structured-content.md §5.5): each table file the live or the waiting
// code names is read once through the plugin, kept as a raw table beside the snapshot (`tables/<hex>.json`, never
// under `files/` or `media/`), and derived under each code. Live code decides: a table, header, row or limit it
// cannot use is an error of the sync. Waiting code never blocks live: its failures are warnings.
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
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
  /** Why a code's collections could not be read. */
  codeProblems: string[];
}

export interface TablesOutcome {
  /** Source path → table digest: the snapshot manifest's `tables`. */
  tables: Record<string, Digest>;
  diagnostics: SourceDiagnostic[];
  /** Versions derived under the live code, then under the waiting code. */
  derived: Derived[];
}

const WAITING = 'the code waiting in preview';

/** The file of a raw table in a snapshot folder. */
export function tableFile(snapshotDir: string, digest: string): string {
  return path.join(snapshotDir, TABLES_DIR, `${digest.slice('sha256:'.length)}.json`);
}

class TableRead {
  readonly diagnostics: SourceDiagnostic[] = [];
  readonly derived: Derived[] = [];
  readonly tables: Record<string, Digest> = {};

  constructor(
    readonly job: JobContext,
    private readonly plan: TablePlan,
    private readonly tmp: string,
  ) {}

  report(role: CodeRole, code: string, message: string): void {
    const severity = role === 'live' ? 'error' : 'warning';
    const text = role === 'live' ? message : `${WAITING}: ${message}`;
    this.diagnostics.push(diag(this.job.source, 'readTableFile', code, this.job.redact(text), { severity }));
  }

  /** A failure of a request: an error for each live collection, a warning for each waiting one. */
  failRequest(request: TableRequest, code: string, message: string): void {
    for (const roleOf of new Set(request.wanted.map((w) => w.role))) {
      const names = request.wanted.filter((w) => w.role === roleOf).map((w) => w.name);
      this.report(roleOf, code, `collection ${names.join(', ')}: ${request.path}: ${message}`);
    }
  }

  async keep(request: TableRequest, table: RawTable): Promise<void> {
    const digest = tableDigest(table);
    await mkdir(path.join(this.tmp, TABLES_DIR), { recursive: true });
    await writeFile(tableFile(this.tmp, digest), tableBytes(table));
    this.tables[request.path] = digest;
  }

  deriveAll(request: TableRequest, table: RawTable): void {
    for (const wanted of request.wanted) {
      const site = this.plan[wanted.role]!;
      const collection = site.collections.get(wanted.name)!;
      try {
        this.derived.push(derive(table, site.models.get(collection.model)!, collection));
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

function parsed(bytes: Uint8Array, request: TableRequest, columns: ColumnRequest[], limits: TableLimits): RawTable {
  return readTable(bytes, request.format, columns, limits);
}

/** The request as the live code alone makes it. */
function liveOnly(request: TableRequest): TableRequest {
  return { ...request, waiting: null, wanted: request.wanted.filter((w) => w.role === 'live') };
}

/**
 * The raw table of a request and the request it serves: the union of both codes' columns; when that fails and the
 * live code alone would not, the live columns alone (the waiting failure is a warning). Null when the live code
 * cannot use the file.
 */
function tableOf(read: TableRead, request: TableRequest, bytes: Uint8Array, limits: TableLimits) {
  try {
    return { table: parsed(bytes, request, unionColumns(request), limits), served: request };
  } catch (error) {
    if (!(error instanceof TabularError)) throw error;
    if (request.live === null || request.waiting === null) {
      read.failRequest(request, error.code, error.message);
      return null;
    }
    const live = liveOnly(request);
    try {
      const table = parsed(bytes, live, request.live, limits);
      read.report('waiting', error.code, `${request.path}: ${error.message}; read with the live columns alone`);
      return { table, served: live };
    } catch (again) {
      read.failRequest(live, errorCode(again), String((again as Error).message));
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
  await read.keep(found.served, found.table);
  read.deriveAll(found.served, found.table);
}

function planProblems(read: TableRead, plan: TablePlan): void {
  for (const problem of plan.problems) {
    read.report(problem.role, 'COLLECTION_TABLE_INVALID', `collection ${problem.collection}: ${problem.message}`);
  }
  for (const message of plan.codeProblems) read.report('waiting', 'COLLECTION_CONFIG_INVALID', message);
}

/** Reads, keeps and derives the tables of a sync. The session must be open, with `scanId` its scan. */
export async function acquireTables(
  job: JobContext,
  session: CheckedSession,
  scanId: string,
  tmp: string,
  plan: TablePlan,
): Promise<TablesOutcome> {
  const read = new TableRead(job, plan, tmp);
  planProblems(read, plan);
  const limits = job.options.tableLimits ?? TABLE_LIMITS;
  for (const request of plan.requests) {
    if (!session.has('readTableFile')) {
      read.failRequest(request, 'COLLECTION_TABLE_UNSUPPORTED', `plugin "${job.source.plugin}" reads no table files`);
      continue;
    }
    await readOne(read, session, scanId, request, limits);
  }
  return { tables: read.tables, diagnostics: read.diagnostics, derived: read.derived };
}

/** A sync that read only named items keeps the raw tables of its base snapshot, as they were. */
export async function keepBaseTables(baseline: Baseline, tmp: string): Promise<TablesOutcome> {
  const tables = baseline.manifest.tables ?? {};
  const baseDir = path.dirname(baseline.filesDir);
  if (Object.keys(tables).length > 0) await mkdir(path.join(tmp, TABLES_DIR), { recursive: true });
  for (const digest of new Set(Object.values(tables)))
    await copyFile(tableFile(baseDir, digest), tableFile(tmp, digest));
  return { tables: { ...tables }, diagnostics: [], derived: [] };
}
