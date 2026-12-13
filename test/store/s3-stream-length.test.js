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
function bucketWithoutLength({ headLength = String(BYTES.length), records = {} } = {}) {
  const heads = [];
  const fetchImpl = async (input, init = {}) => {
    const request = new Request(input, init);
    const key = decodeURIComponent(new URL(request.url).pathname.split('/').slice(2).join('/'));
    if (key in records) return new Response(records[key], { status: 200, headers: { etag: '"r"' } });
    if (request.method === 'HEAD') {
      heads.push(key);
      return new Response(null, { status: 200, headers: headLength === null ? {} : { 'content-length': headLength } });
    }
    const range = request.headers.get('range');
    if (range === 'bytes=1-2') {
      const headers = { 'content-range': `bytes 1-2/${BYTES.length}`, etag: '"t"' };
      return new Response(BYTES.subarray(1), { status: 206, headers });
    }
    return new Response(BYTES, { status: 200, headers: { etag: '"t"' } });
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
    http.get({ host: '127.0.0.1', port: server.address().port, path: `/${KEY}` }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
  assert.equal(body.status, 200);
  assert.deepEqual(body.bytes, BYTES);
});
