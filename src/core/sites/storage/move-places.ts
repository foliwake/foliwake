// The two places of a move as the move record keeps them (a `storage` entry's fields and its kind: names of
// key variables, never their values), and the settings of each, resolved by the loader as the site would
// have them there: the bytes are read and written with exactly the keys the site uses.
import type { MoveTarget } from '../../../operations/storage-move/cancel.js';
import type { MoveRun } from '../../../operations/storage-move/move-runs.js';
import type { StoragePlace } from '../../../operations/storage-move/records.js';
import { placeOf } from '../../../operations/storage-move/bounded-read.js';
import type { Place } from '../../../operations/storage-move/records.js';
import { storageKind } from '../../../shared/storage-kind.js';
import type { CredentialedSite } from '../../../sites/config.js';
import type { JsonObject } from '../../../sites/store/types.js';
import type { CoreRuntime } from '../../runtime.js';
import { readSiteEntry } from '../../sources/site-entry.js';
import { storageRefusal } from './errors.js';
import type { SiteWithStorage } from './place.js';

const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/** The record of a `storage` entry. */
export function recordedPlace(storage: JsonObject): StoragePlace {
  const endpoint = String(storage.endpoint);
  const region = text(storage.region) ?? '';
  const accessKeyEnv = text(storage.accessKeyEnv);
  const secretKeyEnv = text(storage.secretKeyEnv);
  return {
    kind: storageKind({ endpoint, region }),
    endpoint,
    bucket: String(storage.bucket),
    region,
    ...(accessKeyEnv ? { accessKeyEnv } : {}),
    ...(secretKeyEnv ? { secretKeyEnv } : {}),
  };
}

/** The `storage` entry of a recorded place. */
export function entryOf(place: StoragePlace): JsonObject {
  const entry: JsonObject = { endpoint: place.endpoint, bucket: place.bucket };
  if (place.region) entry.region = place.region;
  if (place.accessKeyEnv) entry.accessKeyEnv = place.accessKeyEnv;
  if (place.secretKeyEnv) entry.secretKeyEnv = place.secretKeyEnv;
  return entry;
}

/** The site's settings with its storage at `place`; refused when a key variable it names is not set. */
export async function settingsAt(runtime: CoreRuntime, siteId: string, place: StoragePlace) {
  if (!runtime.candidateSiteSettings) throw storageRefusal('STORAGE_MOVE_UNAVAILABLE');
  const { entry } = await readSiteEntry(runtime, siteId);
  const site = await runtime.candidateSiteSettings(siteId, { ...entry, storage: entryOf(place) });
  if (site.store === null || site.storageTarget === null) throw storageRefusal('STORAGE_TARGET_INVALID');
  if (site.missingCredentials.length > 0) throw storageRefusal('STORAGE_KEYS_MISSING');
  return site as SiteWithStorage;
}

/** Store settings with their keys, as the store modules take them. */
export function storeConfigOf(site: SiteWithStorage): CredentialedSite['store'] {
  const { accessKeyId, secretAccessKey } = site.store;
  return { ...site.store, accessKeyId: accessKeyId ?? '', secretAccessKey: secretAccessKey ?? '' };
}

export interface MovePlaces {
  from: Place;
  to: Place;
  fromConfig: CredentialedSite['store'];
  toConfig: CredentialedSite['store'];
}

/** Both places of a run of a move, opened with the keys the site uses there. */
export async function openPlaces(runtime: CoreRuntime, siteId: string, from: StoragePlace, to: StoragePlace) {
  const fromConfig = storeConfigOf(await settingsAt(runtime, siteId, from));
  const toConfig = storeConfigOf(await settingsAt(runtime, siteId, to));
  const places: MovePlaces = {
    from: placeOf(fromConfig, 'copied'),
    to: placeOf(toConfig, 'copied'),
    fromConfig,
    toConfig,
  };
  return places;
}

/**
 * One end of a move (`from`, the place it left; `to`, the place it went to), opened with the keys the site
 * uses there, and what marks that place as this site's copy (its storage target, a folder the move made).
 */
export async function runPlace(runtime: CoreRuntime, run: MoveRun, end: 'from' | 'to') {
  const config = storeConfigOf(await settingsAt(runtime, run.site, run[end]));
  const storageTarget = end === 'from' ? run.fromTarget : run.toTarget;
  const createdFolder = end === 'to' && run.createdTarget;
  const target: MoveTarget = { site: run.site, storageTarget, config, createdFolder };
  return { target, place: placeOf(config) };
}
