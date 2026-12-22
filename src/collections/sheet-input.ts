// A Sheet tab as the input of a sync's table reading (docs/contracts/structured-content.md §5.6): one `readTable`
// call to the source's plugin with the columns the code reads and the grid limits, its typed table checked and
// serialized as `sheet-table/1` bytes. Those bytes then go through the same passes as a table file's bytes.
import { type ColumnRequest, SHEET_CELLS, type TableLimits } from '@foliwake/tabular-core';

import type { CheckedSession } from '../sources/checked-session.js';
import type { SourceDiagnostic } from '../sources/plugin-api.js';
import { type JobContext, operate } from '../sources/sync-job.js';
import { type CheckedTableResult, validateTableResult } from '../sources/validate-table.js';
import type { TableRequest } from './requests.js';
import type { FailureDetail } from './table-read.js';

/** A table's input: ready bytes (a file, or a tab's typed table), or why the plugin has none. */
export type TableInput =
  | { kind: 'ready'; bytes: Uint8Array; revision: string | null }
  | { kind: 'missing'; diagnostic: SourceDiagnostic }
  | { kind: 'error'; diagnostic: SourceDiagnostic; retryable: boolean; retryAfterMs: number | null };

/** Why the plugin gave no input: the code a report names, its message, and the source's advice. */
export interface InputProblem {
  code: string;
  message: string;
  detail: FailureDetail;
}

/** The problem of a failed input: COLLECTION_TABLE_MISSING, or the plugin's own code, fix and retry advice. */
export function problemOf(input: Exclude<TableInput, { kind: 'ready' }>): InputProblem {
  const { diagnostic } = input;
  const code = input.kind === 'missing' ? 'COLLECTION_TABLE_MISSING' : diagnostic.code;
  const retryable = input.kind === 'error' ? input.retryable : diagnostic.retryable;
  const retryAfterMs = input.kind === 'error' ? input.retryAfterMs : null;
  return { code, message: diagnostic.message, detail: { fix: diagnostic.fix, retryable, retryAfterMs } };
}

/** A failed input thrown by a read that must not report it itself (the union read of pass 2). */
export class InputFailure extends Error {
  constructor(readonly problem: InputProblem) {
    super(problem.message);
  }
}

/** The read of a Sheet tab: its typed table with `columns` only, under the grid limits. */
export async function tabOf(
  job: JobContext,
  session: CheckedSession,
  scan: { scanId: string; limits: TableLimits },
  request: TableRequest,
  columns: ColumnRequest[],
): Promise<TableInput> {
  const { path, tab } = request;
  const headers = columns.map(({ column, localized }) => ({ column, localized }));
  const maxCells = scan.limits.maxCells ?? SHEET_CELLS;
  const ask = { scanId: scan.scanId, path, tab, headers, maxRows: scan.limits.maxRows, maxCells };
  // A request only the waiting code makes spends the waiting code's requests, never the job's (sync-job.ts).
  const budget = request.live === null ? 'waiting' : 'job';
  return operate<CheckedTableResult>(
    job,
    'readTable',
    (op) => session.call('readTable', [ask, op]),
    (value) => validateTableResult(value, { path, tab }),
    budget,
  );
}
