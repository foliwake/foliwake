// `sites.removePreviousStoragePlan` and `sites.removePreviousStorage`: the site's kept old copy, what removing
// it would delete, and its removal (the installation's owner only, the site id typed, the old copy the plan
// showed). Refused while a move of the site is unfinished (a move back may be going onto it), when the old
// storage is a site's storage again, and when its `site.json` does not name this site there. The row's old
// copy turns `removing` and the `site.remove-old-storage` operation deletes it (./remove-handler.ts); a
// removal that stopped is asked for again and goes on. No move back starts while it is removed.
import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';

import { type MoveRun, unfinishedRun } from '../../../operations/storage-move/move-runs.js';
import { type CoreError, toCoreFailure } from '../../errors.js';
import type { CoreContext } from '../../trpc.js';
import { requireOwner } from '../reset-storage.js';
import { storageError, storageRefusal } from './errors.js';
import { requireMovable } from './move.js';
import { runOf } from './move-control.js';
import { isMoving } from './moving.js';
import { asOfOf, keptCopy, keysAt, placeShown, refusePreviousForeign } from './previous.js';
import { siteWithStorage } from './place.js';
import { type Phase, type SideRule, admitSide } from './side-admission.js';
import { REMOVE_SIDE } from './side-claim.js';
import type {
  RemovePreviousStoragePlan,
  removePreviousStorageInput,
  removePreviousStoragePlanInput,
} from './side-schemas.js';

const noPrevious = () => storageRefusal('STORAGE_NO_PREVIOUS');

function startRemoval(db: DatabaseSync, moveId: string): void {
  db.prepare("UPDATE storage_moves SET previous_state = 'removing', updated_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    moveId,
  );
}

/** The rule of a removal on the move row (in the admission's transaction). */
const removeRule: SideRule = (row, db): Phase => {
  if (row.previous_state === 'removed') return 'ended';
  if (row.previous_state === 'removing') return 'going';
  if (row.previous_state !== 'kept') throw noPrevious();
  if (unfinishedRun(db, String(row.site))) throw storageRefusal('STORAGE_MOVING');
  return { start: (db) => startRemoval(db, String(row.id)) };
};

/** Why the removal of the kept old copy would be refused now; null when it would not. */
async function problemOf(ctx: CoreContext, siteId: string, run: MoveRun): Promise<CoreError | null> {
  try {
    const { current } = await requireMovable(ctx, siteId);
    if (await isMoving(current.dbPath, siteId)) return storageError('STORAGE_MOVING');
    await refusePreviousForeign(ctx.runtime, run);
    return null;
  } catch (error) {
    return toCoreFailure(error).coreError;
  }
}

/** What removing the kept old copy would delete, and why it would be refused now (reads only). */
export async function removePreviousStoragePlan(
  ctx: CoreContext,
  input: z.output<typeof removePreviousStoragePlanInput>,
): Promise<RemovePreviousStoragePlan> {
  const site = await requireOwner(ctx, input.site, 'site.move-storage');
  const { dbPath } = await siteWithStorage(ctx.runtime, site.id);
  const run = await keptCopy(dbPath, site.id);
  if (!run) throw noPrevious();
  return {
    site: site.id,
    confirm: site.id,
    previous: { move: run.id, ...placeShown(run.from) },
    objects: run.objectsTotal ?? 0,
    bytes: run.bytesTotal ?? 0,
    asOf: asOfOf(run),
    keys: await keysAt(ctx.runtime, site.id, run.from),
    problem: await problemOf(ctx, site.id, run),
  };
}

/** Removes the kept old copy the plan showed; answers its operation (a retry: the same one). */
export async function removePreviousStorage(ctx: CoreContext, input: z.output<typeof removePreviousStorageInput>) {
  const { site, current } = await requireMovable(ctx, input.site);
  if (input.confirm !== site.id) throw storageRefusal('STORAGE_REMOVE_CONFIRMATION_MISMATCH');
  const run = await runOf(current.dbPath, site.id, input.previous);
  // Checked before it starts; a removal that started goes on (its operation checks again).
  if (run.previousState === 'kept') await refusePreviousForeign(ctx.runtime, run);
  return admitSide(ctx, site, { side: REMOVE_SIDE, rule: removeRule, moveId: run.id, refusal: noPrevious });
}
