// A site that the engine makes now has no old operations, so nobody has to be asked about them: the default time is
// approved for it at once. Every other site asks. A site is new when its bucket and its state folder have just been
// bound to it for the first time, and its database has no publication and no operation from before that day.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { rollBack } from '../../shared/sqlite-transaction.js';
import { useWal } from '../../shared/sqlite-wal.js';
import type { BindingReport } from '../../sites/binding-checks.js';
import { makeCleaningTables, readApproval, writeApproval } from './records.js';
import { DEFAULT_KEEP_DAYS } from './retention.js';
import { DAY_MS } from './rule.js';

/** Who approved it, in the reports. */
export const APPROVED_BY_DEFAULT = 'default:new-site';

type NewSite = { id: string; dbPath: string };

const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

const hasRows = (db: DatabaseSync, table: string): boolean =>
  hasTable(db, table) && db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined;

/** What made the site, and a first sync, may be there. A time that is no date, or lies ahead, counts as old. */
function hasOlderWork(db: DatabaseSync, now: Date): boolean {
  if (hasRows(db, 'operations') || hasRows(db, 'branch_operations')) return true;
  if (!hasTable(db, 'core_operations')) return false;
  const isOfToday = (at: number): boolean => at >= now.getTime() - DAY_MS && at <= now.getTime();
  const rows = db.prepare('SELECT started_at FROM core_operations').all();
  return rows.some(({ started_at: at }) => !isOfToday(Date.parse(String(at))));
}

function approveIn(db: DatabaseSync, { id }: NewSite, now: Date): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!hasOlderWork(db, now) && readApproval(db, id) === null) {
      makeCleaningTables(db);
      writeApproval(db, id, { keepDays: DEFAULT_KEEP_DAYS, by: APPROVED_BY_DEFAULT, at: now.toISOString() });
    }
    db.exec('COMMIT');
  } catch (error) {
    rollBack(db);
    throw error;
  }
}

/** After a binding for a new site was written. It never fails: a site without the approval is asked about later. */
export function approveForNewSite(site: NewSite, { create }: BindingReport, now = new Date()): void {
  if (!create.store || !create.state) return;
  try {
    mkdirSync(path.dirname(site.dbPath), { recursive: true });
    const db = new DatabaseSync(site.dbPath);
    useWal(db);
    try {
      approveIn(db, site, now);
    } finally {
      db.close();
    }
  } catch {
    // A database that somebody holds, or no room: the site is made all the same.
  }
}
