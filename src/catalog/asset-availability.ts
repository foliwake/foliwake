// Whether what a bound page needs is still stored, asked before every live write (docs/contracts/media-catalog.md
// §7.4): its uses record, and the original of every version it binds, at its size.
import type { AssetVersion } from '../content/page-assets.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import { OriginalUnavailable, requireOriginal } from './asset-objects.js';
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
    if (error.why === 'unread') throw new StoreError('unavailable', `The original of a picture: ${error.message}`);
    return false;
  }
}

/** The references of a bound page whose original is no longer stored, sorted; null when its uses record is gone. */
export async function missingAssets(store: ObjectStore, binding: StoredAssetBinding): Promise<string[] | null> {
  const uses = await readAssetUses(store, binding);
  if (uses === null) return null;
  const missing = new Set<string>();
  for (const [name, version] of Object.entries(binding.versions)) {
    if (await isStored(store, version)) continue;
    for (const { as, to } of uses) if (to === name) missing.add(as);
  }
  return [...missing].sort();
}
