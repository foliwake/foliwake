// Whether a store holds a media catalog (docs/contracts/media-catalog.md §2.4): its root, or genesis of a bootstrap
// that stopped before its root. What a storage move refuses to move; the move reads it at its checks and again at
// its switch.
import type { Store } from '../../store/types.js';
import { EPOCH_KEY, GENESIS_KEY } from './keys.js';

export async function holdsCatalog(store: Store): Promise<boolean> {
  for (const key of [EPOCH_KEY, GENESIS_KEY]) {
    if ((await store.get(key)).status === 'ok') return true;
  }
  return false;
}
