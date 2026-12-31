// The S3 store calls the runtime's own fetch without an object before it. The Workers runtime refuses it as a method of
// another object ("Illegal invocation"); Node does not, so this fetch checks it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import { readBounded } from '@foliwake/versioned-repository/store';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';

const runtimeFetch = globalThis.fetch;
const BODY = 'body';
const HEADERS = { 'content-length': String(BODY.length), etag: '"token"' };

async function strictFetch(input, init) {
  if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
  const { method } = new Request(input, init);
  return new Response(method === 'HEAD' ? null : BODY, { status: 200, headers: HEADERS });
}

beforeEach(() => {
  globalThis.fetch = strictFetch;
});
afterEach(() => {
  globalThis.fetch = runtimeFetch;
});

const testStore = () =>
  createS3Store({
    endpoint: 'http://127.0.0.1:1',
    bucket: 'example',
    region: 'us-east-1',
    accessKeyId: 'example',
    secretAccessKey: 'example',
    throttleRetries: 0,
  });

const READS = {
  get: (store) => store.get('key'),
  getIfNoneMatch: (store) => store.getIfNoneMatch('key', '"other"'),
  head: (store) => store.head('key'),
  readBounded: (store) => readBounded(store, 'key', 64),
  getStream: async (store) => {
    const found = await store.getStream('key');
    await found.body?.cancel();
    return found;
  },
};

for (const [name, read] of Object.entries(READS)) {
  test(`${name} calls fetch as the Workers runtime allows`, async () => {
    assert.equal((await read(testStore())).status, 'ok');
  });
}
