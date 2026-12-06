// `sites.moveStorage`: accepts a move of the site's storage, in order, and writes nothing before the last
// step: the owner, the typed site id, sites kept in the site database, the storage the plan was made for,
// no unfinished move or reset, the target resolved as the site would have it, and the target check run
// again here (never the browser's earlier one). Then the move row, then the `site.move-storage` operation.
import { randomBytes } from 'node:crypto';
import type { z } from 'zod';

import { readResetMarker } from '../../../operations/storage-reset.js';
import { readRun, setPausePublishing, unfinishedRun } from '../../../operations/storage-move/move-runs.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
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
import { probeTarget } from './check-target.js';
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

async function refuseBusy(current: SiteWithStorage): Promise<void> {
  await refuseWhileMoving(current.dbPath, current.id);
  await refuseWhileKept(current.dbPath, current.id);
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

/** The move row, `copying`; refused when another move of the site was recorded meanwhile. */
async function insertRun({ id, current, entry, resolved, principal, pausePublishing }: NewRun): Promise<void> {
  const from = recordedPlace(entry.storage as JsonObject);
  const move = {
    id,
    site: current.id,
    from,
    to: recordedPlace(resolved.storage),
    fromTarget: current.storageTarget,
    toTarget: resolved.candidate.storageTarget,
    ontoPrevious: false,
    requestedBy: principal,
  };
  await withMoveStore(current.dbPath, async ({ db, ledger }) => {
    if (unfinishedRun(db, current.id)) throw storageRefusal('STORAGE_MOVING');
    // Another process may record a move between the read and the insert: the unique index refuses it.
    await ledger.createMove(move).catch((error: unknown) => {
      throw String(error).includes('UNIQUE constraint failed') ? storageRefusal('STORAGE_MOVING') : error;
    });
    setPausePublishing(db, id, pausePublishing);
  });
}

/** Accepts (or finds) the operation of a move row. */
export function submitMove(ctx: CoreContext, site: CoreSite, move: string, idempotencyKey?: string) {
  const grant = requireGrant(ctx.grant);
  const input = { site: site.id, move };
  const submission = { runtime: ctx.runtime, grant, site, kind: 'site.move-storage' as const, input };
  return executorOf(ctx.runtime).submit({ ...submission, idempotencyKey: idempotencyKey ?? null });
}

export async function acceptMoveStorage(
  ctx: CoreContext,
  input: z.output<typeof moveStorageInput>,
): Promise<Operation> {
  const { site, current } = await requireMovable(ctx, input.site);
  if (input.confirm !== site.id) throw storageRefusal('STORAGE_MOVE_CONFIRMATION_MISMATCH');
  const id = moveIdFor(site.id, input.idempotencyKey);
  // A retry of an accepted request: the same move, the same operation.
  const retried = await withMoveStore(current.dbPath, ({ db }) => readRun(db, id));
  if (retried) return submitMove(ctx, site, id, input.idempotencyKey);
  if (fingerprintOf(current) !== input.expect.from) throw storageRefusal('STORAGE_CHANGED');
  await refuseBusy(current);
  const resolved = await resolveTarget(ctx.runtime, current, input.target);
  const report = await probeTarget(ctx.runtime, current, input.target, resolved);
  if (!report.ok) throw storageRefusal(checkRefusal(report));
  const { entry } = await readSiteEntry(ctx.runtime, site.id);
  const principal = requireGrant(ctx.grant).principal;
  await insertRun({ id, current, entry, resolved, principal, pausePublishing: input.pausePublishing === true });
  return submitMove(ctx, site, id, input.idempotencyKey);
}
