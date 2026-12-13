// Code and media as streams: what the Worker's origin does, and what it costs in memory.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createReadBroker, ReadRefused } from '@foliwake/origin/read-broker';
import { startOrigin } from '@foliwake/origin/server';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';
import { fakeS3, generatedHash, releaseObjects } from './fake-s3.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FILE_BYTES = Buffer.from('0123456789abcdefghij');
const MEDIA_HASH = createHash('sha256').update(FILE_BYTES).digest('hex');
const MEDIA_KEY = `media/${MEDIA_HASH}.bin`;

const servers = [];
after(() => servers.forEach((server) => server.close()));

function s3Over(objects) {
  const fake = fakeS3({ objects });
  const store = createS3Store({ endpoint: 'http://s3.test', bucket: 'test', region: 'auto', accessKeyId: 'k', secretAccessKey: 's', fetch: fake.fetchImpl });
  return { store, counters: fake.counters };
}

function streamsOf(store) {
  return {
    head: (key) => store.head(key),
    open: (key, range) => store.getStream(key, { range }),
  };
}

async function originWith(objects, extra = {}) {
  const { store, counters } = s3Over(objects);
  const server = await startOrigin({ port: 0, log() {}, store, channel: 'live', assetStreams: streamsOf(store), ...extra });
  servers.push(server);
  return { port: server.address().port, store, counters };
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

function smallSite() {
  const { objects } = releaseObjects({ mediaKeys: [MEDIA_KEY] });
  objects[MEDIA_KEY] = { bytes: FILE_BYTES };
  return objects;
}

function recordingCache() {
  const puts = [];
  const copies = [];
  return {
    puts,
    copies,
    match: async () => null,
    put: (key, entry) => puts.push({ key, entry }),
    putFromStream: (key, entry, openBody) => copies.push({ key, entry, openBody }),
  };
}

test('a whole file arrives with the headers of a read file', async () => {
  const { port } = await originWith(smallSite(), { streamLengthHeader: true });
  const response = await request(port, `/${MEDIA_KEY}`);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, FILE_BYTES);
  assert.equal(response.headers['content-length'], String(FILE_BYTES.length));
  assert.equal(response.headers.etag, `"${MEDIA_HASH}"`);
  assert.equal(response.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['accept-ranges'], 'bytes');
  assert.equal(response.headers['x-stream-length'], String(FILE_BYTES.length), 'for the Worker to restore');
});

test('a runtime that keeps Content-Length (Node, a Docker origin) is not sent X-Stream-Length', async () => {
  const { port } = await originWith(smallSite());
  const response = await request(port, `/${MEDIA_KEY}`);
  assert.equal(response.headers['content-length'], String(FILE_BYTES.length));
  assert.equal(response.headers['x-stream-length'], undefined);
});

test('the ETag of a streamed code file is the digest its code release lists, the hash of its bytes', async () => {
  const bytes = Buffer.from('body { color: red }');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const { objects, code } = releaseObjects({ codeFiles: { 'a.css': `sha256:${hash}` } });
  objects[`code/${code}/a.css`] = { bytes };
  const { port } = await originWith(objects);
  const response = await request(port, `/code/${code}/a.css`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.etag, `"${hash}"`);
  assert.equal(response.headers['content-type'], 'text/css; charset=utf-8');
  assert.deepEqual(response.body, bytes);
});

test('HEAD reads no bytes and hashes nothing, and leaves nothing to cache', async () => {
  const cache = recordingCache();
  const { port, counters } = await originWith(smallSite(), { responseCache: cache });
  const response = await request(port, `/${MEDIA_KEY}`, { method: 'HEAD' });
  assert.equal(response.status, 200);
  assert.equal(response.headers['content-length'], String(FILE_BYTES.length));
  assert.equal(response.headers.etag, `"${MEDIA_HASH}"`);
  assert.deepEqual(counters.heads, [MEDIA_KEY]);
  assert.equal(counters.gets.includes(MEDIA_KEY), false, 'the object itself was not read');
  assert.equal(cache.puts.length + cache.copies.length, 0);
});

test('a matching If-None-Match reads nothing of the file', async () => {
  const { port, counters } = await originWith(smallSite());
  const response = await request(port, `/${MEDIA_KEY}`, { headers: { 'If-None-Match': `"${MEDIA_HASH}"` } });
  assert.equal(response.status, 304);
  assert.equal(response.headers['content-length'], undefined);
  assert.equal(counters.gets.includes(MEDIA_KEY), false);
  assert.deepEqual(counters.heads, []);
});

test('one range is answered 206 and never stored', async () => {
  const cache = recordingCache();
  const { port } = await originWith(smallSite(), { responseCache: cache });
  const response = await request(port, `/${MEDIA_KEY}`, { headers: { Range: 'bytes=2-5' } });
  assert.equal(response.status, 206);
  assert.equal(response.body.toString(), '2345');
  assert.equal(response.headers['content-range'], `bytes 2-5/${FILE_BYTES.length}`);
  assert.equal(response.headers['content-length'], '4');
  assert.equal(cache.puts.length + cache.copies.length, 0, 'no stored 206');
});

test('suffix and open-ended ranges are honoured', async () => {
  const { port } = await originWith(smallSite());
  const suffix = await request(port, `/${MEDIA_KEY}`, { headers: { Range: 'bytes=-3' } });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.body.toString(), 'hij');
  const openEnded = await request(port, `/${MEDIA_KEY}`, { headers: { Range: 'bytes=18-' } });
  assert.equal(openEnded.status, 206);
  assert.equal(openEnded.body.toString(), 'ij');
});

test('the range unit is case-insensitive: the store is asked in the normalized form', async () => {
  // The fake bucket reads only the lowercase form, as some stores do.
  const { port } = await originWith(smallSite());
  const response = await request(port, `/${MEDIA_KEY}`, { headers: { Range: 'Bytes=0-1' } });
  assert.equal(response.status, 206);
  assert.equal(response.body.toString(), '01');
});

test('several ranges, or a form that is not one range, get the whole file', async () => {
  const { port } = await originWith(smallSite());
  for (const range of ['bytes=0-1,4-5', 'items=0-1', 'bytes=abc', 'bytes=9-3']) {
    const response = await request(port, `/${MEDIA_KEY}`, { headers: { Range: range } });
    assert.equal(response.status, 200, range);
    assert.deepEqual(response.body, FILE_BYTES, range);
  }
});

test('a range beyond the end is 416, with the size', async () => {
  const { port } = await originWith(smallSite());
  const response = await request(port, `/${MEDIA_KEY}`, { headers: { Range: 'bytes=9999-' } });
  assert.equal(response.status, 416);
  assert.equal(response.headers['content-range'], `bytes */${FILE_BYTES.length}`);
  assert.equal(response.headers['cache-control'], 'no-store');
});

test('If-Range for another version gets the whole file; for this version, the range', async () => {
  const { port } = await originWith(smallSite());
  const other = await request(port, `/${MEDIA_KEY}`, { headers: { Range: 'bytes=0-1', 'If-Range': '"other"' } });
  assert.equal(other.status, 200);
  const same = await request(port, `/${MEDIA_KEY}`, { headers: { Range: 'bytes=0-1', 'If-Range': `"${MEDIA_HASH}"` } });
  assert.equal(same.status, 206);
});

test('HEAD ignores a range', async () => {
  const { port } = await originWith(smallSite());
  const response = await request(port, `/${MEDIA_KEY}`, { method: 'HEAD', headers: { Range: 'bytes=0-1' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers['content-length'], String(FILE_BYTES.length));
});

test('on a miss the cache gets a read of its own, offered once, and the response is not copied', async () => {
  const cache = recordingCache();
  const { port, counters } = await originWith(smallSite(), { responseCache: cache });
  const response = await request(port, `/${MEDIA_KEY}`);
  assert.deepEqual(response.body, FILE_BYTES);
  assert.equal(cache.puts.length, 0);
  assert.equal(cache.copies.length, 1);
  const [{ entry, openBody }] = cache.copies;
  assert.equal(entry.freshUntil, null);
  assert.equal(entry.closed, false);
  assert.equal(entry.headers['Content-Length'], FILE_BYTES.length);
  const readsBefore = counters.gets.filter((key) => key === MEDIA_KEY).length;
  const copied = Buffer.from(await new Response(await openBody()).arrayBuffer());
  assert.deepEqual(copied, FILE_BYTES);
  assert.equal(counters.gets.filter((key) => key === MEDIA_KEY).length, readsBefore + 1);
});

test('a cached stream is what a hit answers, and a hit it cannot use is released', async () => {
  const entryOf = (body) => ({ status: 200, headers: { ETag: `"${MEDIA_HASH}"`, 'Content-Length': FILE_BYTES.length }, body, freshUntil: null, closed: false, tags: [] });
  let cancelled = 0;
  const trackedStream = () => new ReadableStream({
    start(controller) {
      controller.enqueue(FILE_BYTES);
      controller.close();
    },
    cancel() {
      cancelled += 1;
    },
  });
  const cache = { match: async () => entryOf(trackedStream()), put() {} };
  const { port, counters } = await originWith(smallSite(), { responseCache: cache });
  const hit = await request(port, `/${MEDIA_KEY}`);
  assert.equal(hit.headers['x-cache'], 'HIT');
  assert.deepEqual(hit.body, FILE_BYTES);
  assert.equal(counters.gets.length, 0, 'a hit reads nothing');
  const notModified = await request(port, `/${MEDIA_KEY}`, { headers: { 'If-None-Match': `"${MEDIA_HASH}"` } });
  assert.equal(notModified.status, 304);
  assert.equal(cancelled, 1);
});

test('a slow reader holds the store back: only a little of a huge file is ever asked for', async () => {
  const size = 1024 * 1024 * 1024;
  const hugeKey = `media/${generatedHash(size)}.bin`;
  const { objects } = releaseObjects({ mediaKeys: [hugeKey] });
  objects[hugeKey] = { size };
  const { port, counters } = await originWith(objects);
  await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: `/${hugeKey}` }, (res) => {
      res.once('data', () => {
        res.pause();
        setTimeout(() => {
          const askedFor = counters.bytesGenerated;
          req.destroy();
          assert.ok(askedFor < 16 * 1024 * 1024, `${askedFor} bytes asked for while the reader waited`);
          resolve();
        }, 300);
      });
    });
    req.on('error', (error) => {
      if (error.code !== 'ECONNRESET') reject(error);
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(counters.cancelled, 1, 'a reader that left releases the store read');
});

test('an ineligible file reads no bytes and is 404; a store failure is an uncacheable 503', async () => {
  const { port, counters } = await originWith(smallSite());
  const ineligible = await request(port, `/media/${'b'.repeat(64)}.bin`);
  assert.equal(ineligible.status, 404);
  assert.equal(ineligible.headers['cache-control'], 'no-store');
  assert.equal(counters.gets.some((key) => key.startsWith('media/')), false);

  const objects = smallSite();
  delete objects[MEDIA_KEY];
  const broken = await originWith(objects);
  const failed = await request(broken.port, `/${MEDIA_KEY}`);
  assert.equal(failed.status, 503);
  assert.equal(failed.headers['cache-control'], 'no-store');
});

test('without the option, an asset is read whole and a range is ignored, as ever', async () => {
  const { store, counters } = s3Over(smallSite());
  const server = await startOrigin({ port: 0, log() {}, store, channel: 'live' });
  servers.push(server);
  const response = await request(server.address().port, `/${MEDIA_KEY}`, { headers: { Range: 'bytes=0-1' } });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, FILE_BYTES);
  assert.equal(response.headers['accept-ranges'], undefined);
  assert.equal(response.headers.etag, `"${createHash('sha256').update(FILE_BYTES).digest('hex')}"`);
  assert.ok(counters.gets.includes(MEDIA_KEY));
});

test('the option is taken on a preview listener too (docker-ranges.test.js serves a preview with it)', async () => {
  const { store } = s3Over({});
  const server = await startOrigin({ port: 0, log() {}, store, channel: 'preview', assetStreams: streamsOf(store) });
  servers.push(server);
  assert.ok(server.address().port > 0);
});

test('the broker streams code and media to anyone, and nothing else', async () => {
  const { store } = s3Over(smallSite());
  const verifyToken = async () => false;
  const broker = createReadBroker({ store, site: 'test', verifyToken });
  const facts = await broker.headAsset(MEDIA_KEY);
  assert.equal(facts.size, FILE_BYTES.length);
  const opened = await broker.openAsset(MEDIA_KEY, 'bytes=0-1');
  assert.equal(opened.contentRange, `bytes 0-1/${FILE_BYTES.length}`);
  await opened.stream.cancel();
  const refused = [
    `blobs/sha256/${MEDIA_HASH}`,
    `indexes/sha256/${MEDIA_HASH}`,
    'refs/live.json',
    `preview/${MEDIA_KEY}`,
    `media/../blobs/sha256/${MEDIA_HASH}`,
    'media/x%2fy.png',
  ];
  for (const key of refused) {
    await assert.rejects(broker.openAsset(key), ReadRefused, key);
    await assert.rejects(broker.headAsset(key), ReadRefused, key);
  }
});

// A file of several chunks with its last byte changed, or cut, or grown, under the name of its true hash.
const LONG_BYTES = Buffer.alloc(200 * 1024, 'x');
const LONG_HASH = createHash('sha256').update(LONG_BYTES).digest('hex');
const LONG_KEY = `media/${LONG_HASH}.bin`;

function siteWithLongFile(object) {
  const { objects } = releaseObjects({ mediaKeys: [LONG_KEY] });
  objects[LONG_KEY] = object;
  return objects;
}

function sameLengthCorruption() {
  const bytes = Buffer.from(LONG_BYTES);
  bytes[bytes.length - 1] = 121;
  return { bytes };
}

/** What a reader gets, whether or not the response ends properly. */
function readToTheEnd(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
      let received = 0;
      const finish = (ended) => resolve({ status: res.statusCode, headers: res.headers, received, ended });
      res.on('data', (chunk) => {
        received += chunk.length;
      });
      res.on('end', () => finish(true));
      res.on('error', () => finish(false));
    });
    req.on('error', reject);
  });
}

const CORRUPT_OBJECTS = {
  'the same length, another byte': sameLengthCorruption(),
  'cut short of the size it claims': { bytes: LONG_BYTES.subarray(0, 100 * 1024), size: LONG_BYTES.length },
};

for (const [name, object] of Object.entries(CORRUPT_OBJECTS)) {
  test(`a stream that is ${name} never ends properly, and the last of it is not sent`, async () => {
    const logged = [];
    const { port } = await originWith(siteWithLongFile(object), { log: (line) => logged.push(line) });
    const answer = await readToTheEnd(port, `/${LONG_KEY}`);
    assert.equal(answer.status, 200, 'the status had already gone');
    assert.equal(answer.ended, false, 'the reader sees a failed transfer');
    assert.ok(answer.received < LONG_BYTES.length, `${answer.received} bytes reached the reader`);
    assert.ok(logged.some((line) => line.includes(LONG_KEY)), 'the log names the file');
  });
}

test('a stream with more bytes than its size stops as soon as it goes over', async () => {
  const { port } = await originWith(siteWithLongFile({ bytes: Buffer.concat([LONG_BYTES, Buffer.from('more')]), size: LONG_BYTES.length }));
  const answer = await readToTheEnd(port, `/${LONG_KEY}`);
  assert.equal(answer.ended, false);
  assert.ok(answer.received < LONG_BYTES.length);
});

test('a good file of several chunks, and an empty one, arrive whole', async () => {
  const { port } = await originWith(siteWithLongFile({ bytes: LONG_BYTES }));
  const whole = await readToTheEnd(port, `/${LONG_KEY}`);
  assert.equal(whole.ended, true);
  assert.equal(whole.received, LONG_BYTES.length);

  const emptyKey = `media/${createHash('sha256').update('').digest('hex')}.bin`;
  const { objects } = releaseObjects({ mediaKeys: [emptyKey] });
  objects[emptyKey] = { bytes: Buffer.alloc(0) };
  const empty = await originWith(objects);
  const answer = await readToTheEnd(empty.port, `/${emptyKey}`);
  assert.equal(answer.ended, true);
  assert.equal(answer.received, 0);
});

test('a store that ignores a range sends the whole file, and that is checked too', async () => {
  const objects = siteWithLongFile(sameLengthCorruption());
  const { store } = s3Over(objects);
  const assetStreams = { head: (key) => store.head(key), open: (key) => store.getStream(key) };
  const server = await startOrigin({ port: 0, log() {}, store, channel: 'live', assetStreams });
  servers.push(server);
  const answer = await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: server.address().port, path: `/${LONG_KEY}`, headers: { Range: 'bytes=0-1' } }, (res) => {
      res.on('end', () => resolve({ status: res.statusCode, ended: true }));
      res.on('error', () => resolve({ status: res.statusCode, ended: false }));
      res.resume();
    });
    req.on('error', reject);
  });
  assert.equal(answer.status, 200);
  assert.equal(answer.ended, false);
});

/** Streams over a store whose object is replaced for every read after the first. */
function streamsWithAnotherSecondRead(objects, secondObject) {
  const { store } = s3Over(objects);
  let reads = 0;
  return {
    head: (key) => store.head(key),
    open(key, range) {
      reads += 1;
      if (reads === 2) objects[key] = secondObject;
      return store.getStream(key, { range });
    },
  };
}

async function copyOfferedAfterGoodFirstRead(secondObject) {
  const objects = siteWithLongFile({ bytes: LONG_BYTES });
  const cache = recordingCache();
  const assetStreams = streamsWithAnotherSecondRead(objects, secondObject);
  const { port } = await originWith(objects, { responseCache: cache, assetStreams });
  const answer = await readToTheEnd(port, `/${LONG_KEY}`);
  assert.equal(answer.ended, true);
  assert.equal(cache.copies.length, 1);
  return cache.copies[0];
}

test('the copy for the cache is complete, checked bytes: a body, not a stream', async () => {
  const { entry, openBody } = await copyOfferedAfterGoodFirstRead({ bytes: LONG_BYTES });
  const body = await openBody();
  assert.ok(Buffer.isBuffer(body));
  assert.deepEqual(body, LONG_BYTES);
  assert.equal(entry.headers['Content-Length'], LONG_BYTES.length);
  assert.equal(entry.headers.ETag, `"${LONG_HASH}"`);
});

const BAD_COPIES = {
  'another byte': sameLengthCorruption(),
  'cut short of the size it claims': { bytes: LONG_BYTES.subarray(0, 100 * 1024), size: LONG_BYTES.length },
  'cut short and honest about it': { bytes: LONG_BYTES.subarray(0, 100 * 1024) },
  'longer than the first read': { bytes: Buffer.concat([LONG_BYTES, Buffer.from('more')]) },
  'longer than the size it claims': { bytes: Buffer.concat([LONG_BYTES, Buffer.from('more')]), size: LONG_BYTES.length },
};

for (const [name, object] of Object.entries(BAD_COPIES)) {
  test(`a copy for the cache with ${name} gives the cache nothing to store`, async () => {
    const { openBody } = await copyOfferedAfterGoodFirstRead(object);
    await assert.rejects(openBody(), new RegExp(LONG_KEY));
  });
}

function measured(mode, megabytes) {
  const script = path.join(here, 'memory-probe.mjs');
  const output = execFileSync(process.execPath, ['--expose-gc', script, mode, String(megabytes)], { encoding: 'utf8' });
  return JSON.parse(output);
}

test('memory: a file costs twice its size read whole, and the same small amount streamed at any size', () => {
  const MEBIBYTE = 1024 * 1024;
  const before = measured('buffered', 256);
  const streamed256 = measured('streamed', 256);
  const streamed1024 = measured('streamed', 1024);
  console.log('memory, peak growth of heap plus buffers during one GET', JSON.stringify({ before, streamed256, streamed1024 }));
  assert.equal(before.received, 256 * MEBIBYTE);
  assert.equal(streamed256.received, 256 * MEBIBYTE);
  assert.equal(streamed1024.received, 1024 * MEBIBYTE);
  assert.ok(before.peakGrowthMegabytes >= 256, `read whole: ${before.peakGrowthMegabytes} MiB`);
  // What remains is short-lived chunks the collector has not reached yet: it does not grow with the file.
  assert.ok(streamed256.peakGrowthMegabytes < 64, `256 MiB streamed: ${streamed256.peakGrowthMegabytes} MiB`);
  assert.ok(streamed1024.peakGrowthMegabytes < 64, `1 GiB streamed: ${streamed1024.peakGrowthMegabytes} MiB`);
});

// A store that answers a range with another number of bytes than it promised.
function lyingRangeStreams(store, sentBytes) {
  return {
    head: (key) => store.head(key),
    open: async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(sentBytes).fill(48));
          controller.close();
        },
      });
      const contentRange = `bytes 0-9/${FILE_BYTES.length}`;
      return { status: 'ok', stream, size: 10, token: null, contentRange, contentType: null };
    },
  };
}

/** The status and the bytes that arrived; `complete` is false when the transfer broke off. */
function rawRequest(port, pathname, headers) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      let length = 0;
      res.on('data', (chunk) => (length += chunk.length));
      res.on('end', () => resolve({ status: res.statusCode, complete: res.complete, length }));
      res.on('error', () => resolve({ status: res.statusCode, complete: false, length }));
    });
    req.on('error', () => resolve({ status: null, complete: false, length: 0 }));
    req.end();
  });
}

// The promised 10 bytes, and then, a moment later, more: the reader must not get a complete response.
function lateOverflowStreams(store) {
  return {
    head: (key) => store.head(key),
    open: async () => {
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(new Uint8Array(10).fill(48));
          await new Promise((resolve) => setTimeout(resolve, 50));
          controller.enqueue(new Uint8Array(3).fill(49));
          controller.close();
        },
      });
      const contentRange = `bytes 0-9/${FILE_BYTES.length}`;
      return { status: 'ok', stream, size: 10, token: null, contentRange, contentType: null };
    },
  };
}

test('a range whose store sends its promised bytes and then more never completes', async () => {
  const { store } = s3Over(smallSite());
  const assetStreams = lateOverflowStreams(store);
  const server = await startOrigin({ port: 0, log() {}, store, channel: 'live', assetStreams });
  servers.push(server);
  const response = await rawRequest(server.address().port, `/${MEDIA_KEY}`, { Range: 'bytes=0-9' });
  assert.equal(response.complete && response.length === 10, false, JSON.stringify(response));
});

for (const [what, sent] of [['fewer', 4], ['more', 16]]) {
  test(`a range whose store sends ${what} bytes than it promised never completes`, async () => {
    const { store } = s3Over(smallSite());
    const assetStreams = lyingRangeStreams(store, sent);
    const server = await startOrigin({ port: 0, log() {}, store, channel: 'live', assetStreams });
    servers.push(server);
    const response = await rawRequest(server.address().port, `/${MEDIA_KEY}`, { Range: 'bytes=0-9' });
    assert.equal(response.complete && response.length === 10, false, JSON.stringify(response));
  });
}

// Ten bytes, an empty chunk, and then (a moment later) the end or more: `then` is what follows the empty chunk.
function emptyChunkStreams(store, { then, size, contentRange }) {
  return {
    head: (key) => store.head(key),
    open: async () => {
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(new Uint8Array(10).fill(48));
          controller.enqueue(new Uint8Array(0));
          await new Promise((resolve) => setTimeout(resolve, 50));
          if (then) controller.enqueue(then);
          controller.close();
        },
      });
      return { status: 'ok', stream, size, token: null, contentRange, contentType: null };
    },
  };
}

test('an empty chunk does not release the held one: a late overflow of a range never completes', async () => {
  const { store } = s3Over(smallSite());
  const contentRange = `bytes 0-9/${FILE_BYTES.length}`;
  const assetStreams = emptyChunkStreams(store, { then: new Uint8Array(3), size: 10, contentRange });
  const server = await startOrigin({ port: 0, log() {}, store, channel: 'live', assetStreams });
  servers.push(server);
  const response = await rawRequest(server.address().port, `/${MEDIA_KEY}`, { Range: 'bytes=0-9' });
  assert.equal(response.complete && response.length === 10, false, JSON.stringify(response));
});

test('an empty chunk does not release the held one: a whole file that fails its hash never completes', async () => {
  const { objects } = releaseObjects({ mediaKeys: [`media/${'0'.repeat(64)}.bin`] });
  const { store } = s3Over(objects);
  const assetStreams = emptyChunkStreams(store, { then: null, size: 10, contentRange: null });
  const server = await startOrigin({ port: 0, log() {}, store, channel: 'live', assetStreams });
  servers.push(server);
  const response = await rawRequest(server.address().port, `/media/${'0'.repeat(64)}.bin`, {});
  assert.equal(response.complete && response.length === 10, false, JSON.stringify(response));
});
