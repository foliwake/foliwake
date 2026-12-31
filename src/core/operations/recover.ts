// `operations.recover`: finds out what happened to operations whose worker is
// gone, and finishes the engine's interrupted work. It never runs an operation
// again.
//
// 1. Under the site's state lock, as the publisher's recovery holds it: a caller that names the writes of live it
//    confirmed is refused when another one is open. Then the rows whose lease ran out, or whose owner is a process on
//    this host that is gone, are taken (claims.ts), so a worker that is only slow can no longer write. A refusal or a
//    busy lock therefore leaves every claim as it was.
// 2. Under that same lock the publisher's verdict settles every interrupted
//    intent (rolled back before the commit, checked against the intent after).
// 3. Each taken row gets the verdict of its links (verdict.ts).
// 4. A pending cache refresh of a finished row is updated from the intent.
import { openDatabase } from '../../publish/db.js';
import { PublishError } from '../../publish/errors.js';
import { refuseUnconfirmed } from '../../publish/live-writes.js';
import { withStateLease } from '../../sources/snapshots.js';
import { isResetUnbound } from '../../operations/storage-reset.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { toCoreFailure } from '../errors.js';
import { scrubberFor } from '../scrub.js';
import { type EngineRecovery, recoverEngine } from './engine-recovery.js';
import { type ClaimClock, type Claims, abandonedRows, whileClaimed } from './claims.js';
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
    return await whileClaimed(table, settings, { now, leaseMs }, (claims) =>
      settleTaken(runtime, site, { settings, table, claims, waitMs, liveWrites, now }),
    );
  } finally {
    table.close();
  }
}

interface Settling {
  settings: Site;
  table: OperationTable;
  claims: Claims;
  waitMs: number | null;
  liveWrites: readonly string[] | undefined;
  now: () => Date;
}

/** Whether the engine did not run because it has nothing of the site to recover yet; any other failure is one. */
async function hasNothingOfEngine(code: string, { settings, table, claims, now }: Settling): Promise<boolean> {
  const rows = claims.areTaken() ? claims.taken.map(({ row }) => row) : abandonedRows(table, settings.id, now);
  // A site whose creation stopped before release 1 has no bucket or bindings yet.
  const isBeingCreated = rows.some((row) => row.operation.kind === 'create');
  if (isBeingCreated && (code === 'SITE_NOT_ADOPTED' || code === 'STORE_MISSING')) return true;
  // A storage reset stopped before it bound the site again: what the engine kept is archived, and only the reset,
  // run again, goes on.
  if (code === 'SITE_NOT_ADOPTED' && (await isResetUnbound(settings.stateDir))) return true;
  // A storage move stopped between its fence and its commit: no writer runs until it is resumed.
  return moveFencedOnly(code, settings);
}

/** The claims without the engine, whose lock was never held: checked and taken under one lock here too. */
async function takeWithoutEngine({ settings, claims, liveWrites, now }: Settling): Promise<void> {
  await withStateLease(settings, 'recover', now, async () => {
    const engineDb = openDatabase(settings.dbPath);
    try {
      refuseUnconfirmed(engineDb, liveWrites);
    } finally {
      engineDb.close();
    }
    await claims.take();
  });
}

/** The engine's recovery. It takes the claims under its lock, once nothing refuses it any more. */
async function recoverUnderOneLock(runtime: CoreRuntime, site: CoreSite, options: Settling): Promise<EngineRecovery> {
  const { waitMs, liveWrites, claims } = options;
  const scrub = scrubberFor(site.privateValues);
  try {
    return await recoverEngine(runtime, site.id, { waitMs, scrub, liveWrites, onConfirmed: claims.take });
  } catch (error) {
    if (!(await hasNothingOfEngine(toCoreFailure(error).coreError.code, options))) throw error;
    if (!claims.areTaken()) await takeWithoutEngine(options);
    return NOTHING_TO_RECOVER;
  }
}

/** Null, with the error among `refused`, when an intent has lost what recovery needs; any other error is thrown. */
function notRecoverable(error: unknown, refused: PublishError[]): null {
  if (!(error instanceof PublishError) || error.code !== 'OPERATION_DETAILS_REMOVED') throw error;
  refused.push(error);
  return null;
}

/** The claims and the engine's recovery, then each taken row's verdict and the refreshes that ended since. */
async function settleTaken(runtime: CoreRuntime, site: CoreSite, options: Settling): Promise<RecoveryAnswer> {
  const { settings, table, claims, now } = options;
  const scrub = scrubberFor(site.privateValues);
  // 1 and 2. The claims, and the engine's own recovery.
  const engine = await recoverUnderOneLock(runtime, site, options);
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
  const refused: PublishError[] = [];
  try {
    for (const { row, generation } of claims.taken) {
      // A deploy links no engine record (its steps are the engine's own operations): it stopped before it answered.
      const links = table.links(row.operation.id);
      const loadIntent = (id: string) => engineDb.loadIntent(id);
      const decided = interruptedOutcome(row, engineDb.raw);
      const steps = row.operation.steps;
      const { kind } = row.operation;
      const input = { kind, links, db: engineDb.raw, loadIntent, settings, scrub, steps, resolveBranch };
      const outcome = decided ?? (await verdict(input).catch((error) => notRecoverable(error, refused)));
      if (outcome === null) continue; // its claim is given back; the others are settled all the same
      if (table.finish(row.operation.id, generation, outcome, now())) changed.add(row.operation.id);
    }
    // Storage moves whose operation has ended: the ones just settled, and any an earlier recovery left.
    await settleStrandedMoves(settings);
    for (const row of table.deliveryPending(site.id)) {
      const intentLink = table
        .links(row.operation.id)
        .filter((link) => link.kind === 'intent')
        .at(-1);
      const intent = intentLink && engineDb.loadIntentFacts(intentLink.ref);
      const delivery = intent ? intentDelivery(intent) : undefined;
      if (delivery && delivery.state !== 'pending' && table.settleDelivery(row.operation.id, delivery))
        changed.add(row.operation.id);
    }
  } finally {
    engineDb.close();
  }
  if (refused.length > 0) throw refused[0];
  const operations = [...changed]
    .map((id) => table.get(site.id, id)?.operation)
    .filter((operation): operation is Operation => operation !== undefined);
  return { site: site.id, operations, engine };
}
