// The intents, their history and the meta table of the state database, moved from db.ts wrap: the
// cached statements, the writes of an intent (insert, body, state transition) and its reads.
import type { DatabaseSync, StatementSync } from 'node:sqlite';

import type { PublishIntent, PublisherDatabase } from './db.js';
import {
  COMMITTED,
  type OperationRow,
  checked,
  checkedOne,
  isHistoryRow,
  isOperationRow,
  isTextOrNull,
} from './db-rows.js';
import { OPERATION_PREVIEW_MODE, PREVIEW_TARGET_RELEASE } from './db-schema.js';

/**
 * The stored intent JSON. Written only by this module from a PublishIntent;
 * read back with the same trust it always had (the one assertion for it).
 */
export function parseIntentBody(text: string): PublishIntent {
  return JSON.parse(text) as PublishIntent; // our own JSON.stringify(intent) (see saveIntent / insertIntent)
}

function rowToIntent(row: OperationRow): PublishIntent {
  const intent = parseIntentBody(row.intent);
  intent.state = row.state;
  intent.created_at = row.created_at;
  intent.message = row.message;
  return intent;
}

/** The prepared statements of one connection, by SQL text. */
export interface Statements {
  q: (sql: string) => StatementSync;
  /** Forgets them (a table they use was rebuilt). */
  clear: () => void;
}

export function statementCache(db: DatabaseSync): Statements {
  const stmt = new Map<string, StatementSync>();
  const q = (sql: string): StatementSync => {
    let statement = stmt.get(sql);
    if (!statement) {
      statement = db.prepare(sql);
      stmt.set(sql, statement);
    }
    return statement;
  };
  return { q, clear: () => stmt.clear() };
}

export type Transaction = PublisherDatabase['transaction'];
export type OnIntentInserted = (db: DatabaseSync, intent: PublishIntent) => void;

export function metaQueries({ q }: Statements): Pick<PublisherDatabase, 'getMeta' | 'setMeta'> {
  return {
    getMeta(key) {
      const value = q('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
      return isTextOrNull(value) ? value : null;
    },
    setMeta(key, value) {
      if (value === null) q('DELETE FROM meta WHERE key = ?').run(key);
      else q('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
    },
  };
}

/** An intent inserted, its body saved, its state moved on (with its history row). */
export function intentWrites(
  db: DatabaseSync,
  { q }: Statements,
  transaction: Transaction,
  onIntentInserted?: OnIntentInserted,
): Pick<PublisherDatabase, 'insertIntent' | 'saveIntentBody' | 'saveIntent'> {
  return {
    insertIntent(intent, state, at, message = null): asserts intent is PublishIntent {
      transaction(() => {
        q(
          'INSERT INTO operations (operation_id, kind, state, intent, created_at, updated_at, message) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(intent.operation_id, intent.kind, state, JSON.stringify(intent), at, at, message);
        q('INSERT INTO history (operation_id, state, at, message) VALUES (?, ?, ?, ?)').run(
          intent.operation_id,
          state,
          at,
          message,
        );
        onIntentInserted?.(db, { ...intent, state });
      });
      Object.assign(intent, { state });
    },
    saveIntentBody(intent) {
      q('UPDATE operations SET intent = ? WHERE operation_id = ?').run(JSON.stringify(intent), intent.operation_id);
    },
    // Persists the intent body; with `state`, also records a transition.
    saveIntent(intent, at, state = null, message = null) {
      transaction(() => {
        const next = state ?? intent.state;
        // Contract §3.5: from `committed` on, an operation never returns to an
        // uncommitted state (defence in depth, besides the state lease).
        const stored = q('SELECT state FROM operations WHERE operation_id = ?').get(intent.operation_id)?.state;
        if (typeof stored === 'string' && COMMITTED.has(stored) && !COMMITTED.has(next)) {
          throw new Error(`operation ${intent.operation_id} is ${stored}; it cannot move back to ${next}`);
        }
        // The body without its column fields (same keys and order as copy-then-delete).
        const { state: _state, created_at: _createdAt, message: _message, ...body } = intent;
        q(
          'UPDATE operations SET intent = ?, state = ?, updated_at = ?, message = COALESCE(?, message) WHERE operation_id = ?',
        ).run(JSON.stringify(body), next, at, message, intent.operation_id);
        if (state) {
          q('INSERT INTO history (operation_id, state, at, message) VALUES (?, ?, ?, ?)').run(
            intent.operation_id,
            state,
            at,
            message,
          );
        }
      });
      if (state) intent.state = state;
      if (message !== null) intent.message = message;
    },
  };
}

const COMMITTED_MARKS = [...COMMITTED].map(() => '?').join(', ');

// The newest committed preview operation that targets a site release, through the preview index.
const COMMITTED_PREVIEW = `SELECT * FROM operations
  WHERE kind = 'preview' AND ${PREVIEW_TARGET_RELEASE} = ? AND state IN (${COMMITTED_MARKS})
  ORDER BY created_at DESC, rowid DESC LIMIT 1`;

// Whether one exists, without reading its body.
const HAS_COMMITTED_PREVIEW = `SELECT 1 AS found FROM operations
  WHERE kind = 'preview' AND ${PREVIEW_TARGET_RELEASE} = ? AND state IN (${COMMITTED_MARKS}) LIMIT 1`;

// The last of allOperations() (created_at, rowid) whose intent rebuilt every page against prepared code,
// one row read through the preview-mode index (db-schema.ts).
const NEWEST_MIGRATION = `SELECT * FROM operations
  WHERE ${OPERATION_PREVIEW_MODE} = 'migration'
  ORDER BY created_at DESC, rowid DESC LIMIT 1`;

/** The committed preview operation of a site release, found by the preview index. */
export function previewReads({ q }: Statements): Pick<PublisherDatabase, 'committedPreview' | 'hasCommittedPreview'> {
  return {
    committedPreview(siteRelease) {
      const row = checkedOne(q(COMMITTED_PREVIEW).get(siteRelease, ...COMMITTED), isOperationRow, 'operations');
      return row ? rowToIntent(row) : null;
    },
    hasCommittedPreview(siteRelease) {
      return q(HAS_COMMITTED_PREVIEW).get(siteRelease, ...COMMITTED) !== undefined;
    },
  };
}

export function operationReads(
  db: DatabaseSync,
  { q }: Statements,
): Pick<
  PublisherDatabase,
  'loadIntent' | 'intentsInStates' | 'allOperations' | 'newestMigrationOperation' | 'history'
> {
  return {
    loadIntent(operationId) {
      const row = checkedOne(
        q('SELECT * FROM operations WHERE operation_id = ?').get(operationId),
        isOperationRow,
        'operations',
      );
      return row ? rowToIntent(row) : null;
    },
    intentsInStates(states) {
      const marks = states.map(() => '?').join(', ');
      return checked(
        db.prepare(`SELECT * FROM operations WHERE state IN (${marks}) ORDER BY created_at, rowid`).all(...states),
        isOperationRow,
        'operations',
      ).map(rowToIntent);
    },
    allOperations() {
      return checked(q('SELECT * FROM operations ORDER BY created_at, rowid').all(), isOperationRow, 'operations');
    },
    newestMigrationOperation() {
      return checkedOne(q(NEWEST_MIGRATION).get(), isOperationRow, 'operations') ?? null;
    },
    history(operationId) {
      return checked(
        q('SELECT state, at, message FROM history WHERE operation_id = ? ORDER BY id').all(operationId),
        isHistoryRow,
        'history',
      );
    },
  };
}
