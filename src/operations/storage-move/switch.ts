// The switch of a storage move: under the site's deploy lock and state lease (every writer of the site
// holds one of them), the last changes are copied and checked, then two ordered writes point the site at
// the new storage:
//   1. the fence: the state binding names the new storage (../../sites/binding-rebind.ts). From here a
//      process that still holds the old settings cannot write anywhere: its binding check fails.
//   2. the commit: the site's entry names the new storage (the caller's port, revision-guarded).
// A crash between them leaves live on the complete old copy and every write refused until a resume runs
// the switch again. After the commit, the sweep copies what a writer outside the locks still put into the
// old storage.
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { holdsCatalog } from '../../catalog/journal/presence.js';
import { forgetStoreArtifacts } from '../../publish/code-artifact.js';
import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import { StateLockedError } from '../../shared/state-lock.js';
import { rebindState } from '../../sites/binding-rebind.js';
import { withStateLease } from '../../sources/snapshots.js';
import { invalidateStoreCapabilities, openStore } from '../../store/index.js';
import type { S3StoreOptions } from '../../store/s3.js';
import { copyPass } from './copy.js';
import { listSource } from './listing.js';
import { markRun, setRunState } from './move-runs.js';
import { MOVE_CATALOG, MOVE_CLAIM_LOST, MOVE_INCOMPLETE, MoveError, SWITCH_BUSY } from './records.js';
import { type MoveContext, phaseReached } from './run-types.js';
import { dropStaleRefs } from './target-refs.js';
import { verifyPass } from './verify.js';

const DEFAULT_SWITCH_WAIT_MS = 60_000;
const BUSY_PAUSE_MS = 1000;

/** Engine records that are open: a publisher or branch intent between its start and its end. */
const OPEN_INTENTS_SQL = `SELECT
  (SELECT COUNT(*) FROM operations WHERE state IN ('requested', 'prepared', 'rebasing', 'commit_pending',
    'commit_unknown')) +
  (SELECT COUNT(*) FROM branch_operations WHERE state IN ('requested', 'commit_pending', 'commit_unknown')) AS n`;

const tableNames = (db: DatabaseSync): Set<string> =>
  new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name)),
  );

/** Other work of the site the switch waits for: unfinished operations but this one, and open intents. */
export function otherWorkIn(db: DatabaseSync, site: string, operation: string): number {
  const tables = tableNames(db);
  const unfinished = `SELECT COUNT(*) AS n FROM core_operations WHERE site = ? AND id != ?
    AND state IN ('queued', 'running', 'unknown')`;
  const operations = tables.has('core_operations') ? Number(db.prepare(unfinished).get(site, operation)?.n) : 0;
  const intents = tables.has('operations') && tables.has('branch_operations');
  return operations + (intents ? Number(db.prepare(OPEN_INTENTS_SQL).get()?.n) : 0);
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Attempt = 'busy' | 'switched' | 'stopped';

/** Runs `fn` under the deploy lock and the state lease; `busy` when another holder kept either. */
async function underLocks(context: MoveContext, waitMs: number, fn: (db: DatabaseSync) => Promise<Attempt>) {
  const { site, deployLock } = context.ports;
  const lease = { dbPath: site.dbPath, lockWaitMs: Math.max(waitMs, 1) };
  try {
    const locked = () => withStateLease(lease, 'move storage: switch', () => new Date(), fn);
    return await withFileLock(deployLock, locked, { waitMs: Math.max(waitMs, 1) });
  } catch (error) {
    if (error instanceof FileLockBusy || error instanceof StateLockedError) return 'busy';
    throw error;
  }
}

/**
 * The final pass, the fence and the commit, under the locks; tried again while other work of the site
 * runs, up to the wait. Answers `stopped` when a stop asked for earlier won.
 */
export async function switchStorage(context: MoveContext): Promise<'switched' | 'stopped'> {
  const { ports, run, store } = context;
  setRunState(store.db, run.id, ports.operation, 'switching', 'switch');
  const deadline = Date.now() + (ports.switchWaitMs ?? DEFAULT_SWITCH_WAIT_MS);
  for (;;) {
    const attempt = await underLocks(context, deadline - Date.now(), (db) => switchLocked(context, db));
    if (attempt !== 'busy') return attempt;
    if (ports.shouldStop()) return 'stopped';
    if (Date.now() >= deadline) throw busyError();
    ports.progress('switch', 'switch: waiting for other work of the site to end');
    await pause(BUSY_PAUSE_MS);
  }
}

function busyError(): MoveError {
  const message = 'Other work of the site did not end in time for the switch; nothing was switched. Resume later.';
  return new MoveError(SWITCH_BUSY, message, { retryable: true });
}

async function switchLocked(context: MoveContext, db: DatabaseSync): Promise<Attempt> {
  const { ports } = context;
  if (otherWorkIn(db, ports.site.id, ports.operation) > 0) return 'busy';
  const boundary = ports.commitBoundary(db);
  if (boundary === 'cancelled') return 'stopped';
  if (boundary === 'claim-lost') throw new MoveError(MOVE_CLAIM_LOST, 'The move lost its operation to recovery.');
  await refuseCatalogAtSwitch(context);
  ports.progress('switch', 'switch: copying the last changes');
  await finalPass(context);
  await phaseReached('final');
  await fence(context);
  await commit(context);
  return 'switched';
}

/**
 * Under the locks, before the last pass: a current storage that holds a media catalog now is not switched; the move
 * fails and the site stays where it is. Every catalog write runs under the same lease (src/catalog/site-catalog.ts), so
 * none can found a catalog between this check and the fence. A run resumed after its fence goes on.
 */
async function refuseCatalogAtSwitch(context: MoveContext): Promise<void> {
  const { run } = context;
  if (run.fencedAt || run.committedAt) return;
  if (!(await holdsCatalog(openStore(context.ports.fromConfig)))) return;
  const message = 'The current storage holds a media catalog, which a storage move does not support yet.';
  throw new MoveError(MOVE_CATALOG, message);
}

/** Every object of the source now, refs too, copied and checked; refs the source no longer has removed. */
async function finalPass(context: MoveContext): Promise<void> {
  const { store, run, from, to, pass } = context;
  await listSource(store.ledger, run.id, from.admin);
  const all = { ...pass, shouldStop: undefined };
  await copyPass(store.ledger, run.id, from, to, { ...all, mutable: 'copy' });
  await verifyPass(store.ledger, run.id, from, to, all);
  await dropStaleRefs(context);
  const counts = await store.ledger.refreshCounts(run.id);
  if (counts.objectsVerified !== counts.objectsTotal) {
    const message = 'A file of the current storage was not copied and checked before the switch; nothing was switched.';
    throw new MoveError(MOVE_INCOMPLETE, message, { retryable: true });
  }
}

async function fence(context: MoveContext): Promise<void> {
  const { ports, run, store } = context;
  await rebindState(ports.site, run.toTarget, `move-${run.id}`);
  await phaseReached('rebound');
  // The capability record is keyed by the store settings: the next process probes the new storage.
  await rm(path.join(ports.site.stateDir, 'cache', 'store-capabilities.json'), { force: true });
  markRun(store.db, run.id, ports.operation, 'fenced');
  await phaseReached('fenced');
}

function forgetStore(config: S3StoreOptions): void {
  const store = openStore(config);
  invalidateStoreCapabilities(store);
  forgetStoreArtifacts(store);
}

async function commit(context: MoveContext): Promise<void> {
  const { ports, run, store } = context;
  await ports.commitEntry();
  await phaseReached('entry-committed');
  markRun(store.db, run.id, ports.operation, 'committed');
  setRunState(store.db, run.id, ports.operation, 'finishing', 'switch');
  forgetStore(ports.fromConfig);
  forgetStore(ports.toConfig);
  await phaseReached('committed');
}
