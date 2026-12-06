// Ranged reads against the real SeaweedFS, through the store and through the origin's media path.
// Unreachable store → these tests FAIL; FOLIWAKE_SKIP_STORE=1 → they skip.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { createReadBroker } from '@foliwake/origin/read-broker';
import { startOrigin } from '@foliwake/origin/server';
import { releaseObjects } from '../origin-streaming/fake-s3.mjs';
import { createTestBucket, s3Environment } from './helpers.js';
import { defineRangedReads } from './ranged-reads.js';

const env = await s3Environment();

const MEDIA_BYTES = Buffer.from('0123456789abcdefghij');
const MEDIA_KEY = `media/${createHash('sha256').update(MEDIA_BYTES).digest('hex')}.bin`;

function request(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** A live release with one media file, written to the store. */
async function writeSite(store) {
  const { objects } = releaseObjects({ mediaKeys: [MEDIA_KEY] });
  objects[MEDIA_KEY] = { bytes: MEDIA_BYTES };
  for (const [key, { bytes }] of Object.entries(objects)) {
    assert.equal((await store.putCreateOnly(key, bytes)).status, 'created', key);
  }
}

/** Code and media through a read broker, as the delivery Worker reads them (packages/worker-origin). */
function brokerStreams(store) {
  const broker = createReadBroker({ store, site: 'test', verifyToken: async () => false });
  return { head: (key) => broker.headAsset(key), open: (key, range) => broker.openAsset(key, range) };
}

describe('SeaweedFS ranged reads', { skip: env.skip }, () => {
  let bucket;
  let store;
  before(async () => {
    bucket = await createTestBucket(env);
    store = bucket.makeStore({ timeoutMs: 30_000 });
  });
  after(async () => bucket?.cleanup());

  describe('store getStream', () => {
    defineRangedReads(() => ({ store }));
  });

  describe('a media range request through the origin', () => {
    let server;
    let port;
    before(async () => {
      await writeSite(store);
      const options = { port: 0, log() {}, store, channel: 'live', assetStreams: brokerStreams(store) };
      server = await startOrigin(options);
      port = server.address().port;
    });
    after(() => server?.close());

    test('one range is answered 206 with those bytes', async () => {
      const response = await request(port, `/${MEDIA_KEY}`, { Range: 'bytes=2-5' });
      assert.equal(response.status, 206, response.body.toString());
      assert.equal(response.body.toString(), '2345');
      assert.equal(response.headers['content-range'], `bytes 2-5/${MEDIA_BYTES.length}`);
    });

    test('an open-ended range is answered 206 with the rest', async () => {
      const response = await request(port, `/${MEDIA_KEY}`, { Range: 'bytes=18-' });
      assert.equal(response.status, 206, response.body.toString());
      assert.equal(response.body.toString(), 'ij');
    });

    test('a range past the end is 416 with the size', async () => {
      const response = await request(port, `/${MEDIA_KEY}`, { Range: 'bytes=9999-' });
      assert.equal(response.status, 416);
      assert.equal(response.headers['content-range'], `bytes */${MEDIA_BYTES.length}`);
    });

    test('the whole file still arrives without a range', async () => {
      const response = await request(port, `/${MEDIA_KEY}`);
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, MEDIA_BYTES);
    });
  });
});

if (env.unreachable) {
  test('SeaweedFS S3 endpoint is reachable', () => assert.fail(env.unreachable));
}
