// The site's kept old copy: the storage its last move left, recorded on that move's row (`previous_state`
// kept, or removing while its removal has not ended). What the storage summary and the removal plan show of
// it, whether its key variables are set, and the checks before anything of it is deleted: the old storage
// must not be the site's own storage again or another site's, and its `site.json` must name this site there.
import { type MoveRun, keptRun } from '../../../operations/storage-move/move-runs.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { oldCopyOf, siteRecordOf } from '../../../operations/storage-move/remove-previous.js';
import type { StoragePlace } from '../../../operations/storage-move/records.js';
import { fileBucketRoot } from '../../../sites/storage-config.js';
import type { CoreRuntime } from '../../runtime.js';
import { readSiteEntry } from '../../sources/site-entry.js';
import { storageRefusal } from './errors.js';
import { entryOf, runPlace } from './move-places.js';
import type { PreviousCopy } from './schemas.js';

/** The site's kept old copy (kept, or being removed), or null. */
export function keptCopy(dbPath: string, siteId: string): Promise<MoveRun | null> {
  return withMoveStore(dbPath, ({ db }) => keptRun(db, siteId));
}

/** Where the old copy is, as the owner sees it: a folder on this server, or an address and a bucket. */
export function placeShown(place: StoragePlace) {
  if (place.kind === 'local') return { kind: place.kind, folder: fileBucketRoot(place.endpoint, place.bucket) };
  return { kind: place.kind, endpoint: place.endpoint, bucket: place.bucket };
}

/** When the old copy was left: the move's switch. */
export const asOfOf = (run: MoveRun): string => run.committedAt ?? run.finishedAt ?? run.updatedAt;

/** Whether the old place's key variables are set (null for local disk, or when the loader refuses the place). */
export async function keysAt(runtime: CoreRuntime, siteId: string, place: StoragePlace) {
  if (place.kind === 'local' || !runtime.candidateSiteSettings) return null;
  try {
    const { entry } = await readSiteEntry(runtime, siteId);
    const site = await runtime.candidateSiteSettings(siteId, { ...entry, storage: entryOf(place) });
    const state = (name: string | undefined) => (name && site.missingCredentials.includes(name) ? 'missing' : 'set');
    return { keyId: state(place.accessKeyEnv), secret: state(place.secretKeyEnv) } as const;
  } catch {
    return null;
  }
}

/** The old copy in the storage summary; its place only with `details` (the installation's owner). */
export async function previousOf(
  runtime: CoreRuntime,
  site: { id: string; dbPath: string },
  details: boolean,
): Promise<PreviousCopy | null> {
  const run = await keptCopy(site.dbPath, site.id);
  if (!run) return null;
  const state = run.previousState === 'removing' ? 'removing' : 'kept';
  const counts = { objects: run.objectsTotal ?? 0, bytes: run.bytesTotal ?? 0, asOf: asOfOf(run) };
  const base = { move: run.id, kind: run.from.kind, state, ...counts } as const;
  if (!details) return { ...base, keys: null };
  const { bucket, folder } = placeShown(run.from) as { bucket?: string; folder?: string };
  const where = folder ? { folder } : { bucket: bucket as string };
  return { ...base, ...where, keys: await keysAt(runtime, site.id, run.from) };
}

/** Whether a site of this server (this one too) uses the storage target now. */
export async function storageInUse(runtime: CoreRuntime, storageTarget: string): Promise<boolean> {
  for (const other of await runtime.sites()) {
    const settings = await runtime.siteSettings(other.id).catch(() => null);
    if (settings?.storageTarget === storageTarget) return true;
  }
  return false;
}

/** Refused when the old storage is the storage of this site or of another site of this server again. */
export async function refusePreviousInUse(runtime: CoreRuntime, run: MoveRun): Promise<void> {
  if (await storageInUse(runtime, run.fromTarget)) throw storageRefusal('STORAGE_PREVIOUS_FOREIGN');
}

/**
 * Refused (STORAGE_TARGET_FOREIGN) unless the storage a move went to is still only its copy: no site uses it,
 * and its `site.json`, if there, names this site there. Checked before a cancel restores or deletes anything. A storage
 * that does not answer refuses nothing: the site must get back to its own without it.
 */
export async function refuseTargetTaken(runtime: CoreRuntime, run: MoveRun): Promise<void> {
  if (await storageInUse(runtime, run.toTarget)) throw storageRefusal('STORAGE_TARGET_FOREIGN');
  const reached = await reachedTarget(runtime, run);
  if (reached?.record === 'foreign') throw storageRefusal('STORAGE_TARGET_FOREIGN');
}

/**
 * The storage a move went to, opened, with whose its `site.json` says it is; null when it cannot be asked (it is gone,
 * its keys were taken back). A cancel then gives the site its own storage back and leaves the other as it is.
 */
export async function reachedTarget(runtime: CoreRuntime, run: MoveRun) {
  try {
    const { target, place } = await runPlace(runtime, run, 'to');
    return { target, place, record: await siteRecordOf(target, place) };
  } catch (error) {
    const reason = error instanceof Error ? error.name : 'unknown error';
    runtime.logDetail(`storage move ${run.id}: the storage it was moving to did not answer (${reason})`);
    return null;
  }
}

/** Refused unless the old storage holds this site's old copy (or nothing any more: it was removed). */
export async function refusePreviousForeign(runtime: CoreRuntime, run: MoveRun): Promise<void> {
  await refusePreviousInUse(runtime, run);
  const { target, place } = await runPlace(runtime, run, 'from');
  if ((await oldCopyOf(target, place)) === 'foreign') throw storageRefusal('STORAGE_PREVIOUS_FOREIGN');
}
