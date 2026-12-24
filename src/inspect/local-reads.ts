// The local reads of an inspection (boundary.ts): the state directory's binding record, at most a few KiB, and the
// open operations of the publisher database, through one bounded query. Both are charged to the request budget.
// The database is opened read-only, with a busy timeout that never passes the deadline; it is never created or
// migrated, and a database that is missing, busy, unreadable or over its limits is an answer, not a failure.
import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

import { OPEN_STATES } from '../publish/binding-retention.js';
import type { PublishIntent } from '../publish/db.js';
import { parseIntentBody } from '../publish/db-intents.js';
import { type StateBindingRecord, stateBindingOf, stateBindingPath } from '../sites/binding-records.js';
import type { RequestBudget } from './budget.js';
import { InspectStop, type StopReason } from './stop.js';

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

/**
 * The state binding record, read within the local read limit. A file over it cannot be a binding record: it is
 * refused as any other file that is not one (SITE_STATE_CONFLICT), and its bytes past the limit are never read.
 */
export async function readStateBindingWithin(
  budget: RequestBudget,
  stateDir: string,
): Promise<StateBindingRecord | null> {
  if (!budget.take('localReads')) throw new InspectStop(budget.stopOf('localReads'));
  const read = await boundedFile(stateBindingPath(stateDir), budget.limits.localReadBytes);
  if (read === null) return null;
  return stateBindingOf(read.over ? Buffer.from('{}') : read.bytes, stateDir);
}

interface OperationRow {
  operation_id: string;
  state: string;
  created_at: string;
  message: string | null;
  bytes: number;
}

const MARKS = OPEN_STATES.map(() => '?').join(', ');
const ROWS_SQL =
  'SELECT operation_id, state, created_at, message, octet_length(intent) AS bytes FROM operations ' +
  `WHERE state IN (${MARKS}) ORDER BY created_at, rowid LIMIT ?`;
const INTENT_SQL = 'SELECT intent FROM operations WHERE operation_id = ?';
const HAS_TABLE = "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'operations'";

/** The rows within the row limit, and whether there were more. */
function openRows(db: DatabaseSync, budget: RequestBudget): { rows: OperationRow[]; more: boolean } {
  const limit = budget.limits.intentRows;
  const rows = db.prepare(ROWS_SQL).all(...OPEN_STATES, limit + 1) as unknown as OperationRow[];
  return { rows: rows.slice(0, limit), more: rows.length > limit };
}

/** Each row's intent, while the byte limit admits its length; checked before the intent is read or parsed. */
function intentsOf(db: DatabaseSync, budget: RequestBudget, rows: OperationRow[]) {
  const intents: PublishIntent[] = [];
  for (const row of rows) {
    if (!budget.admit('intentRows', 1) || !budget.admit('intentBytes', Number(row.bytes))) {
      return { intents, complete: false };
    }
    const text = (db.prepare(INTENT_SQL).get(row.operation_id) as { intent: string } | undefined)?.intent;
    if (text === undefined) continue;
    const intent = parseIntentBody(text);
    Object.assign(intent, { state: row.state, created_at: row.created_at, message: row.message });
    intents.push(intent);
  }
  return { intents, complete: true };
}

function queryIntents(db: DatabaseSync, budget: RequestBudget): IntentsRead {
  if (!db.prepare(HAS_TABLE).get()) return { status: 'complete', intents: [] };
  const { rows, more } = openRows(db, budget);
  const { intents, complete } = intentsOf(db, budget, rows);
  if (more || !complete) return { status: 'incomplete', intents, stoppedBy: 'database' };
  return { status: 'complete', intents };
}

/** The open operations of the publisher database at `dbPath`, within the row, byte and time limits. */
export function readOpenIntents(budget: RequestBudget, dbPath: string): IntentsRead {
  if (!existsSync(dbPath)) return { status: 'unknown' };
  const busyMs = budget.databaseBusyMs();
  if (busyMs <= 0) return { status: 'incomplete', intents: [], stoppedBy: 'time' };
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${busyMs}`);
    return queryIntents(db, budget);
  } catch {
    return { status: 'incomplete', intents: [], stoppedBy: 'database' };
  } finally {
    db?.close();
  }
}
