// Proves that nothing in a data folder changed while it was copied.
//
// Databases: `PRAGMA data_version` on ONE connection that stays open from before the copy to after it. SQLite changes
// it when another connection commits, in WAL mode too. The change counter in the file's header does not do: in WAL
// mode a commit leaves the file, and so its header, as it was. The connection's own statements never change it.
//
// Other files and links: their identity, size and times. One that came or went is a change as well.
//
// The server writes one table while it is idle: about once a minute it renews its row in `site_listeners` (the local
// ports that hear of a changed site, src/sites/notify.ts). That row means nothing after a restore, and a copy that
// takes a minute would never be good. So the content of the other tables decides for that one database.
import { createHash } from 'node:crypto';
import { type BigIntStats, lstatSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { type DataListing, listData, withoutSideFiles } from './data-files.js';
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
  const db = new DatabaseSync(file, { readOnly: true });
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
  /** Of the files elsewhere that are databases, by their path. */
  readonly otherDatabases: ReadonlyMap<string, DatabaseSync>;
  /** What changed since the watch began, or null. */
  change(): string | null;
  /** The same for the files elsewhere alone. */
  otherChange(): string | null;
  close(): void;
}

export interface Watched {
  /** All of the data folder (listData), and which of its files are databases. */
  listing: DataListing;
  databases: readonly string[];
  /** Files elsewhere that the archive takes too, and which of them are databases. */
  others?: { files: readonly string[]; databases: readonly string[] };
}

/** The files and links that count: a side file of a database belongs to it. */
const namesIn = ({ files, links }: DataListing, databases: ReadonlySet<string>): string[] => [
  ...withoutSideFiles(files, databases),
  ...links,
];

function changedList(before: ReadonlySet<string>, after: readonly string[]): string | null {
  const added = after.find((rel) => !before.has(rel));
  if (added !== undefined) return `${added} is new`;
  if (after.length === before.size) return null;
  const has = new Set(after);
  return `${[...before].find((rel) => !has.has(rel))} is gone`;
}

function openAll(files: readonly string[], fileOf: (name: string) => string): Map<string, WatchedDatabase> {
  const open = new Map<string, WatchedDatabase>();
  try {
    for (const name of files) open.set(name, watchDatabase(fileOf(name)));
    return open;
  } catch (error) {
    closeAll(open);
    throw error;
  }
}

function closeAll(open: ReadonlyMap<string, WatchedDatabase>): void {
  for (const { db } of open.values()) db.close();
}

const connectionsOf = (open: ReadonlyMap<string, WatchedDatabase>): Map<string, DatabaseSync> =>
  new Map([...open].map(([name, { db }]) => [name, db]));

/** The first of these files, or of these databases, that is not as it was. */
function firstChange(
  marks: ReadonlyMap<string, string>,
  markNow: (name: string) => string,
  open: ReadonlyMap<string, WatchedDatabase>,
): string | null {
  for (const [name, mark] of marks) if (markNow(name) !== mark) return `${name} changed`;
  for (const [name, database] of open) if (isDatabaseChanged(database)) return `the database ${name} changed`;
  return null;
}

/** Begins to watch. Whatever is read for the copy is read after this. */
export function watchChanges(dataDir: string, { listing, databases, others }: Watched): ChangeWatch {
  const inData = (rel: string): string => path.join(dataDir, rel);
  const markInData = (rel: string): string => fileMark(inData(rel));
  const known = new Set(databases);
  const names = new Set(namesIn(listing, known));
  const marks = new Map([...names].filter((rel) => !known.has(rel)).map((rel) => [rel, markInData(rel)]));
  const isOtherDatabase = new Set(others?.databases);
  const otherFiles = (others?.files ?? []).filter((file) => !isOtherDatabase.has(file));
  const otherMarks = new Map(otherFiles.map((file) => [file, namedFileMark(file)]));
  const open = openAll(databases, inData);
  let otherOpen: Map<string, WatchedDatabase>;
  try {
    otherOpen = openAll(others?.databases ?? [], (file) => file);
  } catch (error) {
    closeAll(open);
    throw error;
  }

  const otherChange = (): string | null => firstChange(otherMarks, namedFileMark, otherOpen);
  return {
    databases: connectionsOf(open),
    otherDatabases: connectionsOf(otherOpen),
    otherChange,
    change: () =>
      changedList(names, namesIn(listData(dataDir), known)) ?? firstChange(marks, markInData, open) ?? otherChange(),
    close: () => {
      closeAll(open);
      closeAll(otherOpen);
    },
  };
}
