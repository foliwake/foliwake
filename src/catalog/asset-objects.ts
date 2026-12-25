// The stored objects behind bound versions (docs/contracts/media-catalog.md §7.4, §8): which object a version roots for
// the shared retention walk (src/bindings/retention.ts), and the bytes of an original, read from the site's store and
// kept in a bounded cache of its state folder. A private key is read here and by the authenticated API only.
import type { DomainObjects } from '../bindings/retention.js';
import type { AssetVersion } from '../content/page-assets.js';
import { storedKeyOf } from '../files/key-class.js';
import { createVariantCache } from '../media/variant-cache.js';
import { sha256Hex } from '../shared/canonical.js';
import type { Store } from '../store/types.js';

type StoredVersion = Pick<AssetVersion, 'sha256' | 'ext' | 'class'>;

export const objectKeyOf = ({ sha256, ext, class: keyClass }: StoredVersion): string =>
  storedKeyOf(keyClass, sha256, `.${ext}`);

/** The asset domain of the retention walk: a bound version keeps its object. */
export const ASSET_OBJECTS: DomainObjects = {
  roots: async (_store, _name, version) => ({ keys: [objectKeyOf(version as StoredVersion)], prefixes: [] }),
};

/** The store does not hold the bytes a version names. */
export class OriginalUnavailable extends Error {}

const CACHE_BYTES = 1024 ** 3;

export type ReadOriginal = (version: StoredVersion) => Promise<Buffer>;

/** Reads originals of `store`; every read's bytes hash to the version. `cacheDir` absent: nothing is kept. */
export function storedOriginals(store: Pick<Store, 'get'>, cacheDir: string | undefined): ReadOriginal {
  const cache = cacheDir === undefined ? null : createVariantCache({ dir: cacheDir, maxBytes: CACHE_BYTES });
  return async (version) => {
    const { sha256, ext } = version;
    const kept = await cache?.read(sha256, `.${ext}`);
    if (kept?.sha256 === sha256) return kept.bytes;
    const object = await store.get(objectKeyOf(version));
    if (object.status !== 'ok') throw new OriginalUnavailable('the storage of this site no longer holds its file');
    if (sha256Hex(object.body) !== sha256) throw new OriginalUnavailable('the storage holds other bytes in its place');
    await cache?.write(sha256, `.${ext}`, object.body, sha256);
    return object.body;
  };
}
