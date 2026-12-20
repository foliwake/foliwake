// Runtime validators of the table results a plugin returns (moved out of validate.ts): `readTableFile` (a table
// file's bytes) and `readTable` (a Sheet tab's typed table). Each answers for exactly the requested path (and tab);
// a ready Sheet's typed table is checked and serialized once by `sheetTableBytes`, so a damaged one is refused here.
import { sheetTableBytes, TabularError } from '@foliwake/tabular-core';

import type { SourceDiagnostic, TableFileResult, TableName } from './plugin-api.js';
import { type Checked, validateDiagnostic } from './validate.js';

const MAX_ID = 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isBytes = (value: unknown): value is Uint8Array => value instanceof Uint8Array;
const isRevision = (value: unknown): value is string | null =>
  value === null || (typeof value === 'string' && value.length <= MAX_ID);
const ok = <T>(value: T): Checked<T> => ({ ok: true, value });
const bad = <T>(problem: string): Checked<T> => ({ ok: false, problem });

/** A failure of either result: its diagnostic, and for `error` whether and when to retry. */
type Failure =
  | { kind: 'missing'; diagnostic: SourceDiagnostic }
  | { kind: 'error'; diagnostic: SourceDiagnostic; retryable: boolean; retryAfterMs: number | null };

function failureOf(value: Record<string, unknown>, what: string): Checked<Failure> {
  const diagnostic = validateDiagnostic(value.diagnostic);
  if (!diagnostic.ok) return bad(`${what} ${String(value.kind)}: ${diagnostic.problem}`);
  if (value.kind === 'missing') return ok({ kind: 'missing', diagnostic: diagnostic.value });
  if (value.kind !== 'error') return bad(`${what} result kind must be ready, missing or error`);
  const { retryable, retryAfterMs } = value;
  const isWait = typeof retryAfterMs === 'number' && Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0;
  if (typeof retryable !== 'boolean' || !(retryAfterMs === null || isWait)) {
    return bad(`a ${what} error needs retryable and retryAfterMs`);
  }
  return ok({ kind: 'error', diagnostic: diagnostic.value, retryable, retryAfterMs: retryAfterMs as number | null });
}

/** A `readTableFile` result for `path`: the bytes of that file, missing, or an error. */
export function validateTableFileResult(value: unknown, path: string): Checked<TableFileResult> {
  if (!isRecord(value)) return bad('readTableFile must return a table file result object');
  if (value.path !== path) return bad(`readTableFile answered for another path than ${path}`);
  if (value.kind === 'ready') {
    const { bytes, revision } = value;
    if (!isBytes(bytes) || !isRevision(revision)) return bad('a ready table file needs bytes and a revision');
    return ok({ kind: 'ready', path, bytes: new Uint8Array(bytes), revision });
  }
  const failure = failureOf(value, 'table file');
  return failure.ok ? ok({ path, ...failure.value }) : failure;
}

/** A `readTable` result as the engine keeps it: a ready tab is the serialized `sheet-table/1` of its typed table. */
export type CheckedTableResult =
  | { kind: 'ready'; path: string; tab: string | null; bytes: Uint8Array; revision: string | null }
  | (Failure & { path: string; tab: string | null });

function readyTable(value: Record<string, unknown>, name: TableName): Checked<CheckedTableResult> {
  if (!isRevision(value.revision)) return bad('a ready table needs a revision (or null)');
  const table = isRecord(value.table) ? value.table : {};
  if (name.tab !== null && table.tab !== name.tab) return bad('readTable answered with another tab than the one asked');
  try {
    const bytes = sheetTableBytes(value.table);
    return ok({ kind: 'ready', ...name, bytes, revision: value.revision });
  } catch (error) {
    if (error instanceof TabularError) return bad(`readTable: ${error.message}`);
    throw error;
  }
}

/** A `readTable` result for `name` (its path and tab): a typed table of that tab, missing, or an error. */
export function validateTableResult(value: unknown, name: TableName): Checked<CheckedTableResult> {
  if (!isRecord(value)) return bad('readTable must return a table result object');
  if (value.path !== name.path || value.tab !== name.tab) return bad(`readTable answered for another tab or path`);
  if (value.kind === 'ready') return readyTable(value, name);
  const failure = failureOf(value, 'table');
  return failure.ok ? ok({ ...name, ...failure.value }) : failure;
}
