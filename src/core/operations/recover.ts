// `operations.recover`: finds out what happened to operations whose worker is
// gone, and finishes the engine's interrupted work. It never runs an operation
// again.
//
// 1. A row is looked at only when its lease ran out, or its owner is a process
//    on this host that is gone. Recovery takes the claim (a new generation), so
//    a worker that is only slow can no longer write. For a sync the claim moves
//    under the engine's `state_lock`, which the worker holds from its claim
//    check to its selection: it either selected before, or will not select.
//    The same for a branch deletion, from its claim check to its last write.
// 2. The engine recovers: the publisher's verdict settles every interrupted
//    intent (rolled back before the commit, checked against the intent after).
// 3. Each taken row gets the verdict of its links (verdict.ts).
// 4. A pending cache refresh of a finished row is updated from the intent.
import { hostname } from 'node:os';

import { openDatabase } from '../../publish/db.js';
import { processAlive, processStart } from '../../shared/state-lock.js';
import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import { withStateLease } from '../../sources/snapshots.js';
import { deployLockOf } from '../code/deploy-operation.js';
import { isResetUnbound, resetLockOf } from '../../operations/storage-reset.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { toCoreFailure } from '../errors.js';
import { scrubberFor } from '../scrub.js';
import { type EngineRecovery, recoverEngine } from './engine-recovery.js';
import { DEFAULT_LEASE_MS, thisProcess } from './executor.js';
import type { Operation } from './schemas.js';
import { type OperationRow, type Owner, openOperationTable } from './table.js';
import { deployInterrupted, intentDelivery, moveInterrupted, resetInterrupted, verdict } from './verdict.js';
import type { DatabaseSync } from 'node:sqlite';

import { sideOutcome } from '../sites/storage/side-recovery.js';
import { settleStrandedMoves } from '../sites/storage/move-recovery.js';
import { moveFencedOnly } from '../sites/storage/move-reconcile.js';
import type { Site } from '../../sites/config.js';
import type { OperationKind } from './schemas.js';

/** Proof that the owner stopped: a process on this host that no longer runs (or runs another program under its pid). */
function ownerGone(owner: Owner | null): boolean {
  if (owner === null || owner.host !== hostname() || owner.pid === process.pid) return false;
  if (!processAlive(owner.pid)) return true;
  const started = owner.start === null ? null : processStart(owner.pid);
  return owner.start !== null && started !== null && Math.abs(started - owner.start) > 2000;
}

/**
 * Takes a deploy's row only while holding the site's deploy lock: never from a deploy that holds it (it
 * runs, however slowly). Held by another process: nothing is taken (null). A storage reset's row the
 * same way, under the reset's own lock.
 */
async function underDeployLock<T>(stateDir: string, take: () => T, lock = deployLockOf(stateDir)): Promise<T | null> {
  try {
    return await withFileLock(lock, async () => take(), { waitMs: 0 });
  } catch (error) {
    if (error instanceof FileLockBusy) return null;
    throw error;
  }
}

/** Kinds whose work checks its claim under the state lock (a storage move's switch, a cancel's restore). */
const STATE_LOCK_KINDS: ReadonlySet<OperationKind> = new Set<OperationKind>([
  'sync',
  'branches.remove',
  'site.move-storage',
  'site.cancel-storage-move',
]);

/**
 * Takes an abandoned row under the lock its kind checks its claim under: a sync, a branch deletion, a
 * storage move (its switch) and its cancel (the binding it restores) under the state lock; a deploy and a
 * storage reset under their own file locks.
 */
async function claimUnderItsLock<T>(
  kind: OperationKind,
  settings: Site,
  take: () => T,
  now: () => Date,
): Promise<T | null> {
  if (STATE_LOCK_KINDS.has(kind)) return withStateLease(settings, `recover ${kind}`, now, async () => take());
  if (kind === 'code.deploy') return underDeployLock(settings.stateDir, take);
  if (kind === 'site.reset-storage') return underDeployLock(settings.stateDir, take, resetLockOf(settings.stateDir));
  return take();
}

/**
 * Kinds that link no engine record: their row's steps are all recovery has (a storage move's cancel or
 * removal also what its move row recorded, on the state database `db`).
 */
function interruptedOutcome(row: OperationRow, db: DatabaseSync) {
  const { kind, steps } = row.operation;
  if (kind === 'code.deploy') return deployInterrupted(steps);
  if (kind === 'site.reset-storage') return resetInterrupted(steps);
  if (kind === 'site.move-storage') return moveInterrupted(steps);
  if (kind === 'site.cancel-storage-move' || kind === 'site.remove-old-storage') return sideOutcome(db, row, kind);
  return null;
}

export function isAbandoned(row: OperationRow, nowMs: number): boolean {
  return row.leaseUntil < nowMs || ownerGone(row.owner);
}

const NOTHING_TO_RECOVER: EngineRecovery = { interrupted: 0, branches: 0, blockWarnings: [], cacheRefresh: { state: 'done', processed: 0, notRequired: 0, pending: 0, held: 0, reason: null, timeoutMs: 0 }, live: null, pendingInvalidations: 0 };

export interface RecoveryAnswer {
  site: string;
  /** Rows recovery settled or brought up to date, as they are now. */
  operations: Operation[];
  engine: EngineRecovery;
}

export async function recoverSite(runtime: CoreRuntime, site: CoreSite, { waitMs, now = () => new Date(), leaseMs = DEFAULT_LEASE_MS }: { waitMs: number | null; now?: () => Date; leaseMs?: number }): Promise<RecoveryAnswer> {
  const settings = await runtime.siteSettings(site.id);
  const scrub = scrubberFor(site.privateValues);
  const table = await openOperationTable(settings.dbPath);
  try {
    // 1. Take the claims.
    const owner = thisProcess();
    const taken: Array<{ row: OperationRow; generation: number }> = [];
    for (const candidate of table.unfinished(site.id).filter((row) => isAbandoned(row, now().getTime()))) {
      // Read again and judged again at the claim: a heartbeat during the wait for the state lock keeps the row its owner's.
      const take = (): { row: OperationRow; generation: number } | null => {
        const row = table.get(site.id, candidate.operation.id);
        if (!row) return null;
        const generation = table.takeOver(row, { ownerGone: ownerGone(row.owner), nowMs: now().getTime() }, owner, now().getTime() + leaseMs);
        return generation === null ? null : { row, generation };
      };
      const claimed = await claimUnderItsLock(candidate.operation.kind, settings, take, now);
      if (claimed) taken.push(claimed);
    }
    // 2. The engine's own recovery.
    const engine = await recoverEngine(runtime, site.id, { waitMs, scrub }).catch(async (error: unknown) => {
      // A site whose creation stopped before release 1 has no bucket or bindings yet: nothing of the engine's to recover.
      const code = toCoreFailure(error).coreError.code;
      if (taken.some(({ row }) => row.operation.kind === 'create') && (code === 'SITE_NOT_ADOPTED' || code === 'STORE_MISSING')) return NOTHING_TO_RECOVER;
      // A storage reset stopped before it bound the site again: what the engine kept is archived, and only the reset,
      // run again, goes on.
      if (code === 'SITE_NOT_ADOPTED' && (await isResetUnbound(settings.stateDir))) return NOTHING_TO_RECOVER;
      // A storage move stopped between its fence and its commit: no writer runs until it is resumed.
      return moveFencedOnly(code, settings).then((fenced) => (fenced ? NOTHING_TO_RECOVER : Promise.reject(error)));
    });
    const resolveBranch = async (branch: string) => {
      const branches = await runtime.openBranches(site.id);
      try {
        const found = await branches.resolve(branch);
        return found && { retiredBy: found.retired?.operation ?? null, sequence: found.sequence, sequenceLog: found.sequenceLog };
      } finally {
        branches.close();
      }
    };
    // 3 and 4. Verdicts, then deliveries.
    const engineDb = openDatabase(settings.dbPath);
    const changed = new Set<string>();
    try {
      for (const { row, generation } of taken) {
        // A deploy links no engine record (its steps are the engine's own operations): it stopped before it answered.
        const links = table.links(row.operation.id);
        const loadIntent = (id: string) => engineDb.loadIntent(id);
        const decided = interruptedOutcome(row, engineDb.raw);
        const steps = row.operation.steps;
        const { kind } = row.operation;
        const input = { kind, links, db: engineDb.raw, loadIntent, settings, scrub, steps, resolveBranch };
        const outcome = decided ?? (await verdict(input));
        if (table.finish(row.operation.id, generation, outcome, now())) changed.add(row.operation.id);
      }
      // Storage moves whose operation has ended: the ones just settled, and any an earlier recovery left.
      await settleStrandedMoves(settings);
      for (const row of table.deliveryPending(site.id)) {
        const intentLink = table.links(row.operation.id).filter((link) => link.kind === 'intent').at(-1);
        const intent = intentLink && engineDb.loadIntent(intentLink.ref);
        const delivery = intent ? intentDelivery(intent) : undefined;
        if (delivery && delivery.state !== 'pending' && table.settleDelivery(row.operation.id, delivery)) changed.add(row.operation.id);
      }
    } finally {
      engineDb.close();
    }
    const operations = [...changed].map((id) => table.get(site.id, id)?.operation).filter((operation): operation is Operation => operation !== undefined);
    return { site: site.id, operations, engine };
  } finally {
    table.close();
  }
}
