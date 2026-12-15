// The bounded read (readBounded) on S3, against the local SeaweedFS of docker-compose.yml (test keys only). The
// answers' bodies are replaced by streams that give bytes only when the reader pulls, counting pulls, bytes and
// cancellations: an oversize object is refused before any of its body is pulled, and an error answer's body is
// read no further than an error can need (a 404 cut short is never taken as a missing key). Answers made up in
// the test (no SeaweedFS needed): a deadline ends the request itself, also while an error body stalls; a
// cancellation that never ends never holds a read; a 200 whose Content-Range names a part is refused.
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

/** A store whose every request is answered by `answer(request)`, recording the requests. */
function madeUpStore(answer) {
  const requests = [];
  const fetchAnswer = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    return answer(request);
  };
  const config = { endpoint: 'http://127.0.0.1:9', bucket: 'made-up', accessKeyId: 'k', secretAccessKey: 's' };
  return { store: createS3Store({ ...config, fetch: fetchAnswer, throttleRetries: 0 }), requests };
}

/**
 * A body that gives `first` and then nothing; `cancel` runs when it is cancelled, `stalled` when it stalls. With
 * `ends`, it ends after `first` instead of stalling.
 */
function stallingBody(first, cancel, stalled = () => {}, ends = false) {
  let given = false;
  const pull = (controller) => {
    if (given && ends) return controller.close();
    if (given) {
      stalled();
      return new Promise(() => {});
    }
    given = true;
    controller.enqueue(new Uint8Array(first));
  };
  return new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
}

const never = () => new Promise(() => {});

/** An answer that never comes, but fails as fetch does when the request's signal aborts. */
function pendingUntilAborted(request) {
  return new Promise((resolve, reject) => {
    request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
  });
}

/** Waits, a turn at a time, until `holds()` (at most 1,000 turns). */
async function until(holds) {
  for (let turn = 0; turn < 1000 && !holds(); turn += 1) await nextTurn();
  assert.ok(holds(), 'the condition came to hold');
}
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

describe('S3 bounded reads: deadlines, cancellations, contradictions (made-up answers)', () => {
  test('an error answer whose body stalls: the deadline aborts the request and cancels the body', async () => {
    const meter = { cancels: 0, pulled: null };
    const cancel = () => {
      meter.cancels += 1;
    };
    const pulled = new Promise((resolve) => {
      meter.pulled = resolve;
    });
    const body = stallingBody(Buffer.from('<Error>'), cancel, meter.pulled);
    const { store, requests } = madeUpStore(() => new Response(body, { status: 500 }));
    const deadline = new AbortController();
    const reading = readBounded(store, 'k', 64, { signal: deadline.signal });
    await pulled; // the error body is being read, and stalls
    deadline.abort();
    await assert.rejects(reading, { name: 'StoreError', kind: 'unavailable' });
    await nextTurn();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].signal.aborted, true, 'the request itself was aborted');
    assert.equal(meter.cancels, 1, 'the stalled error body was cancelled');
  });

  test('an oversize 200 whose cancellation never ends: too large at once', { timeout: 5000 }, async () => {
    const body = stallingBody(Buffer.alloc(0), never);
    const headers = { 'content-length': '100', etag: '"t"' };
    const { store } = madeUpStore(() => new Response(body, { status: 200, headers }));
    assert.deepEqual(await readBounded(store, 'k', 4), { status: 'too_large', size: 100 });
  });

  test(
    'more bytes than declared, with a cancellation that never ends: an integrity failure at once',
    {
      timeout: 5000,
    },
    async () => {
      const body = stallingBody(Buffer.alloc(8, 1), never);
      const headers = { 'content-length': '4', etag: '"t"' };
      const { store } = madeUpStore(() => new Response(body, { status: 200, headers }));
      await assert.rejects(readBounded(store, 'k', 64), { name: 'StoreError', kind: 'integrity' });
    },
  );

  test('a 200 whose Content-Range names a part is refused and cancelled; one naming the whole is read', async () => {
    const meter = { cancels: 0 };
    const cancel = () => {
      meter.cancels += 1;
    };
    const part = { 'content-length': '4', 'content-range': 'bytes 0-3/9', etag: '"t"' };
    const partial = madeUpStore(() => new Response(stallingBody(Buffer.from('abcd'), cancel), { headers: part }));
    await assert.rejects(readBounded(partial.store, 'k', 4), { name: 'StoreError', kind: 'unavailable' });
    await nextTurn();
    assert.equal(meter.cancels, 1);
    const whole = { 'content-length': '4', 'content-range': 'bytes 0-3/4', etag: '"t"' };
    const full = madeUpStore(() => new Response(Buffer.from('abcd'), { headers: whole }));
    const got = await readBounded(full.store, 'k', 4);
    assert.deepEqual([got.status, got.body.toString()], ['ok', 'abcd']);
  });

  test('a 200 naming 9 bytes in its Content-Range, without Content-Length, that sends 4: never 4 bytes', async () => {
    const answer = (request) => {
      if (request.method === 'HEAD') return new Response(null, { headers: { 'content-length': '4' } });
      const headers = { 'content-range': 'bytes 0-8/9', etag: '"t"' };
      return new Response(
        stallingBody(Buffer.from('abcd'), () => {}, undefined, true),
        { headers },
      );
    };
    const { store } = madeUpStore(answer);
    await assert.rejects(readBounded(store, 'k', 64), { name: 'StoreError', kind: 'integrity' });
  });

  for (const [what, status, headers] of [
    ['a chunked 200', 200, { etag: '"t"' }],
    ['a 416 without a total', 416, {}],
  ]) {
    test(`${what}: the deadline aborts the HEAD it waits for`, async () => {
      const heads = [];
      const answer = (request) => {
        if (request.method !== 'HEAD')
          return new Response(
            stallingBody(Buffer.alloc(0), () => {}),
            { status, headers },
          );
        heads.push(request);
        return pendingUntilAborted(request);
      };
      const { store } = madeUpStore(answer);
      const deadline = new AbortController();
      const reading = readBounded(store, 'k', 64, { signal: deadline.signal });
      await until(() => heads.length === 1);
      deadline.abort();
      await assert.rejects(reading, { name: 'StoreError', kind: 'unavailable' });
      assert.equal(heads[0].signal.aborted, true, 'the HEAD request was aborted');
    });
  }
});
