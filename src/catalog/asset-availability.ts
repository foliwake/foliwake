// Whether what a bound page needs is still stored, asked before every live write (docs/contracts/media-catalog.md
// §7.4): its uses record, and the original of every version it binds, at its size.
import type { AssetUse, AssetVersion } from '../content/page-assets.js';
import { onceEach } from '../shared/once-each.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import { OriginalUnavailable, objectKeyOf, requireOriginal } from './asset-objects.js';
import { type StoredAssetBinding, readAssetUses } from './reviewed-assets.js';

type ObjectStore = Pick<Store, 'get'> & Partial<Pick<Store, 'head'>>;

/** False when the original is gone or another file is in its place; a storage that does not answer says neither. */
async function isStored(store: ObjectStore, version: AssetVersion): Promise<boolean> {
  try {
    await requireOriginal(store, version);
    return true;
  } catch (error) {
    if (!(error instanceof OriginalUnavailable)) throw error;
    // A store failure, so an unknown commit stays unknown and is tried again. Its cause may hold a private key.
    if (error.why === 'unread')
      throw new StoreError('unavailable', `The original of a picture, or a linked file: ${error.message}`);
    return false;
  }
}

/** One pass over the bound pages of an operation. Pages that share a uses record or an original ask for it once. */
export interface AssetAvailability {
  /** The uses record of a bound page; null when it is gone. */
  usesOf(binding: StoredAssetBinding): Promise<AssetUse[] | null>;
  /** Its references whose original is no longer stored, sorted; null when its uses record is gone. */
  missing(binding: StoredAssetBinding): Promise<string[] | null>;
}

export function assetAvailability(store: ObjectStore): AssetAvailability {
  const records = onceEach<AssetUse[] | null>();
  const originals = onceEach<boolean>();
  const usesOf = (binding: StoredAssetBinding) => records(binding.uses, () => readAssetUses(store, binding));

  async function missing(binding: StoredAssetBinding): Promise<string[] | null> {
    const uses = await usesOf(binding);
    if (uses === null) return null;
    const gone = new Set<string>();
    for (const [name, version] of Object.entries(binding.versions)) {
      if (await originals(objectKeyOf(version), () => isStored(store, version))) continue;
      for (const { as, to } of uses) if (to === name) gone.add(as);
    }
    return [...gone].sort();
  }

  return { usesOf, missing };
}
