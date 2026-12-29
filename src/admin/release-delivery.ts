// The durable delivery state a release view reads from the site's state database (opened read-only):
// the cache refresh of the live release and the refreshes still queued (moved out of release.ts).
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

import { durableDeliveryState } from '../operations/delivery.js';
import { parseIntentBody } from '../publish/db.js';
import { purgedWholeSite } from '../publish/purge-scope.js';
import { messageText } from './message-text.js';
import type { Site } from '../sites/config.js';
import { isObject } from './config-file.js';
import type { PendingRefreshes } from './refresh-retry.js';

/**
 * W3: the cache refresh of the live release, from the durable state (survives a closed browser and an
 * admin restart). `pending`: committed, the final refresh is not acknowledged yet (visitors may briefly
 * see the previous version); `complete`: acknowledged; `not_required`: committed with no cache
 * configured; `unknown`: the operation is not in this state database (another installation, a
 * restored database) and no recovery refreshed the cache for it — never presented as delivered.
 */
export interface LiveDelivery {
  operation: string | null;
  state: 'pending' | 'complete' | 'not_required' | 'unknown';
  /** Refresh rows of that operation still pending. */
  pending: number;
  /** The last purge error of those rows (paths removed), if any. */
  lastError: string | null;
  /** When the final refresh is due (pending only). */
  finalDueAt: string | null;
  /** Refresh rows of any operation still pending in this state database. */
  pendingAll: number;
}

interface OperationRecord {
  operation_id: string;
  state: string;
  intent: string;
}

/** A purge of the whole site that the cache acknowledged: its last phase was sent, with everything in its scope. */
const wasAcknowledged = (db: DatabaseSync, operationId: string): boolean =>
  db
    .prepare(
      "SELECT 1 FROM invalidations WHERE operation_id = ? AND phase = 'final' AND state = 'acked' AND all_mutable = 1",
    )
    .get(operationId) !== undefined;

/**
 * The recovery that queued a refresh of the whole site for `release`: a live release this database has no
 * operation for gets one (src/publish/recover.ts). It counts while its refresh waits, and afterwards only when the
 * cache acknowledged it; a purge of pages alone never does.
 */
function recoveryOf(db: DatabaseSync, release: string): OperationRecord | undefined {
  const rows = db
    .prepare(
      `SELECT operation_id, state, intent FROM operations
       WHERE kind = 'recovery_purge' AND json_extract(intent, '$.reconciled_through') = ? ORDER BY rowid DESC`,
    )
    .all(release) as unknown as OperationRecord[];
  return rows.find((row) => {
    const { invalidation } = parseIntentBody(row.intent);
    if (!purgedWholeSite(invalidation)) return false;
    return row.state !== 'done' || (invalidation?.state === 'acknowledged' && wasAcknowledged(db, row.operation_id));
  });
}

/** `release`: the live site release, for one whose own operation is not in this database. */
export async function liveDelivery(
  dbPath: string,
  operationId: string | null,
  site: Site,
  release: string | null = null,
): Promise<LiveDelivery> {
  const unknown: LiveDelivery = {
    operation: operationId,
    state: 'unknown',
    pending: 0,
    lastError: null,
    finalDueAt: null,
    pendingAll: 0,
  };
  if (!operationId || !existsSync(dbPath)) return unknown;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String((r as { name: unknown }).name)),
    );
    if (!tables.has('operations') || !tables.has('invalidations')) return unknown;
    const pendingAll = Number(
      (db.prepare("SELECT COUNT(*) AS n FROM invalidations WHERE state = 'pending'").get() as { n: unknown }).n,
    );
    const own = db
      .prepare('SELECT operation_id, state, intent FROM operations WHERE operation_id = ?')
      .get(operationId) as OperationRecord | undefined;
    const row = own ?? (release ? recoveryOf(db, release) : undefined);
    if (!row) return { ...unknown, pendingAll };
    const rows = db
      .prepare(
        "SELECT phase, due_at, last_error FROM invalidations WHERE operation_id = ? AND state = 'pending' ORDER BY id",
      )
      .all(row.operation_id) as Array<{ phase: unknown; due_at: unknown; last_error: unknown }>;
    const intent: unknown = JSON.parse(String(row.intent));
    const invalidation = isObject(intent) && isObject(intent.invalidation) ? intent.invalidation.state : null;
    const final = rows.find((r) => r.phase === 'final');
    const failed = rows.find((r) => typeof r.last_error === 'string' && r.last_error !== '');
    const base = {
      operation: row.operation_id,
      pending: rows.length,
      lastError: failed ? messageText(String(failed.last_error), site) : null,
      finalDueAt: final && Number.isFinite(Number(final.due_at)) ? new Date(Number(final.due_at)).toISOString() : null,
      pendingAll,
    };
    return {
      ...base,
      state: durableDeliveryState(
        { state: String(row.state), invalidation: typeof invalidation === 'string' ? invalidation : null },
        rows.length,
      ),
    };
  } finally {
    db.close();
  }
}

/** The cache refreshes pending in a state database, for the refresh queue (refresh-retry.ts). */
export async function pendingRefreshes(dbPath: string): Promise<PendingRefreshes> {
  const nothing: PendingRefreshes = { count: 0, oldestQueuedAt: null, lastError: null };
  if (!existsSync(dbPath)) return nothing;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const hasTable =
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'invalidations'").get() !== undefined;
    if (!hasTable) return nothing;
    // A row's due time moves with each retry; its operation's creation time does not.
    const rows = db
      .prepare(
        `
      SELECT invalidations.last_error AS last_error, operations.created_at AS created_at
      FROM invalidations LEFT JOIN operations ON operations.operation_id = invalidations.operation_id
      WHERE invalidations.state = 'pending'
      ORDER BY invalidations.id
    `,
      )
      .all() as Array<{ last_error: string | null; created_at: string | null }>;
    if (rows.length === 0) return nothing;
    const queuedAt = rows.map((row) => Date.parse(row.created_at ?? '')).filter((time) => !Number.isNaN(time));
    return {
      count: rows.length,
      oldestQueuedAt: queuedAt.length > 0 ? Math.min(...queuedAt) : null,
      lastError: rows.find((row) => row.last_error)?.last_error ?? null,
    };
  } finally {
    db.close();
  }
}
