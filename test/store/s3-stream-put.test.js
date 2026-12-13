// The streaming put contract (file-layer §6.2) against the real SeaweedFS: a streamed PUT with Content-Length,
// If-None-Match: * and the body's SHA-256 as signed payload hash. SeaweedFS does not check the payload hash (a
// wrong one is stored): the engine's guarded body is what holds the store to the declared bytes.
// Unreachable store → these tests FAIL; FOLIWAKE_SKIP_STORE=1 → skip.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import { AwsClient } from 'aws4fetch';

import { createTestBucket, s3Environment } from './helpers.js';
import { defineStreamPutConformance, streamOf } from './stream-put-conformance.js';

const env = await s3Environment();

describe('SeaweedFS streaming put', { skip: env.skip }, () => {
  let bucket;
  let store;
  before(async () => {
    bucket = await createTestBucket(env);
    store = bucket.makeStore({ timeoutMs: 30_000 });
  });
  after(async () => bucket?.cleanup());

  defineStreamPutConformance(() => ({ store }), { readsBeforeExists: true });

  /** One signed PUT of `bytes` whose payload hash is that of `payloadOf` (bypassing the engine's guard). */
  async function rawPut(key, bytes, { payloadOf = bytes } = {}) {
    const { accessKeyId, secretAccessKey, endpoint } = bucket.config;
    const client = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'us-east-1', retries: 0 });
    const headers = {
      'If-None-Match': '*',
      'Content-Length': String(bytes.byteLength),
      'X-Amz-Content-Sha256': createHash('sha256').update(payloadOf).digest('hex'),
    };
    const url = `${endpoint}/${bucket.bucket}/${key}`;
    const response = await fetch(await client.sign(url, { method: 'PUT', headers, body: streamOf(bytes).stream }));
    await response.arrayBuffer();
    return response.status;
  }

  test('SeaweedFS does not check the signed payload hash (so the engine never relies on it alone)', async () => {
    const bytes = randomBytes(1000);
    assert.equal(await rawPut('raw/payload.bin', bytes, { payloadOf: Buffer.from('other') }), 200);
    assert.ok((await store.get('raw/payload.bin')).body.equals(bytes));
  });
});
