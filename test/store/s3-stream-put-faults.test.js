// The S3 adapter's streamed PUT (s3-stream-put.ts) under faults, over an injected fetch: a 200 before the whole body
// was read is never `created`; a request that never left is `unavailable`, a lost answer after the whole body is
// `ambiguous`; a 429 is sent again with a new stream by putImmutableStream (immutable.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';

import { putImmutableStream } from '@foliwake/versioned-repository/store';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';

import { fakeS3 } from './fake-s3.js';
import { streamOf } from './stream-put-conformance.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const options = (bytes) => ({ bytes: bytes.byteLength, sha256: sha256(bytes) });
const storeOver = (fetch) => createS3Store({ ...fakeS3().options, fetch });

test('a 200 answered without reading the body is a broken store, not created', async () => {
  const early = async () => new Response('', { status: 200, headers: { etag: '"x"' } });
  const bytes = randomBytes(300_000);
  await assert.rejects(
    storeOver(early).putStreamCreateOnly('media/a.bin', streamOf(bytes).stream, options(bytes)),
    (error) => {
      assert.equal(error.kind, 'unsupported', error.message);
      return true;
    },
  );
});

test('a request refused before it left is unavailable; a lost answer after the whole body is ambiguous', async () => {
  const refused = async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  };
  const bytes = Buffer.from('x');
  const write = (fetch) => storeOver(fetch).putStreamCreateOnly('media/b.bin', streamOf(bytes).stream, options(bytes));
  await assert.rejects(write(refused), (error) => error.kind === 'unavailable');
  const lost = async (request) => {
    await request.arrayBuffer();
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  };
  await assert.rejects(write(lost), (error) => error.kind === 'ambiguous');
});

test('a throttled streamed write is sent again with a new stream and then created', async () => {
  const fake = fakeS3({ throttle: 2 });
  const store = createS3Store(fake.options);
  const bytes = randomBytes(200_000);
  let opened = 0;
  const open = () => {
    opened += 1;
    return streamOf(bytes).stream;
  };
  const written = await putImmutableStream(store, 'media/c.bin', open, options(bytes));
  assert.equal(written.created, true);
  assert.equal(opened, 3, 'two 429s, then the write');
  assert.ok((await store.get('media/c.bin')).body.equals(bytes));
});
