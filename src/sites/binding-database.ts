// The publisher database of a site's state directory, as the binding checks of binding.ts read it: read only, from
// a private copy, never created or migrated.
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';

import { propertyOf } from '../publish/records.js';
import { parse } from './binding-records.js';

const COMMITTED: ReadonlySet<SQLOutputValue> = new Set(['committed', 'invalidation_pending', 'done']);

/** A publisher operation of a state database as inspectDatabase() reads it (values as SQLite returns them). */
export interface DatabaseOperation {
  operation_id: SQLOutputValue;
  kind: SQLOutputValue;
  state: SQLOutputValue;
  /** Parsed intent JSON; `{}` when it is not JSON. */
  intent: unknown;
}

/** A branch-manager operation of a state database. */
export interface DatabaseBranchOperation {
  operation_id: SQLOutputValue;
  kind: SQLOutputValue;
  branch: SQLOutputValue;
  label: SQLOutputValue;
  state: SQLOutputValue;
  intent: unknown;
}

/** What a (possibly foreign) publisher database holds. */
export interface DatabaseReport {
  operations: DatabaseOperation[];
  committed: DatabaseOperation[];
  open: DatabaseOperation[];
  /** COUNT(*) of pending invalidations (0 without the table). */
  pendingInvalidations: unknown;
  branchOperations: DatabaseBranchOperation[];
  openBranchOperations: number;
  provenance: Array<{ code_release: SQLOutputValue; source_revision: SQLOutputValue }>;
}

// Read-only look at a publisher database: never creates or migrates it.
// Returns null when the file does not exist.
// SQLite creates -wal/-shm files even for a read-only open of a WAL
// database, so the files are copied to a private temp directory first.
export async function inspectDatabase(dbPath: string): Promise<DatabaseReport | null> {
  if (!existsSync(dbPath)) return null;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'site-binding-db-'));
  try {
    const copy = path.join(dir, 'publisher.sqlite');
    await copyFile(dbPath, copy);
    if (existsSync(`${dbPath}-wal`)) await copyFile(`${dbPath}-wal`, `${copy}-wal`);
    return readDatabase(copy);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const OPEN_BRANCH_STATES: readonly SQLOutputValue[] = ['requested', 'commit_pending', 'commit_unknown'];
const OPEN_STATES: readonly SQLOutputValue[] = [
  'requested',
  'prepared',
  'rebasing',
  'commit_pending',
  'commit_unknown',
];

function readDatabase(file: string): DatabaseReport {
  const db = new DatabaseSync(file);
  try {
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name),
    );
    const operations = tables.has('operations')
      ? db.prepare('SELECT operation_id, kind, state, intent FROM operations ORDER BY created_at, rowid').all()
      : [];
    const pendingInvalidations = tables.has('invalidations')
      ? propertyOf(db.prepare("SELECT COUNT(*) AS n FROM invalidations WHERE state = 'pending'").get(), 'n')
      : 0;
    const branchOperations: DatabaseBranchOperation[] = tables.has('branch_operations')
      ? db
          .prepare(
            'SELECT operation_id, kind, branch, label, state, intent FROM branch_operations ORDER BY created_at, rowid',
          )
          .all()
          .map((row) => ({
            operation_id: row.operation_id,
            kind: row.kind,
            branch: row.branch,
            label: row.label,
            state: row.state,
            intent: parse(row.intent) ?? {},
          }))
      : [];
    const openBranchOperations = branchOperations.filter((row) => OPEN_BRANCH_STATES.includes(row.state)).length;
    const provenance = tables.has('code_provenance')
      ? db
          .prepare('SELECT code_release, source_revision FROM code_provenance')
          .all()
          .map((row) => ({ code_release: row.code_release, source_revision: row.source_revision }))
      : [];
    const parsed: DatabaseOperation[] = operations.map((row) => ({
      operation_id: row.operation_id,
      kind: row.kind,
      state: row.state,
      intent: parse(row.intent) ?? {},
    }));
    const committed = parsed.filter((row) => COMMITTED.has(row.state));
    const open = parsed.filter((row) => OPEN_STATES.includes(row.state));
    return {
      operations: parsed,
      committed,
      open,
      pendingInvalidations,
      branchOperations,
      openBranchOperations,
      provenance,
    };
  } finally {
    db.close();
  }
}
