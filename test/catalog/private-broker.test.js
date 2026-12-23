// Contract C at the read broker (docs/contracts/media-catalog.md §8): a key of the private class is refused by every
// way the broker reads, whole, as a stream, for its headers and by range, before the store is asked. The original's
// hash under the deliverable prefix finds no object: its bytes are only at the private key.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { ReadRefused, createReadBroker } from '@foliwake/origin/read-broker';
import { createMemoryStore } from '@foliwake/versioned-repository/store';
import sharp from 'sharp';

const MARKER = 'private-original-marker';

async function originalJpeg() {
  const image = sharp({ create: { width: 24, height: 16, channels: 3, background: '#808080' } });
  return image
    .jpeg()
    .withExif({ IFD0: { Copyright: MARKER } })
    .toBuffer();
}

/** A store with one original at its private key, and the keys every read asked of it. */
async function storeWithOriginal() {
  const bytes = await originalJpeg();
  const sha = createHash('sha256').update(bytes).digest('hex');
  const store = createMemoryStore();
  await store.putCreateOnly(`private/${sha}.jpg`, bytes, 'image/jpeg');
  const asked = [];
  const record =
    (read) =>
    (key, ...rest) => {
      asked.push(key);
      return read(key, ...rest);
    };
  const seen = {
    get: record(store.get.bind(store)),
    head: record(store.head.bind(store)),
    getStream: record(store.getStream.bind(store)),
  };
  return { sha, bytes, seen, asked };
}

const brokerOver = (store) => createReadBroker({ store, site: 'test', verifyToken: async () => true });

const PRIVATE_KEYS = (sha) => [
  `private/${sha}.jpg`,
  `private/${sha}.png`,
  `private/derived/thumb-v1/${sha}/small.webp`,
  `media/../private/${sha}.jpg`,
  `media/%2e%2e/private/${sha}.jpg`,
];

test('every way the broker reads refuses a private key, also by range; the store is not asked', async () => {
  const { sha, seen, asked } = await storeWithOriginal();
  const broker = brokerOver(seen);
  for (const key of PRIVATE_KEYS(sha)) {
    for (const grant of [null, { path: '/', token: null }, { path: `/${key}`, token: 'any' }]) {
      await assert.rejects(broker.read(key, grant), ReadRefused, key);
      assert.deepEqual(await broker.readStream(key, grant), { status: 'refused', why: 'class' }, key);
    }
    await assert.rejects(broker.headAsset(key), ReadRefused, key);
    await assert.rejects(broker.openAsset(key), ReadRefused, key);
    await assert.rejects(broker.openAsset(key, 'bytes=0-9'), ReadRefused, key);
  }
  assert.deepEqual(asked, [], 'no read reached the store');
});

test("the original's hash under media/ finds nothing: no byte of it is there", async () => {
  const { sha, seen } = await storeWithOriginal();
  const broker = brokerOver(seen);
  const key = `media/${sha}.jpg`;
  assert.equal((await broker.read(key, null)).status, 'missing');
  assert.equal((await broker.readStream(key, null)).status, 'missing');
  assert.equal((await broker.headAsset(key)).status, 'missing');
  assert.equal((await broker.openAsset(key)).status, 'missing');
  assert.equal((await broker.openAsset(key, 'bytes=0-9')).status, 'missing');
});
