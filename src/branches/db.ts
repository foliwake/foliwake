// SQLite workflow state for branch selections: durable intents and their state
// history. Own tables, prefixed `branch_`, so the
// same database file as the publisher can be shared. The origin never reads it.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

import type { CodeReleaseId, OperationId } from '../publish/records.js';
import type { StoreToken } from '../store/types.js';
import type { BranchLabel, BranchOperationKind, BranchSelectionRecord, SelectionId, SequenceLogEntry } from '@foliwake/release-formats/branches';

/**
 * Branch operation states: requested → commit_pending → done; commit_unknown
 * until the CAS outcome is proven; failed and noop are terminal. A `done`
 * operation never changes state again.
 */
export type BranchOperationState = 'requested' | 'commit_pending' | 'commit_unknown' | 'done' | 'failed' | 'noop';

const BRANCH_STATES: ReadonlySet<string> = new Set<BranchOperationState>(['requested', 'commit_pending', 'commit_unknown', 'done', 'failed', 'noop']);

export function isBranchOperationState(value: unknown): value is BranchOperationState {
  return typeof value === 'string' && BRANCH_STATES.has(value);
}

/** The branch reference the operation started from (generation 0, no token: the branch does not exist). */
export interface BranchBase {
  generation: number;
  selection: SelectionId | null;
  ref_token: StoreToken | null;
  /** A revival: the operation of the deletion that retired the ref it started from. */
  retired_by?: OperationId;
  /** A revival: the sequence log of the ref it replaced (BranchRefRecord.sequence_log). */
  sequence_log?: SequenceLogEntry[];
}

export interface BranchTarget {
  generation: number;
  selection: SelectionId;
  code_release: CodeReleaseId;
  source_revision: string | null;
}

/** A branch operation as stored in `branch_operations.intent` plus its column fields. */
export interface BranchIntent {
  operation_id: OperationId;
  kind: BranchOperationKind;
  branch: string;
  label: BranchLabel;
  requested_by: string | null;
  base: BranchBase;
  target: BranchTarget;
  selection_record: BranchSelectionRecord;
  /** Exact CAS body, fixed before any write so a resend is byte-identical. */
  ref_body: string;
  /** Deployment ordering sequence of the request (BranchRefRecord.sequence); absent when none was given. */
  sequence?: number;
  state: BranchOperationState;
  error_code?: string | null;
  message?: string | null;
}

/** An intent row's history entry. */
export interface BranchHistoryRow {
  state: string;
  at: string;
  message: string | null;
}

/** The branch manager's view of its tables in the state database. */
export interface BranchDatabase {
  readonly raw: DatabaseSync;
  /** `link`: runs in the same transaction, on this connection (core's operation link). */
  insert(intent: BranchIntent, at: string, link?: ((db: DatabaseSync, intentId: string) => void) | null): void;
  transition(intent: BranchIntent, state: BranchOperationState, at: string, details?: { code?: string | null; message?: string | null }): void;
  load(operationId: string): BranchIntent | null;
  inStates(states: readonly BranchOperationState[]): BranchIntent[];
  knownBranches(): string[];
  operations(): BranchIntent[];
  history(operationId: string): BranchHistoryRow[];
  close(): void;
}

type Row = Record<string, unknown>;
const isTextOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS branch_operations (
  operation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  branch TEXT NOT NULL,
  label TEXT NOT NULL,
  state TEXT NOT NULL,
  intent TEXT NOT NULL,
  error_code TEXT,
  message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS branch_operations_state ON branch_operations (state);
CREATE TABLE IF NOT EXISTS branch_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL,
  state TEXT NOT NULL,
  at TEXT NOT NULL,
  message TEXT
);
`;

export function openBranchDatabase(dbPath: string): BranchDatabase {
  if (dbPath !== ':memory:') mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  // busy_timeout first: switching to WAL needs a lock, and a second process
  // opening the database during another's write must wait, not fail.
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  db.exec(SCHEMA);
  const stmt = new Map<string, StatementSync>();
  const q = (sql: string): StatementSync => {
    let statement = stmt.get(sql);
    if (!statement) {
      statement = db.prepare(sql);
      stmt.set(sql, statement);
    }
    return statement;
  };
  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const toIntent = (row: Row): BranchIntent => {
    if (typeof row.intent !== 'string' || !isBranchOperationState(row.state) || !isTextOrNull(row.error_code) || !isTextOrNull(row.message)) {
      throw new Error('branch_operations row is malformed');
    }
    // The intent body is our own bodyOf(intent) JSON; trusted as before (the one assertion for it).
    const body = JSON.parse(row.intent) as Omit<BranchIntent, 'state' | 'error_code' | 'message'>;
    return { ...body, state: row.state, error_code: row.error_code, message: row.message };
  };

  // Checked, then returned unchanged (the caller sees the row object itself).
  const isHistoryRow = (row: Row): row is Row & BranchHistoryRow => typeof row.state === 'string' && typeof row.at === 'string' && isTextOrNull(row.message);
  const historyRow = (row: Row): Row & BranchHistoryRow => {
    if (!isHistoryRow(row)) throw new Error('branch_history row is malformed');
    return row;
  };

  return {
    raw: db,
    insert(intent, at, link) {
      tx(() => {
        link?.(db, intent.operation_id);
        q(
          'INSERT INTO branch_operations (operation_id, kind, branch, label, state, intent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(intent.operation_id, intent.kind, intent.branch, intent.label, intent.state, bodyOf(intent), at, at);
        q('INSERT INTO branch_history (operation_id, state, at, message) VALUES (?, ?, ?, NULL)').run(intent.operation_id, intent.state, at);
      });
    },
    transition(intent, state, at, { code = null, message = null } = {}) {
      tx(() => {
        // A committed selection (`done`) never changes state again.
        const stored = q('SELECT state FROM branch_operations WHERE operation_id = ?').get(intent.operation_id)?.state;
        if (stored === 'done' && state !== 'done') throw new Error(`branch operation ${intent.operation_id} is done; it cannot move to ${state}`);
        q('UPDATE branch_operations SET state = ?, intent = ?, error_code = ?, message = ?, updated_at = ? WHERE operation_id = ?').run(
          state,
          bodyOf(intent),
          code,
          message,
          at,
          intent.operation_id,
        );
        q('INSERT INTO branch_history (operation_id, state, at, message) VALUES (?, ?, ?, ?)').run(intent.operation_id, state, at, message);
      });
      intent.state = state;
      intent.error_code = code;
      intent.message = message;
    },
    load(operationId) {
      const row = q('SELECT * FROM branch_operations WHERE operation_id = ?').get(operationId);
      return row ? toIntent(row) : null;
    },
    inStates(states) {
      const marks = states.map(() => '?').join(', ');
      return db
        .prepare(`SELECT * FROM branch_operations WHERE state IN (${marks}) ORDER BY created_at, rowid`)
        .all(...states)
        .map(toIntent);
    },
    knownBranches() {
      return q('SELECT DISTINCT branch FROM branch_operations ORDER BY branch')
        .all()
        .map((row) => {
          if (typeof row.branch !== 'string') throw new Error('branch_operations row is malformed');
          return row.branch;
        });
    },
    operations() {
      return q('SELECT * FROM branch_operations ORDER BY created_at, rowid').all().map(toIntent);
    },
    history(operationId) {
      return q('SELECT state, at, message FROM branch_history WHERE operation_id = ? ORDER BY id').all(operationId).map(historyRow);
    },
    close() {
      db.close();
    },
  };
}

function bodyOf(intent: BranchIntent): string {
  // Same keys and order as copy-then-delete.
  const { state: _state, error_code: _errorCode, message: _message, ...body } = intent;
  return JSON.stringify(body);
}
