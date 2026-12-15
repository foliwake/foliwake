// The bounded read of a storage move on S3 (src/operations/storage-move/bounded-read.ts), against the local
// SeaweedFS of docker-compose.yml (test keys only), with fetch intercepted: every path reads no more than it
// was allowed, also when the object grows between two requests of one read; a body that breaks while it
// arrives is a passing failure that the transfer tries again. A made-up answer whose body stalls fails the read
// at its deadline.
// On a local bucket, a streamed object (its row empty, its body in chunks) is read whole, not as its empty row.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { closeLocalStores } from '../../dist/store/index.js';
import { placeOf } from '../../dist/operations/storage-move/bounded-read.js';
import { transferObject } from '../../dist/operations/storage-move/transfer.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';
import { streamOf } from '../store/stream-put-conformance.js';
import { localPlace } from './storage-move-helpers.js';

const env = await s3Environment();
const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-bounded-read-')));
after(() => {
  closeLocalStores();
  rmSync(dir, { recursive: true, force: true });
});

/** Runs `run` while every fetch goes through `intercept(request, realFetch)`. */
async function withFetch(intercept, run) {
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => intercept(new Request(input, init), real);
  try {
    return await run();
  } finally {
    globalThis.fetch = real;
  }
}

const isGetOf = (request, key) => request.method === 'GET' && new URL(request.url).pathname.endsWith(`/${key}`);

/** The response with its body counted as it is consumed, and `edit(headers)` applied. */
function metered(response, consumed, edit = () => {}) {
  const headers = new Headers(response.headers);
  edit(headers);
  const count = new TransformStream({
    transform(chunk, controller) {
      consumed.bytes += chunk.length;
      controller.enqueue(chunk);
    },
  });
  const body = response.body ? response.body.pipeThrough(count) : null;
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

/** A response whose body breaks as soon as it is read, as a reset connection does. */
async function breaking(response) {
  await response.body?.cancel();
  const body = new ReadableStream({
    pull(controller) {
      controller.error(new TypeError('terminated'));
    },
  });
  return new Response(body, { status: response.status, headers: response.headers });
}

/** A made-up 200 of `size` bytes that sends its first 100 bytes and then nothing more, counting cancellations. */
function stalling(size, meter) {
  let sent = false;
  const pull = (controller) => {
    if (sent) return new Promise(() => {});
    sent = true;
    controller.enqueue(new Uint8Array(100));
  };
  const cancel = () => {
    meter.cancels += 1;
  };
  const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
  return new Response(body, { status: 200, headers: { 'content-length': String(size), etag: '"stalls"' } });
}

describe('the deadline of a move read (a made-up store answer)', () => {
  test('a body that stalls after its headers fails the read at its deadline, and is cancelled', async () => {
    const meter = { cancels: 0 };
    const config = {
      endpoint: 'http://127.0.0.1:9',
      bucket: 'made-up',
      region: 'us-east-1',
      accessKeyId: 'k',
      secretAccessKey: 's',
      timeoutMs: 50,
      fetch: async () => stalling(4096, meter),
    };
    const reading = placeOf(config).store.readWithin('reads/stalls', 4096);
    await assert.rejects(reading, { name: 'StoreError', kind: 'unavailable', message: /deadline/ });
    assert.equal(meter.cancels, 1, 'the stalled body was cancelled');
  });
});

describe('bounded reads on S3 (local SeaweedFS)', { skip: env.skip }, () => {
  const cleanups = [];
  after(async () => Promise.all(cleanups.map((cleanup) => cleanup())));

  async function bucketWith(key, bytes) {
    const bucket = await createTestBucket(env);
    cleanups.push(bucket.cleanup);
    const writer = bucket.makeStore();
    await writer.putCreateOnly(key, bytes);
    async function grow() {
      const now = await writer.get(key);
      await writer.putIfMatch(key, Buffer.alloc(4096, 7), now.token);
    }
    return { config: bucket.config, grow };
  }

  test('no bytes allowed: an object that grows before the read is not consumed', async () => {
    const key = 'reads/empty-then-grows';
    const { config, grow } = await bucketWith(key, Buffer.alloc(0));
    const consumed = { bytes: 0 };
    let gets = 0;
    async function intercept(request, real) {
      if (isGetOf(request, key) && (gets += 1) === 1) await grow();
      return metered(await real(request), consumed);
    }
    const got = await withFetch(intercept, () => placeOf(config).store.readWithin(key, 0));
    assert.deepEqual(got, { status: 'larger', size: 4096 });
    assert.equal(consumed.bytes, 0, 'nothing of the grown object was read');
  });

  test('an answer without an ETag is cancelled unread and read again within its bound, also grown', async () => {
    const key = 'reads/no-etag-then-grows';
    const { config, grow } = await bucketWith(key, Buffer.from('hello world'));
    const consumed = { bytes: 0 };
    let gets = 0;
    async function intercept(request, real) {
      if (!isGetOf(request, key)) return real(request);
      gets += 1;
      if (gets === 2) await grow();
      return metered(await real(request), consumed, (headers) => gets === 1 && headers.delete('etag'));
    }
    const got = await withFetch(intercept, () => placeOf(config).store.readWithin(key, 11));
    assert.deepEqual(got, { status: 'larger', size: 4096 });
    assert.equal(consumed.bytes, 0, 'the part without a token was cancelled unread, and the grown object refused');
  });

  test('an answer without an ETag is read again for its token', async () => {
    const key = 'reads/no-etag';
    const { config } = await bucketWith(key, Buffer.from('hello world'));
    let gets = 0;
    async function intercept(request, real) {
      if (!isGetOf(request, key)) return real(request);
      gets += 1;
      return metered(await real(request), { bytes: 0 }, (headers) => gets === 1 && headers.delete('etag'));
    }
    const got = await withFetch(intercept, () => placeOf(config).store.readWithin(key, 11));
    assert.deepEqual([got.status, got.body.toString(), typeof got.token, gets], ['ok', 'hello world', 'string', 2]);
  });

  test('a body that breaks while it arrives is tried again, and the copy succeeds', async () => {
    const key = 'blobs/breaks-once';
    const { config } = await bucketWith(key, Buffer.from('a body that breaks once'));
    const to = (await localPlace(dir, 'breaks-to')).place;
    let gets = 0;
    async function intercept(request, real) {
      if (!isGetOf(request, key) || (gets += 1) > 1) return real(request);
      return breaking(await real(request));
    }
    const object = { key, size: 23, mutable: false, preexisting: false, wrote: false };
    const options = { limit: 1000, retryDelayMs: 1 };
    // A share of the byte budget, as the pool gives: the read goes through the bounded reader.
    const lease = { reserved: 1000, ensure: (bytes) => assert.ok(bytes <= 1000) };
    const copy = () => transferObject(placeOf(config), to, object, options, lease);
    const copied = await withFetch(intercept, copy);
    assert.equal(copied.size, 23);
    assert.equal(gets, 2, 'read once more after the broken body');
    assert.equal((await to.store.get(key)).body.toString(), 'a body that breaks once');
  });
});

describe('bounded reads on a local bucket', () => {
  test('a streamed object (kept as chunks) is read whole within its bound, and refused above it', async () => {
    const { place } = await localPlace(dir, 'streamed-reads');
    const body = randomBytes(5 * 1024 * 1024);
    const sha256 = createHash('sha256').update(body).digest('hex');
    await place.store.putStreamCreateOnly('blobs/streamed', streamOf(body).stream, { bytes: body.length, sha256 });
    const got = await place.store.readWithin('blobs/streamed', body.length);
    assert.deepEqual([got.status, got.body.equals(body), typeof got.token], ['ok', true, 'string']);
    const refused = await place.store.readWithin('blobs/streamed', body.length - 1);
    assert.deepEqual(refused, { status: 'larger', size: body.length });
  });
});
