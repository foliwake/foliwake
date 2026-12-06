// Storage a site could move to, as the owner names it, resolved the way the site will be after a move: the
// target becomes a `storage` entry, the loader resolves it with every other site (CoreRuntime
// .candidateSiteSettings), and storage the site or another site of this server uses is refused. Used by the
// target check, the plan and the move's acceptance alike. `previous` (Move back) is the site's kept old copy,
// with the place and key variable names its last move recorded.
import type { z } from 'zod';

import { ConfigError } from '../../../sites/config.js';
import { credentialEnvProblem } from '../../../sites/credential-env.js';
import { storageTarget } from '../../../sites/storage-config.js';
import { isTargetProblem, type LocalStoragePlace, storageEntryOf } from '../../../sites/storage-target.js';
import type { JsonObject } from '../../../sites/store/types.js';
import type { CoreRuntime } from '../../runtime.js';
import { readSiteEntry } from '../../sources/site-entry.js';
import { keptRun } from '../../../operations/storage-move/move-runs.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { storageRefusal } from './errors.js';
import { entryOf } from './move-places.js';
import { kindOf, type SiteWithStorage } from './place.js';
import type { storageTargetSchema } from './schemas.js';

export type Target = z.output<typeof storageTargetSchema>;
/** A target the owner names by its fields. */
type NamedTarget = Exclude<Target, { kind: 'previous' }>;

/** Key variable names the loader would refuse (engine or system variables), as input fields. */
function nameProblems(target: NamedTarget): { path: string; message: string }[] {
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

async function localPlace(
  runtime: CoreRuntime,
  siteId: string,
  target: NamedTarget,
): Promise<LocalStoragePlace | null> {
  if (target.kind !== 'local') return null;
  const place = (await runtime.localStorageHome?.(siteId)) ?? null;
  if (!place) throw storageRefusal('STORAGE_LOCAL_UNAVAILABLE');
  return place;
}

/** The `storage` entry of the target; STORAGE_TARGET_INVALID with the fields that are wrong. */
export async function targetStorage(runtime: CoreRuntime, siteId: string, target: NamedTarget): Promise<JsonObject> {
  const fields = nameProblems(target);
  if (fields.length > 0) throw storageRefusal('STORAGE_TARGET_INVALID', fields);
  const storage = storageEntryOf(target, await localPlace(runtime, siteId, target));
  if (isTargetProblem(storage))
    throw storageRefusal('STORAGE_TARGET_INVALID', [{ path: `target.${storage.field}`, message: storage.message }]);
  return storage;
}

/** Refuses the site's own storage and storage another site of this server uses. */
export async function refuseTaken(runtime: CoreRuntime, current: SiteWithStorage, storage: JsonObject): Promise<void> {
  const wanted = storageTarget({ endpoint: String(storage.endpoint), bucket: String(storage.bucket) });
  if (wanted === current.storageTarget) throw storageRefusal('STORAGE_TARGET_SAME');
  for (const other of await runtime.sites()) {
    if (other.id === current.id) continue;
    const settings = await runtime.siteSettings(other.id).catch(() => null);
    if (settings?.storageTarget === wanted) throw storageRefusal('STORAGE_TARGET_IN_USE');
  }
}

/** The settings the site would have there; STORAGE_TARGET_INVALID when the loader refuses them. */
export async function candidateOf(runtime: CoreRuntime, siteId: string, storage: JsonObject): Promise<SiteWithStorage> {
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

export interface ResolvedTarget {
  /** The site's `storage` entry there. */
  storage: JsonObject;
  /** The site's settings there, keys resolved (a variable that is not set is in `missingCredentials`). */
  candidate: SiteWithStorage;
  /** The target is the site's kept old copy (a move back). */
  ontoPrevious: boolean;
}

/** The `storage` entry of the site's kept old copy; STORAGE_NO_PREVIOUS when it keeps none (or removes it). */
export async function previousStorage(current: SiteWithStorage): Promise<JsonObject> {
  const kept = await withMoveStore(current.dbPath, ({ db }) => keptRun(db, current.id));
  if (kept?.previousState !== 'kept') throw storageRefusal('STORAGE_NO_PREVIOUS');
  return entryOf(kept.from);
}

/** The target as the site would have it; refused when it is not valid, the same, or another site's. */
export async function resolveTarget(
  runtime: CoreRuntime,
  current: SiteWithStorage,
  target: Target,
): Promise<ResolvedTarget> {
  if (!runtime.candidateSiteSettings) throw storageRefusal('STORAGE_MOVE_UNAVAILABLE');
  // This server's disk is one place: local to local is not a move.
  if (target.kind === 'local' && kindOf(current) === 'local') throw storageRefusal('STORAGE_TARGET_SAME');
  const ontoPrevious = target.kind === 'previous';
  const storage = ontoPrevious ? await previousStorage(current) : await targetStorage(runtime, current.id, target);
  await refuseTaken(runtime, current, storage);
  return { storage, candidate: await candidateOf(runtime, current.id, storage), ontoPrevious };
}
