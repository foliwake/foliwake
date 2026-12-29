// `operations.recover`: finds out what happened to operations whose worker is
// gone, and finishes the engine's interrupted work. It never runs an operation
// again.
//
// 1. Under the site's state lock: a caller that names the writes of live it confirmed is refused when another
//    one is open, and nothing is touched. Then the rows whose lease ran out, or whose owner is a process on this
//    host that is gone, are taken (claims.ts), so a worker that is only slow can no longer write.
// 2. The engine recovers: the publisher's verdict settles every interrupted
//    intent (rolled back before the commit, checked against the intent after).
// 3. Each taken row gets the verdict of its links (verdict.ts).
// 4. A pending cache refresh of a finished row is updated from the intent.
import { openDatabase } from '../../publish/db.js';
import { refuseUnconfirmed } from '../../publish/live-writes.js';
import { withStateLease } from '../../sources/snapshots.js';
import { isResetUnbound } from '../../operations/storage-reset.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { toCoreFailure } from '../errors.js';
import { scrubberFor } from '../scrub.js';
import { type EngineRecovery, recoverEngine } from './engine-recovery.js';
import { type ClaimClock, type TakenRow, takeAbandoned, whileClaimed } from './claims.js';
import type { Operation } from './schemas.js';
import { type OperationRow, type OperationTable, openOperationTable } from './table.js';
import { deployInterrupted, intentDelivery, moveInterrupted, resetInterrupted, verdict } from './verdict.js';
import type { DatabaseSync } from 'node:sqlite';

import { sideOutcome } from '../sites/storage/side-recovery.js';
import { settleStrandedMoves } from '../sites/storage/move-recovery.js';
import { moveFencedOnly } from '../sites/storage/move-reconcile.js';
import type { Site } from '../../sites/config.js';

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

const NOTHING_TO_RECOVER: EngineRecovery = {
  interrupted: 0,
  branches: 0,
  blockWarnings: [],
  cacheRefresh: { state: 'done', processed: 0, notRequired: 0, pending: 0, held: 0, reason: null, timeoutMs: 0 },
  live: null,
  pendingInvalidations: 0,
};

export interface RecoveryAnswer {
  site: string;
  /** Rows recovery settled or brought up to date, as they are now. */
  operations: Operation[];
  engine: EngineRecovery;
}

export interface RecoverSiteOptions extends Partial<ClaimClock> {
  waitMs: number | null;
  /** The open writes of live that were confirmed; absent: all of them may be resolved. */
  liveWrites?: readonly string[] | undefined;
}

export async function recoverSite(
  runtime: CoreRuntime,
  site: CoreSite,
  { waitMs, liveWrites, now = () => new Date(), leaseMs }: RecoverSiteOptions,
): Promise<RecoveryAnswer> {
  const settings = await runtime.siteSettings(site.id);
  const table = await openOperationTable(settings.dbPath);
  try {
    // 1. What may go live is as it was confirmed, or nothing is touched; then the claims, under the same lock.
    const taken = await withStateLease(settings, 'recover', now, async () => {
      const engineDb = openDatabase(settings.dbPath);
      try {
        refuseUnconfirmed(engineDb, liveWrites);
      } finally {
        engineDb.close();
      }
      return takeAbandoned(table, settings, { now, leaseMs });
    });
    const work = () => settleTaken(runtime, site, { settings, table, taken, waitMs, liveWrites, now });
    return await whileClaimed(table, taken, { now, leaseMs }, work);
  } finally {
    table.close();
  }
}

interface Settling {
  settings: Site;
  table: OperationTable;
  taken: readonly TakenRow[];
  waitMs: number | null;
  liveWrites: readonly string[] | undefined;
  now: () => Date;
}

/** The engine's recovery, then each taken row's verdict and the refreshes that ended since. */
async function settleTaken(runtime: CoreRuntime, site: CoreSite, options: Settling): Promise<RecoveryAnswer> {
  const { settings, table, taken, waitMs, liveWrites, now } = options;
  const scrub = scrubberFor(site.privateValues);
  // 2. The engine's own recovery.
  const engine = await recoverEngine(runtime, site.id, { waitMs, scrub, liveWrites }).catch(async (error: unknown) => {
    // A site whose creation stopped before release 1 has no bucket or bindings yet: nothing of the engine's to recover.
    const code = toCoreFailure(error).coreError.code;
    if (
      taken.some(({ row }) => row.operation.kind === 'create') &&
      (code === 'SITE_NOT_ADOPTED' || code === 'STORE_MISSING')
    )
      return NOTHING_TO_RECOVER;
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
      return (
        found && {
          retiredBy: found.retired?.operation ?? null,
          sequence: found.sequence,
          sequenceLog: found.sequenceLog,
        }
      );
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
      const intentLink = table
        .links(row.operation.id)
        .filter((link) => link.kind === 'intent')
        .at(-1);
      const intent = intentLink && engineDb.loadIntent(intentLink.ref);
      const delivery = intent ? intentDelivery(intent) : undefined;
      if (delivery && delivery.state !== 'pending' && table.settleDelivery(row.operation.id, delivery))
        changed.add(row.operation.id);
    }
  } finally {
    engineDb.close();
  }
  const operations = [...changed]
    .map((id) => table.get(site.id, id)?.operation)
    .filter((operation): operation is Operation => operation !== undefined);
  return { site: site.id, operations, engine };
}
