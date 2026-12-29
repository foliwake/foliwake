// Proves that nothing in a data folder changed while it was copied.
//
// Databases: `PRAGMA data_version` on ONE connection that stays open from before the copy to after it. SQLite changes
// it when another connection commits, in WAL mode too. The change counter in the file's header does not do: in WAL
// mode a commit leaves the file, and so its header, as it was. The connection's own statements never change it.
//
// Other files: their identity, size and times. A file that came or went is a change as well.
//
// The server writes one table while it is idle: about once a minute it renews its row in `site_listeners` (the local
// ports that hear of a changed site, src/sites/notify.ts). That row means nothing after a restore, and a copy that
// takes a minute would never be good. So the content of the other tables decides for that one database.
import { createHash } from 'node:crypto';
import { type BigIntStats, lstatSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { filesOf } from './data-files.js';
import { hasTable } from './site-facts.js';

/** Renewed by an idle server; everything else in its database counts. */
const HEARTBEAT = 'site_listeners';

const markOf = (stats: BigIntStats | undefined): string =>
  stats ? [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(':') : 'absent';

const fileMark = (file: string): string => markOf(lstatSync(file, { bigint: true, throwIfNoEntry: false }));
/** Of a file that an operator named: what a link leads to. */
const namedFileMark = (file: string): string => markOf(statSync(file, { bigint: true, throwIfNoEntry: false }));

/** Which file a path names: a database that was replaced by another file changes nothing in the one that is open. */
function placeOf(file: string): string {
  const stats = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stats ? `${stats.dev}:${stats.ino}` : 'absent';
}

const dataVersion = (db: DatabaseSync): number => Number(db.prepare('PRAGMA data_version').get()!.data_version);

const asText = (_key: string, value: unknown): unknown => (typeof value === 'bigint' ? `${value}n` : value);

/** A hash of a database's schema and rows, without the heartbeat, all from one moment. */
function contentWithoutHeartbeat(db: DatabaseSync): string {
  const hash = createHash('sha256');
  db.exec('BEGIN');
  try {
    const schema = db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all();
    hash.update(JSON.stringify(schema));
    for (const { type, name } of schema) {
      if (type !== 'table' || name === HEARTBEAT) continue;
      const rows = db.prepare(`SELECT * FROM "${String(name).replaceAll('"', '""')}"`);
      rows.setReadBigInts(true);
      hash.update(`\0${name}\0`);
      for (const row of rows.iterate()) hash.update(`${JSON.stringify(row, asText)}\n`);
    }
  } finally {
    db.exec('COMMIT');
  }
  return hash.digest('hex');
}

interface WatchedDatabase {
  file: string;
  db: DatabaseSync;
  place: string;
  version: number;
  /** Of the database with the heartbeat only. */
  content: string | null;
}

function watchDatabase(file: string): WatchedDatabase {
  const place = placeOf(file);
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 30000');
    // The version first: a write between the two is then seen as a change, never missed.
    const version = dataVersion(db);
    const content = hasTable(db, HEARTBEAT) ? contentWithoutHeartbeat(db) : null;
    return { file, db, place, version, content };
  } catch (error) {
    db.close();
    throw error;
  }
}

function isDatabaseChanged({ file, db, place, version, content }: WatchedDatabase): boolean {
  if (placeOf(file) !== place) return true;
  if (dataVersion(db) === version) return false;
  return content === null || contentWithoutHeartbeat(db) !== content;
}

export interface ChangeWatch {
  /** The open connection of each database, by its path in the data folder. No other one is needed to copy it. */
  readonly databases: ReadonlyMap<string, DatabaseSync>;
  /** What changed since the watch began, or null. */
  change(): string | null;
  close(): void;
}

function changedList(before: readonly string[], after: readonly string[]): string | null {
  const had = new Set(before);
  const has = new Set(after);
  const added = after.find((rel) => !had.has(rel));
  if (added !== undefined) return `${added} is new`;
  const gone = before.find((rel) => !has.has(rel));
  return gone === undefined ? null : `${gone} is gone`;
}

export interface Watched {
  /** Every archived file of the folder (filesOf), and which of them are databases. */
  files: readonly string[];
  databases: readonly string[];
  /** Files elsewhere that the archive takes too. */
  others: readonly string[];
}

/** Begins to watch. Whatever is read for the copy is read after this. */
export function watchChanges(dataDir: string, { files, databases, others }: Watched): ChangeWatch {
  const isDatabase = new Set(databases);
  const marks = new Map<string, string>();
  for (const rel of files) if (!isDatabase.has(rel)) marks.set(rel, fileMark(path.join(dataDir, rel)));
  const otherMarks = new Map(others.map((file) => [file, namedFileMark(file)]));
  const open = new Map<string, WatchedDatabase>();
  const close = (): void => {
    for (const { db } of open.values()) db.close();
  };
  try {
    for (const rel of databases) open.set(rel, watchDatabase(path.join(dataDir, rel)));
  } catch (error) {
    close();
    throw error;
  }

  function change(): string | null {
    const list = changedList(files, filesOf(dataDir));
    if (list !== null) return list;
    for (const [rel, mark] of marks) if (fileMark(path.join(dataDir, rel)) !== mark) return `${rel} changed`;
    for (const [file, mark] of otherMarks) if (namedFileMark(file) !== mark) return `${file} changed`;
    for (const [rel, database] of open) if (isDatabaseChanged(database)) return `the database ${rel} changed`;
    return null;
  }

  const connections = new Map([...open].map(([rel, { db }]) => [rel, db]));
  return { databases: connections, change, close };
}
