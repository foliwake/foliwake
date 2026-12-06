// `sites.storageMove`, `sites.stopStorageMove` and `sites.resumeStorageMove`: the state of the site's move,
// a stop of its run (between files, before the switch), and a new run of a stopped or failed move from
// where it was. A run whose process is gone is settled by recovery before it is resumed.
import type { z } from 'zod';

import { type MoveRun, RUNNING_STATES, currentRun, readRun } from '../../../operations/storage-move/move-runs.js';
import type { CoreSite } from '../../runtime.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { ensureBucket, openStore } from '../../../store/index.js';
import { requireSiteAccess } from '../../grants.js';
import { recoverSite } from '../../operations/recover.js';
import { type OperationRow, openOperationTable } from '../../operations/table.js';
import type { CoreContext } from '../../trpc.js';
import { requireOwner } from '../reset-storage.js';
import { diagnosticOf } from '../../../operations/storage-move/provider-answer.js';
import { storageRefusal } from './errors.js';
import { admissionKey, requireMovable, submitMove } from './move.js';
import { settingsAt, storeConfigOf } from './move-places.js';
import type { MoveView, resumeStorageMoveInput, stopStorageMoveInput } from './move-schemas.js';
import { isStalled, moveViewOf } from './move-view.js';
import type { SiteWithStorage } from './place.js';

/** The operation that works on the move; before one claimed it, the one submitted for it (if any). */
async function operationOf(dbPath: string, siteId: string, run: MoveRun | null): Promise<OperationRow | null> {
  if (!run) return null;
  const table = await openOperationTable(dbPath);
  try {
    if (run.lastOperation) return table.get(siteId, run.lastOperation);
    return table.byKey(siteId, 'site.move-storage', admissionKey(run.id))?.row ?? null;
  } finally {
    table.close();
  }
}

const UNFINISHED_OPERATION = ['queued', 'running', 'unknown'];

/**
 * A move recorded whose operation never claimed it (a crash between the record and the submission, or an
 * operation that ended before it started): its first operation is submitted now, by its admission key, so
 * there is never a second one; one that ended without starting is followed by a new one.
 */
async function admitAgain(ctx: CoreContext, site: CoreSite, current: SiteWithStorage, run: MoveRun, key?: string) {
  const admitted = await operationOf(current.dbPath, site.id, run);
  if (admitted && UNFINISHED_OPERATION.includes(admitted.operation.state)) return admitted.operation;
  refuseChanged(current, run);
  await checkTargetAgain(ctx, run);
  return submitMove(ctx, site, run.id, admitted ? key : admissionKey(run.id));
}

/** The site's unfinished move, else its last one; null when its storage never moved. */
export async function storageMove(ctx: CoreContext, siteId: string): Promise<{ site: string; move: MoveView | null }> {
  const site = await requireSiteAccess(ctx, siteId, 'site.admin');
  const { dbPath } = await ctx.runtime.siteSettings(site.id);
  const run = await withMoveStore(dbPath, ({ db }) => currentRun(db, site.id));
  if (!run) return { site: site.id, move: null };
  return { site: site.id, move: moveViewOf(run, await operationOf(dbPath, site.id, run)) };
}

async function runOf(dbPath: string, siteId: string, moveId: string): Promise<MoveRun> {
  const run = await withMoveStore(dbPath, ({ db }) => readRun(db, moveId));
  if (!run || run.site !== siteId) throw storageRefusal('STORAGE_MOVE_UNKNOWN');
  return run;
}

/** Asks the running move to stop; it stops between files, before the switch. */
export async function stopStorageMove(ctx: CoreContext, input: z.output<typeof stopStorageMoveInput>) {
  const site = await requireOwner(ctx, input.site, 'site.move-storage');
  const { dbPath } = await ctx.runtime.siteSettings(site.id);
  const run = await runOf(dbPath, site.id, input.move);
  const view = moveViewOf(run, await operationOf(dbPath, site.id, run));
  if (view.state === 'stopping') return view;
  if (!view.can.stop || !run.lastOperation) throw storageRefusal('STORAGE_MOVE_NOT_STOPPABLE');
  const table = await openOperationTable(dbPath);
  try {
    const row = table.requestCancel(site.id, run.lastOperation, new Date());
    if (!row?.operation.cancelRequested) throw storageRefusal('STORAGE_MOVE_NOT_STOPPABLE');
    return moveViewOf(run, row);
  } finally {
    table.close();
  }
}

/**
 * The storage the site uses now must be the one the move left from, or the one it went to (its commit
 * written, recorded or not: the next run goes on from the sweep). Before the commit only the first.
 */
function refuseChanged(current: SiteWithStorage, run: MoveRun): void {
  const left = !run.committedAt && current.storageTarget === run.fromTarget;
  if (!left && current.storageTarget !== run.toTarget) throw storageRefusal('STORAGE_CHANGED');
}

/** The new storage still answers with the keys named for it (a variable unset since: refused). */
async function checkTargetAgain(ctx: CoreContext, run: MoveRun): Promise<void> {
  const target = await settingsAt(ctx.runtime, run.site, run.to);
  if (run.to.kind === 'local') return;
  try {
    await ensureBucket(openStore(storeConfigOf(target)), { create: false });
  } catch (error) {
    ctx.runtime.logDetail(`storage move ${run.id}: the new storage does not answer: ${diagnosticOf('reach', error)}`);
    throw storageRefusal('STORAGE_TARGET_CHECK_FAILED');
  }
}

/** A new run of a stopped or failed move (a stalled one is settled by recovery first). */
export async function resumeStorageMove(ctx: CoreContext, input: z.output<typeof resumeStorageMoveInput>) {
  const { site, current } = await requireMovable(ctx, input.site);
  let run = await runOf(current.dbPath, site.id, input.move);
  const neverStarted = run.lastOperation === null && RUNNING_STATES.includes(run.state);
  if (neverStarted) return admitAgain(ctx, site, current, run, input.idempotencyKey);
  if (isStalled(run, await operationOf(current.dbPath, site.id, run))) {
    await recoverSite(ctx.runtime, site, { waitMs: null });
    run = await runOf(current.dbPath, site.id, input.move);
  }
  if (run.state !== 'stopped' && run.state !== 'failed') throw storageRefusal('STORAGE_MOVE_NOT_RESUMABLE');
  refuseChanged(current, run);
  await checkTargetAgain(ctx, run);
  return submitMove(ctx, site, run.id, input.idempotencyKey);
}
