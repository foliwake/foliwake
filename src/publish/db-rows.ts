// The rows of the publisher's state database (releases contract §3.5, §8.4), moved from db.ts: the
// operation states, the row types of each table, and the guards that check a row's columns before it is
// used (the same object is returned, so callers that receive rows see them unchanged).
import type { OperationId } from './records.js';

/**
 * Durable operation states (contract §3.5). requested → prepared →
 * commit_pending → committed → invalidation_pending → done; rebasing and
 * commit_unknown on the way; failed, conflict, superseded and noop are
 * terminal and leave the ref unchanged.
 */
export type OperationState =
  | 'requested'
  | 'prepared'
  | 'commit_pending'
  | 'commit_unknown'
  | 'rebasing'
  | 'committed'
  | 'invalidation_pending'
  | 'done'
  | 'failed'
  | 'conflict'
  | 'superseded'
  | 'noop';

export type CommittedState = 'committed' | 'invalidation_pending' | 'done';

const OPERATION_STATES: ReadonlySet<string> = new Set<OperationState>([
  'requested',
  'prepared',
  'commit_pending',
  'commit_unknown',
  'rebasing',
  'committed',
  'invalidation_pending',
  'done',
  'failed',
  'conflict',
  'superseded',
  'noop',
]);

export function isOperationState(value: unknown): value is OperationState {
  return typeof value === 'string' && OPERATION_STATES.has(value);
}

/** The states from which an operation never returns to an uncommitted one (contract §3.5). */
export const COMMITTED: ReadonlySet<string> = new Set<CommittedState>(['committed', 'invalidation_pending', 'done']);

/** A stored URL list (JSON.stringify of a string array written by this module), trusted as such. */
export function parseUrlList(text: string): string[] {
  return JSON.parse(text) as string[]; // our own JSON.stringify(urls)
}

// ---------------------------------------------------------------- rows
// node:sqlite rows are loosely typed records; each row type has a guard that
// checks the columns before the row is used (the same object is returned, so
// callers that receive rows see them unchanged).

export interface OperationRow {
  operation_id: string;
  kind: string;
  state: OperationState;
  intent: string;
  created_at: string;
  updated_at: string;
  message: string | null;
  /** When the lists of its intent were removed (intent-facts.ts); null: the intent is whole. */
  details_removed_at: string | null;
}

export interface HistoryRow {
  state: string;
  at: string;
  message: string | null;
}

export type InvalidationPhase = 'immediate' | 'final';
/**
 * `not_required`: resolved without a purge because no cache was configured
 * when its operation committed (it is never sent to a cache configured later).
 */
export type InvalidationRowState = 'pending' | 'acked' | 'skipped' | 'not_required';

export interface InvalidationRow {
  id: number;
  operation_id: OperationId;
  phase: InvalidationPhase;
  /** JSON array of URL paths. */
  urls: string;
  all_html: number;
  /** 1: the all-mutable scope (query-index.md §5); 0 for rows from before the column (forward-only migration). */
  all_mutable: number;
  due_at: number;
  state: InvalidationRowState;
  attempts: number;
  last_error: string | null;
  acked_at: string | null;
  /**
   * The cache the row was recorded for: the purger's `target` (e.g.
   * `varnish http://127.0.0.1:8090`), `recording` (the test purger) or
   * `custom`. null: recorded before targets existed, or for an intent
   * whose cache decision predates them; always treated as a real cache's
   * refresh (purged by a configured cache, kept while none is).
   */
  target: string | null;
}

/** One acknowledged purge (audit). Rows written before the audit fields existed have them null. */
export interface PurgeLogEntry {
  site: string;
  urls: string[];
  allHtml: boolean;
  /** The all-mutable scope was purged; false for rows written before the column existed. */
  allMutable: boolean;
  phase: string;
  at: string;
  operationId: string | null;
  invalidationId: number | null;
  /** The purger kind (`varnish`, `recording`, `custom`); null: written by the recording purger before this field existed. */
  purger: string | null;
  target: string | null;
}

/** What logPurge() records. */
export interface PurgeLogInput {
  site: string;
  urls: readonly string[];
  allHtml: boolean;
  allMutable?: boolean;
  phase: string;
  at: string;
  operationId?: string | null;
  invalidationId?: number | null;
  purger?: string | null;
  target?: string | null;
}

export type Row = Record<string, unknown>;

export const isText = (value: unknown): value is string => typeof value === 'string';
export const isTextOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string';
export const isNumber = (value: unknown): value is number => typeof value === 'number';

export function isOperationRow(row: Row): row is Row & OperationRow {
  return (
    isText(row.operation_id) &&
    isText(row.kind) &&
    isOperationState(row.state) &&
    isText(row.intent) &&
    isText(row.created_at) &&
    isText(row.updated_at) &&
    isTextOrNull(row.message) &&
    isTextOrNull(row.details_removed_at)
  );
}

export function isHistoryRow(row: Row): row is Row & HistoryRow {
  return isText(row.state) && isText(row.at) && isTextOrNull(row.message);
}

export function isInvalidationRow(row: Row): row is Row & InvalidationRow {
  return (
    isNumber(row.id) &&
    isText(row.operation_id) &&
    row.operation_id.startsWith('op_') &&
    (row.phase === 'immediate' || row.phase === 'final') &&
    isText(row.urls) &&
    isNumber(row.all_html) &&
    isNumber(row.all_mutable) &&
    isNumber(row.due_at) &&
    (row.state === 'pending' || row.state === 'acked' || row.state === 'skipped' || row.state === 'not_required') &&
    isNumber(row.attempts) &&
    isTextOrNull(row.last_error) &&
    isTextOrNull(row.acked_at) &&
    isTextOrNull(row.target)
  );
}

export function checked<T>(rows: Row[], guard: (row: Row) => row is Row & T, table: string): Array<Row & T> {
  return rows.map((row) => {
    if (!guard(row)) throw new Error(`${table} row is malformed`);
    return row;
  });
}

export function checkedOne<T>(
  row: Row | undefined,
  guard: (row: Row) => row is Row & T,
  table: string,
): (Row & T) | undefined {
  if (row === undefined) return undefined;
  if (!guard(row)) throw new Error(`${table} row is malformed`);
  return row;
}
