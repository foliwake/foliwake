// Takes the lists out of the finished operations of a state database, for the tests of whoever reads them. Nothing in
// the product does this yet. It is harsher than the rule of `foliwake operation gc`: age, pending refreshes and the
// newest releases do not count, so that no reader is spared.
import { copyFileSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { reducedIntent, reducedSyncResult } from '../../dist/operations/detail-removal/removable-lists.js';

export const REMOVED_AT = '2026-12-01T03:00:00.000Z';

const TABLES = {
  operations: {
    rows: "SELECT rowid AS place, intent AS body FROM operations WHERE state IN ('done', 'failed', 'conflict', 'noop')",
    update: 'UPDATE operations SET intent = ?, details_removed_at = ? WHERE rowid = ?',
    reduce: reducedIntent,
  },
  core_operations: {
    rows: "SELECT rowid AS place, result AS body FROM core_operations WHERE kind = 'sync' AND state = 'succeeded'",
    update: 'UPDATE core_operations SET result = ?, details_removed_at = ? WHERE rowid = ?',
    reduce: reducedSyncResult,
  },
};

function reduceTable(db, { rows, update, reduce }) {
  const found = db.prepare(rows).all();
  for (const { place, body } of found) {
    db.prepare(update).run(JSON.stringify(reduce(JSON.parse(body))), REMOVED_AT, place);
  }
  return found.length;
}

/** How many rows lost their lists, by table. A table that is not there has none. */
export function reduceRows(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
    const names = Object.keys(TABLES).filter((name) => hasTable.get(name) !== undefined);
    return Object.fromEntries(names.map((name) => [name, reduceTable(db, TABLES[name])]));
  } finally {
    db.close();
  }
}

/** A closed database, also what is only in its `-wal` file. */
export function copyDatabase(from, to) {
  copyFileSync(from, to);
  if (existsSync(`${from}-wal`)) copyFileSync(`${from}-wal`, `${to}-wal`);
}
