// The three passes of a sync's table reading (moved out of sync-tables.ts, structured-content.md §5.5): live
// projections are kept first; after every live read, a shared file is read again for its union with the waiting
// code's columns, kept only when the room left allows it; tables only the waiting code names come last; then each kept
// table is read back alone and derived. No parsed table outlives its own step, and nothing waits on disk.
import {
  bytesDigest,
  type ColumnRequest,
  readTable,
  TABLE_LIMITS,
  type TableLimits,
  tableBytes,
  tableDigest,
  TabularError,
} from '@foliwake/tabular-core';

import type { JobContext } from '../sources/sync-job.js';
import { JobFailure } from '../sources/job-errors.js';
import { operationOf, tableLabel, type TableRequest, unionColumns } from './requests.js';
import { InputFailure } from './sheet-input.js';
import { type FailureDetail, type StagedTable, TableRead } from './table-read.js';

/** The request as the live code alone makes it. */
function liveOnly(request: TableRequest): TableRequest {
  const { redirect: _redirect, ...columns } = request;
  return { ...columns, waiting: null, wanted: request.wanted.filter((w) => w.role === 'live') };
}

function parsed(
  job: JobContext,
  bytes: Uint8Array,
  request: TableRequest,
  columns: ColumnRequest[],
  limits: TableLimits,
) {
  const options = { signal: job.controller.signal, physicalLines: !!request.redirect };
  return readTable(bytes, request.format, columns, limits, options);
}

/** A shared table whose union with the waiting code's columns is tried in pass 2. */
export interface Upgrade {
  request: TableRequest;
  /** The digest of the file's bytes as pass 1 read them: a second read that differs is not taken. */
  input: string;
}

/** What a path keeps, and for which codes: the live columns alone, or every column it asked. Metadata only. */
export interface Kept {
  served: TableRequest;
  /** A Sheet tab: whether the read kept had a revision marker (set by the caller after each read). */
  marked?: boolean;
}

export interface Work {
  kept: Map<string, Kept>;
  /** Shared tables whose union is tried in pass 2, after every live read. */
  upgrades: Upgrade[];
}

/** Reads a table again for pass 2, and whether that read had a revision marker; throws when the plugin fails. */
export type Refetch = (request: TableRequest) => Promise<{ bytes: Uint8Array; marked: boolean }>;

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
    return { digest: tableDigest(table), size: out.byteLength, bytes: out } satisfies StagedTable;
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
 * the room a live table needs. A shared request is tried again in pass 2, after every live read, for its union: so
 * neither its bytes nor its disk can take anything a later live read needs.
 */
export async function keepLive(
  read: TableRead,
  request: TableRequest,
  bytes: Uint8Array,
  limits: TableLimits,
  work: Work,
  input: string,
) {
  const live = liveOnly(request);
  const table = serialized(read, live, bytes, request.live!, limits);
  if (table instanceof TabularError) return read.failRequest(live, table.code, table.message);
  if (!(await read.keep(request.key, table))) return read.failRequest(live, 'SOURCE_LIMIT_EXCEEDED', noRoom(read));
  work.kept.set(request.key, { served: live });
  if (request.waiting !== null) work.upgrades.push({ request, input });
}

/**
 * Pass 2: a shared table becomes the union only when the room left after every live table allows it. The file is
 * read again, the union serialized and written into the snapshot under a pending name; only then is the live table
 * released. Any failure of it but cancellation (the read, the file, the room, the write) is a warning of the waiting
 * code: the live mapping stays as it was, and a partly written union is removed.
 */
export async function upgrade(
  read: TableRead,
  { request, input }: Upgrade,
  work: Work,
  refetch: Refetch,
): Promise<void> {
  const live = read.tables[request.key]!;
  const pending = `${request.key}\u0000union`;
  const first = work.kept.get(request.key)?.marked;
  let marked: boolean;
  try {
    const second = await refetch(request);
    const { bytes } = second;
    marked = second.marked;
    if (!sameInput(read, request, bytes, input, live)) {
      const why = 'the file changed since its live columns were read; repeat the same sync to read its columns too';
      return waitingAlone(read, request, 'COLLECTION_TABLE_CHANGED', why);
    }
    const union = serialized(read, request, bytes, unionColumns(request), limitsOf(read));
    if (union instanceof TabularError) return waitingAlone(read, request, union.code, union.message);
    if (union.digest === live) {
      // The waiting columns add nothing: the first read stays kept, with its marker.
      work.kept.set(request.key, { served: request, ...(first === undefined ? {} : { marked: first }) });
      return;
    }
    if (union.size > read.room() + read.freedBy(request.key)) {
      return waitingAlone(read, request, 'SOURCE_LIMIT_EXCEEDED', `${noRoom(read)} with its columns too`);
    }
    await read.job.options.tableSeams?.beforePromote?.(request.key);
    await read.keep(pending, union, Number.POSITIVE_INFINITY);
  } catch (error) {
    if (read.job.controller.signal.aborted) throw error;
    read.forget(pending);
    return unionFailed(read, request, error);
  }
  read.replace(request.key, live, pending);
  work.kept.set(request.key, { served: request, marked }); // the second read is kept, with its own marker
  await read.dropUnused(live).catch(() => undefined); // an unused file left behind is only removed with the folder
}

/**
 * Whether the second read gave what the first one read: a file's bytes are equal; a Sheet tab, asked for more columns
 * the second time, gives the live columns' raw table the first read kept (§5.6).
 */
function sameInput(read: TableRead, request: TableRequest, bytes: Uint8Array, input: string, live: string): boolean {
  if (request.format !== 'sheet') return bytesDigest(bytes) === input;
  const projection = serialized(read, liveOnly(request), bytes, request.live!, limitsOf(read));
  return !(projection instanceof TabularError) && projection.digest === live;
}

function waitingAlone(read: TableRead, request: TableRequest, code: string, why: string, detail: FailureDetail = {}) {
  const operation = operationOf(request);
  read.reportOthers(request, code, `${tableLabel(request)}: ${why}; read with the live columns alone`, {
    operation,
    ...detail,
  });
}

/**
 * A union that was not taken because of a failure: the second read's own code and advice when the plugin gave no
 * table or failed (a plugin exception), else COLLECTION_TABLE_UNWRITTEN (the union could not be written).
 */
function unionFailed(read: TableRead, request: TableRequest, error: unknown): void {
  if (error instanceof InputFailure) {
    const { code, message, detail } = error.problem;
    return waitingAlone(read, request, code, `the second read failed: ${message}`, detail);
  }
  if (error instanceof JobFailure) {
    const detail = { retryable: error.retryable, retryAfterMs: error.retryAfterMs };
    return waitingAlone(read, request, error.code, `the second read failed: ${error.message}`, detail);
  }
  const why = `the union was not stored (${error instanceof Error ? error.message : String(error)})`;
  waitingAlone(read, request, 'COLLECTION_TABLE_UNWRITTEN', why);
}

function limitsOf(read: TableRead): TableLimits {
  return read.job.options.tableLimits ?? TABLE_LIMITS;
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
  if (!(await read.keep(request.key, table))) return read.failRequest(request, 'SOURCE_LIMIT_EXCEEDED', noRoom(read));
  work.kept.set(request.key, { served: request });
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
