// `sites.checkStorageTarget`: checks storage the site could move to, with a diagnosis per step. The target
// is turned into a `storage` entry and resolved by the same loader the site uses (CoreRuntime
// .candidateSiteSettings), so a passing check means the site works there after a move. A key variable that
// is not set stops the check before any request. Writes only test files under `_probe/`, and deletes them.
import type { z } from 'zod';

import type { ProbeReport } from '../../../operations/storage-move/target-check.js';
import { probeStorage } from '../../../operations/storage-move/target-check.js';
import { ConfigError } from '../../../sites/config.js';
import { credentialEnvProblem } from '../../../sites/credential-env.js';
import { storageTarget } from '../../../sites/storage-config.js';
import { isTargetProblem, type LocalStoragePlace, storageEntryOf } from '../../../sites/storage-target.js';
import type { JsonObject } from '../../../sites/store/types.js';
import type { CoreRuntime } from '../../runtime.js';
import type { CoreContext } from '../../trpc.js';
import { readSiteEntry } from '../../sources/site-entry.js';
import { requireOwner } from '../reset-storage.js';
import { storageRefusal } from './errors.js';
import { countUsage, kindOf, probeSubjectOf, siteWithStorage, type SiteWithStorage } from './place.js';
import { readStorageFacts } from '../../../operations/storage-move/ledger.js';
import type { CheckStorageTargetResult, checkStorageTargetInput, storageTargetSchema } from './schemas.js';

type Target = z.output<typeof storageTargetSchema>;

/** Key variable names the loader would refuse (engine or system variables), as input fields. */
function nameProblems(target: Target): { path: string; message: string }[] {
  if (target.kind === 'local') return [];
  const named = [
    ['keyIdEnv', target.keyIdEnv],
    ['secretEnv', target.secretEnv],
  ] as const;
  return named.flatMap(([field, name]) => {
    const problem = credentialEnvProblem(name, 'this variable');
    return problem === null ? [] : [{ path: `target.${field}`, message: 'cannot name this variable' }];
  });
}

async function localPlace(runtime: CoreRuntime, siteId: string, target: Target): Promise<LocalStoragePlace | null> {
  if (target.kind !== 'local') return null;
  const place = (await runtime.localStorageHome?.(siteId)) ?? null;
  if (!place) throw storageRefusal('STORAGE_LOCAL_UNAVAILABLE');
  return place;
}

/** The `storage` entry of the target; STORAGE_TARGET_INVALID with the fields that are wrong. */
async function targetStorage(runtime: CoreRuntime, siteId: string, target: Target): Promise<JsonObject> {
  const fields = nameProblems(target);
  if (fields.length > 0) throw storageRefusal('STORAGE_TARGET_INVALID', fields);
  const storage = storageEntryOf(target, await localPlace(runtime, siteId, target));
  if (isTargetProblem(storage))
    throw storageRefusal('STORAGE_TARGET_INVALID', [{ path: `target.${storage.field}`, message: storage.message }]);
  return storage;
}

/** Refuses the site's own storage and storage another site of this server uses. */
async function refuseTaken(runtime: CoreRuntime, current: SiteWithStorage, storage: JsonObject): Promise<void> {
  const wanted = storageTarget({ endpoint: String(storage.endpoint), bucket: String(storage.bucket) });
  if (wanted === current.storageTarget) throw storageRefusal('STORAGE_TARGET_SAME');
  for (const other of await runtime.sites()) {
    if (other.id === current.id) continue;
    const settings = await runtime.siteSettings(other.id).catch(() => null);
    if (settings?.storageTarget === wanted) throw storageRefusal('STORAGE_TARGET_IN_USE');
  }
}

/** The settings the site would have there; STORAGE_TARGET_INVALID when the loader refuses them. */
async function candidateOf(runtime: CoreRuntime, siteId: string, storage: JsonObject): Promise<SiteWithStorage> {
  if (!runtime.candidateSiteSettings) throw storageRefusal('STORAGE_MOVE_UNAVAILABLE');
  const { entry } = await readSiteEntry(runtime, siteId);
  try {
    const site = await runtime.candidateSiteSettings(siteId, { ...entry, storage });
    if (site.store === null || site.storageTarget === null) throw storageRefusal('STORAGE_TARGET_INVALID');
    return site as SiteWithStorage;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    runtime.logDetail(`storage target of ${siteId} refused: ${error.problems.join('; ')}`);
    throw storageRefusal('STORAGE_TARGET_INVALID');
  }
}

/** The site's bytes now, for the free-space step: counted on local disk, else the last count. */
async function neededBytes(current: SiteWithStorage): Promise<number | null> {
  if (kindOf(current) === 'local') return (await countUsage(current)).bytes;
  return (await readStorageFacts(current.dbPath, current.id)).usage?.bytes ?? null;
}

function answerOf(target: Target, candidate: SiteWithStorage, report: ProbeReport): CheckStorageTargetResult {
  const local = target.kind === 'local';
  return {
    ok: report.ok,
    kind: target.kind,
    steps: report.steps,
    ...(report.leftover.length > 0 ? { leftover: report.leftover } : {}),
    endpoint: local ? null : candidate.store.endpoint,
    region: local ? null : candidate.store.region,
    ownCopy: report.own,
    ...(report.free === undefined ? {} : { free: report.free }),
    ...(report.needed === undefined ? {} : { needed: report.needed }),
    checkedAt: new Date().toISOString(),
    checkedWith: local ? null : target.keyIdEnv,
  };
}

export async function checkStorageTarget(
  ctx: CoreContext,
  input: z.output<typeof checkStorageTargetInput>,
): Promise<CheckStorageTargetResult> {
  const { runtime } = ctx;
  const site = await requireOwner(ctx, input.site, 'site.move-storage');
  if (!runtime.candidateSiteSettings) throw storageRefusal('STORAGE_MOVE_UNAVAILABLE');
  const current = await siteWithStorage(runtime, site.id);
  // This server's disk is one place: local to local is not a move.
  if (input.target.kind === 'local' && kindOf(current) === 'local') throw storageRefusal('STORAGE_TARGET_SAME');
  const storage = await targetStorage(runtime, site.id, input.target);
  await refuseTaken(runtime, current, storage);
  const candidate = await candidateOf(runtime, site.id, storage);
  const names = input.target.kind === 'local' ? { keyIdEnv: null, secretEnv: null } : input.target;
  const subject = probeSubjectOf(site.id, candidate, names);
  const report = await probeStorage(subject, { mode: 'target', neededBytes: await neededBytes(current) });
  for (const line of report.detail) runtime.logDetail(`storage target check of ${site.id}: ${line}`);
  return answerOf(input.target, candidate, report);
}
