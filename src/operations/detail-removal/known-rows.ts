// The operations as one connection read them before, so that a cleaning can ask in each of its transactions what holds
// now without reading every body again, while others wait. Nothing is taken on trust: when anybody else has written to
// the database, every row is compared with what is known of it, inside SQLite, and the ones that differ are read.
import type { DatabaseSync } from 'node:sqlite';

import { newestOf } from './rule.js';
import { type LargeTable, type ReadRow, type ScannedSite, type StateFacts, readFacts } from './scan.js';

/** What is compared of a row. Its body cannot change without one of these, but for the newest (see factsNow). */
const COMPARED: Record<LargeTable, readonly string[]> = {
  operations: ['operation_id', 'kind', 'state', 'updated_at', 'octet_length(intent)', 'details_removed_at'],
  core_operations: [
    'id',
    'kind',
    'site',
    'state',
    'finished_at',
    'delivery',
    'octet_length(result)',
    'details_removed_at',
  ],
};
const TABLES = Object.keys(COMPARED) as LargeTable[];

/** They live as long as the connection, and only it sees them. */
const knownTable = (table: LargeTable): string => `temp.known_${table}`;
const fieldsOf = (table: LargeTable): string[] => COMPARED[table].map((_, i) => `field_${i}`);

function makeTables(db: DatabaseSync): void {
  db.exec('PRAGMA temp_store = MEMORY');
  for (const table of TABLES) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${knownTable(table)} (place INTEGER PRIMARY KEY, ${fieldsOf(table).join(', ')})`);
  }
}

interface LastFacts {
  /** SQLite's number for the state of the database: it changes with every commit of another connection. */
  version: unknown;
  mayHaveOtherNames: boolean;
  facts: StateFacts;
}

export class KnownRows {
  readonly #db: DatabaseSync;
  readonly #rows: Record<LargeTable, Map<string, ReadRow>> = { operations: new Map(), core_operations: new Map() };
  /** The places (rowid) of rows that were read and are not in the table of known ones yet. */
  readonly #newPlaces: Record<LargeTable, number[]> = { operations: [], core_operations: [] };
  #last: LastFacts | null = null;

  /** Outside a transaction: what a transaction makes goes with it. */
  constructor(db: DatabaseSync) {
    this.#db = db;
    makeTables(db);
  }

  /** The end of a SELECT from `table`: only the rows that are not known as they are now. */
  othersIn(table: LargeTable): string {
    const fields = fieldsOf(table);
    const differences = COMPARED[table].map((column, i) => {
      const own = column.startsWith('octet_length(')
        ? column.replace('(', `(${table}.`)
        : `${table}.${column}`;
      return `known.${fields[i]} IS NOT ${own}`;
    });
    return `LEFT JOIN ${knownTable(table)} AS known ON known.place = ${table}.rowid WHERE ${differences.join(' OR ')}`;
  }

  keep(table: LargeTable, place: number, row: ReadRow): void {
    this.#rows[table].set(row.fact.id, row);
    this.#newPlaces[table].push(place);
  }

  rowsOf(table: LargeTable): Iterable<ReadRow> {
    return this.#rows[table].values();
  }

  /** Notes the rows just read. False: the table does not have every known row any more. */
  isWhole(table: LargeTable, unusable: number): boolean {
    const places = JSON.stringify(this.#newPlaces[table].splice(0));
    const sql = `INSERT OR REPLACE INTO ${knownTable(table)}
      SELECT rowid, ${COMPARED[table].join(', ')} FROM ${table} WHERE rowid IN (SELECT value FROM json_each(?))`;
    this.#db.prepare(sql).run(places);
    const count = Number(this.#db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count);
    return count === this.#rows[table].size + unusable;
  }

  forget(table: LargeTable): void {
    this.#rows[table].clear();
    this.#db.exec(`DELETE FROM ${knownTable(table)}`);
  }

  /** What is known of one operation. */
  row(table: LargeTable, id: string): ReadRow | undefined {
    return this.#rows[table].get(id);
  }

  /**
   * The facts of the site as they are now, inside a transaction of the caller. Without a commit of another connection
   * they are the last ones. (Then the lists that this connection removed itself still count as there: the caller
   * knows which ones.)
   */
  factsNow(site: ScannedSite): StateFacts {
    const version = this.#db.prepare('PRAGMA data_version').get()?.data_version;
    const { mayHaveOtherNames } = site;
    if (this.#last !== null && this.#last.mayHaveOtherNames !== mayHaveOtherNames) this.#forgetAll();
    if (this.#last !== null && this.#last.version === version) return this.#last.facts;
    this.#readNewestAgain();
    const facts = readFacts(this.#db, site, this);
    this.#last = { version, mayHaveOtherNames, facts };
    return facts;
  }

  #forgetAll(): void {
    for (const table of TABLES) this.forget(table);
    this.#last = null;
  }

  /** The newest releases protect their operations: that they are still the newest is read, not concluded. */
  #readNewestAgain(): void {
    const forget = this.#db.prepare(`DELETE FROM ${knownTable('operations')} WHERE field_0 = ?`);
    for (const { id } of newestOf(this.#last?.facts.facts ?? [])) forget.run(id);
  }
}
