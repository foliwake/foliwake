// The largest code or media file a Worker delivers: readLimits.maxAssetBytes, set by MAX_ASSET_BYTES.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';

import { WORKER_READ_LIMITS, startOrigin } from '@foliwake/origin/server';
import { compileGlob } from '@foliwake/release-formats/query';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';
import { assetFromCache } from '../../packages/worker-origin/src/asset-response.js';
import { deliveryReadLimits } from '../../packages/worker-origin/src/read-limits-config.js';
import { fakeS3, generatedHash, releaseObjects } from '../origin-streaming/fake-s3.mjs';

const MEBIBYTE = 1024 * 1024;
const CEILING = 1000;
const LIMITS = { ...WORKER_READ_LIMITS, maxAssetBytes: CEILING };

const servers = [];
after(() => servers.forEach((server) => server.close()));

function mediaKeyOfSize(size) {
  return `media/${generatedHash(size)}.bin`;
}

function siteWithMedia(size) {
  const key = mediaKeyOfSize(size);
  const { objects } = releaseObjects({ mediaKeys: [key] });
  objects[key] = { size };
  return { key, objects };
}

function streamsOf(store) {
  return {
    head: (key) => store.head(key),
    open: (key, range) => store.getStream(key, { range }),
  };
}

function storeOver(objects) {
  const fake = fakeS3({ objects });
  const store = createS3Store({ endpoint: 'http://s3.test', bucket: 'test', region: 'auto', accessKeyId: 'k', secretAccessKey: 's', fetch: fake.fetchImpl });
  return { store, counters: fake.counters };
}

async function originWith(objects, extra = {}) {
  const { store, counters } = storeOver(objects);
  const logged = [];
  const options = { port: 0, log: (line) => logged.push(line), store, channel: 'live', assetStreams: streamsOf(store), readLimits: LIMITS };
  const server = await startOrigin({ ...options, ...extra });
  servers.push(server);
  return { port: server.address().port, counters, logged };
}

function request(port, pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

function recordingCache(found = null) {
  const stored = [];
  return {
    stored,
    match: async () => found,
    put: (key) => stored.push(key),
    putFromStream: (key) => stored.push(key),
  };
}

function assertRefused(response) {
  assert.equal(response.status, 503);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers.etag, undefined);
  assert.equal(response.headers['content-range'], undefined);
}

function assertNoBytesOf(counters, key) {
  assert.equal(counters.bytesGenerated, 0);
  assert.equal(counters.gets.includes(key), false, 'its bytes were never asked for');
}

for (const size of [CEILING - 1, CEILING]) {
  test(`a file of ${size} bytes, with a ceiling of ${CEILING}, is served`, async () => {
    const { key, objects } = siteWithMedia(size);
    const { port } = await originWith(objects);
    const got = await request(port, `/${key}`);
    assert.equal(got.status, 200);
    assert.equal(got.body.length, size);
    assert.equal((await request(port, `/${key}`, { method: 'HEAD' })).status, 200);
    const range = await request(port, `/${key}`, { headers: { Range: 'bytes=0-9' } });
    assert.equal(range.status, 206);
    assert.equal(range.body.length, 10);
  });
}

test('over the ceiling, a GET is a 503 that is not cached, logged with the key, with no byte asked for', async () => {
  const { key, objects } = siteWithMedia(CEILING + 1);
  const cache = recordingCache();
  const { port, counters, logged } = await originWith(objects, { responseCache: cache });
  assertRefused(await request(port, `/${key}`));
  assertNoBytesOf(counters, key);
  assert.deepEqual(cache.stored, []);
  assert.ok(logged.some((line) => line.includes(key) && line.includes(String(CEILING + 1))), logged.join());
});

test('HEAD agrees with GET, and reads no bytes', async () => {
  const { key, objects } = siteWithMedia(CEILING + 1);
  const cache = recordingCache();
  const { port, counters, logged } = await originWith(objects, { responseCache: cache });
  const head = await request(port, `/${key}`, { method: 'HEAD' });
  const get = await request(port, `/${key}`);
  assertRefused(head);
  assert.equal(head.status, get.status);
  assert.equal(head.headers['content-type'], get.headers['content-type']);
  assertNoBytesOf(counters, key);
  assert.deepEqual(cache.stored, []);
  assert.ok(logged.some((line) => line.includes(key)));
});

test('a code file over the ceiling is refused too', async () => {
  const size = CEILING + 1;
  const { objects, code } = releaseObjects({ codeFiles: { 'big.js': `sha256:${generatedHash(size)}` } });
  const key = `code/${code}/big.js`;
  objects[key] = { size };
  const { port, counters } = await originWith(objects);
  assertRefused(await request(port, `/${key}`));
  assertRefused(await request(port, `/${key}`, { method: 'HEAD' }));
  assertRefused(await request(port, `/${key}`, { headers: { Range: 'bytes=0-9' } }));
  assert.equal(counters.bytesGenerated, 0);
});

const REFUSED_RANGES = {
  'one range': { Range: 'bytes=0-9' },
  'a suffix': { Range: 'bytes=-10' },
  'beyond the end': { Range: `bytes=${CEILING * 2}-` },
};

for (const [name, headers] of Object.entries(REFUSED_RANGES)) {
  test(`a range on a file over the ceiling is refused: ${name}`, async () => {
    const { key, objects } = siteWithMedia(CEILING + 1);
    const { port, counters } = await originWith(objects);
    assertRefused(await request(port, `/${key}`, { headers }));
    assert.equal(counters.bytesGenerated, 0, 'nothing of it read');
  });
}

test('a refused range releases what the store opened', async () => {
  const { key, objects } = siteWithMedia(CEILING + 1);
  const { port, counters } = await originWith(objects);
  await request(port, `/${key}`, { headers: { Range: 'bytes=0-9' } });
  assert.equal(counters.cancelled, 1);
  assert.deepEqual(counters.heads, [], 'the size came from the answer to the range');
});

test('forms of Range that are not honoured end up as the whole file, and are refused as that', async () => {
  const { key, objects } = siteWithMedia(CEILING + 1);
  const { port, counters } = await originWith(objects);
  assertRefused(await request(port, `/${key}`, { headers: { Range: 'bytes=0-1,3-4' } }));
  assertRefused(await request(port, `/${key}`, { headers: { Range: 'bytes=0-1', 'If-Range': '"other"' } }));
  assertNoBytesOf(counters, key);
});

test('a range beyond the end of a file within the ceiling is still 416', async () => {
  const { key, objects } = siteWithMedia(CEILING);
  const { port } = await originWith(objects);
  const answer = await request(port, `/${key}`, { headers: { Range: `bytes=${CEILING * 2}-` } });
  assert.equal(answer.status, 416);
  assert.equal(answer.headers['content-range'], `bytes */${CEILING}`);
});

function streamsAnsweringRange(store, answer) {
  return { ...streamsOf(store), open: async () => answer };
}

function rangeAnswer(contentRange, size, onCancel) {
  const stream = new ReadableStream({ cancel: onCancel });
  return { status: 'ok', stream, size, token: null, contentRange, contentType: null };
}

test('a store that does not state the whole size of a range is asked for it', async () => {
  const { key, objects } = siteWithMedia(CEILING + 1);
  const { store, counters } = storeOver(objects);
  let cancelled = 0;
  const answer = rangeAnswer('bytes 0-9/*', 10, () => { cancelled += 1; });
  const { port } = await originWith(objects, { assetStreams: streamsAnsweringRange(store, answer) });
  assertRefused(await request(port, `/${key}`, { headers: { Range: 'bytes=0-9' } }));
  assert.deepEqual(counters.heads, [key]);
  assert.equal(cancelled, 1);
});

test('a store that ignores a range answers with the whole size, and that is refused', async () => {
  const { key, objects } = siteWithMedia(CEILING + 1);
  const { store } = storeOver(objects);
  let cancelled = 0;
  const answer = rangeAnswer(null, CEILING + 1, () => { cancelled += 1; });
  const { port } = await originWith(objects, { assetStreams: streamsAnsweringRange(store, answer) });
  assertRefused(await request(port, `/${key}`, { headers: { Range: 'bytes=0-9' } }));
  assert.equal(cancelled, 1);
});

test('eligibility comes first: an ineligible file over the ceiling is an ordinary 404, its size never asked', async () => {
  const { key, objects } = siteWithMedia(CEILING + 1);
  const { objects: others } = releaseObjects({ mediaKeys: [] });
  const { port, counters, logged } = await originWith({ ...others, [key]: objects[key] });
  const absentKey = `media/${'b'.repeat(64)}.bin`;
  for (const options of [{}, { method: 'HEAD' }, { headers: { Range: 'bytes=0-9' } }]) {
    const prepared = await request(port, `/${key}`, options);
    const absent = await request(port, `/${absentKey}`, options);
    assert.equal(prepared.status, 404);
    assert.equal(prepared.headers['cache-control'], absent.headers['cache-control']);
    assert.deepEqual(prepared.body, absent.body);
  }
  assert.deepEqual(counters.heads, []);
  assert.equal(counters.gets.includes(key), false);
  assert.equal(logged.some((line) => line.includes(key)), false);
});

test('an emergency-denied file over the ceiling is 403, its size never asked', async () => {
  const { key, objects } = siteWithMedia(CEILING + 1);
  const access = { verifyToken: async () => false, emergencyDeny: [compileGlob('/media/**')] };
  const { port, counters } = await originWith(objects, { access });
  assert.equal((await request(port, `/${key}`)).status, 403);
  assert.deepEqual(counters.heads, []);
  assert.equal(counters.gets.includes(key), false);
});

test('a matching If-None-Match over the ceiling is still 304, with no read: the reader has the file', async () => {
  const { key, objects } = siteWithMedia(CEILING + 1);
  const { port, counters } = await originWith(objects);
  const etag = `"${key.slice('media/'.length, -'.bin'.length)}"`;
  const answer = await request(port, `/${key}`, { headers: { 'If-None-Match': etag } });
  assert.equal(answer.status, 304);
  assert.deepEqual(counters.heads, []);
  assertNoBytesOf(counters, key);
});

function cachedEntryOf(size, onCancel) {
  const body = new ReadableStream({ cancel: onCancel });
  return { status: 200, headers: { 'Content-Length': size }, body, freshUntil: null, closed: false, tags: [] };
}

test('an entry cached before the ceiling was lowered is released and refused, as its range would be', async () => {
  const { key, objects } = siteWithMedia(CEILING + 1);
  let cancelled = 0;
  const cache = recordingCache(cachedEntryOf(CEILING + 1, () => { cancelled += 1; }));
  const { port, counters } = await originWith(objects, { responseCache: cache });
  assertRefused(await request(port, `/${key}`));
  assert.equal(cancelled, 1);
  assertNoBytesOf(counters, key);
});

function workerCacheFinding(size) {
  const body = new ReadableStream({ start: (controller) => controller.close() });
  const entry = { headers: { 'Content-Length': size }, freshUntil: null, closed: false };
  return { lookup: async () => ({ response: new Response(body), entry }) };
}

async function workerHit(size, maxAssetBytes) {
  const pathname = `/media/${'a'.repeat(64)}.bin`;
  const options = { site: 's', edgeCache: workerCacheFinding(size), isEmergencyDenied: () => false, maxAssetBytes };
  return assetFromCache(new Request(`https://example.test${pathname}`), pathname, options);
}

test('the Worker answers a hit within the ceiling, and hands one over it to the origin', async () => {
  assert.equal((await workerHit(CEILING, CEILING)).status, 200);
  assert.equal(await workerHit(CEILING + 1, CEILING), null);
});

test('without readLimits there is no ceiling, and no store request more than before', async () => {
  const size = CEILING + 1;
  const { key, objects } = siteWithMedia(size);
  const { port, counters } = await originWith(objects, { readLimits: null });
  const got = await request(port, `/${key}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.length, size);
  assert.deepEqual(counters.heads, []);
  assert.equal((await request(port, `/${key}`, { headers: { Range: 'bytes=0-9' } })).status, 206);
  assert.deepEqual(counters.heads, []);
});

test('without assetStreams an asset is read whole, whatever its size, as a Docker origin does', async () => {
  const size = CEILING + 1;
  const { key, objects } = siteWithMedia(size);
  const { port, counters } = await originWith(objects, { assetStreams: null, readLimits: null });
  const got = await request(port, `/${key}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.length, size);
  assert.deepEqual(counters.heads, []);
});

test('the default is 100 MiB, and a file exactly that size is within it', async () => {
  assert.equal(deliveryReadLimits(undefined).maxAssetBytes, 100 * MEBIBYTE);
  assert.equal(WORKER_READ_LIMITS.maxAssetBytes, 100 * MEBIBYTE);
  const fileOf = (size) => {
    const key = `media/${'c'.repeat(64)}.bin`;
    const { objects } = releaseObjects({ mediaKeys: [key] });
    objects[key] = { size };
    return { key, objects };
  };
  const at = fileOf(100 * MEBIBYTE);
  const within = await originWith(at.objects, { readLimits: deliveryReadLimits(undefined) });
  assert.equal((await request(within.port, `/${at.key}`, { method: 'HEAD' })).status, 200);
  const over = fileOf(100 * MEBIBYTE + 1);
  const beyond = await originWith(over.objects, { readLimits: deliveryReadLimits(undefined) });
  assertRefused(await request(beyond.port, `/${over.key}`, { method: 'HEAD' }));
});

test('MAX_ASSET_BYTES overrides the ceiling, and leaves the other limits alone', async () => {
  const size = CEILING + 1;
  const { key, objects } = siteWithMedia(size);
  const raised = deliveryReadLimits(String(size));
  assert.equal(raised.maxObjectBytes, WORKER_READ_LIMITS.maxObjectBytes);
  const within = await originWith(objects, { readLimits: raised });
  assert.equal((await request(within.port, `/${key}`)).status, 200);
  const lowered = await originWith(objects, { readLimits: deliveryReadLimits(size - 1) });
  assertRefused(await request(lowered.port, `/${key}`));
});

for (const bad of ['', '0', '-1', '1.5', 'lots', 0, null]) {
  test(`MAX_ASSET_BYTES of ${JSON.stringify(bad)} is refused, not taken as no ceiling`, () => {
    assert.throws(() => deliveryReadLimits(bad), /MAX_ASSET_BYTES/);
  });
}
