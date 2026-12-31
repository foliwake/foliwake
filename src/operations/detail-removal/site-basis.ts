// What a decision about a site rests on, apart from its operations: which site this is, its setting and its approval.
// The page compares it to notice that somebody else decided meanwhile, and "keep everything" needs nothing more to be
// as it was shown: operations that lose their lists meanwhile are no reason to go on removing.
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import type { Site } from '../../sites/config.js';
import { doesExist } from './folder.js';
import { type Approval, readApproval } from './records.js';
import type { KeepDays } from './retention.js';

/** The path and the number that the disk gave it: a folder or file that took its place is another one. */
function placeOf(file: string): string | null {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat === undefined ? null : `${stat.dev} ${stat.ino} ${realpathSync(file)}`;
}

/** The names and places of the site: its state folder, its database and its storage. */
export const identityOf = ({ id, stateDir, dbPath, storageTarget }: Site) => [
  id,
  placeOf(stateDir),
  placeOf(dbPath),
  storageTarget,
];

export const digestOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const basisOf = (site: Site, { keepDays, approval }: { keepDays: KeepDays; approval: Approval | null }) =>
  digestOf([identityOf(site), keepDays, approval]);

/** `read` on a connection that cannot write; null: there is no database yet. */
export function readFrom<T>({ dbPath }: Site, read: (db: DatabaseSync) => T): T | null {
  if (!doesExist(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 1000');
    return read(db);
  } finally {
    db.close();
  }
}

export const approvalOf = (site: Site): Approval | null => readFrom(site, (db) => readApproval(db, site.id));
