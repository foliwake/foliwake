// The S3 adapter's streamed PUT (s3-stream-put.ts) under faults, over an injected fetch: a 200 before the whole body
// was taken is never `created` (one piece, or a producer that never ends); a request that never left is
// `unavailable`, a lost answer after the whole body `ambiguous`; metrics count the body bytes the request took; a
// 429 is sent again with a new stream by putImmutableStream as the store's throttling policy says; a large object is
// checked by streaming it, never by a conditional read that would hold it whole.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';

import {
  checkStoredStream,
  createStoreMetrics,
  forgetContentEtags,
  putImmutableStream,
  rememberEtagOf,
} from '@foliwake/versioned-repository/store';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';

import { fakeS3 } from './fake-s3.js';
import { streamOf } from './stream-put-conformance.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const md5 = (bytes) => `"${createHash('md5').update(bytes).digest('hex')}"`;
const options = (bytes) => ({ bytes: bytes.byteLength, sha256: sha256(bytes) });
const storeOver = (fetch, extra = {}) => createS3Store({ ...fakeS3().options, fetch, ...extra });
const early = async () => new Response('', { status: 200, headers: { etag: '"x"' } });
const failed = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });

/** A stream that hands over `bytes` in one piece and then never ends. */
const neverEnding = (bytes) =>
  new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
    },
  });

test('a 200 answered before the body was taken is a broken store, never created', async () => {
  for (const bytes of [randomBytes(300_000), Buffer.from('x')]) {
    const write = storeOver(early).putStreamCreateOnly('media/a.bin', streamOf(bytes).stream, options(bytes));
    await assert.rejects(write, (error) => error.kind === 'unsupported', `${bytes.byteLength} bytes`);
  }
  const one = Buffer.from('y');
  const write = storeOver(early).putStreamCreateOnly('media/b.bin', neverEnding(one), options(one));
  await assert.rejects(write, (error) => error.kind === 'unsupported');
});

test('a request refused before it left is unavailable; a lost answer after the whole body is ambiguous', async () => {
  const bytes = Buffer.from('x');
  const write = (fetch) => storeOver(fetch).putStreamCreateOnly('media/c.bin', streamOf(bytes).stream, options(bytes));
  const refused = async () => {
    throw failed('ECONNREFUSED');
  };
  await assert.rejects(write(refused), (error) => error.kind === 'unavailable');
  const lost = async (request) => {
    await request.arrayBuffer();
    throw failed('ECONNRESET');
  };
  await assert.rejects(write(lost), (error) => error.kind === 'ambiguous');
});

test('metrics count the body bytes the request took: none for an early answer, all before a lost one', async () => {
  const bytes = randomBytes(200_000);
  const sentBy = async (fetch) => {
    const metrics = createStoreMetrics();
    const store = storeOver(fetch, { metrics });
    await store.putStreamCreateOnly('media/d.bin', streamOf(bytes).stream, options(bytes)).catch(() => {});
    return metrics.snapshot().bytes.up;
  };
  assert.ok((await sentBy(early)) < bytes.byteLength, 'an answer before the body is not a sent body');
  const lost = async (request) => {
    await request.arrayBuffer();
    throw failed('ECONNRESET');
  };
  assert.equal(await sentBy(lost), bytes.byteLength);
});

test('a throttled streamed write is sent again with a new stream, as often as the store allows', async () => {
  const bytes = randomBytes(200_000);
  const attempt = async ({ throttle, retries }) => {
    const fake = fakeS3({ throttle });
    const store = createS3Store({ ...fake.options, throttleRetries: retries, throttleDelayMs: 1 });
    let opened = 0;
    const open = () => {
      opened += 1;
      return streamOf(bytes).stream;
    };
    const outcome = await putImmutableStream(store, 'media/e.bin', open, options(bytes)).catch((error) => error);
    return { outcome, opened };
  };
  const recovered = await attempt({ throttle: 2, retries: 5 });
  assert.equal(recovered.outcome.created, true);
  assert.equal(recovered.opened, 3, 'two 429s, then the write');
  const disabled = await attempt({ throttle: 1, retries: 0 });
  assert.equal(disabled.outcome.status, 429);
  assert.equal(disabled.opened, 1, 'retries off: sent once');
  const limited = await attempt({ throttle: 3, retries: 1 });
  assert.equal(limited.outcome.status, 429);
  assert.equal(limited.opened, 2);
});

/** A fake S3 endpoint with opaque ETags whose requests are recorded with their If-None-Match. */
function recordedStore() {
  const fake = fakeS3();
  const seen = [];
  const fetch = (request) => {
    seen.push({ method: request.method, conditional: request.headers.get('if-none-match') !== null });
    return fake.fetch(request);
  };
  return { store: createS3Store({ ...fake.options, fetch }), seen };
}

test('a large object is checked by streaming it although its content ETag is known; a small one by the ETag', async () => {
  const { store, seen } = recordedStore();
  const large = randomBytes(9 * 1024 * 1024);
  const small = randomBytes(1000);
  for (const [key, bytes] of [
    ['media/large.bin', large],
    ['media/small.bin', small],
  ]) {
    assert.equal((await store.putCreateOnly(key, bytes)).status, 'created');
    rememberEtagOf(`sha256:${sha256(bytes)}`, md5(bytes)); // known here; the store's ETag is opaque
  }
  seen.length = 0;
  const largeCheck = await checkStoredStream(store, 'media/large.bin', `sha256:${sha256(large)}`);
  assert.deepEqual(largeCheck, { status: 'same', read: large.byteLength });
  assert.deepEqual(seen, [
    { method: 'HEAD', conditional: false },
    { method: 'GET', conditional: false },
  ]);
  seen.length = 0;
  const smallCheck = await checkStoredStream(store, 'media/small.bin', `sha256:${sha256(small)}`);
  assert.equal(smallCheck.status, 'same');
  assert.ok(
    seen.some((request) => request.conditional),
    'the content ETag is asked first',
  );
  forgetContentEtags();
});
