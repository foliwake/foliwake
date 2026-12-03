// The review methods of the integration store, moved from store.ts: immutable review targets (with their pages
// and media) and review records (receipts) with idempotency keys.
import type { IntegrationStore, ReviewRecord, ReviewTarget } from './store.js';
import { type Row, IdempotencyConflict } from './store-schema.js';
import type { StoreCore } from './store-commands.js';

export function reviewTargets(
  core: StoreCore,
): Pick<IntegrationStore, 'insertTarget' | 'getTarget' | 'latestTargetFor' | 'targetHasMedia'> {
  const { db, tx } = core;
  return {
    insertTarget(target) {
      tx(() => {
        db.prepare('INSERT INTO review_targets (target_id, connection, body, created_at) VALUES (?, ?, ?, ?)').run(
          target.targetId,
          target.connectionId,
          JSON.stringify(target),
          target.createdAt,
        );
        for (const page of target.pages) {
          db.prepare(
            'INSERT INTO review_target_pages (target_id, connection, uuid, lang, created_at) VALUES (?, ?, ?, ?, ?)',
          ).run(target.targetId, target.connectionId, page.uuid, page.lang, target.createdAt);
        }
        for (const key of target.media) {
          db.prepare(
            'INSERT OR IGNORE INTO review_target_media (connection, media_key, target_id) VALUES (?, ?, ?)',
          ).run(target.connectionId, key, target.targetId);
        }
      });
    },
    getTarget(targetId) {
      const row = db.prepare('SELECT body FROM review_targets WHERE target_id = ?').get(targetId) as Row | undefined;
      return row ? (JSON.parse(String(row.body)) as ReviewTarget) : null;
    },
    latestTargetFor(connectionId, page) {
      const row = db
        .prepare(
          'SELECT t.body FROM review_target_pages p JOIN review_targets t ON t.target_id = p.target_id WHERE p.connection = ? AND p.uuid = ? AND p.lang = ? ORDER BY p.created_at DESC, t.rowid DESC LIMIT 1',
        )
        .get(connectionId, page.uuid, page.lang) as Row | undefined;
      return row ? (JSON.parse(String(row.body)) as ReviewTarget) : null;
    },
    targetHasMedia(connectionId, mediaKey) {
      return (
        db
          .prepare('SELECT 1 FROM review_target_media WHERE connection = ? AND media_key = ? LIMIT 1')
          .get(connectionId, mediaKey) !== undefined
      );
    },
  };
}

export function reviewRecords(core: StoreCore): Pick<IntegrationStore, 'insertRecord' | 'findRecord' | 'getRecord'> {
  const { db, tx } = core;
  return {
    insertRecord(record, idempotencyKey, requestHash) {
      return tx(() => {
        const existing = db
          .prepare('SELECT body, request_hash FROM review_records WHERE connection = ? AND idempotency_key = ?')
          .get(record.connectionId, idempotencyKey) as Row | undefined;
        if (existing) {
          const stored = JSON.parse(String(existing.body)) as ReviewRecord;
          if (String(existing.request_hash) !== requestHash) throw new IdempotencyConflict(stored.recordId);
          return { record: stored, created: false };
        }
        db.prepare(
          'INSERT INTO review_records (record_id, connection, target_id, idempotency_key, request_hash, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(
          record.recordId,
          record.connectionId,
          record.targetId,
          idempotencyKey,
          requestHash,
          JSON.stringify(record),
          record.confirmedAt,
        );
        return { record, created: true };
      });
    },
    findRecord(connectionId, idempotencyKey) {
      const row = db
        .prepare('SELECT body, request_hash FROM review_records WHERE connection = ? AND idempotency_key = ?')
        .get(connectionId, idempotencyKey) as Row | undefined;
      return row
        ? { record: JSON.parse(String(row.body)) as ReviewRecord, requestHash: String(row.request_hash) }
        : null;
    },
    getRecord(recordId) {
      const row = db.prepare('SELECT body FROM review_records WHERE record_id = ?').get(recordId) as Row | undefined;
      return row ? (JSON.parse(String(row.body)) as ReviewRecord) : null;
    },
  };
}
