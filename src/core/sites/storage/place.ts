// What the storage procedures read of a site's storage: its kind, the names of its key variables (from
// its entry as written), which of them are not set, and a count of its objects.
import { storageKind, type StorageKind } from '../../../shared/storage-kind.js';
import type { KeyVariable, ProbeSubject } from '../../../operations/storage-move/target-check.js';
import type { StorageUsage } from '../../../operations/storage-move/ledger.js';
import type { Site } from '../../../sites/config.js';
import { SiteHasNoStorageError } from '../../../sites/local-project.js';
import { bucketAdmin } from '../../../store/bucket-admin.js';
import type { CoreRuntime } from '../../runtime.js';
import { readSiteEntry } from '../../sources/site-entry.js';

export type SiteWithStorage = Site & { store: NonNullable<Site['store']>; storageTarget: string };

export interface KeyNames {
  keyIdEnv: string | null;
  secretEnv: string | null;
}

const NO_NAMES: KeyNames = { keyIdEnv: null, secretEnv: null };

/** The site's settings; refused for an entry without storage (a local project). */
export async function siteWithStorage(runtime: CoreRuntime, siteId: string): Promise<SiteWithStorage> {
  const site = await runtime.siteSettings(siteId);
  if (site.store === null || site.storageTarget === null) throw new SiteHasNoStorageError(siteId);
  return site as SiteWithStorage;
}

export const kindOf = (site: SiteWithStorage): StorageKind => storageKind(site.store);

const nameOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** The key variable names the site's entry declares; none when it names none or cannot be read here. */
export async function keyNamesOf(runtime: CoreRuntime, siteId: string): Promise<KeyNames> {
  try {
    const { entry } = await readSiteEntry(runtime, siteId);
    const storage = (entry.storage ?? {}) as Record<string, unknown>;
    return { keyIdEnv: nameOf(storage.accessKeyEnv), secretEnv: nameOf(storage.secretKeyEnv) };
  } catch {
    return NO_NAMES;
  }
}

/** Which named key variables are not set, as the loader found them. */
export function missingVariables(site: Site, names: KeyNames): KeyVariable[] {
  const missing: KeyVariable[] = [];
  if (names.keyIdEnv && site.missingCredentials.includes(names.keyIdEnv)) missing.push('keyIdEnv');
  if (names.secretEnv && site.missingCredentials.includes(names.secretEnv)) missing.push('secretEnv');
  return missing;
}

/** What a storage check is given about a site's settings. */
export function probeSubjectOf(siteId: string, site: SiteWithStorage, names: KeyNames): ProbeSubject {
  return {
    siteId,
    kind: kindOf(site),
    store: site.store,
    storageTarget: site.storageTarget,
    missing: missingVariables(site, names),
  };
}

/** The objects and bytes in the site's bucket now, check files (`_probe/…`) left out. */
export async function countUsage(site: SiteWithStorage): Promise<StorageUsage> {
  const { accessKeyId, secretAccessKey } = site.store;
  const admin = bucketAdmin({ ...site.store, accessKeyId: accessKeyId ?? '', secretAccessKey: secretAccessKey ?? '' });
  const all = await admin.count();
  const probes = await admin.count(PROBE_PREFIX);
  const objects = all.objects - probes.objects;
  const bytes = all.bytes - probes.bytes;
  return { objects, bytes, truncated: all.truncated, countedAt: new Date().toISOString() };
}

const PROBE_PREFIX = '_probe/';
