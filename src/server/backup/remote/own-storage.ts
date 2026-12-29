// The copies must not lie in a bucket that the instance uses itself: whoever breaks the one would take the other with it,
// and the rules for the copies (locks, expiry) would hold for the site's own objects.
import { z } from 'zod';

import { isFileEndpoint, normalizeEndpoint } from '../../../sites/storage-config.js';
import { DataBackupError } from '../data-files.js';

export interface UsedStorage {
  /** `the site "docs"`, `the default storage of new sites` */
  what: string;
  endpoint: string;
  /** May have `{org}` and `{site}` in it, for sites that are not made yet. */
  bucket: string;
}

interface Bucket {
  endpoint: string;
  bucket: string;
}

const siteStorage = z.object({ endpoint: z.string(), bucket: z.string() });

/** The storages of the sites that an archive's manifest names. */
export function storagesOf(sites: readonly { id: string; storage?: unknown }[]): UsedStorage[] {
  return sites.flatMap(({ id, storage }) => {
    const parsed = siteStorage.safeParse(storage);
    return parsed.success ? [{ what: `the site ${JSON.stringify(id)}`, ...parsed.data }] : [];
  });
}

/** Every bucket of Amazon has a name of its own there, whatever the address of its region. */
const isAmazon = (endpoint: string): boolean => /\.amazonaws\.com(\.cn)?$/.test(new URL(endpoint).hostname);

const isTemplate = (bucket: string): boolean => /\{(org|site)\}/.test(bucket);

function isSamePlace(one: Bucket, other: Bucket): boolean {
  if (isFileEndpoint(other.endpoint)) return false;
  if (isAmazon(one.endpoint) && isAmazon(other.endpoint)) return true;
  return normalizeEndpoint(one.endpoint) === normalizeEndpoint(other.endpoint);
}

/** Refuses a bucket that one of `used` is stored in. */
export function refuseOwnStorage(backup: Bucket, used: readonly UsedStorage[]): void {
  const own = used.find((storage) => storage.bucket === backup.bucket && isSamePlace(backup, storage));
  if (!own) return;
  throw new DataBackupError(
    `The bucket ${backup.bucket} is the storage of ${own.what}. A backup needs a bucket of its own, best with another ` +
      'provider or account. Nothing was sent.',
  );
}

const asPattern = (template: string): RegExp => {
  const literal = template.split(/\{(?:org|site)\}/).map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${literal.join('[a-z0-9-]+')}$`);
};

/** What is not wrong for certain: names that meet, or could once. */
export function storageWarnings(backup: Bucket, used: readonly UsedStorage[]): string[] {
  const elsewhere = used.filter(
    ({ endpoint, bucket }) =>
      bucket === backup.bucket && !isFileEndpoint(endpoint) && !isSamePlace(backup, { endpoint, bucket }),
  );
  const coming = used.filter(
    (storage) =>
      isTemplate(storage.bucket) && isSamePlace(backup, storage) && asPattern(storage.bucket).test(backup.bucket),
  );
  return [
    ...elsewhere.map(
      ({ what }) =>
        `${what} has a bucket of the same name at another address. If both addresses lead to one bucket, take another one.`,
    ),
    ...coming.map(
      ({ what }) => `The name of the bucket fits ${what}: a new site could get this very bucket. Take another name.`,
    ),
  ];
}
