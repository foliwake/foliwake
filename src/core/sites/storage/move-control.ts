// `sites.storageMove`, `sites.stopStorageMove` and `sites.resumeStorageMove`: the state of the site's move,
// a stop of its run (between files, before the switch), and a new run of a stopped or failed move from
// where it was. A run whose process is gone is settled by recovery before it is resumed.
import type { z } from 'zod';

import { type MoveRun, RUNNING_STATES, currentRun, readRun } from '../../../operations/storage-move/move-runs.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { ensureBucket, openStore } from '../../../store/index.js';
import { requireSiteAccess } from '../../grants.js';
import { recoverSite } from '../../operations/recover.js';
import { openOperationTable } from '../../operations/table.js';
import type { CoreSite } from '../../runtime.js';
import type { CoreContext } from '../../trpc.js';
import { requireOwner } from '../reset-storage.js';
import { diagnosticOf } from '../../../operations/storage-move/provider-answer.js';
import { storageRefusal } from './errors.js';
import { refuseCatalogBeforeSwitch } from './catalog-guard.js';
import { requireMovable } from './move.js';
import { admissionKey, admitMove } from './move-admission.js';
import { settingsAt, storeConfigOf } from './move-places.js';
import type { MoveView, resumeStorageMoveInput, stopStorageMoveInput } from './move-schemas.js';
import { type MoveOperations, isLive, isStalled, moveViewOf } from './move-view.js';
import type { SiteWithStorage } from './place.js';

/** The operation that claimed the move last, and the one admitted last (recorded, or found by its key). */
export async function operationsOf(dbPath: string, siteId: string, run: MoveRun | null): Promise<MoveOperations> {
  if (!run) return { claimer: null, admitted: null };
  const table = await openOperationTable(dbPath);
  try {
    const claimer = run.lastOperation ? table.get(siteId, run.lastOperation) : null;
    const key = admissionKey(run.id, run.admissionAttempt);
    const byKey = run.admissionAttempt > 0 ? (table.byKey(siteId, 'site.move-storage', key)?.row ?? null) : null;
    const admitted = run.admissionOp ? table.get(siteId, run.admissionOp) : null;
    return { claimer, admitted: byKey ?? admitted };
  } finally {
    table.close();
  }
}

/** The site's unfinished move, else its last one; null when its storage never moved. */
export async function storageMove(ctx: CoreContext, siteId: string): Promise<{ site: string; move: MoveView | null }> {
  const site = await requireSiteAccess(ctx, siteId, 'site.admin');
  const { dbPath } = await ctx.runtime.siteSettings(site.id);
  const run = await withMoveStore(dbPath, ({ db }) => currentRun(db, site.id));
  if (!run) return { site: site.id, move: null };
  return { site: site.id, move: moveViewOf(run, await operationsOf(dbPath, site.id, run)) };
}

export async function runOf(dbPath: string, siteId: string, moveId: string): Promise<MoveRun> {
  const run = await withMoveStore(dbPath, ({ db }) => readRun(db, moveId));
  if (!run || run.site !== siteId) throw storageRefusal('STORAGE_MOVE_UNKNOWN');
  return run;
}

/** Asks the running move to stop; it stops between files, before the switch. */
export async function stopStorageMove(ctx: CoreContext, input: z.output<typeof stopStorageMoveInput>) {
  const site = await requireOwner(ctx, input.site, 'site.move-storage');
  const { dbPath } = await ctx.runtime.siteSettings(site.id);
  const run = await runOf(dbPath, site.id, input.move);
  const view = moveViewOf(run, await operationsOf(dbPath, site.id, run));
  if (view.state === 'stopping') return view;
  if (!view.can.stop || !run.lastOperation) throw storageRefusal('STORAGE_MOVE_NOT_STOPPABLE');
  const table = await openOperationTable(dbPath);
  try {
    const row = table.requestCancel(site.id, run.lastOperation, new Date());
    if (!row?.operation.cancelRequested) throw storageRefusal('STORAGE_MOVE_NOT_STOPPABLE');
    return moveViewOf(run, { claimer: row, admitted: null });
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

/** The latest admission's operation never claimed the row, says it runs, and its process is gone. */
function deadAdmission(run: MoveRun, { admitted }: MoveOperations): boolean {
  if (admitted === null || admitted.operation.id === run.lastOperation) return false;
  return ['queued', 'running'].includes(admitted.operation.state) && !isLive(admitted);
}

/**
 * Whether recovery settles something first: a dead admission (the first one or a replacement: the switch
 * waits for no dead work), or a claimed run whose operation is gone.
 */
export function needsRecovery(run: MoveRun, operations: MoveOperations, neverStarted: boolean): boolean {
  if (deadAdmission(run, operations)) return true;
  return !neverStarted && isStalled(run, operations.claimer);
}

/**
 * The move row, after recovery settled what its process left (a dead admission, or a claimed run whose
 * operation is gone): the switch waits for no dead work, and a cancel works on no live run.
 * `neverStarted`: the move was recorded and no operation ever claimed it.
 */
export async function settledRun(ctx: CoreContext, site: CoreSite, dbPath: string, moveId: string) {
  let run = await runOf(dbPath, site.id, moveId);
  const neverStarted = run.lastOperation === null && RUNNING_STATES.includes(run.state);
  if (needsRecovery(run, await operationsOf(dbPath, site.id, run), neverStarted)) {
    await recoverSite(ctx.runtime, site, { waitMs: null });
    run = await runOf(dbPath, site.id, moveId);
  }
  return { run, neverStarted };
}

/**
 * A new run of a stopped or failed move (a stalled one is settled by recovery first), or the first run of a
 * move recorded whose operation never claimed it. Its operation is admitted by the move's own admission
 * (move-admission.ts): a live admission is the answer, so two resumes never start two runs.
 */
export async function resumeStorageMove(ctx: CoreContext, input: z.output<typeof resumeStorageMoveInput>) {
  const { site, current } = await requireMovable(ctx, input.site);
  const { run, neverStarted } = await settledRun(ctx, site, current.dbPath, input.move);
  const resumable = run.state === 'stopped' || run.state === 'failed';
  if (!neverStarted && !resumable) throw storageRefusal('STORAGE_MOVE_NOT_RESUMABLE');
  refuseChanged(current, run);
  await checkTargetAgain(ctx, run);
  await refuseCatalogBeforeSwitch(ctx.runtime, current, run);
  return admitMove(ctx, site, run.id);
}
