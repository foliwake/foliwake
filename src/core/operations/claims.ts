// The rows a recovery takes, all of them under the site's state lock: a worker that holds the lock is left alone,
// however old its lease looks (a paused process, another clock), and nothing is touched. A worker without the
// lock that comes back finds its claim gone and starts nothing. Recovery renews its claims while it works, and
// gives back those it did not settle.
import { hostname } from 'node:os';

import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import { processAlive, processStart } from '../../shared/state-lock.js';
import type { Site } from '../../sites/config.js';
import { deployLockOf } from '../code/deploy-operation.js';
import { resetLockOf } from '../../operations/storage-reset.js';
import { DEFAULT_LEASE_MS, thisProcess } from './executor.js';
import type { OperationRow, OperationTable, Owner } from './table.js';

export interface TakenRow {
  row: OperationRow;
  generation: number;
}

export interface ClaimClock {
  now: () => Date;
  leaseMs?: number | undefined;
}

/** Proof that the owner stopped: a process on this host that no longer runs (or runs another program under its pid). */
function ownerGone(owner: Owner | null): boolean {
  if (owner === null || owner.host !== hostname() || owner.pid === process.pid) return false;
  if (!processAlive(owner.pid)) return true;
  const started = owner.start === null ? null : processStart(owner.pid);
  return owner.start !== null && started !== null && Math.abs(started - owner.start) > 2000;
}

export function isAbandoned(row: OperationRow, nowMs: number): boolean {
  return row.leaseUntil < nowMs || ownerGone(row.owner);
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

/** Takes one row under the lock its worker holds besides the state lock, when it has one; null: left to its owner. */
async function takeRow(table: OperationTable, settings: Site, found: OperationRow, clock: Required<ClaimClock>) {
  const { id, kind, site } = found.operation;
  const take = (): TakenRow | null => {
    // Judged again: a heartbeat while this waited for the state lock keeps the row its owner's.
    const row = table.get(site, id);
    if (!row) return null;
    const nowMs = clock.now().getTime();
    const judged = { ownerGone: ownerGone(row.owner), nowMs };
    const generation = table.takeOver(row, judged, thisProcess(), nowMs + clock.leaseMs);
    return generation === null ? null : { row, generation };
  };
  if (kind === 'code.deploy') return underDeployLock(settings.stateDir, take);
  if (kind === 'site.reset-storage') return underDeployLock(settings.stateDir, take, resetLockOf(settings.stateDir));
  return take();
}

export const abandonedRows = (table: OperationTable, site: string, now: () => Date): OperationRow[] =>
  table.unfinished(site).filter((row) => isAbandoned(row, now().getTime()));

/** The claims of one recovery. None is taken before `take`, which is called under the site's state lock. */
export interface Claims {
  readonly taken: readonly TakenRow[];
  /** Whether `take` was called, also when no row was abandoned. */
  areTaken: () => boolean;
  take: () => Promise<void>;
}

/** Runs `work` while what it takes is renewed; what it did not settle is given back at the end, for a next run. */
export async function whileClaimed<T>(
  table: OperationTable,
  settings: Site,
  { now, leaseMs = DEFAULT_LEASE_MS }: ClaimClock,
  work: (claims: Claims) => Promise<T>,
): Promise<T> {
  const taken: TakenRow[] = [];
  let areTaken = false;
  const take = async () => {
    areTaken = true;
    for (const found of abandonedRows(table, settings.id, now)) {
      const claimed = await takeRow(table, settings, found, { now, leaseMs });
      if (claimed) taken.push(claimed);
    }
  };
  const renew = () => {
    for (const { row, generation } of taken) table.renew(row.operation.id, generation, now().getTime() + leaseMs);
  };
  const heartbeat = setInterval(renew, Math.floor(leaseMs / 3));
  heartbeat.unref();
  try {
    return await work({ taken, areTaken: () => areTaken, take });
  } finally {
    clearInterval(heartbeat);
    for (const { row, generation } of taken) table.giveBack(row.operation.id, generation, row.operation.state);
  }
}
