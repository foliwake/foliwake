// Before the server reads a whole history that nobody asked it to read, the database must have its write-ahead log. A
// restored one has none: then a reader keeps out everybody who writes, and a publisher that opens the database, and
// turns the log on, waits in vain for a long read to end. So the log is turned on here first, without waiting.
//
// That writes into the database, so nothing may say that it is another site's. This is looked up in short reads, each
// of which lets the others in.
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';

import { isBusy, tryWal } from '../../shared/sqlite-wal.js';
import type { Site } from '../../sites/config.js';
import { doesExist, readStateFolder, unreadable } from './folder.js';
import { openForNotes } from './looks.js';
import { type Blocker, isUncertain, shown } from './rule.js';
import type { InspectedSite } from './site-report.js';

/** Rows of the publisher in one read: a body can have more than a megabyte. */
const ROWS_AT_ONCE = 10;

/** A connection that opens or closes holds the database for a moment, also one with the log. */
const SHORT_WAIT_MS = 200;

/** `blocked`: the database may be another site's, or cannot be read, so nothing is written into it. */
export type ReadyToRead = { state: 'ready' } | { state: 'busy' } | { state: 'blocked'; blocker: Blocker };

const isLogOn = (db: DatabaseSync): boolean => db.prepare('PRAGMA journal_mode').get()?.journal_mode === 'wal';

const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

const otherSite = (operation: unknown, site: unknown): Blocker => ({
  reason: 'other-site',
  operation: String(operation),
  detail: `it belongs to the site ${shown(site)}`,
});

/** An operation of core that is another site's; null: there is none. Quick, for it reads an index. */
export function otherInCore(db: DatabaseSync, site: string): Blocker | null {
  if (!hasTable(db, 'core_operations')) return null;
  const row = db.prepare('SELECT id, site FROM core_operations WHERE site < ? OR site > ? LIMIT 1').get(site, site);
  return row === undefined ? null : otherSite(row.id, row.site);
}

const NAMED_SITES = `
  SELECT rowid AS place, operation_id AS id,
         CASE WHEN json_valid(intent) THEN json_extract(intent, '$.site') END AS site
  FROM operations WHERE rowid > ? ORDER BY rowid LIMIT ${ROWS_AT_ONCE}`;

function otherInPublisher(db: DatabaseSync, site: string): Blocker | null {
  if (!hasTable(db, 'operations')) return null;
  const read = db.prepare(NAMED_SITES);
  let last = Number.MIN_SAFE_INTEGER;
  for (;;) {
    const rows: Array<Record<string, SQLOutputValue>> = read.all(last); // a transaction of its own
    const other = rows.find((row) => row.site !== null && row.site !== site);
    if (other !== undefined) return otherSite(other.id, other.site);
    if (rows.length < ROWS_AT_ONCE) return null;
    last = Number(rows.at(-1)?.place);
  }
}

const hasPublications = (db: DatabaseSync): boolean =>
  hasTable(db, 'operations') && db.prepare('SELECT 1 FROM operations LIMIT 1').get() !== undefined;

/** Null: nothing says that the database is not the site's own. */
async function ownerProblem(db: DatabaseSync, site: Site): Promise<Blocker | null> {
  const folder = await readStateFolder(site);
  const ofFolder = folder.blockersWith(hasPublications(db)).find(isUncertain);
  if (ofFolder !== undefined) return ofFolder;
  return otherInCore(db, site.id) ?? (folder.mayHaveOtherNames ? null : otherInPublisher(db, site.id));
}

/** What in the database or beside it names another site, or leaves that open; null: nothing. Throws when it is busy. */
export async function signOfOthers(site: Site): Promise<Blocker | null> {
  const db = new DatabaseSync(site.dbPath, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${SHORT_WAIT_MS}`);
    return await ownerProblem(db, site);
  } finally {
    db.close();
  }
}

/** The same as a yes or no: what cannot be told may be another site's. */
export const mayBeOthers = (site: Site): Promise<boolean> =>
  signOfOthers(site).then(
    (sign) => sign !== null,
    () => true,
  );

/**
 * Whether the site may be written into by what the scan found. A table without a column that the scan needs was not
 * read: whose it is has to be looked up apart.
 */
export async function isProvenOwner(site: Site, { isOwnDatabase, report }: InspectedSite): Promise<boolean> {
  if (!isOwnDatabase) return false;
  const isUnread = report.blocked?.first.some(({ reason }) => reason === 'missing-evidence') ?? false;
  return !isUnread || !(await mayBeOthers(site));
}

function turnLogOn(dbPath: string): ReadyToRead {
  const db = openForNotes(dbPath);
  if (db === null) return { state: 'ready' };
  try {
    return { state: tryWal(db) ? 'ready' : 'busy' };
  } finally {
    db.close();
  }
}

async function prepare(site: Site): Promise<ReadyToRead> {
  const db = new DatabaseSync(site.dbPath, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${SHORT_WAIT_MS}`);
    if (isLogOn(db)) return { state: 'ready' };
    const blocker = await ownerProblem(db, site);
    if (blocker !== null) return { state: 'blocked', blocker };
  } finally {
    db.close();
  }
  return turnLogOn(site.dbPath);
}

/** Whether the whole history can be read now without standing in anybody's way. */
export async function readyToRead(site: Site): Promise<ReadyToRead> {
  try {
    return doesExist(site.dbPath) ? await prepare(site) : { state: 'ready' };
  } catch (error) {
    if (isBusy(error)) return { state: 'busy' };
    const detail = `the state database cannot be read (${(error as Error).message})`;
    return { state: 'blocked', blocker: unreadable(detail) };
  }
}
