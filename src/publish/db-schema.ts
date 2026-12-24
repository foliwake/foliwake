// The tables of the publisher's state database (releases contract §3.5, §8.4,
// §11) and their forward-only migrations. Only db.ts opens the database.
import type { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS operations (
  operation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  intent TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  message TEXT
);
CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL,
  state TEXT NOT NULL,
  at TEXT NOT NULL,
  message TEXT
);
CREATE TABLE IF NOT EXISTS invalidations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  urls TEXT NOT NULL,
  all_html INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  acked_at TEXT,
  target TEXT,
  all_mutable INTEGER NOT NULL DEFAULT 0,
  UNIQUE (operation_id, phase)
);
CREATE TABLE IF NOT EXISTS purge_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL,
  urls TEXT NOT NULL,
  all_html INTEGER NOT NULL,
  phase TEXT NOT NULL,
  at TEXT NOT NULL,
  operation_id TEXT,
  invalidation_id INTEGER,
  purger TEXT,
  target TEXT,
  all_mutable INTEGER
);
CREATE TABLE IF NOT EXISTS code_provenance (
  code_release TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (code_release, source_revision)
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/** Creates the tables and adds the columns of older databases (NULL or 0 for rows written before them). */
export function createSchema(db: DatabaseSync): void {
  db.exec(SCHEMA);
  // Repository identity of a prepared revision (JSON {mode, identity});
  // NULL for provenance recorded before repository binding existed.
  const columns = db.prepare('PRAGMA table_info(code_provenance)').all().map((c) => c.name);
  if (!columns.includes('source_repository')) db.exec('ALTER TABLE code_provenance ADD COLUMN source_repository TEXT');
  // Cache refresh targets and purge audit fields: NULL for rows written before them.
  const columnsOf = (table: string): unknown[] => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!columnsOf('invalidations').includes('target')) db.exec('ALTER TABLE invalidations ADD COLUMN target TEXT');
  const audit = columnsOf('purge_log');
  for (const [name, type] of [['operation_id', 'TEXT'], ['invalidation_id', 'INTEGER'], ['purger', 'TEXT'], ['target', 'TEXT'], ['all_mutable', 'INTEGER']]) {
    if (!audit.includes(name)) db.exec(`ALTER TABLE purge_log ADD COLUMN ${name} ${type}`);
  }
  // Query index all-mutable scope (query-index.md §5), forward-only: existing rows get 0 (not all-mutable).
  if (!columnsOf('invalidations').includes('all_mutable')) db.exec('ALTER TABLE invalidations ADD COLUMN all_mutable INTEGER NOT NULL DEFAULT 0');
  createPreviewIndex(db);
  createMigrationIndex(db);
}

/**
 * The site release a preview operation's target names. The lookup must use this exact expression,
 * or SQLite does not use the index.
 */
export const PREVIEW_TARGET_RELEASE = "json_extract(intent, '$.target.site_release')";
export const PREVIEW_BY_RELEASE_INDEX = 'operations_preview_by_site_release';

// The reviewed-preview lookup (expected-version.ts) reads the one preview row that targets a
// release, instead of every committed operation. Forward-only: creating the index indexes the rows
// already stored, and SQLite keeps it in step with every later write of a preview row.
function createPreviewIndex(db: DatabaseSync): void {
  const name = PREVIEW_BY_RELEASE_INDEX;
  db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON operations (${PREVIEW_TARGET_RELEASE}) WHERE kind = 'preview'`);
}

/** An operation's preview mode; the newest-migration lookup must use this exact expression to use the index. */
export const OPERATION_PREVIEW_MODE = "json_extract(intent, '$.preview_mode')";
export const MIGRATION_BY_TIME_INDEX = 'operations_by_preview_mode_and_time';

// The newest-migration lookup (sites.status without its operation list) reads one row through this index
// instead of every intent. Forward-only, like the preview index: creating it indexes the rows already stored.
function createMigrationIndex(db: DatabaseSync): void {
  const name = MIGRATION_BY_TIME_INDEX;
  db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON operations (${OPERATION_PREVIEW_MODE}, created_at)`);
}

export const REFRESH_ROW_PER_CACHE_INDEX = 'invalidations_one_per_cache';

// SQLite cannot drop a table's UNIQUE constraint, so the table is copied. Row ids stay, because the
// purge log refers to them.
export const REBUILD_INVALIDATIONS_PER_CACHE = `
CREATE TABLE invalidations_rebuilt (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  urls TEXT NOT NULL,
  all_html INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  acked_at TEXT,
  target TEXT,
  all_mutable INTEGER NOT NULL DEFAULT 0
);
INSERT INTO invalidations_rebuilt (id, operation_id, phase, urls, all_html, due_at, state, attempts, last_error, acked_at, target, all_mutable)
  SELECT id, operation_id, phase, urls, all_html, due_at, state, attempts, last_error, acked_at, target, all_mutable FROM invalidations;
DROP TABLE invalidations;
ALTER TABLE invalidations_rebuilt RENAME TO invalidations;
CREATE UNIQUE INDEX ${REFRESH_ROW_PER_CACHE_INDEX} ON invalidations (operation_id, phase, COALESCE(target, ''));
`;
