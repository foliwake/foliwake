// A site that the engine makes now has no old operations, so nobody has to be asked about them: the default time is
// approved for it at once. Every other site asks: a question too many costs a click, an approval too many costs lists.
// A site is new when its bucket and its state folder have just been bound to it, and nothing in the folder or in its
// database tells of a time before: no archive and no unfinished storage reset, no publication and no branch, and no
// operation but those that make a site, of this site and of this day.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { rollBack } from '../../shared/sqlite-transaction.js';
import { useWal } from '../../shared/sqlite-wal.js';
import type { OperationKind } from '../../core/operations/schemas.js';
import type { BindingReport } from '../../sites/binding-checks.js';
import { resetMarkerPath } from '../../sites/unfinished-reset.js';
import { doesExist } from './folder.js';
import { APPROVALS_TABLE, CLEANINGS_TABLE, makeCleaningTables, writeApproval } from './records.js';
import { DEFAULT_KEEP_DAYS } from './retention.js';
import { DAY_MS } from './rule.js';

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

/** What happens to a site before it has its first release. */
const FIRST_KINDS: ReadonlySet<unknown> = new Set<OperationKind>(['create', 'code.prepare', 'code.deploy', 'sync']);

/** An operation that does not belong to the making of the site. A time that is no date, or lies ahead, counts too. */
function hasOtherOperations(db: DatabaseSync, site: string, now: number): boolean {
  if (!hasTable(db, 'core_operations')) return false;
  const isOfToday = (at: number): boolean => at >= now - DAY_MS && at <= now;
  const rows = db.prepare('SELECT kind, site, started_at FROM core_operations').all();
  return rows.some(
    (row) => row.site !== site || !FIRST_KINDS.has(row.kind) || !isOfToday(Date.parse(String(row.started_at))),
  );
}

/** Only syncs have links before the first release; the others name publications and branches that were there. */
const hasFormerLinks = (db: DatabaseSync): boolean =>
  hasTable(db, 'core_operation_links') &&
  db.prepare("SELECT 1 FROM core_operation_links WHERE kind <> 'attempt' LIMIT 1").get() !== undefined;

const FORMER_WORK = ['operations', 'branch_operations', APPROVALS_TABLE, CLEANINGS_TABLE] as const;

const isNew = (db: DatabaseSync, { id }: NewSite, now: Date): boolean =>
  !FORMER_WORK.some((table) => hasRows(db, table)) &&
  !hasFormerLinks(db) &&
  !hasOtherOperations(db, id, now.getTime());

function approveIn(db: DatabaseSync, site: NewSite, now: Date): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (isNew(db, site, now)) {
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
  if (!create.store || !create.state) return;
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
