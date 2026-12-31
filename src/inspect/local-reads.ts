// The local reads of an inspection (boundary.ts): the state directory's binding record, at most a few KiB, and the
// open operations of the publisher database. The file is read under a lane, as a store call is; the database is read at
// once, behind the dispatch gate (lanes.ts). Both are charged to the request budget.
//
// The open operations come from one SQL statement, so from one snapshot of the database: it keeps the first open
// rows up to the row limit (plus one), numbers them, sums their intent lengths, and returns an intent's text only
// for the rows within the row and byte limits. The limits are decided by SQLite before any intent is handed over.
// The row limit is applied while the table is scanned, so the work after the scan (numbering, sums, order) is
// bounded by it. A function of the statement checks the deadline on every row it scans and on every row it
// returns, and ends the statement when it has passed; the parsing of each intent checks it too.
// The database is opened read-only, with a busy timeout that never passes the deadline; it is never created or
// migrated, and a database that is missing, busy, unreadable, late or over its limits is an answer, not a failure.
import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

import { OPEN_STATES } from '../publish/binding-retention.js';
import type { PublishIntent } from '../publish/db.js';
import { parseWholeIntent } from '../publish/intent-facts.js';
import { hasColumn } from '../shared/sqlite-columns.js';
import { type StateBindingRecord, stateBindingOf, stateBindingPath } from '../sites/binding-records.js';
import type { RequestBudget } from './budget.js';
import type { PhaseQueue } from './lanes.js';
import type { StopReason } from './stop.js';

/** The open operations as far as they could be read. `unknown`: there is no state database. */
export type IntentsRead =
  | { status: 'unknown' }
  | { status: 'complete'; intents: PublishIntent[] }
  | { status: 'incomplete'; intents: PublishIntent[]; stoppedBy: StopReason };

/** At most `limit` bytes of `file`; null when it does not exist; more than `limit` bytes: `over` is true. */
async function boundedFile(file: string, limit: number): Promise<{ bytes: Buffer; over: boolean } | null> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(buffer, 0, limit + 1, 0);
    return { bytes: buffer.subarray(0, Math.min(bytesRead, limit)), over: bytesRead > limit };
  } finally {
    await handle.close();
  }
}

/** What a local read needs: the budget, and the queue whose gate it passes. */
export interface LocalReadContext {
  budget: RequestBudget;
  queue: PhaseQueue;
}

/**
 * The state binding record, read within the local read limit. It is a logical call like any store call: it holds a
 * lane until the file is closed, so a file system that hangs keeps the site's slot as a hanging store does. A file
 * over the limit cannot be a binding record: it is refused as any other file that is not one (SITE_STATE_CONFLICT),
 * and its bytes past the limit are never read.
 */
export async function readStateBindingWithin(
  { budget, queue }: LocalReadContext,
  stateDir: string,
): Promise<StateBindingRecord | null> {
  const admit = () => (budget.take('localReads') ? null : budget.stopOf('localReads'));
  const file = stateBindingPath(stateDir);
  const read = await queue.run(admit, () => boundedFile(file, budget.limits.localReadBytes));
  if (read === null) return null;
  return stateBindingOf(read.over ? Buffer.from('{}') : read.bytes, stateDir);
}

interface OpenRow {
  rn: number;
  operation_id: string;
  /** An open operation never loses its lists; one that says so is refused, not read as if it had none. */
  details_removed_at: string | null;
  state: string;
  created_at: string;
  message: string | null;
  bytes: number;
  /** Null for a row past the row or byte limit. */
  intent: string | null;
}

const MARKS = OPEN_STATES.map(() => '?').join(', ');
/** `removedAt`: the column, or NULL in a database from before it. */
const openRowsSql = (removedAt: 'details_removed_at' | 'NULL'): string => `
  SELECT rn, operation_id, state, created_at, message, bytes, details_removed_at,
         CASE WHEN inspect_in_time() AND rn <= :rows AND running <= :bytes
              THEN (SELECT intent FROM operations AS body WHERE body.rowid = numbered.id) END AS intent
  FROM (
    SELECT id, operation_id, state, created_at, message, bytes, details_removed_at,
           ROW_NUMBER() OVER ordered AS rn, SUM(bytes) OVER ordered AS running
    FROM (
      SELECT rowid AS id, operation_id, state, created_at, message, octet_length(intent) AS bytes,
             ${removedAt} AS details_removed_at
      FROM operations
      WHERE inspect_in_time() AND state IN (${MARKS})
      ORDER BY created_at, rowid
      LIMIT :rows + 1
    )
    WINDOW ordered AS (ORDER BY created_at, id)
  ) AS numbered
  ORDER BY rn`;
const HAS_TABLE = "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'operations'";

/** Thrown inside the statement when the deadline has passed. */
class Late extends Error {}

/** One statement, one snapshot: the open rows, with the intents the limits admit. */
function openRows(db: DatabaseSync, budget: RequestBudget): OpenRow[] {
  const removedAt = hasColumn(db, 'operations', 'details_removed_at') ? 'details_removed_at' : 'NULL';
  const statement = db.prepare(openRowsSql(removedAt));
  const bytes = budget.limits.intentBytes - budget.used('intentBytes');
  const rows = budget.limits.intentRows - budget.used('intentRows');
  return statement.all({ rows, bytes }, ...OPEN_STATES) as unknown as OpenRow[];
}

/** The admitted rows' intents, charged and parsed in order; whether every open row was admitted. */
function intentsOf(budget: RequestBudget, rows: OpenRow[]) {
  const intents: PublishIntent[] = [];
  for (const row of rows) {
    if (row.intent === null || budget.expired()) return { intents, stoppedBy: budget.expired() ? 'time' : 'database' };
    budget.admit('intentRows', 1);
    budget.admit('intentBytes', Number(row.bytes));
    const intent = parseWholeIntent({ ...row, intent: row.intent });
    Object.assign(intent, { state: row.state, created_at: row.created_at, message: row.message });
    intents.push(intent);
  }
  return { intents, stoppedBy: null };
}

function queryIntents(db: DatabaseSync, budget: RequestBudget): IntentsRead {
  if (!db.prepare(HAS_TABLE).get()) return { status: 'complete', intents: [] };
  const { intents, stoppedBy } = intentsOf(budget, openRows(db, budget));
  if (stoppedBy !== null) return { status: 'incomplete', intents, stoppedBy: stoppedBy as StopReason };
  return { status: 'complete', intents };
}

function inTime(budget: RequestBudget): () => number {
  return () => {
    if (budget.expired()) throw new Late('the deadline passed');
    return 1;
  };
}

/** The open operations of the publisher database at `dbPath`, within the row, byte and time limits. */
export function readOpenIntents({ budget, queue }: LocalReadContext, dbPath: string): IntentsRead {
  const refused = queue.gate(() => null);
  if (refused !== null) return { status: 'incomplete', intents: [], stoppedBy: refused };
  if (!existsSync(dbPath)) return { status: 'unknown' };
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${budget.databaseBusyMs()}`);
    db.function('inspect_in_time', { deterministic: false }, inTime(budget));
    return queryIntents(db, budget);
  } catch {
    return { status: 'incomplete', intents: [], stoppedBy: budget.expired() ? 'time' : 'database' };
  } finally {
    db?.close();
  }
}
