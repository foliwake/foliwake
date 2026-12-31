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
  problem TEXT,
  reason TEXT,
  blocker TEXT,
  due_operations INTEGER NOT NULL DEFAULT 0,
  due_bytes INTEGER NOT NULL DEFAULT 0,
  restarts INTEGER NOT NULL DEFAULT 0,
  restart_reason TEXT,
  break_seen_at TEXT,
  counted_at TEXT,
  counted_keep_days TEXT
);`;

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
  /** How often the period has begun again since lists could go last, and why the last time; null: it has not. */
  restarts: { count: number; reason: string } | null;
}

/** What a setting would let go, and has not gone: as it was counted at one time, by the setting of that time. */
export interface DueCount {
  operations: number;
  bytes: number;
  at: string;
  keepDays: KeepDays;
}

/**
 * What stands in the way. `held`: lists are due and approved, but the period begins again and again. `locked`: a
 * process of another host name has the site, and only a person can tell whether it is gone.
 */
export type ProblemKind = 'blocked' | 'busy' | 'failed' | 'held' | 'locked';

/** How a look ended. */
export interface LookNote {
  /** Why it could not do its work; null: it could. */
  problem: { kind: ProblemKind; reason: string; blocker: Blocker | null } | null;
  due: DueCount;
  /** The clock has gone on for long enough: what kept lists from going until now is over. */
  isSettled: boolean;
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

/** Whether it is the state of a site at all: any file can have the name of one. */
const hasOperations = (db: DatabaseSync): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN ('core_operations', 'state_lock')").get() !==
  undefined;

/** Takes the notes out of a restored database: they tell of the clock and the operations of another time. */
export function forgetLooks(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    if (hasOperations(db)) db.exec(`DROP TABLE IF EXISTS ${LOOKS_TABLE}`);
  } finally {
    db.close();
  }
}

const columnsIn = (db: DatabaseSync): string =>
  db
    .prepare(`SELECT name FROM pragma_table_info('${LOOKS_TABLE}') ORDER BY cid`)
    .all()
    .map(({ name }) => String(name))
    .join();

const COLUMNS = [...SCHEMA.matchAll(/^ {2}(\w+) /gm)].map(([, name]) => name).join();

/** Notes of another version are thrown away: without them the seven days begin again, which is safe. */
function makeTable(db: DatabaseSync): void {
  db.exec(SCHEMA);
  if (columnsIn(db) !== COLUMNS) db.exec(`DROP TABLE ${LOOKS_TABLE}; ${SCHEMA}`);
}

function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    makeTable(db);
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    rollBack(db);
    throw error;
  }
}

const timeIn = (value: unknown): number => (typeof value === 'string' ? Date.parse(value) : Number.NaN);

type Row = Record<string, unknown>;

const rowOf = (db: DatabaseSync, site: string): Row | undefined =>
  db.prepare(`SELECT * FROM ${LOOKS_TABLE} WHERE site = ?`).get(site);

const SET_BACK = 'the clock was set back';
const UNREADABLE = 'the notes about the clock cannot be read';

/** Why a clock cannot have gone on from one time to the other; null: it can. */
function breakBetween(from: number, to: number): string | null {
  if (!Number.isFinite(to - from)) return UNREADABLE;
  if (to < from) return SET_BACK;
  return to - from > LONGEST_GAP_MS ? 'the server did not look at the site for more than 48 hours' : null;
}

/** Why the notes do not prove that the clock has gone on until `now`; null: they do. */
function breakIn(db: DatabaseSync, row: Row, now: number): string | null {
  if (row.place !== placeOf(db)) return 'the database is not the same file any more, as after a copy or a move';
  const [since, seenAt] = [timeIn(row.unbroken_since), timeIn(row.seen_at)];
  return since <= seenAt ? breakBetween(seenAt, now) : UNREADABLE;
}

/** Until the clock has caught up, everybody sees the break that a batch has noted: it counts once. */
const isNotedBreak = (row: Row, now: number, reason: string): boolean =>
  reason === SET_BACK && now >= timeIn(row.break_seen_at);

const NOTE_SEEN = `INSERT INTO ${LOOKS_TABLE} (site, look, place, seen_at, unbroken_since, restarts, restart_reason)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (site) DO UPDATE SET look = excluded.look, place = excluded.place, seen_at = excluded.seen_at,
    unbroken_since = excluded.unbroken_since, restarts = excluded.restarts, restart_reason = excluded.restart_reason,
    break_seen_at = NULL`;

/**
 * Notes a look at the site, and tells since when the clock has gone on. The clock is read inside the transaction: so
 * the looks of two servers follow each other in the table as their times do.
 */
export function noteSeen(db: DatabaseSync, site: string, scannedAt: string, clock: () => Date): Observation {
  return inTransaction(db, () => {
    const now = clock().getTime();
    const row = rowOf(db, site);
    const broken = row === undefined ? null : (breakBetween(Date.parse(scannedAt), now) ?? breakIn(db, row, now));
    const since = row === undefined || broken !== null ? now : timeIn(row.unbroken_since);
    const isNew = row !== undefined && broken !== null && !isNotedBreak(row, now, broken);
    const count = Number(row?.restarts ?? 0) + Number(isNew);
    const reason = broken ?? (row?.restart_reason as string | null | undefined) ?? null;
    const [seenAt, unbrokenSince] = [new Date(now).toISOString(), new Date(since).toISOString()];
    const look = randomBytes(8).toString('hex');
    db.prepare(NOTE_SEEN).run(site, look, placeOf(db), seenAt, unbrokenSince, count, reason);
    const settledAt = since + OBSERVED_FOR_MS;
    return {
      look,
      unbrokenSince,
      settledAt: new Date(settledAt).toISOString(),
      isSettled: now >= settledAt,
      restarts: count === 0 || reason === null ? null : { count, reason },
    };
  });
}

/**
 * Notes a break that a batch sees. The period begins again at the latest time that is known, so nothing of a newer look
 * is lost, and a clock that catches up later does not bring the old period back.
 */
function noteBreak(db: DatabaseSync, site: string, row: Row, now: number, reason: string): void {
  const latest = new Date(Math.max(now, timeIn(row.seen_at) || now)).toISOString();
  if (isNotedBreak(row, now, reason)) return;
  const seenNow = new Date(now).toISOString();
  const changes = 'seen_at = ?, unbroken_since = ?, restarts = restarts + 1, restart_reason = ?, break_seen_at = ?';
  db.prepare(`UPDATE ${LOOKS_TABLE} SET ${changes} WHERE site = ?`).run(latest, latest, reason, seenNow, site);
}

/**
 * Whether lists may go by their age at this moment, inside the transaction that removes them. It notes the time, so
 * that the next batch sees every step back since this one. When it answers false, that transaction has to be kept: it
 * has the break.
 */
export function isClockSteady(db: DatabaseSync, site: string, at: Date): boolean {
  const now = at.getTime();
  const row = rowOf(db, site);
  if (row === undefined) return false;
  const broken = breakIn(db, row, now);
  if (broken !== null) {
    noteBreak(db, site, row, now, broken);
    return false;
  }
  if (now < timeIn(row.unbroken_since) + OBSERVED_FOR_MS) return false;
  db.prepare(`UPDATE ${LOOKS_TABLE} SET seen_at = ? WHERE site = ?`).run(at.toISOString(), site);
  return true;
}

const GOOD = `UPDATE ${LOOKS_TABLE}
  SET good_at = seen_at, failing_since = NULL, failures = 0, problem = NULL, reason = NULL, blocker = NULL,
      due_operations = ?, due_bytes = ?, counted_at = ?, counted_keep_days = ?,
      restarts = CASE WHEN ? THEN 0 ELSE restarts END, restart_reason = CASE WHEN ? THEN NULL ELSE restart_reason END
  WHERE site = ? AND look = ?`;
// The start of the trouble never lies after the look: a clock that was ahead then would hide it for too long.
const BAD = `UPDATE ${LOOKS_TABLE}
  SET failing_since = MIN(COALESCE(failing_since, seen_at), seen_at), failures = failures + 1, problem = ?,
      reason = ?, blocker = ?, due_operations = ?, due_bytes = ?, counted_at = ?, counted_keep_days = ?
  WHERE site = ? AND look = ?`;

/** Notes how a look ended; nothing when another look at the site has begun since: that one says more. */
export function noteResult(db: DatabaseSync, site: string, look: string, { problem, due, isSettled }: LookNote): void {
  const counted = [due.operations, due.bytes, due.at, String(due.keepDays)];
  inTransaction(db, () => {
    if (problem === null) {
      db.prepare(GOOD).run(...counted, Number(isSettled), Number(isSettled), site, look);
      return;
    }
    const blocker = problem.blocker === null ? null : JSON.stringify(problem.blocker);
    db.prepare(BAD).run(problem.kind, problem.reason, blocker, ...counted, site, look);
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

const isProblemKind = (kind: unknown): kind is ProblemKind =>
  kind === 'blocked' || kind === 'busy' || kind === 'failed' || kind === 'held' || kind === 'locked';

function problemIn(row: Row): LastLook['problem'] {
  if (typeof row.failing_since !== 'string') return null;
  const blocker = typeof row.blocker === 'string' ? (JSON.parse(row.blocker) as Blocker) : null;
  const kind = isProblemKind(row.problem) ? row.problem : blocker === null ? 'failed' : 'blocked';
  return { kind, reason: String(row.reason), blocker, since: row.failing_since };
}

/**
 * Null: the server has not looked at the site yet. A table of another version may lack columns until the next look.
 * Throws when the row cannot be read.
 */
export function readLook(db: DatabaseSync, site: string): LastLook | null {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(LOOKS_TABLE);
  const row = has && db.prepare(`SELECT * FROM ${LOOKS_TABLE} WHERE site = ?`).get(site);
  if (!row) return null;
  const due = dueIn(row);
  return {
    settledAt: new Date(timeIn(row.unbroken_since) + OBSERVED_FOR_MS).toISOString(),
    at: due?.at ?? String(row.seen_at),
    due,
    problem: problemIn(row),
  };
}
