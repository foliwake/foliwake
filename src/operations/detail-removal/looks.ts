// What the server saw when it last looked at a site by itself (look-after.ts), in a table of the site's state database:
// one row, which the next look replaces. It stays through a storage reset, as the approval does.
//
// It is the memory of the clock rule. Lists go by their age, and a wrong clock makes them old at once. So the server
// removes nothing by itself before its clock has gone on for seven days without a step back and without a gap of more
// than 48 hours between two looks. A long stop of the server and a restored backup are such gaps too.
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

import { rollBack } from '../../shared/sqlite-transaction.js';
import { type Blocker, DAY_MS } from './rule.js';

export const LOOKS_TABLE = 'operation_looks';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ${LOOKS_TABLE} (
  site TEXT PRIMARY KEY,
  seen_at TEXT NOT NULL,
  unbroken_since TEXT NOT NULL,
  good_at TEXT,
  failing_since TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  blocker TEXT,
  due_operations INTEGER NOT NULL DEFAULT 0,
  due_bytes INTEGER NOT NULL DEFAULT 0
);`;

const LONGEST_GAP_MS = 2 * DAY_MS;
const OBSERVED_FOR_MS = 7 * DAY_MS;
/** A publication does not wait for a note: the look is tried again later. */
const STATEMENT_WAIT_MS = 200;

export interface Observation {
  /** Since when the clock has gone on without a break. */
  unbrokenSince: string;
  /** From when on lists may go by themselves, if nothing breaks it. */
  settledAt: string;
  isSettled: boolean;
}

/** How a look ended. `due`: what the setting would let go, and has not gone. */
export interface LookNote {
  /** Why it could not do its work; null: it could. */
  problem: { reason: string; blocker: Blocker | null } | null;
  due: { operations: number; bytes: number };
}

/** The connection for the notes; null: there is no database, and none is made. */
export function openForNotes(dbPath: string): DatabaseSync | null {
  if (!existsSync(dbPath)) return null;
  const address = pathToFileURL(dbPath);
  address.searchParams.set('mode', 'rw'); // a site that is deleted at this moment does not get a new database
  const db = new DatabaseSync(address);
  db.exec(`PRAGMA busy_timeout = ${STATEMENT_WAIT_MS}`);
  return db;
}

function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(SCHEMA);
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    rollBack(db);
    throw error;
  }
}

/** Whether a clock can have gone on from one time to the other; false also for a time that cannot be read. */
function isUnbroken(from: number, to: number): boolean {
  const passed = to - from;
  return passed >= 0 && passed <= LONGEST_GAP_MS;
}

const timeIn = (value: unknown): number => (typeof value === 'string' ? Date.parse(value) : Number.NaN);

/** The start of the unbroken period, given the row of the last look. */
function periodStart(row: Record<string, unknown> | undefined, scannedAt: number, now: number): number {
  const since = timeIn(row?.unbroken_since);
  const seenAt = timeIn(row?.seen_at);
  const hasGoneOn = isUnbroken(seenAt, now) && isUnbroken(scannedAt, now) && since <= seenAt;
  return hasGoneOn ? since : now;
}

/**
 * Notes a look at the site, and tells since when the clock has gone on. The clock is read inside the transaction: so
 * the looks of two servers follow each other in the table as their times do.
 */
export function noteSeen(db: DatabaseSync, site: string, scannedAt: string, clock: () => Date): Observation {
  return inTransaction(db, () => {
    const now = clock().getTime();
    const row = db.prepare(`SELECT seen_at, unbroken_since FROM ${LOOKS_TABLE} WHERE site = ?`).get(site);
    const since = periodStart(row, Date.parse(scannedAt), now);
    const unbrokenSince = new Date(since).toISOString();
    db.prepare(
      `INSERT INTO ${LOOKS_TABLE} (site, seen_at, unbroken_since) VALUES (?, ?, ?)
       ON CONFLICT (site) DO UPDATE SET seen_at = excluded.seen_at, unbroken_since = excluded.unbroken_since`,
    ).run(site, new Date(now).toISOString(), unbrokenSince);
    const settledAt = since + OBSERVED_FOR_MS;
    return { unbrokenSince, settledAt: new Date(settledAt).toISOString(), isSettled: now >= settledAt };
  });
}

const GOOD = `UPDATE ${LOOKS_TABLE}
  SET good_at = seen_at, failing_since = NULL, failures = 0, reason = NULL, blocker = NULL,
      due_operations = ?, due_bytes = ? WHERE site = ?`;
// The start of the trouble never lies after the look: a clock that was ahead then would hide it for too long.
const BAD = `UPDATE ${LOOKS_TABLE}
  SET failing_since = MIN(COALESCE(failing_since, seen_at), seen_at), failures = failures + 1, reason = ?, blocker = ?,
      due_operations = ?, due_bytes = ? WHERE site = ?`;

/** Notes how the look ended that noteSeen noted before. */
export function noteResult(db: DatabaseSync, site: string, { problem, due }: LookNote): void {
  inTransaction(db, () => {
    if (problem === null) {
      db.prepare(GOOD).run(due.operations, due.bytes, site);
      return;
    }
    const blocker = problem.blocker === null ? null : JSON.stringify(problem.blocker);
    db.prepare(BAD).run(problem.reason, blocker, due.operations, due.bytes, site);
  });
}

/** What the last look left. */
export interface LastLook {
  settledAt: string;
  due: LookNote['due'];
  problem: (NonNullable<LookNote['problem']> & { since: string }) | null;
}

/** Null: the server has not looked at the site yet. Throws when the row cannot be read. */
export function readLook(db: DatabaseSync, site: string): LastLook | null {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(LOOKS_TABLE);
  const row = has && db.prepare(`SELECT * FROM ${LOOKS_TABLE} WHERE site = ?`).get(site);
  if (!row) return null;
  const blocker = row.blocker === null ? null : (JSON.parse(String(row.blocker)) as Blocker);
  const problem = { reason: String(row.reason), blocker, since: String(row.failing_since) };
  return {
    settledAt: new Date(timeIn(row.unbroken_since) + OBSERVED_FOR_MS).toISOString(),
    due: { operations: Number(row.due_operations), bytes: Number(row.due_bytes) },
    problem: row.failing_since === null ? null : problem,
  };
}
