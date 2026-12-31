// What a site's state database remembers of its cleaning: the approval (`operation_retention`), and a journal with a
// row per run (`operation_cleanings`), and the decisions of the dashboard by their IDs (`operation_decisions`). The
// tables are made with the first approval; all stay through a storage reset.
// (What the server saw when it last looked at the site is beside them: looks.ts.)
//
// An approval names the time that was shown to whoever gave it, and it authorises that time as the least: a longer
// one, and a return to it, need no new approval; a shorter one does. An approval of `forever` allows no cleaning until
// it is replaced. So whoever may edit a site can keep more, and never remove more than was approved.
import { randomBytes } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

import { FOREVER, isKeepDays } from '../../sources/snapshot-retention.js';
import { type KeepDays, daysOf } from './retention.js';
import type { Group } from './rule.js';

const APPROVALS_TABLE = 'operation_retention';
const CLEANINGS_TABLE = 'operation_cleanings';
const DECISIONS_TABLE = 'operation_decisions';
export const CLEANING_TABLES = [APPROVALS_TABLE, CLEANINGS_TABLE, DECISIONS_TABLE] as const;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ${APPROVALS_TABLE} (
  site TEXT PRIMARY KEY,
  keep_days TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${DECISIONS_TABLE} (
  id TEXT PRIMARY KEY,
  site TEXT NOT NULL,
  choice TEXT NOT NULL,
  decided_by TEXT NOT NULL,
  decided_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${CLEANINGS_TABLE} (
  id TEXT PRIMARY KEY,
  site TEXT NOT NULL,
  keep_days TEXT NOT NULL,
  cut_off TEXT NOT NULL,
  started_by TEXT NOT NULL,
  started_at TEXT NOT NULL,
  last_batch_at TEXT,
  batches INTEGER NOT NULL DEFAULT 0,
  previews INTEGER NOT NULL DEFAULT 0,
  publications INTEGER NOT NULL DEFAULT 0,
  syncs INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  ended TEXT,
  ended_at TEXT
);`;

export const makeCleaningTables = (db: DatabaseSync): void => db.exec(SCHEMA);

const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

export interface Approval {
  keepDays: KeepDays;
  by: string;
  at: string;
}

/** Throws when it is no time that lists can stay. */
export function storedKeepDays(text: unknown): KeepDays {
  const value = text === FOREVER ? FOREVER : Number(text);
  if (!isKeepDays(value)) throw new Error('what was approved for the site cannot be read');
  return value;
}

/** What was approved for the site; null: nothing yet. Throws when it cannot be read. */
export function readApproval(db: DatabaseSync, site: string): Approval | null {
  if (!hasTable(db, APPROVALS_TABLE)) return null;
  const row = db.prepare(`SELECT keep_days, approved_by, approved_at FROM ${APPROVALS_TABLE} WHERE site = ?`).get(site);
  if (row === undefined) return null;
  return { keepDays: storedKeepDays(row.keep_days), by: String(row.approved_by), at: String(row.approved_at) };
}

export function writeApproval(db: DatabaseSync, site: string, { keepDays, by, at }: Approval): void {
  const columns = 'site, keep_days, approved_by, approved_at';
  const sql = `INSERT OR REPLACE INTO ${APPROVALS_TABLE} (${columns}) VALUES (?, ?, ?, ?)`;
  db.prepare(sql).run(site, String(keepDays), by, at);
}

/** `remove`: what was shown goes, and the server goes on by itself. `keep`: nothing is ever removed. */
export type Choice = 'remove' | 'keep';

/** One submission of the dashboard, by the ID that the numbers had. */
export interface Submission {
  id: string;
  choice: Choice;
}

export type StoredDecision = Submission & { by: string; at: string };

/** Notes a decision in the transaction of its approval; throws when the ID was used before. */
export function noteDecision(db: DatabaseSync, site: string, { id, choice, by, at }: StoredDecision): void {
  const columns = 'id, site, choice, decided_by, decided_at';
  db.prepare(`INSERT INTO ${DECISIONS_TABLE} (${columns}) VALUES (?, ?, ?, ?, ?)`).run(id, site, choice, by, at);
}

/** The decision that was approved under this ID; null: none was. Throws when it cannot be read. */
export function readDecision(db: DatabaseSync, site: string, id: string): StoredDecision | null {
  if (!hasTable(db, DECISIONS_TABLE)) return null;
  const sql = `SELECT choice, decided_by, decided_at FROM ${DECISIONS_TABLE} WHERE site = ? AND id = ?`;
  const row = db.prepare(sql).get(site, id);
  if (row === undefined) return null;
  const { choice } = row;
  if (choice !== 'keep' && choice !== 'remove') throw new Error('what was decided under this ID cannot be read');
  return { id, choice, by: String(row.decided_by), at: String(row.decided_at) };
}

/** Whether what was approved covers the setting `keepDays`: lists then go when they are as old as the setting says. */
export function isApproved(approval: Approval | null, keepDays: KeepDays): boolean {
  if (approval === null || approval.keepDays === FOREVER || keepDays === FOREVER) return false;
  return daysOf(keepDays) >= daysOf(approval.keepDays);
}

/**
 * How long lists stay when nobody is asked: the longer time of the setting and the approval. Null: none goes by itself.
 */
export function automaticKeepDays(approval: Approval | null, setting: KeepDays): number | null {
  if (approval === null || approval.keepDays === FOREVER || setting === FOREVER) return null;
  return Math.max(approval.keepDays, setting);
}

export type Counts = Record<Group, number>;

/**
 * Why a run ended; null: it has not, or its process stopped. What it removed until then is in its row all the same.
 * `not-allowed`: whoever said yes may not decide any more, so the run never began.
 */
export type Ending =
  | 'done'
  | 'stopped'
  | 'busy'
  | 'blocked'
  | 'setting-changed'
  | 'approval-changed'
  | 'clock-changed'
  | 'not-allowed'
  | 'failed';

export interface Cleaning extends Counts {
  id: string;
  keepDays: KeepDays;
  cutOff: string;
  startedAt: string;
  lastBatchAt: string | null;
  batches: number;
  bytes: number;
  ended: Ending | null;
  endedAt: string | null;
}

export interface NewCleaning {
  site: string;
  keepDays: number;
  cutOff: string;
  by: string;
  at: string;
}

/** The ID of the new row. */
export function beginCleaning(db: DatabaseSync, { site, keepDays, cutOff, by, at }: NewCleaning): string {
  const id = `oc_${randomBytes(16).toString('hex')}`;
  const columns = 'id, site, keep_days, cut_off, started_by, started_at';
  db.prepare(`INSERT INTO ${CLEANINGS_TABLE} (${columns}) VALUES (?, ?, ?, ?, ?, ?)`).run(
    id,
    site,
    String(keepDays),
    cutOff,
    by,
    at,
  );
  return id;
}

const ADD_BATCH = `UPDATE ${CLEANINGS_TABLE} SET last_batch_at = ?, batches = batches + 1, previews = previews + ?,
  publications = publications + ?, syncs = syncs + ?, bytes = bytes + ? WHERE id = ? AND ended IS NULL`;

/** The journal must have the run: what cannot be noted is not done, for its transaction is undone. */
function updateRun(db: DatabaseSync, sql: string, id: string, values: readonly SQLInputValue[]): void {
  const { changes } = db.prepare(sql).run(...values, id);
  if (Number(changes) !== 1) throw new Error('the journal of cleanings does not have this run any more');
}

/** Adds what a batch removes, in the transaction of the batch. */
export function noteBatch(
  db: DatabaseSync,
  id: string,
  { previews, publications, syncs, bytes, at }: Counts & { bytes: number; at: string },
): void {
  updateRun(db, ADD_BATCH, id, [at, previews, publications, syncs, bytes]);
}

export function endCleaning(db: DatabaseSync, id: string, ended: Ending, at: string): void {
  updateRun(db, `UPDATE ${CLEANINGS_TABLE} SET ended_at = ?, ended = ? WHERE id = ? AND ended IS NULL`, id, [
    at,
    ended,
  ]);
}

/** The run of the site that began last; null: none. */
export function lastCleaning(db: DatabaseSync, site: string): Cleaning | null {
  if (!hasTable(db, CLEANINGS_TABLE)) return null;
  const sql = `SELECT * FROM ${CLEANINGS_TABLE} WHERE site = ? ORDER BY started_at DESC, rowid DESC LIMIT 1`;
  const row = db.prepare(sql).get(site);
  if (row === undefined) return null;
  const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
  return {
    id: String(row.id),
    keepDays: storedKeepDays(row.keep_days),
    cutOff: String(row.cut_off),
    startedAt: String(row.started_at),
    lastBatchAt: textOrNull(row.last_batch_at),
    batches: Number(row.batches),
    previews: Number(row.previews),
    publications: Number(row.publications),
    syncs: Number(row.syncs),
    bytes: Number(row.bytes),
    ended: textOrNull(row.ended) as Ending | null, // only this module writes it
    endedAt: textOrNull(row.ended_at),
  };
}
