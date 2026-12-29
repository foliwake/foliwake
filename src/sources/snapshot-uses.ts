// What the state database says about the use of source snapshots (snapshot-gc.ts): which ones an operation that has
// not finished may need, which ones the newest preview was built from, and when each one was last used.
//
// A page that is live is no use of the snapshot it was made from: live, history and rollback are read from the
// object store, and a page is prepared again from the selected snapshot.
import type { DatabaseSync } from 'node:sqlite';

import type { Selection } from './snapshot-records.js';

export interface OperationUses {
  /** Named by an operation that has not finished, or by one that made a release it names. */
  unfinished: Set<string>;
  /** The newest preview was built from them. */
  preview: Set<string>;
  /** Snapshot → the last time of an operation that names it. */
  usedAt: Map<string, number>;
}

interface Operation {
  id: string;
  kind: string;
  state: string;
  at: number;
  snapshots: string[];
  target: string | null;
  generation: unknown;
  /** The other releases it names: the one it starts from, goes back to, or was reviewed in. */
  releases: string[];
}

const COMMITTED = new Set(['committed', 'invalidation_pending', 'done']);
/** Any other state, also one this version does not know, is an operation that has not finished. */
export const FINISHED: ReadonlySet<string> = new Set([...COMMITTED, 'failed', 'conflict', 'superseded', 'noop']);

// One JSON list per row: SQLite parses the body, and its page entries never reach this process.
const OPERATIONS = `SELECT operation_id, kind, state, updated_at,
    json_extract(intent, '$.inputs', '$.target.site_release', '$.target.generation', '$.base.site_release',
      '$.migration.preview', '$.expect.preview', '$.rollback_to') AS facts
  FROM operations`;

const NOTHING_REMOVED = 'No snapshot was removed.';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

const NO_END = Number.POSITIVE_INFINITY;

/** A time that cannot be read counts as no end: such a snapshot is not old. */
function timeOf(text: unknown): number {
  const time = Date.parse(String(text));
  return Number.isNaN(time) ? NO_END : time;
}

function snapshotsIn(inputs: unknown, operation: string): string[] {
  if (inputs === null) return [];
  const named = isRecord(inputs) ? Object.values(inputs) : [null];
  return named.map((input) => {
    if (isRecord(input) && typeof input.snapshot === 'string') return input.snapshot;
    throw new Error(`The snapshots of operation ${operation} cannot be read from its record. ${NOTHING_REMOVED}`);
  });
}

function toOperation(row: Record<string, unknown>): Operation {
  const id = String(row.operation_id);
  const kind = String(row.kind);
  const [inputs, target, generation, base, migrated, reviewed, rollbackTo] = JSON.parse(String(row.facts)) as unknown[];
  // A rollback of code alone names a code release there.
  const named = [base, migrated, reviewed, kind === 'rollback_full' ? rollbackTo : null];
  return {
    id,
    kind,
    state: String(row.state),
    at: timeOf(row.updated_at),
    snapshots: snapshotsIn(inputs, id),
    target: typeof target === 'string' ? target : null,
    generation,
    releases: named.filter((release): release is string => typeof release === 'string'),
  };
}

function readOperations(db: DatabaseSync): Operation[] {
  if (!hasTable(db, 'operations')) return [];
  let rows: Array<Record<string, unknown>>;
  try {
    rows = db.prepare(OPERATIONS).all();
  } catch (error) {
    const why = (error as Error).message;
    throw new Error(`The operations in the state database cannot be read (${why}). ${NOTHING_REMOVED}`, {
      cause: error,
    });
  }
  return rows.map(toOperation);
}

/**
 * What an operation that has not finished may need: its own snapshots and those of the releases it names. Whether
 * its reference write landed may not be known yet, so both outcomes count: its target (itself) and its base.
 */
function neededBy(operation: Operation, makers: ReadonlyMap<string, Operation>): string[] {
  const named = operation.releases.flatMap((release) => {
    const maker = makers.get(release);
    if (maker) return maker.snapshots;
    const which = `Operation ${operation.id} has not finished and names release ${release}`;
    throw new Error(`${which}, which this state database does not know. ${NOTHING_REMOVED}`);
  });
  return [...operation.snapshots, ...named];
}

/** By the generation of the preview, never by the clock. */
function newestPreview(operations: readonly Operation[]): Operation | undefined {
  const previews = operations.filter(({ kind, state }) => kind === 'preview' && COMMITTED.has(state));
  const unreadable = previews.find(({ generation }) => !Number.isSafeInteger(generation));
  if (unreadable) throw new Error(`The generation of preview ${unreadable.id} cannot be read. ${NOTHING_REMOVED}`);
  return previews.sort((a, b) => Number(b.generation) - Number(a.generation))[0];
}

/** Throws when a record cannot be read, or an unfinished operation names what is not known: nothing may be removed. */
export function operationUses(db: DatabaseSync): OperationUses {
  const operations = readOperations(db);
  const makers = new Map(operations.flatMap((one) => (one.target === null ? [] : [[one.target, one] as const])));
  const usedAt = new Map<string, number>();
  for (const { snapshots, at } of operations) {
    for (const snapshot of snapshots) usedAt.set(snapshot, Math.max(at, usedAt.get(snapshot) ?? 0));
  }
  const unfinished = operations.filter(({ state }) => !FINISHED.has(state));
  return {
    unfinished: new Set(unfinished.flatMap((operation) => neededBy(operation, makers))),
    preview: new Set(newestPreview(operations)?.snapshots),
    usedAt,
  };
}

/** A snapshot as the selected one of its source. */
export interface SelectedUse {
  /** The sequence of its last selection; 0: only selections that may never have finished. */
  sequence: number;
  /** When the next one was selected; the current one has no end. */
  until: number;
}

/**
 * Snapshot → its last use as the selected one. A row still `selecting` under a newer selection stopped halfway, or it
 * finished after the backup this database was restored from. So it counts for the time until the next selection, but
 * not for the order. Null when this database does not know the current selection (it was restored from an
 * older backup, or selected.json is lost): then it does not know the ones just before either.
 */
export function selectedUses(
  db: DatabaseSync,
  site: string,
  source: string,
  current: Selection | null,
): Map<string, SelectedUse> | null {
  const query =
    'SELECT snapshot, sequence, state, at FROM source_selections WHERE site = ? AND source = ? ORDER BY sequence';
  const rows = hasTable(db, 'source_selections') ? db.prepare(query).all(site, source) : [];
  const isCurrent = (row: Record<string, unknown>): boolean =>
    row.sequence === current?.sequence && row.snapshot === current?.snapshot;
  const isSelection = (row: Record<string, unknown>): boolean => row.state === 'selected' || isCurrent(row);
  const selections = rows.filter(isSelection);
  if (current === null ? selections.length > 0 : !selections.some(isCurrent)) return null;
  const uses = new Map<string, SelectedUse>();
  // From the newest row to the oldest, so the selection after a row is the last one met.
  let until = NO_END;
  for (const row of rows.reverse()) {
    const snapshot = String(row.snapshot);
    const later = uses.get(snapshot) ?? { sequence: 0, until: 0 };
    const sequence = isSelection(row) ? Number(row.sequence) : 0;
    uses.set(snapshot, { sequence: Math.max(sequence, later.sequence), until: Math.max(until, later.until) });
    if (isSelection(row)) until = timeOf(row.at);
  }
  return uses;
}
