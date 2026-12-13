// The asset streams of a store read directly (a Docker origin, `foliwake serve`): its own head and getStream.
// One object per store, so a site whose store did not change keeps its handler (sites-listener.ts sameSite).
import type { Store } from '@foliwake/versioned-repository/store';

import type { AssetStreams } from './options.js';

type StreamingStore = Pick<Store, 'get' | 'head' | 'getStream'>;

const streamsByStore = new WeakMap<object, AssetStreams>();

function streamsOver(store: StreamingStore): AssetStreams | null {
  const { head, getStream } = store;
  if (!head || !getStream) return null;
  return {
    head: (key) => head.call(store, key),
    open: (key, range) => getStream.call(store, key, range === undefined ? {} : { range }),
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
