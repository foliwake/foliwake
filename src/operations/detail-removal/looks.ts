// What the server saw when it last looked at a site by itself (look-after.ts), in a table of the site's state database:
// one row, which the next look replaces. It stays through a storage reset, as the approval does.
//
// It is the memory of the clock rule. Lists go by their age, and a wrong clock makes them old at once. So the server
// removes nothing by itself before its clock has gone on for seven days without a step back and without a gap of more
// than 48 hours between two looks. A long stop of the server is such a gap too.
//
// A copy of the database has the evidence of another past. A restore takes it out (forgetLooks). A folder that was
// copied by hand is known by the place of its database: its path, and the number that the disk gave the file.
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

import { rollBack } from '../../shared/sqlite-transaction.js';
import { storedKeepDays } from './records.js';
import type { KeepDays } from './retention.js';
import { type Blocker, DAY_MS } from './rule.js';

export const LOOKS_TABLE = 'operation_looks';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ${LOOKS_TABLE} (
  site TEXT PRIMARY KEY,
  look TEXT NOT NULL,
  place TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  unbroken_since TEXT NOT NULL,
  good_at TEXT,
  failing_since TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  blocker TEXT,
  due_operations INTEGER NOT NULL DEFAULT 0,
  due_bytes INTEGER NOT NULL DEFAULT 0,
  counted_at TEXT,
  counted_keep_days TEXT
);`;
/** When the due operations were counted, and by which setting. A table of an earlier version does not have them. */
const ADDED_COLUMNS = ['counted_at', 'counted_keep_days'] as const;

const LONGEST_GAP_MS = 2 * DAY_MS;
const OBSERVED_FOR_MS = 7 * DAY_MS;
/** A publication does not wait for a note: the look is tried again later. */
const STATEMENT_WAIT_MS = 200;

export interface Observation {
  /** The look that this was, for its result. */
  look: string;
  /** Since when the clock has gone on without a break. */
  unbrokenSince: string;
  /** From when on lists may go by themselves, if nothing breaks it. */
  settledAt: string;
  isSettled: boolean;
}

/** What a setting would let go, and has not gone: as it was counted at one time, by the setting of that time. */
export interface DueCount {
  operations: number;
  bytes: number;
  at: string;
  keepDays: KeepDays;
}

/** How a look ended. */
export interface LookNote {
  /** Why it could not do its work; null: it could. */
  problem: { reason: string; blocker: Blocker | null } | null;
  due: DueCount;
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

/** Which file the connection has open: a copy of it, or the same file under another path, is another place. */
function placeOf(db: DatabaseSync): string {
  const row = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get();
  const file = realpathSync(String(row?.file));
  return `${statSync(file, { bigint: true }).ino} ${file}`;
}

/** Takes the notes out of a restored database: they tell of the clock and the operations of another time. */
export function forgetLooks(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`DROP TABLE IF EXISTS ${LOOKS_TABLE}`);
  } finally {
    db.close();
  }
}

function addMissingColumns(db: DatabaseSync): void {
  const known = new Set(
    db
      .prepare('SELECT name FROM pragma_table_info(?)')
      .all(LOOKS_TABLE)
      .map(({ name }) => name),
  );
  for (const column of ADDED_COLUMNS) {
    if (!known.has(column)) db.exec(`ALTER TABLE ${LOOKS_TABLE} ADD COLUMN ${column} TEXT`);
  }
}

function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(SCHEMA);
    addMissingColumns(db);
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

type Row = Record<string, unknown>;

const rowOf = (db: DatabaseSync, site: string): Row | undefined =>
  db.prepare(`SELECT place, seen_at, unbroken_since FROM ${LOOKS_TABLE} WHERE site = ?`).get(site);

/** Since when the clock has gone on until `now`, by the notes of this very database; null: they do not prove it. */
function unbrokenSince(db: DatabaseSync, site: string, now: number): number | null {
  const row = rowOf(db, site);
  if (row === undefined || row.place !== placeOf(db)) return null;
  const [since, seenAt] = [timeIn(row.unbroken_since), timeIn(row.seen_at)];
  return isUnbroken(seenAt, now) && since <= seenAt ? since : null;
}

const NOTE_SEEN = `INSERT INTO ${LOOKS_TABLE} (site, look, place, seen_at, unbroken_since) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (site) DO UPDATE SET look = excluded.look, place = excluded.place, seen_at = excluded.seen_at,
    unbroken_since = excluded.unbroken_since`;

/**
 * Notes a look at the site, and tells since when the clock has gone on. The clock is read inside the transaction: so
 * the looks of two servers follow each other in the table as their times do.
 */
export function noteSeen(db: DatabaseSync, site: string, scannedAt: string, clock: () => Date): Observation {
  return inTransaction(db, () => {
    const now = clock().getTime();
    const known = isUnbroken(Date.parse(scannedAt), now) ? unbrokenSince(db, site, now) : null;
    const since = known ?? now;
    const look = randomBytes(8).toString('hex');
    db.prepare(NOTE_SEEN).run(site, look, placeOf(db), new Date(now).toISOString(), new Date(since).toISOString());
    const settledAt = since + OBSERVED_FOR_MS;
    return {
      look,
      unbrokenSince: new Date(since).toISOString(),
      settledAt: new Date(settledAt).toISOString(),
      isSettled: now >= settledAt,
    };
  });
}

/**
 * Whether lists may go by their age at this moment, inside the transaction that removes them. It notes the time, so
 * that the next batch sees every step back since this one.
 */
export function isClockSteady(db: DatabaseSync, site: string, now: Date): boolean {
  const since = unbrokenSince(db, site, now.getTime());
  if (since === null || now.getTime() < since + OBSERVED_FOR_MS) return false;
  db.prepare(`UPDATE ${LOOKS_TABLE} SET seen_at = ? WHERE site = ?`).run(now.toISOString(), site);
  return true;
}

const GOOD = `UPDATE ${LOOKS_TABLE}
  SET good_at = seen_at, failing_since = NULL, failures = 0, reason = NULL, blocker = NULL,
      due_operations = ?, due_bytes = ?, counted_at = ?, counted_keep_days = ? WHERE site = ? AND look = ?`;
// The start of the trouble never lies after the look: a clock that was ahead then would hide it for too long.
const BAD = `UPDATE ${LOOKS_TABLE}
  SET failing_since = MIN(COALESCE(failing_since, seen_at), seen_at), failures = failures + 1, reason = ?, blocker = ?,
      due_operations = ?, due_bytes = ?, counted_at = ?, counted_keep_days = ? WHERE site = ? AND look = ?`;

/** Notes how a look ended; nothing when another look at the site has begun since: that one says more. */
export function noteResult(db: DatabaseSync, site: string, look: string, { problem, due }: LookNote): void {
  const counted = [due.operations, due.bytes, due.at, String(due.keepDays)];
  inTransaction(db, () => {
    if (problem === null) {
      db.prepare(GOOD).run(...counted, site, look);
      return;
    }
    const blocker = problem.blocker === null ? null : JSON.stringify(problem.blocker);
    db.prepare(BAD).run(problem.reason, blocker, ...counted, site, look);
  });
}

/** What the last look left. */
export interface LastLook {
  settledAt: string;
  /** When it looked. */
  at: string;
  /** Null: it was counted by an earlier version, which did not note when and by which setting. */
  due: DueCount | null;
  problem: (NonNullable<LookNote['problem']> & { since: string }) | null;
}

function dueIn(row: Row): DueCount | null {
  const { counted_at: at, counted_keep_days: keepDays } = row;
  if (typeof at !== 'string' || typeof keepDays !== 'string') return null;
  const counts = { operations: Number(row.due_operations), bytes: Number(row.due_bytes) };
  return { ...counts, at, keepDays: storedKeepDays(keepDays) };
}

/** Null: the server has not looked at the site yet. Throws when the row cannot be read. */
export function readLook(db: DatabaseSync, site: string): LastLook | null {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(LOOKS_TABLE);
  const row = has && db.prepare(`SELECT * FROM ${LOOKS_TABLE} WHERE site = ?`).get(site);
  if (!row) return null;
  const blocker = row.blocker === null ? null : (JSON.parse(String(row.blocker)) as Blocker);
  const problem = { reason: String(row.reason), blocker, since: String(row.failing_since) };
  const due = dueIn(row);
  return {
    settledAt: new Date(timeIn(row.unbroken_since) + OBSERVED_FOR_MS).toISOString(),
    at: due?.at ?? String(row.seen_at),
    due,
    problem: row.failing_since === null ? null : problem,
  };
}
