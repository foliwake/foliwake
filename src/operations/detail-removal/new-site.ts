// A site that the engine makes now has no old operations, so nobody has to be asked about them: the default time is
// approved for it at once. Every other site asks: a question too many costs a click, an approval too many costs lists.
// Only the mark that the engine made when it created the site proves that it is new (new-site-mark.ts). The first
// binding of the bucket and the state folder uses it up.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { rollBack } from '../../shared/sqlite-transaction.js';
import { useWal } from '../../shared/sqlite-wal.js';
import type { BindingReport } from '../../sites/binding-checks.js';
import { resetMarkerPath } from '../../sites/unfinished-reset.js';
import { doesExist } from './folder.js';
import { takeNewSiteMark } from './new-site-mark.js';
import { APPROVALS_TABLE, CLEANINGS_TABLE, makeCleaningTables, writeApproval } from './records.js';
import { DEFAULT_KEEP_DAYS } from './retention.js';

/** Who approved it, in the reports. */
export const APPROVED_BY_DEFAULT = 'default:new-site';

type NewSite = { id: string; dbPath: string; stateDir: string };

const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

const hasRows = (db: DatabaseSync, table: string): boolean =>
  hasTable(db, table) && db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined;

/** A reset of the storage, and a new binding of the folder, put what was there before into the archive. */
const hasFormerState = (stateDir: string): boolean =>
  doesExist(path.join(stateDir, 'archive')) || doesExist(resetMarkerPath(stateDir));

/** Even a marked site is asked about when somebody has published or decided something: that is no new site. */
const FORMER_WORK = ['operations', 'branch_operations', APPROVALS_TABLE, CLEANINGS_TABLE] as const;

function approveIn(db: DatabaseSync, site: NewSite, now: Date): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!FORMER_WORK.some((table) => hasRows(db, table))) {
      makeCleaningTables(db);
      writeApproval(db, site.id, { keepDays: DEFAULT_KEEP_DAYS, by: APPROVED_BY_DEFAULT, at: now.toISOString() });
    }
    db.exec('COMMIT');
  } catch (error) {
    rollBack(db);
    throw error;
  }
}

/** After a binding for a new site was written. It never fails: a site without the approval is asked about later. */
export function approveForNewSite(site: NewSite, { create }: BindingReport, now = new Date()): void {
  const isMarked = takeNewSiteMark(site.stateDir, site.id);
  if (!isMarked || !create.store || !create.state) return;
  try {
    if (hasFormerState(site.stateDir)) return;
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
