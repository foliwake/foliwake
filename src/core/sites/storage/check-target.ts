// `sites.checkStorageTarget`: checks storage the site could move to, with a diagnosis per step. The target
// is turned into a `storage` entry and resolved by the same loader the site uses (CoreRuntime
// .candidateSiteSettings), so a passing check means the site works there after a move. A key variable that
// is not set stops the check before any request. Writes only test files under `_probe/`, and deletes them.
import type { z } from 'zod';

import { type CatalogPlace, isLeftoverOf } from '../../../catalog/journal/presence.js';
import type { ProbeReport } from '../../../operations/storage-move/target-check.js';
import { probeStorage } from '../../../operations/storage-move/target-check.js';
import { readStorageFacts } from '../../../operations/storage-move/ledger.js';
import { moveRecordedOnto } from '../../../operations/storage-move/move-runs.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { openStore } from '../../../store/open.js';
import { organizationOf } from '../../grants.js';
import type { CoreRuntime } from '../../runtime.js';
import type { CoreContext } from '../../trpc.js';
import { requireOwner } from '../reset-storage.js';
import { storageRefusal } from './errors.js';
import { storeConfigOf } from './move-places.js';
import { type KeyNames, countUsage, kindOf, probeSubjectOf, siteWithStorage, type SiteWithStorage } from './place.js';
import type { CheckStorageTargetResult, checkStorageTargetInput } from './schemas.js';
import { type ResolvedTarget, resolveTarget } from './target.js';

/** The site's bytes now, for the free-space step: counted on local disk, else the last count. */
async function neededBytes(current: SiteWithStorage): Promise<number | null> {
  if (kindOf(current) === 'local') return (await countUsage(current)).bytes;
  return (await readStorageFacts(current.dbPath, current.id)).usage?.bytes ?? null;
}

/** The key variable names of a resolved target's `storage` entry (none for local disk). */
function namesOf({ storage }: ResolvedTarget): KeyNames {
  const name = (value: unknown): string | null => (typeof value === 'string' ? value : null);
  return { keyIdEnv: name(storage.accessKeyEnv), secretEnv: name(storage.secretKeyEnv) };
}

function answerOf(resolved: ResolvedTarget, report: ProbeReport): CheckStorageTargetResult {
  const { candidate } = resolved;
  const kind = kindOf(candidate);
  const local = kind === 'local';
  return {
    ok: report.ok,
    kind,
    steps: report.steps,
    ...(report.leftover.length > 0 ? { leftover: report.leftover } : {}),
    endpoint: local ? null : candidate.store.endpoint,
    region: local ? null : candidate.store.region,
    ownCopy: report.own,
    ...(report.free === undefined ? {} : { free: report.free }),
    ...(report.needed === undefined ? {} : { needed: report.needed }),
    checkedAt: new Date().toISOString(),
    checkedWith: local ? null : namesOf(resolved).keyIdEnv,
  };
}

/**
 * Runs the target check for a resolved target: what the browser's check showed is never trusted, the move's
 * acceptance runs it again. A bucket holding this site's own copy passes only with a move record for it.
 */
export async function probeTarget(runtime: CoreRuntime, current: SiteWithStorage, resolved: ResolvedTarget) {
  const subject = probeSubjectOf(current.id, resolved.candidate, namesOf(resolved));
  const ownCopyRecorded = (binding: { storage_target: string }) =>
    withMoveStore(current.dbPath, ({ db }) => moveRecordedOnto(db, current.id, binding.storage_target));
  const scope = { org: organizationOf(current), site: current.id };
  const catalogLeftover = (storage: CatalogPlace) => isLeftoverOf(storage, openStore(storeConfigOf(current)), scope);
  const known = { ownCopyRecorded, catalogLeftover };
  const options = { mode: 'target' as const, neededBytes: await neededBytes(current), ...known };
  const report = await probeStorage(subject, options);
  for (const line of report.detail) runtime.logDetail(`storage target check of ${current.id}: ${line}`);
  return report;
}

export async function checkStorageTarget(
  ctx: CoreContext,
  input: z.output<typeof checkStorageTargetInput>,
): Promise<CheckStorageTargetResult> {
  const { runtime } = ctx;
  const site = await requireOwner(ctx, input.site, 'site.move-storage');
  if (!runtime.candidateSiteSettings) throw storageRefusal('STORAGE_MOVE_UNAVAILABLE');
  const current = await siteWithStorage(runtime, site.id);
  const resolved = await resolveTarget(runtime, current, input.target);
  const report = await probeTarget(runtime, current, resolved);
  return answerOf(resolved, report);
}
