// The store delivery reads from. It holds no credential: every read goes through the read broker, which
// decides for itself, told which route this request is serving.
import { createBoundedStore, readGrants } from '@foliwake/origin/server';
import { StoreError } from '@foliwake/versioned-repository/store';

/** Answered as an uncacheable 503. */
function unavailable(error) {
  return new StoreError('unavailable', `read broker: ${error.message}`);
}

async function askBroker(read) {
  try {
    return await read();
  } catch (error) {
    throw unavailable(error);
  }
}

/**
 * Whole objects through the broker, each refused by the size its stream reports before any byte is consumed.
 * get() reads within `maxObjectBytes`; readBounded(key, maxBytes) within the caller's own, lower ceiling (an
 * index shard's), and answers a larger object as `too_large`. The broker's stream is never ranged.
 */
export function createBrokerStore(broker, maxObjectBytes) {
  const getStream = (key) => askBroker(() => broker.read(key, readGrants.getStore() ?? null));
  return createBoundedStore({ getStream }, maxObjectBytes);
}

/** Code and media through the broker, as streams: see AssetStreams in @foliwake/origin. */
export function createBrokerAssetStreams(broker) {
  return {
    head: (key) => askBroker(() => broker.headAsset(key)),
    open: (key, range) => askBroker(() => broker.openAsset(key, range)),
  };
}
