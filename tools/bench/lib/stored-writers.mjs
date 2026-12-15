// Unfinished writers stored anywhere in an installation's data folder, over EVERY row (not a page of recent
// ones): core operations queued, running or unknown, or with delivery pending; publisher operations not in a
// terminal state; pending invalidations. Shared by the in-image walker (mounted as /app/bench-writers.mjs) and
// the tests; it depends on Node only.
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Every file under `root` whose name ends in `.sqlite` or `.db` (WAL files included), relative, with sizes. */
export function databases(root, dir = root, found = []) {
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    const info = statSync(file);
    if (info.isDirectory()) databases(root, file, found);
    else if (/\.(sqlite|db)(-wal|-shm)?$/.test(name)) found.push({ file: path.relative(root, file), bytes: info.size });
  }
  return found;
}

const PUBLISHER_TERMINAL = "('done', 'failed', 'conflict', 'superseded', 'noop')";
const WRITER_QUERIES = {
  coreUnfinished: {
    table: 'core_operations',
    sql: "SELECT count(*) AS n FROM core_operations WHERE state IN ('queued', 'running', 'unknown')",
  },
  coreDeliveryPending: {
    table: 'core_operations',
    sql: "SELECT count(*) AS n FROM core_operations WHERE json_extract(delivery, '$.state') = 'pending'",
  },
  publisherUnfinished: {
    table: 'operations',
    sql: `SELECT count(*) AS n FROM operations WHERE state NOT IN ${PUBLISHER_TERMINAL}`,
  },
  invalidationsPending: {
    table: 'invalidations',
    sql: "SELECT count(*) AS n FROM invalidations WHERE state = 'pending'",
  },
};

function hasTable(db, table) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

/**
 * Unfinished writers stored anywhere in the installation, over EVERY row (not a page of recent ones): core
 * operations queued, running or unknown, or with delivery pending; publisher operations not in a terminal
 * state; pending invalidations.
 */
export function storedWriters(root) {
  const totals = Object.fromEntries(Object.keys(WRITER_QUERIES).map((name) => [name, 0]));
  for (const { file } of databases(root).filter((entry) => /\.(sqlite|db)$/.test(entry.file))) {
    const db = new DatabaseSync(path.join(root, file), { readOnly: true });
    try {
      for (const [name, { table, sql }] of Object.entries(WRITER_QUERIES)) {
        if (hasTable(db, table)) totals[name] += db.prepare(sql).get().n;
      }
    } finally {
      db.close();
    }
  }
  return totals;
}
