// The store delivery reads from. It holds no credential: every read goes through the read broker, which
// decides for itself, told which route this request is serving.
import { BROKER_CONTRACT, createBrokeredStore, readGrants } from '@foliwake/origin/server';
import { StoreError } from '@foliwake/versioned-repository/store';

/** The broker did not answer: an outage, answered as an uncacheable 503. */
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
 * get() reads within `maxObjectBytes`; readBounded(key, maxBytes, options) within the caller's own, lower
 * ceiling (an index shard's), and answers a larger object as `too_large`. The broker's refusals arrive as
 * values: readBounded answers them as `too_large` or `refused`, and a read its caller cancelled as `aborted`;
 * get() fails as before. Only a broker that did not answer is an outage. The broker answers with one framed
 * stream (broker.js), under the broker contract both Workers share; see createBrokeredStore in @foliwake/origin.
 */
export function createBrokerStore(broker, maxObjectBytes) {
  const ask = (key, gate) =>
    askBroker(() => broker.readAnswer(BROKER_CONTRACT, key, readGrants.getStore() ?? null, gate));
  return createBrokeredStore(ask, maxObjectBytes);
}

/** Code and media through the broker, as streams: see AssetStreams in @foliwake/origin. */
export function createBrokerAssetStreams(broker) {
  return {
    head: (key) => askBroker(() => broker.headAsset(key)),
    open: (key, range) => askBroker(() => broker.openAsset(key, range)),
  };
}
