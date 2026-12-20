// The three passes of a sync's table reading (moved out of sync-tables.ts, structured-content.md §5.5): live
// projections are kept first, unions with the waiting code's columns are staged on disk and kept only when the room
// left allows it, tables only the waiting code names come last; then each kept table is read back alone and derived.
// No parsed table outlives its own step.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type ColumnRequest,
  readTable,
  type TableLimits,
  tableBytes,
  tableDigest,
  TabularError,
} from '@foliwake/tabular-core';

import type { JobContext } from '../sources/sync-job.js';
import { type TableRequest, unionColumns } from './requests.js';
import { type StagedTable, TableRead } from './table-read.js';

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

/** A shared table whose union with the waiting code's columns waits on disk for pass 2. */
export interface Upgrade {
  request: TableRequest;
  union: StagedTable;
}

/** What a path keeps, and for which codes: the live columns alone, or every column it asked. Metadata only. */
export interface Kept {
  served: TableRequest;
}

export interface Work {
  kept: Map<string, Kept>;
  upgrades: Upgrade[];
  /** The staging folder of unions, inside the job's scratch folder, and the bytes it holds (its own bound). */
  stageDir: string;
  staged: number;
}

/** The raw table of `columns`, serialized at once (the parsed table is dropped), or the refusal of the file. */
function serialized(
  read: TableRead,
  request: TableRequest,
  bytes: Uint8Array,
  columns: ColumnRequest[],
  limits: TableLimits,
) {
  try {
    const table = parsed(read.job, bytes, request, columns, limits);
    read.held(+1);
    const out = tableBytes(table);
    read.held(-1);
    return { digest: tableDigest(table), size: out.byteLength, bytes: out, staged: null } satisfies StagedTable;
  } catch (error) {
    if (!(error instanceof TabularError)) throw error;
    return error;
  }
}

function noRoom(read: TableRead): string {
  return `the raw table does not fit the snapshot's ${read.budget.max} bytes`;
}

/** Puts a union on disk in the staging folder, within its own bound; false (nothing staged) when it does not fit. */
async function stage(read: TableRead, work: Work, union: StagedTable): Promise<boolean> {
  if (work.staged + union.size > read.budget.max) return false;
  await mkdir(work.stageDir, { recursive: true });
  const file = path.join(work.stageDir, `${union.digest.slice('sha256:'.length)}.json`);
  await writeFile(file, union.bytes!);
  work.staged += union.size;
  union.bytes = null;
  union.staged = file;
  return true;
}

/**
 * Pass 1, a request of the live code: its live columns alone are read and kept first, so no waiting column can take
 * the room a live table needs. A shared request also stages its union on disk for pass 2.
 */
export async function keepLive(
  read: TableRead,
  request: TableRequest,
  bytes: Uint8Array,
  limits: TableLimits,
  work: Work,
) {
  const live = liveOnly(request);
  const table = serialized(read, live, bytes, request.live!, limits);
  if (table instanceof TabularError) return read.failRequest(live, table.code, table.message);
  if (!(await read.keep(request.path, table))) return read.failRequest(live, 'SOURCE_LIMIT_EXCEEDED', noRoom(read));
  work.kept.set(request.path, { served: live });
  if (request.waiting === null) return;
  const union = serialized(read, request, bytes, unionColumns(request), limits);
  if (union instanceof TabularError) {
    read.report('waiting', union.code, `${request.path}: ${union.message}; read with the live columns alone`);
    return;
  }
  if (union.digest === read.tables[request.path]) {
    work.kept.set(request.path, { served: request }); // the waiting columns add nothing to the file
    return;
  }
  if (await stage(read, work, union)) {
    work.upgrades.push({ request, union });
    return;
  }
  const why = 'the columns of the waiting code do not fit the staging of this sync; read with the live columns alone';
  read.report('waiting', 'SOURCE_LIMIT_EXCEEDED', `${request.path}: ${why}`);
}

/** Drops a staged union that was not taken. */
async function unstage(work: Work, union: StagedTable): Promise<void> {
  if (union.staged === null) return;
  await rm(union.staged, { force: true });
  work.staged -= union.size;
}

/**
 * Pass 2: a shared table becomes the union only when the room left after every live table allows it. The union is
 * written before the live table is released, so a failure to write it leaves the live mapping as it was (a
 * warning); only cancellation still stops the sync.
 */
export async function upgrade(read: TableRead, { request, union }: Upgrade, work: Work): Promise<void> {
  const room = read.room() + read.freedBy(request.path);
  const live = read.tables[request.path]!;
  const pending = `${request.path}\u0000union`;
  try {
    if (union.size > room) {
      const why = `${noRoom(read)} with the columns of the waiting code too; read with the live columns alone`;
      read.report('waiting', 'SOURCE_LIMIT_EXCEEDED', `${request.path}: ${why}`);
      return;
    }
    if (!(await promote(read, pending, union))) return;
  } finally {
    await unstage(work, union);
  }
  read.replace(request.path, live, pending);
  await read.dropUnused(live);
  work.kept.set(request.path, { served: request });
}

/**
 * Writes a staged union into the snapshot under a pending name, the live mapping untouched. A failure for any
 * reason but cancellation is a warning of the waiting code, and the live table stays as it is.
 */
async function promote(read: TableRead, pending: string, union: StagedTable): Promise<boolean> {
  const file = pending.slice(0, pending.indexOf('\u0000'));
  try {
    await read.job.options.tableSeams?.beforePromote?.(file);
    await read.keep(pending, union, Number.POSITIVE_INFINITY);
    return true;
  } catch (error) {
    if (read.job.controller.signal.aborted) throw error;
    read.forget(pending);
    const why = `the union was not stored (${error instanceof Error ? error.message : String(error)})`;
    read.report('waiting', 'COLLECTION_TABLE_UNWRITTEN', `${file}: ${why}; read with the live columns alone`);
    return false;
  }
}

/** Pass 3: a table only the waiting code names, in the room that is left. */
export async function keepWaiting(
  read: TableRead,
  request: TableRequest,
  bytes: Uint8Array,
  limits: TableLimits,
  work: Work,
) {
  const table = serialized(read, request, bytes, unionColumns(request), limits);
  if (table instanceof TabularError) return read.failRequest(request, table.code, table.message);
  if (!(await read.keep(request.path, table))) return read.failRequest(request, 'SOURCE_LIMIT_EXCEEDED', noRoom(read));
  work.kept.set(request.path, { served: request });
}

/** Derives the kept tables one at a time: each is read back from the snapshot folder and dropped after it. */
export async function deriveKept(read: TableRead, work: Work): Promise<void> {
  for (const [file, { served }] of work.kept) {
    const table = await read.load(file);
    read.held(+1);
    try {
      await read.deriveAll(served, table);
    } finally {
      read.held(-1);
    }
  }
}
