// `sites.moveStorage`: accepts a move of the site's storage, in order, and writes nothing before the last
// step: the owner, the typed site id, sites kept in the site database, the storage the plan was made for,
// no unfinished move or reset, the target resolved as the site would have it, and the target check run
// again here (never the browser's earlier one). Then the move row, then the `site.move-storage` operation.
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';

import { rollBack } from '../../../shared/sqlite-transaction.js';
import { readResetMarker } from '../../../operations/storage-reset.js';
import { createMove } from '../../../operations/storage-move/move-ledger.js';
import { keptRun, readRun, setPausePublishing, unfinishedRun } from '../../../operations/storage-move/move-runs.js';
import type { NewMove } from '../../../operations/storage-move/records.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { drainingOnto } from '../../../operations/storage-move/drain.js';
import type { ProbeReport } from '../../../operations/storage-move/target-check.js';
import { sha256Hex } from '../../../shared/canonical.js';
import { refusal } from '../../errors.js';
import { type CoreSite } from '../../runtime.js';
import type { CoreContext } from '../../trpc.js';
import { requireGrant } from '../../grants.js';
import { executorOf } from '../../operations/executor-of.js';
import type { Operation } from '../../operations/schemas.js';
import { readSiteEntry } from '../../sources/site-entry.js';
import { requireOwner } from '../reset-storage.js';
import { refuseWhileKept, refuseWhileMoving } from './moving.js';
import { refuseCatalog, refuseCatalogBeforeSwitch } from './catalog-guard.js';
import { probeTarget } from './check-target.js';
import { admitMove } from './move-admission.js';
import { settleSideWork } from './side-work.js';
import { type StorageErrorCode, isStorageErrorCode, storageRefusal } from './errors.js';
import { recordedPlace } from './move-places.js';
import type { moveStorageInput } from './move-schemas.js';
import { siteWithStorage, type SiteWithStorage } from './place.js';
import { type ResolvedTarget, resolveTarget } from './target.js';
import type { JsonObject } from '../../../sites/store/types.js';

/** The fingerprint of a site's storage: what a plan was made for, without naming it. */
export const fingerprintOf = (site: SiteWithStorage): string => `st_${sha256Hex(site.storageTarget).slice(0, 32)}`;

/** A retry with the same key names the same move (and so the same operation). */
function moveIdFor(site: string, idempotencyKey: string | undefined): string {
  if (!idempotencyKey) return `sm_${randomBytes(16).toString('hex')}`;
  return `sm_${sha256Hex(`${site}\n${idempotencyKey}`).slice(0, 32)}`;
}

/** The owner, on a runtime that can move storage, with sites in the site database. */
export async function requireMovable(ctx: CoreContext, siteId: string) {
  const site = await requireOwner(ctx, siteId, 'site.move-storage');
  const { runtime } = ctx;
  if (!runtime.candidateSiteSettings) throw storageRefusal('STORAGE_MOVE_UNAVAILABLE');
  if (!runtime.siteEntries || !(await runtime.siteEntries.available())) throw storageRefusal('SITES_IN_FILE');
  return { site, current: await siteWithStorage(runtime, site.id) };
}

/** Refused while a move or a reset is unfinished, or (but for a move back) while an old copy is kept. */
async function refuseBusy(current: SiteWithStorage, back: boolean): Promise<void> {
  await refuseWhileMoving(current.dbPath, current.id);
  if (!back) await refuseWhileKept(current.dbPath, current.id);
  if (await readResetMarker(current.stateDir)) {
    const message = "A reset of this site's storage is not finished; run it to its end first. Nothing was changed.";
    throw refusal('RESET_STORAGE_BUSY', 'busy', message);
  }
}

/** The refusal of a target check that did not pass: its first failing step's code. */
export function checkRefusal(report: ProbeReport): StorageErrorCode {
  const failed = report.steps.find((step) => step.ok === false);
  if (failed?.id === 'env') return 'STORAGE_KEYS_MISSING';
  if (failed?.code && isStorageErrorCode(failed.code)) return failed.code;
  return 'STORAGE_TARGET_CHECK_FAILED';
}

interface NewRun {
  id: string;
  current: SiteWithStorage;
  entry: JsonObject;
  resolved: ResolvedTarget;
  principal: string;
  pausePublishing: boolean;
}

/**
 * The move row, `copying`; refused when another move of the site was recorded meanwhile. The slow checks
 * ran before; here the checks and the insert run synchronously in one write transaction on one connection,
 * so no other task's wait for the lock can come between them.
 */
async function insertRun({ id, current, entry, resolved, principal, pausePublishing }: NewRun): Promise<void> {
  const from = recordedPlace(entry.storage as JsonObject);
  const move = {
    id,
    site: current.id,
    from,
    to: recordedPlace(resolved.storage),
    fromTarget: current.storageTarget,
    toTarget: resolved.candidate.storageTarget,
    ontoPrevious: resolved.ontoPrevious,
    requestedBy: principal,
  };
  await withMoveStore(current.dbPath, ({ db }) => recordMove(db, move, pausePublishing));
}

/** Checks, inserts and commits without yielding: one synchronous transaction. */
function recordMove(db: DatabaseSync, move: NewMove, pausePublishing: boolean): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    refuseOtherMoves(db, move);
    createMove(db, move);
    setPausePublishing(db, move.id, pausePublishing);
    db.exec('COMMIT');
  } catch (error) {
    rollBack(db);
    throw String(error).includes('UNIQUE constraint failed') ? storageRefusal('STORAGE_MOVING') : error;
  }
}

/** Refused (busy) while deletes of a taken-over cancel or removal may still land in the target (drain.ts). */
async function refuseDraining(current: SiteWithStorage, target: string): Promise<void> {
  const draining = await withMoveStore(current.dbPath, ({ db }) => drainingOnto(db, current.id, target));
  if (draining) throw storageRefusal('STORAGE_MOVE_BUSY');
}

/**
 * Refused while another move of the site is unfinished, or an earlier one keeps its old copy; a move back
 * needs that old copy, kept (not being removed), at the place it goes to.
 */
function refuseOtherMoves(db: DatabaseSync, move: NewMove): void {
  if (unfinishedRun(db, move.site)) throw storageRefusal('STORAGE_MOVING');
  if (drainingOnto(db, move.site, move.toTarget)) throw storageRefusal('STORAGE_MOVE_BUSY');
  const kept = keptRun(db, move.site);
  if (!move.ontoPrevious && kept) throw storageRefusal('STORAGE_PREVIOUS_KEPT');
  if (!move.ontoPrevious) return;
  if (kept?.previousState !== 'kept' || kept.fromTarget !== move.toTarget) throw storageRefusal('STORAGE_NO_PREVIOUS');
}

/**
 * Test seams, never set by the engine: `beforeInsert` after the target check, before the storage is read
 * again; `beforeRecord` after that read, before the move is recorded; `afterRecord` after the move is
 * recorded, before its operation is submitted.
 */
export const moveAcceptTestHooks: {
  beforeInsert?: () => Promise<void>;
  beforeRecord?: () => Promise<void>;
  afterRecord?: () => Promise<void>;
} = {};

/**
 * The site's storage read again after the slow checks: still the one the plan was made for (another move
 * may have ended meanwhile), else STORAGE_CHANGED.
 */
async function confirmedStorage(ctx: CoreContext, siteId: string, expected: string): Promise<SiteWithStorage> {
  await moveAcceptTestHooks.beforeInsert?.();
  const now = await siteWithStorage(ctx.runtime, siteId);
  if (fingerprintOf(now) !== expected) throw storageRefusal('STORAGE_CHANGED');
  return now;
}

export async function acceptMoveStorage(
  ctx: CoreContext,
  input: z.output<typeof moveStorageInput>,
): Promise<Operation> {
  const { site, current } = await requireMovable(ctx, input.site);
  if (input.confirm !== site.id) throw storageRefusal('STORAGE_MOVE_CONFIRMATION_MISMATCH');
  // No move while a cancel or a removal may still write (one whose process is gone is settled first).
  if (await settleSideWork(ctx, site)) throw storageRefusal('STORAGE_MOVE_BUSY');
  const id = moveIdFor(site.id, input.idempotencyKey);
  // A retry of an accepted request: the same move, the same operation.
  const retried = await withMoveStore(current.dbPath, ({ db }) => readRun(db, id));
  if (retried) {
    await refuseCatalogBeforeSwitch(ctx.runtime, current, retried);
    return admitMove(ctx, site, id);
  }
  if (fingerprintOf(current) !== input.expect.from) throw storageRefusal('STORAGE_CHANGED');
  const resolved = await resolveTarget(ctx.runtime, current, input.target);
  await refuseCatalog(current);
  await refuseDraining(current, resolved.candidate.storageTarget);
  await refuseBusy(current, input.target.kind === 'previous');
  const report = await probeTarget(ctx.runtime, current, resolved);
  if (!report.ok) throw storageRefusal(checkRefusal(report));
  const confirmed = await confirmedStorage(ctx, site.id, input.expect.from);
  const { entry } = await readSiteEntry(ctx.runtime, site.id);
  const principal = requireGrant(ctx.grant).principal;
  const pausePublishing = input.pausePublishing === true;
  await moveAcceptTestHooks.beforeRecord?.();
  await refuseCatalog(confirmed);
  await insertRun({ id, current: confirmed, entry, resolved, principal, pausePublishing });
  await moveAcceptTestHooks.afterRecord?.();
  return admitMove(ctx, site, id);
}
