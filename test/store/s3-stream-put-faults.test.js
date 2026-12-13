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
  invalidateStoreCapabilities,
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
  // The checksum probe's own PUT (s3-checksum.ts) is answered apart and its few bytes are not this write's.
  const sentBy = async (fetch) => {
    const metrics = createStoreMetrics();
    const probes = fakeS3();
    const routed = (request) => (request.url.includes('/_probe/') ? probes.fetch(request) : fetch(request));
    const store = storeOver(routed, { metrics });
    await store.putStreamCreateOnly('media/d.bin', streamOf(bytes).stream, options(bytes)).catch(() => {});
    return metrics.snapshot().bytes.up - Buffer.byteLength('checksum probe');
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
    const probes = fakeS3(); // the checksum probe is not throttled here: only the writes count
    const fetch = (request) => (request.url.includes('/_probe/') ? probes.fetch(request) : fake.fetch(request));
    const store = createS3Store({ ...fake.options, fetch, throttleRetries: retries, throttleDelayMs: 1 });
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

test('a large object is checked by streaming it though its ETag is known; a small one by the ETag', async () => {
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

test('a lost answer, then a 429, then success: both retry budgets apply', async () => {
  const fake = fakeS3();
  const answers = ['lost', 'throttled'];
  const fetch = async (request) => {
    const next = request.method === 'PUT' && !request.url.includes('/_probe/') ? answers.shift() : undefined;
    if (next === 'lost') {
      await request.arrayBuffer();
      throw failed('ECONNRESET');
    }
    if (next === 'throttled') return new Response('<Error><Code>SlowDown</Code></Error>', { status: 429 });
    return fake.fetch(request);
  };
  const store = createS3Store({ ...fake.options, fetch, throttleRetries: 2, throttleDelayMs: 1 });
  const bytes = randomBytes(1000);
  const written = await putImmutableStream(store, 'media/f.bin', () => streamOf(bytes).stream, options(bytes));
  assert.equal(written.created, true);
});

test('an answer that fails part way still counts the bytes that arrived', async () => {
  const metrics = createStoreMetrics();
  const fetch = async (request) => {
    if (request.url.includes('/_probe/')) return new Response('', { status: 200, headers: { etag: '"p"' } });
    await request.arrayBuffer();
    let pulls = 0;
    const body = new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(new Uint8Array(42));
        else controller.error(new Error('reset'));
      },
    });
    return new Response(body, { status: 500 });
  };
  const bytes = Buffer.from('z');
  const store = storeOver(fetch, { metrics });
  await store.putStreamCreateOnly('media/g.bin', streamOf(bytes).stream, options(bytes)).catch(() => {});
  const { bytes: moved } = metrics.snapshot();
  assert.equal(moved.down, 42);
});

/** A fake endpoint that checks x-amz-checksum-sha256 (as SeaweedFS does), recording whether each PUT carried one. */
function checkingStore({ checks }) {
  const fake = fakeS3();
  const carried = [];
  const fetch = async (request) => {
    const checksum = request.headers.get('x-amz-checksum-sha256');
    if (request.method !== 'PUT' || !checksum) return fake.fetch(request);
    const body = Buffer.from(await request.arrayBuffer());
    carried.push(new URL(request.url).pathname);
    const matches = createHash('sha256').update(body).digest('base64') === checksum;
    if (checks && !matches) return new Response('<Error><Code>BadDigest</Code></Error>', { status: 400 });
    return fake.fetch(new Request(request.url, { method: 'PUT', headers: request.headers, body }));
  };
  return { store: createS3Store({ ...fake.options, fetch }), carried, fake };
}

test('the checksum header goes only to a store that checks it (decided once, by a probe under _probe/)', async () => {
  const bytes = randomBytes(2000);
  const checking = checkingStore({ checks: true });
  await checking.store.putStreamCreateOnly('media/h.bin', streamOf(bytes).stream, options(bytes));
  await checking.store.putStreamCreateOnly('media/i.bin', streamOf(bytes).stream, options(bytes));
  const realPuts = checking.carried.filter((pathname) => !pathname.includes('/_probe/'));
  assert.equal(checking.carried.length - realPuts.length, 1, 'one probe');
  assert.equal(realPuts.length, 2, 'every streamed PUT carries the checksum');
  const ignoring = checkingStore({ checks: false });
  await ignoring.store.putStreamCreateOnly('media/j.bin', streamOf(bytes).stream, options(bytes));
  assert.ok(
    ignoring.carried.every((pathname) => pathname.includes('/_probe/')),
    'only the probe carried one',
  );
  assert.deepEqual(
    [...ignoring.fake.objects.keys()].filter((key) => key.startsWith('_probe/')),
    [],
    'probe removed',
  );
});

/** A store whose probe PUTs are answered from `answers` (then BadDigest); every PUT's checksum header is recorded. */
function probedStore(answers) {
  const fake = fakeS3();
  const seen = { probes: 0, checksums: [] };
  const fetch = async (request) => {
    const isProbe = request.method === 'PUT' && request.url.includes('/_probe/');
    if (!isProbe && request.method === 'PUT') seen.checksums.push(request.headers.get('x-amz-checksum-sha256'));
    if (!isProbe) return fake.fetch(request);
    seen.probes += 1;
    await request.arrayBuffer();
    const [status, code] = answers.shift() ?? [400, 'BadDigest'];
    return new Response(`<Error><Code>${code}</Code></Error>`, { status });
  };
  const store = createS3Store({ ...fake.options, fetch });
  const write = (name, bytes) => store.putStreamCreateOnly(`media/${name}.bin`, streamOf(bytes).stream, options(bytes));
  return { store, seen, write };
}

test('the checksum probe: one for concurrent first writes; a throttled or timed out probe decides nothing', async () => {
  const bytes = randomBytes(500);
  const answers = [
    [503, 'ServiceUnavailable'],
    [408, 'RequestTimeout'],
    [400, 'RequestTimeout'],
  ];
  const { seen, write } = probedStore(answers);
  for (const name of ['first', 'second', 'third']) assert.equal((await write(name, bytes)).status, 'created');
  assert.equal(seen.probes, 3, 'each inconclusive answer is asked again');
  assert.deepEqual(seen.checksums, [null, null, null], 'undecided: no header');
  const concurrent = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((name) => write(name, bytes)));
  assert.deepEqual(
    concurrent.map((result) => result.status),
    Array(5).fill('created'),
  );
  assert.equal(seen.probes, 4, 'one probe shared by five concurrent writes');
  const expected = createHash('sha256').update(bytes).digest('base64');
  assert.deepEqual(seen.checksums.slice(3), Array(5).fill(expected), 'decided: every write carries the checksum');
});

test('an invalidation of the store forgets the checksum decision', async () => {
  const bytes = randomBytes(500);
  const { store, seen, write } = probedStore([[400, 'InvalidArgument']]);
  await write('before', bytes);
  assert.deepEqual([seen.probes, seen.checksums], [1, [null]], 'the store refuses the header: not sent');
  invalidateStoreCapabilities(store);
  await write('after', bytes);
  assert.equal(seen.probes, 2, 'asked again');
  assert.equal(seen.checksums.at(-1), createHash('sha256').update(bytes).digest('base64'));
});
