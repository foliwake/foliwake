// The bounded read (readBounded) on S3, against the local SeaweedFS of docker-compose.yml (test keys only). The
// answers' bodies are replaced by streams that give bytes only when the reader pulls, counting pulls, bytes and
// cancellations: an oversize object is refused before any of its body is pulled, and an error answer's body is
// read no further than an error can need (a 404 cut short is never taken as a missing key).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';

import { readBounded } from '@foliwake/versioned-repository/store';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';

import { CEILING, assertsBounds } from './bounded-read-cases.js';
import { createTestBucket, s3Environment } from './helpers.js';

const KiB = 1024;
const env = await s3Environment();

/** A body that gives `bytes` in pieces of `piece` bytes, one piece per pull, and counts what it gave. */
function demandBody(bytes, piece = 4 * KiB) {
  const meter = { pulls: 0, given: 0, cancels: 0 };
  let offset = 0;
  const pull = (controller) => {
    meter.pulls += 1;
    if (offset >= bytes.length) return controller.close();
    const part = bytes.subarray(offset, offset + piece);
    offset += part.length;
    meter.given += part.length;
    controller.enqueue(new Uint8Array(part));
  };
  const cancel = () => {
    meter.cancels += 1;
  };
  const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
  return { stream, meter };
}

/** A fetch whose GET answers keep their status and headers, with `body(response)` in place of their body. */
function answeringWith(body) {
  const seen = { ranges: [] };
  async function fetchReplaced(input, init) {
    const request = new Request(input, init);
    const response = await fetch(request);
    if (request.method !== 'GET') return response;
    seen.ranges.push(request.headers.get('range'));
    const replaced = await body(response);
    return new Response(replaced.stream, {
      status: replaced.status ?? response.status,
      headers: replaced.headers ?? response.headers,
    });
  }
  return { fetchReplaced, seen };
}

/** The real answer's body, given on demand. */
async function onDemand(response, meters) {
  const real = Buffer.from(await response.arrayBuffer());
  const { stream, meter } = demandBody(real);
  meters.push(meter);
  return { stream };
}

describe('S3 bounded reads (local SeaweedFS)', { skip: env.skip }, () => {
  const cleanups = [];
  after(async () => Promise.all(cleanups.map((cleanup) => cleanup())));

  async function bucket() {
    const created = await createTestBucket(env);
    cleanups.push(created.cleanup);
    return { store: created.makeStore(), config: created.config };
  }

  test('bytes, missing, too large, empty, a ceiling of 0', async () => {
    const { store } = await bucket();
    await assertsBounds(store, (key, bytes) => store.putCreateOnly(key, bytes));
  });

  test('an oversize object: one ranged GET, its body cancelled before any of it is pulled', async () => {
    const { store: writer, config } = await bucket();
    await writer.putCreateOnly('eligibility/pieces/live/big', randomBytes(CEILING * 4));
    const meters = [];
    const { fetchReplaced, seen } = answeringWith((response) => onDemand(response, meters));
    const store = createS3Store({ ...config, fetch: fetchReplaced });
    const got = await readBounded(store, 'eligibility/pieces/live/big', CEILING);
    assert.deepEqual(got, { status: 'too_large', size: CEILING * 4 });
    assert.deepEqual(seen.ranges, [`bytes=0-${CEILING - 1}`]);
    assert.deepEqual(
      meters.map(({ given, cancels }) => ({ given, cancels })),
      [{ given: 0, cancels: 1 }],
    );
  });

  test('an object within the ceiling is pulled to its end, and no further', async () => {
    const { store: writer, config } = await bucket();
    const body = randomBytes(CEILING - 1);
    await writer.putCreateOnly('fits', body);
    const meters = [];
    const { fetchReplaced } = answeringWith((response) => onDemand(response, meters));
    const got = await readBounded(createS3Store({ ...config, fetch: fetchReplaced }), 'fits', CEILING);
    assert.ok(got.body.equals(body));
    assert.deepEqual([meters[0].given, meters[0].cancels], [body.length, 0]);
  });

  test('a long error answer is read no further than an error can need, then cancelled', async () => {
    const { config } = await bucket();
    const { stream, meter } = demandBody(Buffer.alloc(192 * KiB, 'x'));
    const failing = answeringWith(async (response) => {
      await response.body?.cancel();
      return { stream, status: 500, headers: new Headers({ 'content-type': 'application/xml' }) };
    });
    const store = createS3Store({ ...config, fetch: failing.fetchReplaced, throttleRetries: 0 });
    await assert.rejects(readBounded(store, 'any', 4), { name: 'StoreError' });
    assert.ok(meter.given <= 16 * KiB + 4 * KiB, `${meter.given} bytes of the error body were read`);
    assert.equal(meter.cancels, 1);
  });

  test('a 404 cut short is not taken as a missing key; a short one is', async () => {
    const { config } = await bucket();
    const longBody = `<Error><Code>NoSuchKey</Code>${'x'.repeat(64 * KiB)}</Error>`;
    const long = answeringWith(async (response) => {
      await response.body?.cancel();
      return { stream: demandBody(Buffer.from(longBody)).stream, status: 404, headers: new Headers() };
    });
    const store = createS3Store({ ...config, fetch: long.fetchReplaced });
    await assert.rejects(readBounded(store, 'absent', CEILING), { name: 'StoreError' });
    const plain = createS3Store(config);
    assert.deepEqual(await readBounded(plain, 'absent', CEILING), { status: 'missing' });
  });
});
