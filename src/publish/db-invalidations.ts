// The durable invalidation queue and the purge audit log of the state database (contract §8.4), moved
// from db.ts wrap.
import type { DatabaseSync } from 'node:sqlite';

import type { PublisherDatabase } from './db.js';
import type { Statements, Transaction } from './db-intents.js';
import { checked, isInvalidationRow, isNumber, isText, parseUrlList } from './db-rows.js';
import { REBUILD_INVALIDATIONS_PER_CACHE, REFRESH_ROW_PER_CACHE_INDEX } from './db-schema.js';

type InvalidationQueries = Pick<
  PublisherDatabase,
  | 'enqueueInvalidation'
  | 'dueInvalidations'
  | 'pendingInvalidations'
  | 'invalidationsFor'
  | 'ackInvalidation'
  | 'retryInvalidation'
  | 'skipPendingInvalidations'
  | 'dropUnnamedInvalidations'
  | 'allowRefreshRowsPerCache'
  | 'resolvePendingNotRequired'
>;

export function invalidationQueries(
  db: DatabaseSync,
  statements: Statements,
  transaction: Transaction,
): InvalidationQueries {
  const { q } = statements;
  return {
    enqueueInvalidation({ operationId, phase, urls, allHtml, allMutable = false, dueAt, target }) {
      q(
        "INSERT OR IGNORE INTO invalidations (operation_id, phase, urls, all_html, due_at, state, target, all_mutable) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
      ).run(operationId, phase, JSON.stringify(urls), allHtml ? 1 : 0, dueAt, target, allMutable ? 1 : 0);
    },
    dueInvalidations(nowMs) {
      return checked(
        q("SELECT * FROM invalidations WHERE state = 'pending' AND due_at <= ? ORDER BY due_at, id").all(nowMs),
        isInvalidationRow,
        'invalidations',
      );
    },
    pendingInvalidations() {
      return checked(
        q("SELECT * FROM invalidations WHERE state = 'pending' ORDER BY due_at, id").all(),
        isInvalidationRow,
        'invalidations',
      );
    },
    invalidationsFor(operationId) {
      return checked(
        q('SELECT * FROM invalidations WHERE operation_id = ? ORDER BY id').all(operationId),
        isInvalidationRow,
        'invalidations',
      );
    },
    ackInvalidation(id, at) {
      q("UPDATE invalidations SET state = 'acked', acked_at = ?, attempts = attempts + 1 WHERE id = ?").run(at, id);
    },
    retryInvalidation(id, dueAt, error) {
      q('UPDATE invalidations SET attempts = attempts + 1, due_at = ?, last_error = ? WHERE id = ?').run(
        dueAt,
        error,
        id,
      );
    },
    skipPendingInvalidations(operationId, target) {
      q("UPDATE invalidations SET state = 'skipped' WHERE operation_id = ? AND state = 'pending' AND target IS ?").run(
        operationId,
        target,
      );
    },
    dropUnnamedInvalidations(operationId) {
      q("DELETE FROM invalidations WHERE operation_id = ? AND state = 'pending' AND target IS NULL").run(operationId);
    },
    allowRefreshRowsPerCache() {
      const indexes = db
        .prepare('PRAGMA index_list(invalidations)')
        .all()
        .map((index) => index.name);
      if (indexes.includes(REFRESH_ROW_PER_CACHE_INDEX)) return;
      statements.clear();
      transaction(() => {
        db.exec(REBUILD_INVALIDATIONS_PER_CACHE);
      });
    },
    resolvePendingNotRequired(operationId, at) {
      return Number(
        q(
          "UPDATE invalidations SET state = 'not_required', acked_at = ? WHERE operation_id = ? AND state = 'pending'",
        ).run(at, operationId).changes,
      );
    },
  };
}

export function purgeLogQueries({ q }: Statements): Pick<PublisherDatabase, 'logPurge' | 'purgeLog'> {
  return {
    logPurge({
      site,
      urls,
      allHtml,
      allMutable = false,
      phase,
      at,
      operationId = null,
      invalidationId = null,
      purger = null,
      target = null,
    }) {
      q(
        'INSERT INTO purge_log (site, urls, all_html, phase, at, operation_id, invalidation_id, purger, target, all_mutable) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        site,
        JSON.stringify(urls),
        allHtml ? 1 : 0,
        phase,
        at,
        operationId,
        invalidationId,
        purger,
        target,
        allMutable ? 1 : 0,
      );
    },
    purgeLog() {
      return q('SELECT * FROM purge_log ORDER BY id')
        .all()
        .map((row) => {
          if (!isText(row.site) || !isText(row.urls) || !isText(row.phase) || !isText(row.at))
            throw new Error('purge_log row is malformed');
          return {
            site: row.site,
            urls: parseUrlList(row.urls),
            allHtml: row.all_html === 1,
            allMutable: row.all_mutable === 1,
            phase: row.phase,
            at: row.at,
            operationId: isText(row.operation_id) ? row.operation_id : null,
            invalidationId: isNumber(row.invalidation_id) ? row.invalidation_id : null,
            purger: isText(row.purger) ? row.purger : null,
            target: isText(row.target) ? row.target : null,
          };
        });
    },
  };
}
