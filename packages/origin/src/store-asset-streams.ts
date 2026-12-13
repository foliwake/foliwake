// The asset streams of a store read directly (a Docker origin, `foliwake serve`): its own head and getStream.
// One object per store, so a site whose store did not change keeps its handler (sites-listener.ts sameSite).
// A read without the store's ETag is refused, as the store's get() refuses it: a store that sends none cannot
// keep the conditional writes the releases rely on, and its capabilities are checked again.
import {
  type Store,
  StoreError,
  type StreamResult,
  invalidateStoreCapabilities,
} from '@foliwake/versioned-repository/store';

import type { AssetStreams } from './options.js';

type StreamingStore = Pick<Store, 'get' | 'head' | 'getStream'>;

const streamsByStore = new WeakMap<object, AssetStreams>();

async function refuseWithoutToken(store: StreamingStore, key: string, opened: StreamResult): Promise<StreamResult> {
  if (opened.status !== 'ok' || (opened.token !== null && opened.token !== '')) return opened;
  await opened.stream.cancel().catch(() => {});
  invalidateStoreCapabilities(store as Store);
  throw new StoreError('unsupported', `getStream ${key}: store returned no ETag`);
}

function streamsOver(store: StreamingStore): AssetStreams | null {
  const { head, getStream } = store;
  if (!head || !getStream) return null;
  return {
    head: (key) => head.call(store, key),
    open: async (key, range) => {
      const opened = await getStream.call(store, key, range === undefined ? {} : { range });
      return refuseWithoutToken(store, key, opened);
    },
  };
}

/** Streams over `store`, the same object on every call; null when the store can only read whole objects. */
export function storeAssetStreams(store: StreamingStore): AssetStreams | null {
  const known = streamsByStore.get(store);
  if (known) return known;
  const streams = streamsOver(store);
  if (streams) streamsByStore.set(store, streams);
  return streams;
}
