// How many bytes an S3 store's streamed GET carries (packages/versioned-repository/src/store/s3-streams.ts) when
// the bucket leaves out Content-Length: from Content-Range for a part, from a HEAD for a whole object, and an
// explicit failure when neither tells. And the origin over such a store still serves the whole file.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { after, test } from 'node:test';

import { startOrigin, storeAssetStreams } from '@foliwake/origin/server';
import { StoreError } from '@foliwake/versioned-repository/store';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';
import { releaseObjects } from '../origin-streaming/fake-s3.mjs';

const BYTES = Buffer.from('abc');
const KEY = `media/${createHash('sha256').update(BYTES).digest('hex')}.bin`;
const servers = [];
after(() => servers.forEach((server) => server.close()));

/** A bucket that answers GET without Content-Length; `headLength`: what its HEAD says (null: nothing). */
function bucketWithoutLength({ headLength = String(BYTES.length), records = {}, assetEtag } = {}) {
  const heads = [];
  const fetchImpl = async (input, init = {}) => {
    const request = new Request(input, init);
    const key = decodeURIComponent(new URL(request.url).pathname.split('/').slice(2).join('/'));
    if (key in records) return new Response(records[key], { status: 200, headers: { etag: '"r"' } });
    if (request.method === 'HEAD') {
      heads.push(key);
      const length = headLength === null ? {} : { 'content-length': headLength };
      // The HEAD describes the same version as the GET: the same ETag (s3-streams.ts).
      return new Response(null, { status: 200, headers: { ...length, etag: '"t"' } });
    }
    const range = request.headers.get('range');
    if (range === 'bytes=1-2') {
      const headers = { 'content-range': `bytes 1-2/${BYTES.length}`, etag: '"t"' };
      return new Response(BYTES.subarray(1), { status: 206, headers });
    }
    const withLength = { 'content-length': String(BYTES.length) };
    if (assetEtag === undefined) return new Response(BYTES, { status: 200, headers: { etag: '"t"' } });
    return new Response(BYTES, {
      status: 200,
      headers: assetEtag === null ? withLength : { ...withLength, etag: assetEtag },
    });
  };
  const options = { endpoint: 'http://s3.test', bucket: 'test', accessKeyId: 'k', secretAccessKey: 's' };
  return { store: createS3Store({ ...options, fetch: fetchImpl }), heads };
}

async function bytesOf(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test('a whole object without Content-Length: its size from a HEAD', async () => {
  const { store, heads } = bucketWithoutLength();
  const opened = await store.getStream(KEY);
  assert.equal(opened.size, BYTES.length);
  assert.deepEqual(await bytesOf(opened.stream), BYTES);
  assert.deepEqual(heads, [KEY]);
});

test('a part without Content-Length: its length from Content-Range, no HEAD', async () => {
  const { store, heads } = bucketWithoutLength();
  const opened = await store.getStream(KEY, { range: 'bytes=1-2' });
  assert.equal(opened.size, 2);
  assert.equal(opened.contentRange, `bytes 1-2/${BYTES.length}`);
  assert.deepEqual(await bytesOf(opened.stream), BYTES.subarray(1));
  assert.deepEqual(heads, []);
});

test('when neither the GET nor a HEAD says how many bytes, the read fails explicitly', async () => {
  const { store } = bucketWithoutLength({ headLength: null });
  const isUnavailable = (error) => error instanceof StoreError && error.kind === 'unavailable';
  await assert.rejects(store.getStream(KEY), isUnavailable, 'never a silent wrong size');
});

test('the origin over such a store serves the whole file', async () => {
  const { objects } = releaseObjects({ mediaKeys: [KEY] });
  const records = Object.fromEntries(Object.entries(objects).map(([key, { bytes }]) => [key, bytes]));
  const { store } = bucketWithoutLength({ records });
  const server = await startOrigin({ port: 0, log() {}, store, assetStreams: storeAssetStreams(store) });
  servers.push(server);
  const body = await new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: server.address().port, path: `/${KEY}` }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks) }));
      })
      .on('error', reject);
  });
  assert.equal(body.status, 200);
  assert.deepEqual(body.bytes, BYTES);
});

/**
 * A bucket whose GET answers `get()` and whose HEAD answers `head()`; `cancelled` counts cancelled GET bodies.
 * `failCancel`: a cancel of a GET body rejects, as a broken connection's can.
 */
function bucketAnswering({ get, head, failCancel = false }) {
  const state = { cancelled: 0 };
  const bodyOf = (bytes) =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
      cancel() {
        state.cancelled += 1;
        if (failCancel) throw new Error('cancel failed');
      },
    });
  const fetchImpl = async (input, init = {}) => {
    const request = new Request(input, init);
    if (request.method === 'HEAD') return head();
    const { status, headers, bytes } = get();
    return new Response(bodyOf(bytes), { status, headers });
  };
  const options = { endpoint: 'http://s3.test', bucket: 'test', accessKeyId: 'k', secretAccessKey: 's' };
  return { store: createS3Store({ ...options, fetch: fetchImpl, throttleRetries: 0 }), state };
}

const INCONSISTENT_PARTS = [
  ['an end past the total', { 'content-range': 'bytes 4-5/3' }],
  ['a total that is not a number', { 'content-range': 'bytes 0-1/garbage' }],
  ['a Content-Length that disagrees', { 'content-range': 'bytes 0-1/3', 'content-length': '3' }],
  ['an end before the start', { 'content-range': 'bytes 2-1/3' }],
  ['no Content-Range at all', {}],
  ['an unknown total', { 'content-range': 'bytes 0-1/*' }],
  ['other bytes than were asked for', { 'content-range': 'bytes 1-2/3', 'content-length': '2' }],
];

for (const [what, headers] of INCONSISTENT_PARTS) {
  test(`a 206 with ${what} is refused and its body cancelled`, async () => {
    const get = () => ({ status: 206, headers, bytes: BYTES.subarray(0, 2) });
    const { store, state } = bucketAnswering({ get, head: () => new Response(null, { status: 200 }) });
    const isUnavailable = (error) => error instanceof StoreError && error.kind === 'unavailable';
    await assert.rejects(store.getStream(KEY, { range: 'bytes=0-1' }), isUnavailable);
    assert.equal(state.cancelled, 1);
  });
}

test('a whole GET without its length whose HEAD fails: the GET body is cancelled, the HEAD error kept', async () => {
  const get = () => ({ status: 200, headers: {}, bytes: BYTES });
  const answers = [
    ['a HEAD without Content-Length', () => new Response(null, { status: 200 }), /did not say the object's size/],
    ['a HEAD that is refused', () => new Response('<Error><Code>InternalError</Code></Error>', { status: 500 }), /500/],
  ];
  for (const [what, head, message] of answers) {
    const { store, state } = bucketAnswering({ get, head, failCancel: true });
    const isHeadError = (error) =>
      error instanceof StoreError && error.kind === 'unavailable' && message.test(error.message);
    await assert.rejects(store.getStream(KEY), isHeadError, what);
    assert.equal(state.cancelled, 1, what);
  }
});

test('a part with a mixed-case unit is read', async () => {
  const headers = { 'content-range': `Bytes 0-1/${BYTES.length}`, 'content-length': '2' };
  const { store } = bucketAnswering({ get: () => ({ status: 206, headers, bytes: BYTES.subarray(0, 2) }) });
  const opened = await store.getStream(KEY, { range: 'bytes=0-1' });
  assert.equal(opened.size, 2);
  assert.deepEqual(await bytesOf(opened.stream), BYTES.subarray(0, 2));
});

test('a 416 names the size; else a HEAD does, and the result says which; an object gone by then is missing; junk is not a size', async () => {
  const unsatisfied = (headers) => () => ({ status: 416, headers, bytes: new Uint8Array(0) });
  const headOf = (status, length) => () => new Response(null, { status, headers: { 'content-length': length } });
  const fromHead = { status: 'unsatisfiable', totalSize: 3, totalFrom: 'metadata' };
  const cases = [
    [
      'named',
      unsatisfied({ 'content-range': 'bytes */3' }),
      headOf(404, '0'),
      { status: 'unsatisfiable', totalSize: 3, totalFrom: 'refusal' },
    ],
    ['not named', unsatisfied({}), headOf(200, '3'), fromHead],
    ['junk', unsatisfied({ 'content-range': 'junk/99' }), headOf(200, '3'), fromHead],
    ['gone', unsatisfied({}), headOf(404, '0'), { status: 'missing' }],
  ];
  for (const [what, get, head, expected] of cases) {
    const { store } = bucketAnswering({ get, head });
    assert.deepEqual(await store.getStream(KEY, { range: 'bytes=9-' }), expected, what);
  }
});

test('a Content-Length that is not a byte count is refused, on a GET and on the HEAD after a 416', async () => {
  const isUnavailable = (error) => error instanceof StoreError && error.kind === 'unavailable';
  for (const length of ['abc', '-1', '9007199254740993', '1e2']) {
    const whole = bucketAnswering({
      get: () => ({ status: 200, headers: { 'content-length': length }, bytes: BYTES }),
    });
    await assert.rejects(whole.store.getStream(KEY), isUnavailable, `GET ${length}`);
    const get = () => ({ status: 416, headers: {}, bytes: new Uint8Array(0) });
    const head = () => new Response(null, { status: 200, headers: { 'content-length': length } });
    const after416 = bucketAnswering({ get, head });
    await assert.rejects(after416.store.getStream(KEY, { range: 'bytes=9-' }), isUnavailable, `HEAD ${length}`);
  }
});

test("a 416 for a range the size can satisfy is the store's error, named or from a HEAD", async () => {
  const isUnavailable = (error) => error instanceof StoreError && error.kind === 'unavailable';
  const head = () => new Response(null, { status: 200, headers: { 'content-length': '3' } });
  for (const headers of [{ 'content-range': 'bytes */3' }, {}]) {
    const { store } = bucketAnswering({ get: () => ({ status: 416, headers, bytes: new Uint8Array(0) }), head });
    await assert.rejects(store.getStream(KEY, { range: 'bytes=0-1' }), isUnavailable, JSON.stringify(headers));
  }
});

function statusOf(port, path) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      })
      .on('error', reject);
  });
}

test('a store that sends no ETag is refused on the streamed path as on the whole read (503 both)', async () => {
  const { objects } = releaseObjects({ mediaKeys: [KEY] });
  const records = Object.fromEntries(Object.entries(objects).map(([key, { bytes }]) => [key, bytes]));
  for (const assetEtag of [null, '']) {
    const { store } = bucketWithoutLength({ records, assetEtag });
    const streamed = await startOrigin({ port: 0, log() {}, store, assetStreams: storeAssetStreams(store) });
    const whole = await startOrigin({ port: 0, log() {}, store });
    servers.push(streamed, whole);
    const label = JSON.stringify(assetEtag);
    assert.equal(await statusOf(whole.address().port, `/${KEY}`), 503, `whole read, ETag ${label}`);
    assert.equal(await statusOf(streamed.address().port, `/${KEY}`), 503, `streamed, ETag ${label}`);
  }
});
