// The stored objects behind bound versions (docs/contracts/media-catalog.md §7.4, §8): which object a version roots for
// the shared retention walk (src/bindings/retention.ts), and the bytes of an original from the site's store. A private
// key is read here and nowhere else, and it never leaves here: every failure of a read ends in OriginalUnavailable,
// whose message holds no key and nothing a store said.
import { isDownloadOnly } from '@foliwake/release-formats/download-only';

import type { DomainObjects } from '../bindings/retention.js';
import type { AssetVersion } from '../content/page-assets.js';
import { storedKeyOf } from '../files/key-class.js';
import { type VariantCache, createVariantCache } from '../media/variant-cache.js';
import { sha256Hex } from '../shared/canonical.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';

type StoredVersion = Pick<AssetVersion, 'sha256' | 'ext' | 'class' | 'bytes'>;
type OriginalStore = Pick<Store, 'get'> & Partial<Pick<Store, 'head'>>;

/** Not for messages: a private key is told to nobody. */
export const objectKeyOf = ({ sha256, ext, class: keyClass }: Omit<StoredVersion, 'bytes'>): string =>
  storedKeyOf(keyClass, sha256, `.${ext}`);

/** The asset domain of the retention walk: a bound version keeps its object. */
export const ASSET_OBJECTS: DomainObjects = {
  roots: async (_store, _name, version) => ({ keys: [objectKeyOf(version as StoredVersion)], prefixes: [] }),
};

const WHY = {
  missing: 'the storage of this site no longer holds its file',
  other: 'the storage of this site holds other bytes in its place',
  unread: 'the storage of this site did not answer',
  cut: 'the answer with its file ended before the file was complete',
  download: 'it is a file to download, which is never held whole',
  unasked: 'the storage of this site cannot tell whether it holds the file',
  unstreamed: 'the storage of this site cannot send a file in pieces',
  busy: 'the server sends as many files as it can already',
} as const;

/** The original of a version cannot be had, and in one word why. */
export class OriginalUnavailable extends Error {
  constructor(readonly why: keyof typeof WHY) {
    super(WHY[why]);
  }
}

/** What a failure of the store means for the file asked for: only whether it found damage or did not answer. */
export function storeFailure(error: unknown): OriginalUnavailable {
  if (error instanceof OriginalUnavailable) return error;
  const isDamaged = error instanceof StoreError && error.kind === 'integrity';
  return new OriginalUnavailable(isDamaged ? 'other' : 'unread');
}

/** A question to the store; its failure is told as `storeFailure` says. */
export async function asked<T>(question: Promise<T>): Promise<T> {
  try {
    return await question;
  } catch (error) {
    throw storeFailure(error);
  }
}

/**
 * Refuses a version whose object is not in the store, or has another size. No bytes are read where the store can tell.
 * Where it cannot, a picture is read whole; any other file may be too large for that, and is refused.
 */
export async function requireOriginal(store: OriginalStore, version: StoredVersion): Promise<void> {
  if (store.head === undefined && version.class === 'media') throw new OriginalUnavailable('unasked');
  if (store.head === undefined) return void (await readOriginal(store, version));
  const found = await asked(store.head(objectKeyOf(version)));
  if (found.status !== 'ok') throw new OriginalUnavailable('missing');
  if (found.size !== version.bytes) throw new OriginalUnavailable('other');
}

/**
 * The original from the store, whole; its bytes hash to the version. A file that is only downloaded may have any size:
 * refused before the store is asked. `signal`: nobody waits for it any more.
 */
export async function readOriginal(
  store: OriginalStore,
  version: StoredVersion,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (isDownloadOnly(`.${version.ext}`)) throw new OriginalUnavailable('download');
  const options = signal === undefined ? undefined : { signal };
  const object = await asked(store.get(objectKeyOf(version), options));
  if (object.status !== 'ok') throw new OriginalUnavailable('missing');
  if (sha256Hex(object.body) !== version.sha256) throw new OriginalUnavailable('other');
  return object.body;
}

const CACHE_BYTES = 1024 ** 3;

export type ReadOriginal = (version: StoredVersion) => Promise<Buffer>;

/** A copy kept from an earlier read; null without one. */
async function keptCopy(cache: VariantCache | null, { sha256, ext }: StoredVersion): Promise<Buffer | null> {
  const kept = await cache?.read(sha256, `.${ext}`);
  return kept?.sha256 === sha256 ? kept.bytes : null;
}

/**
 * Reads originals of `store`, each kept in `cacheDir`, so that only the first read moves its bytes. A kept copy does
 * not stand for the original: that it is still stored is asked every time. `cacheDir` absent: nothing is kept.
 */
export function storedOriginals(store: OriginalStore, cacheDir: string | undefined): ReadOriginal {
  const cache = cacheDir === undefined ? null : createVariantCache({ dir: cacheDir, maxBytes: CACHE_BYTES });
  return async (version) => {
    const kept = await keptCopy(cache, version);
    if (kept !== null) {
      await requireOriginal(store, version);
      return kept;
    }
    const bytes = await readOriginal(store, version);
    await cache?.write(version.sha256, `.${version.ext}`, bytes, version.sha256);
    return bytes;
  };
}
