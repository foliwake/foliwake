// The table of long operations, in the site's state database beside the
// engine's own tables (`operations` and `state_lock` stay as they are). Every
// write is one short transaction; nothing is held while the work runs. A worker
// writes only while its `claim_generation` is the row's: one that lost its
// claim changes nothing.
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { rollBack } from '../../shared/sqlite-transaction.js';
import { traceLink } from '../../observability/trace-link.js';
import { addColumn, addMissingColumn } from '../../shared/sqlite-columns.js';
import { useWal } from '../../shared/sqlite-wal.js';
import { refusal } from '../errors.js';
import { type Delivery, FINISHED_STATES, type Operation, type OperationKind, type OperationState, type Step, type Warning, operationKindSchema } from './schemas.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS core_operations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  org TEXT NOT NULL,
  site TEXT NOT NULL,
  state TEXT NOT NULL,
  stage TEXT,
  steps TEXT,
  cancellable INTEGER NOT NULL DEFAULT 0,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  delivery TEXT,
  result TEXT,
  warnings TEXT,
  error TEXT,
  input TEXT NOT NULL,
  principal TEXT NOT NULL,
  idempotency_key TEXT,
  request_hash TEXT NOT NULL,
  claim_generation INTEGER NOT NULL DEFAULT 0,
  owner_host TEXT,
  owner_pid INTEGER,
  owner_start INTEGER,
  lease_until INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  trace_id TEXT,
  details_removed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS core_operations_retry ON core_operations (site, kind, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS core_operations_site ON core_operations (site, started_at);
CREATE TABLE IF NOT EXISTS core_operation_links (
  operation_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  PRIMARY KEY (operation_id, kind, ref)
);
`;

/**
 * What links an operation to the engine's records: a publisher intent, a source attempt
 * (`<source>#<sequence>`), a branch manager intent, or the branch a deletion is about (the branch
 * manager writes no intent for it; recovery reads the branch).
 */
export type LinkKind = 'intent' | 'attempt' | 'branch' | 'branch-delete';

/** Who holds a claim: a process on a host. */
export interface Owner {
  host: string;
  pid: number;
  start: number | null;
}

export interface OperationRow {
  operation: Operation;
  input: unknown;
  claimGeneration: number;
  owner: Owner | null;
  leaseUntil: number;
}

/** What a finished piece of work writes. */
export interface Outcome {
  state: Exclude<OperationState, 'queued' | 'running'>;
  result?: unknown;
  error?: Operation['error'];
  warnings?: Warning[];
  delivery?: Delivery;
  steps?: Step[];
}

const json = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value));
const parsed = (text: unknown): unknown => (typeof text === 'string' ? JSON.parse(text) : undefined);
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const integer = (value: unknown): number | null => (typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : null);

function toRow(row: Record<string, unknown>): OperationRow {
  const operation: Operation = {
    id: String(row.id),
    kind: operationKindSchema.parse(row.kind),
    org: String(row.org),
    site: String(row.site),
    state: String(row.state) as OperationState, // only this module writes it
    cancellable: row.cancellable === 1,
    cancelRequested: row.cancel_requested === 1,
    startedAt: String(row.started_at),
  };
  const optional = { stage: text(row.stage), steps: parsed(row.steps) as Step[] | undefined, delivery: parsed(row.delivery) as Delivery | undefined, result: parsed(row.result), warnings: parsed(row.warnings) as Warning[] | undefined, error: parsed(row.error) as Operation['error'], finishedAt: text(row.finished_at) };
  for (const [key, value] of Object.entries(optional)) if (value !== undefined) Object.assign(operation, { [key]: value });
  const detailsRemovedAt = text(row.details_removed_at);
  if (detailsRemovedAt !== undefined) operation.detailsRemovedAt = detailsRemovedAt;
  // The trace's address is built as the row is read, from the template of the process that reads it.
  const trace = traceLink(row.trace_id);
  if (trace) operation.trace = trace;
  const pid = integer(row.owner_pid);
  const owner = typeof row.owner_host === 'string' && pid !== null ? { host: row.owner_host, pid, start: integer(row.owner_start) } : null;
  return { operation, input: parsed(row.input), claimGeneration: integer(row.claim_generation) ?? 0, owner, leaseUntil: integer(row.lease_until) ?? 0 };
}

export function newOperationId(): string {
  return `co_${randomBytes(16).toString('hex')}`;
}

export interface NewOperation {
  kind: OperationKind;
  org: string;
  site: string;
  input: unknown;
  principal: string;
  idempotencyKey: string | null;
  requestHash: string;
  /** Until when an accepted row that no worker claimed counts as alive. */
  leaseUntil: number;
  now: Date;
}

/** Opens the table in the site's state database (created on first use). Close it after use. */
export async function openOperationTable(dbPath: string) {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  // Loaded here, like the publisher: importing node:sqlite warns on Node 22.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  useWal(db, () => {
    db.exec(SCHEMA);
    addMissingColumn(db, 'core_operations', 'trace_id', 'TEXT');
    addMissingColumn(db, 'core_operations', 'details_removed_at', 'TEXT');
  });
  return operationTable(db);
}

/** Adds the column of trace IDs, after the caller found it missing. */
export function addTraceColumn(db: DatabaseSync): void {
  addColumn(db, 'core_operations', 'trace_id', 'TEXT');
}

export type OperationTable = ReturnType<typeof operationTable>;

function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    rollBack(db);
    throw error;
  }
}

// The condition of every write by a worker: its claim is still the row's.
const HELD = 'id = ? AND claim_generation = ?';
// A result is not written over one whose lists were removed: the row says that it is without them.
const HELD_AND_WHOLE = `${HELD} AND details_removed_at IS NULL`;
const FINISH = `
  UPDATE core_operations
  SET state = ?, result = ?, error = ?, warnings = ?, delivery = ?, steps = COALESCE(?, steps), cancellable = 0,
      finished_at = ?, lease_until = CASE WHEN ? = 'unknown' THEN 0 ELSE lease_until END
  WHERE ${HELD_AND_WHOLE}`;

/** The values of FINISH before the claim, in its order. */
function finishValues({ state, result, error, warnings, delivery, steps }: Outcome, now: Date) {
  const finishedAt = FINISHED_STATES.has(state) ? now.toISOString() : null;
  return [state, json(result), json(error), json(warnings), json(delivery), json(steps), finishedAt, state];
}

function operationTable(db: DatabaseSync) {
  const one = (sql: string, ...args: Array<string | number | null>): OperationRow | null => {
    const row = db.prepare(sql).get(...args);
    return row ? toRow(row) : null;
  };
  const transaction = <T>(fn: () => T): T => inTransaction(db, fn);
  const get = (site: string, id: string): OperationRow | null => one('SELECT * FROM core_operations WHERE site = ? AND id = ?', site, id);

  return {
    get,

    /** The new row, or the one an earlier request with the same key and request made; another request with that key is refused. */
    accept(request: NewOperation): { row: OperationRow; created: boolean } {
      return transaction(() => {
        if (request.idempotencyKey !== null) {
          const earlier = one('SELECT * FROM core_operations WHERE site = ? AND kind = ? AND idempotency_key = ?', request.site, request.kind, request.idempotencyKey);
          const hash = earlier && db.prepare('SELECT request_hash FROM core_operations WHERE id = ?').get(earlier.operation.id)?.request_hash;
          if (earlier && hash !== request.requestHash) throw refusal('IDEMPOTENCY_CONFLICT', 'conflict', 'This idempotency key was used for another request.');
          if (earlier) return { row: earlier, created: false };
        }
        const id = newOperationId();
        db.prepare('INSERT INTO core_operations (id, kind, org, site, state, input, principal, idempotency_key, request_hash, lease_until, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, request.kind, request.org, request.site, 'queued', JSON.stringify(request.input), request.principal, request.idempotencyKey, request.requestHash, request.leaseUntil, request.now.toISOString());
        return { row: get(request.site, id) as OperationRow, created: true };
      });
    },

    /** Whether any row of this kind ended in this state (all rows, not a page of them). */
    hasFinished(site: string, kind: OperationKind, state: OperationState): boolean {
      return db.prepare('SELECT 1 FROM core_operations WHERE site = ? AND kind = ? AND state = ? LIMIT 1').get(site, kind, state) !== undefined;
    },

    /** The row a retry key made for this kind and the hash of its request, or null. */
    byKey(site: string, kind: OperationKind, idempotencyKey: string): { row: OperationRow; requestHash: string } | null {
      const row = one('SELECT * FROM core_operations WHERE site = ? AND kind = ? AND idempotency_key = ?', site, kind, idempotencyKey);
      return row ? { row, requestHash: String(db.prepare('SELECT request_hash FROM core_operations WHERE id = ?').get(row.operation.id)?.request_hash) } : null;
    },

    list(site: string, limit: number): OperationRow[] {
      return db.prepare('SELECT * FROM core_operations WHERE site = ? ORDER BY started_at DESC, rowid DESC LIMIT ?').all(site, limit).map(toRow);
    },

    /** Rows not finished, oldest first. */
    unfinished(site: string): OperationRow[] {
      return db.prepare("SELECT * FROM core_operations WHERE site = ? AND state IN ('queued', 'running', 'unknown') ORDER BY started_at, rowid").all(site).map(toRow);
    },

    /** Finished rows whose cache refresh is still pending. */
    deliveryPending(site: string): OperationRow[] {
      return db.prepare("SELECT * FROM core_operations WHERE site = ? AND state = 'succeeded' AND json_extract(delivery, '$.state') = 'pending' ORDER BY started_at, rowid").all(site).map(toRow);
    },

    /** Takes a row for this owner with a new claim generation, if it is still `expected` (its state and generation). */
    claim(id: string, expected: { state: OperationState; generation: number }, owner: Owner, leaseUntil: number): number | null {
      return transaction(() => {
        const changed = db.prepare(`UPDATE core_operations SET state = 'running', claim_generation = claim_generation + 1, owner_host = ?, owner_pid = ?, owner_start = ?, lease_until = ? WHERE ${HELD} AND state = ?`).run(owner.host, owner.pid, owner.start, leaseUntil, id, expected.generation, expected.state);
        return changed.changes === 1 ? expected.generation + 1 : null;
      });
    },

    /**
     * Recovery takes an abandoned row: only while it is as recovery found it (state, generation, and the
     * same lease, so a renewal in between refuses this) and still abandoned now (its lease ran out, or
     * `ownerGone`, judged on that same lease).
     */
    takeOver(found: OperationRow, { ownerGone, nowMs }: { ownerGone: boolean; nowMs: number }, owner: Owner, leaseUntil: number): number | null {
      const { id, state } = found.operation;
      const changed = db.prepare(`UPDATE core_operations SET state = 'running', claim_generation = claim_generation + 1, owner_host = ?, owner_pid = ?, owner_start = ?, lease_until = ? WHERE ${HELD} AND state = ? AND lease_until = ? AND (lease_until < ? OR ? = 1)`).run(owner.host, owner.pid, owner.start, leaseUntil, id, found.claimGeneration, state, found.leaseUntil, nowMs, ownerGone ? 1 : 0);
      return changed.changes === 1 ? found.claimGeneration + 1 : null;
    },

    /**
     * Records the ID of the operation's trace (src/observability/trace-link.ts); the first one recorded
     * stays. Returns the operation's trace as a read of its row now gives it.
     */
    recordTrace(id: string, traceId: string): Operation['trace'] {
      db.prepare('UPDATE core_operations SET trace_id = ? WHERE id = ? AND trace_id IS NULL').run(traceId, id);
      return traceLink(db.prepare('SELECT trace_id FROM core_operations WHERE id = ?').get(id)?.trace_id) ?? undefined;
    },

    /** Whether the claim `generation` is still the row's (a worker that lost it must not go on to change anything). */
    holds(id: string, generation: number): boolean {
      return db.prepare(`SELECT 1 FROM core_operations WHERE ${HELD}`).get(id, generation) !== undefined;
    },

    /** Extends the lease. False when the claim is lost; the work must then write nothing. */
    renew(id: string, generation: number, leaseUntil: number): boolean {
      return db.prepare(`UPDATE core_operations SET lease_until = ? WHERE ${HELD}`).run(leaseUntil, id, generation).changes === 1;
    },

    /** A claim recovery took and did not settle: the row is as it was found, and may be taken again at once. */
    giveBack(id: string, generation: number, state: OperationState): void {
      const sql = `UPDATE core_operations SET state = ?, lease_until = 0 WHERE ${HELD} AND state = 'running'`;
      db.prepare(sql).run(state, id, generation);
    },

    progress(id: string, generation: number, patch: { stage?: string; steps?: Step[]; cancellable?: boolean }): boolean {
      const sets: string[] = [];
      const args: Array<string | number> = [];
      const add = (column: string, value: string | number): void => {
        sets.push(`${column} = ?`);
        args.push(value);
      };
      if (patch.stage !== undefined) add('stage', patch.stage);
      if (patch.steps !== undefined) add('steps', JSON.stringify(patch.steps));
      if (patch.cancellable !== undefined) add('cancellable', patch.cancellable ? 1 : 0);
      if (sets.length === 0) return true;
      return db.prepare(`UPDATE core_operations SET ${sets.join(', ')} WHERE ${HELD}`).run(...args, id, generation).changes === 1;
    },

    /** `unknown`: the worker stopped without knowing, so recovery may take the row at once. */
    finish(id: string, generation: number, outcome: Outcome, now: Date): boolean {
      return db.prepare(FINISH).run(...finishValues(outcome, now), id, generation).changes === 1;
    },

    /** The cache refresh after the commit; the claim still decides who writes. */
    deliver(id: string, generation: number, delivery: Delivery): boolean {
      return db.prepare(`UPDATE core_operations SET delivery = ? WHERE ${HELD} AND state = 'succeeded'`).run(JSON.stringify(delivery), id, generation).changes === 1;
    },

    /** Recovery: a pending cache refresh that the engine's durable state now proves further. */
    settleDelivery(id: string, delivery: Delivery): boolean {
      return db.prepare("UPDATE core_operations SET delivery = ? WHERE id = ? AND state = 'succeeded' AND json_extract(delivery, '$.state') = 'pending'").run(JSON.stringify(delivery), id).changes === 1;
    },

    /** Records a cancel request; a row no worker took yet is cancelled at once. */
    requestCancel(site: string, id: string, now: Date): OperationRow | null {
      transaction(() => {
        db.prepare("UPDATE core_operations SET state = 'cancelled', cancel_requested = 1, finished_at = ? WHERE site = ? AND id = ? AND state = 'queued'").run(now.toISOString(), site, id);
        db.prepare("UPDATE core_operations SET cancel_requested = 1 WHERE site = ? AND id = ? AND state = 'running' AND cancellable = 1").run(site, id);
      });
      return get(site, id);
    },

    /** A link written by the worker itself, beside no engine record; only while it holds the claim. */
    addLink(id: string, generation: number, kind: LinkKind, ref: string): boolean {
      return transaction(() => {
        if (Number(db.prepare(`SELECT claim_generation FROM core_operations WHERE ${HELD}`).get(id, generation)?.claim_generation) !== generation) return false;
        insertLink(db, id, kind, ref);
        return true;
      });
    },

    links(id: string): Array<{ kind: LinkKind; ref: string }> {
      return db.prepare('SELECT kind, ref FROM core_operation_links WHERE operation_id = ? ORDER BY rowid').all(id).map((row) => ({ kind: String(row.kind) as LinkKind, ref: String(row.ref) }));
    },

    close(): void {
      db.close();
    },
  };
}

/**
 * Records a link on the connection and in the transaction that creates the engine's record
 * (the publisher's intent, a source's attempt): the two exist together or not at all.
 */
export function insertLink(db: DatabaseSync, operationId: string, kind: LinkKind, ref: string): void {
  db.prepare('INSERT OR IGNORE INTO core_operation_links (operation_id, kind, ref) VALUES (?, ?, ?)').run(operationId, kind, ref);
}

/**
 * The retirement ids of branch deletions whose operation is not finished: recovery may still need
 * them in a ref's `sequence_log`, so a later deletion does not evict them (src/branches/deletion.ts).
 */
export function unsettledDeletions(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT l.ref FROM core_operation_links l JOIN core_operations o ON o.id = l.operation_id WHERE l.kind = 'branch-delete' AND o.state IN ('queued', 'running', 'unknown')").all();
  const ids = new Set<string>();
  for (const row of rows) {
    try {
      const retirement = (JSON.parse(String(row.ref)) as { retirement?: unknown }).retirement;
      if (typeof retirement === 'string') ids.add(retirement);
    } catch {
      // A link from before the evidence format names no retirement.
    }
  }
  return ids;
}
