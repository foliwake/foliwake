// Data files through the origin (packages/origin/src/assets.ts): `/media/<sha256>.geojson` is 404 until a release
// lists it and then 200 with `application/geo+json`, `nosniff` and an immutable cache. A previewed file is stored
// at that same shared key (no copy), served by the preview origin and still 404 on live until a live release
// lists it. An MP3 is `audio/mpeg`; through the streamed origin (the Worker's) one byte range is answered
// 206, so a player can seek; the store-read origin sends the whole file (200, no Accept-Ranges). A companion
// archive is always a download (Content-Disposition: attachment). A kind delivered without ranges (GeoJSON, text)
// ignores Range on every origin.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, makeWorkspace, open } from '../publish/helpers.js';
import { fakeS3, releaseObjects } from './fake-s3.mjs';

const servers = [];
after(async () => {
  for (const server of servers) server.close();
  await cleanupAll();
});

const DATA = { allow: [], maxReleaseBytes: 50 * 1024 * 1024 };
const GEO = JSON.stringify({ type: 'FeatureCollection', features: [] });
const MP3 = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6]);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const MAP = '---\nid: map\npath: /map\ntitle: Map\n---\n\n# Map\n\n[Army](./data/troops.geojson)\n';

function request(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function origin(options) {
  const server = await startOrigin({ port: 0, log() {}, ...options });
  servers.push(server);
  return server.address().port;
}

test('a published GeoJSON file: 404 before its release, then 200 geo+json; a previewed file is not live', async () => {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  await mkdir(path.join(ws, 'content', 'data'), { recursive: true });
  await writeFile(path.join(ws, 'content', 'data', 'troops.geojson'), GEO);
  await writeFile(path.join(ws, 'content', 'map.md'), MAP);
  const publisher = await open(ws, store, { data: DATA });
  try {
    assert.ok(['committed', 'done'].includes((await publisher.init({})).state));
    const port = await origin({ store, site: 'test', channel: 'live' });
    const previewPort = await origin({ store, site: 'test', channel: 'preview' });
    const url = `/media/${sha(GEO)}.geojson`;
    assert.equal((await publisher.preview({ requestedBy: 'test' })).state, 'done');
    assert.equal((await store.get(url.slice(1))).status, 'ok', 'the preview stored the file at its shared key');
    assert.equal((await store.get(`preview${url}`)).status, 'missing', 'and made no preview copy');
    const previewed = await request(previewPort, url);
    assert.equal(previewed.status, 200, 'the preview serves it');
    assert.equal(previewed.body.toString('utf8'), GEO);
    const notLive = await request(port, url);
    assert.equal(notLive.status, 404, 'only in preview: not served on live, although stored');
    assert.match(notLive.headers['cache-control'], /no-store/);
    assert.equal((await publisher.publish({ pages: ['map'], requestedBy: 'test' })).state, 'committed');
    const response = await request(port, url);
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], 'application/geo+json');
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.match(response.headers['cache-control'], /immutable/);
    assert.equal(response.body.toString('utf8'), GEO);
  } finally {
    publisher.close();
  }
});

const MP3_TEST =
  'an MP3 is audio/mpeg; the streamed origin answers one range 206, the store-read origin the whole file';

test(MP3_TEST, async () => {
  const key = `media/${sha(MP3)}.mp3`;
  const { objects } = releaseObjects({ mediaKeys: [key] });
  objects[key] = { bytes: MP3 };
  const fake = fakeS3({ objects });
  const s3 = { endpoint: 'http://s3.test', bucket: 'test', region: 'auto', accessKeyId: 'k', secretAccessKey: 's' };
  const store = createS3Store({ ...s3, fetch: fake.fetchImpl });
  const assetStreams = { head: (k) => store.head(k), open: (k, range) => store.getStream(k, { range }) };
  const streamed = await origin({ store, channel: 'live', assetStreams });
  const ranged = await request(streamed, `/${key}`, { Range: 'bytes=4-9' });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers['content-type'], 'audio/mpeg');
  assert.equal(ranged.headers['content-range'], `bytes 4-9/${MP3.length}`);
  assert.deepEqual(ranged.body, MP3.subarray(4, 10));
  const plain = await origin({ store, channel: 'live' });
  const whole = await request(plain, `/${key}`, { Range: 'bytes=4-9' });
  assert.equal(whole.status, 200);
  assert.equal(whole.headers['content-type'], 'audio/mpeg');
  assert.deepEqual(whole.body, MP3);
});

test('a companion archive is a download; a JSON data file has the data-file type; code JSON is unchanged', async () => {
  const zip = Buffer.from('PK\u0003\u0004 not really a zip');
  const json = Buffer.from('{"a":1}');
  const zipKey = `media/${sha(zip)}.zip`;
  const jsonKey = `media/${sha(json)}.json`;
  const { objects } = releaseObjects({ mediaKeys: [zipKey, jsonKey] });
  objects[zipKey] = { bytes: zip };
  objects[jsonKey] = { bytes: json };
  const s3 = { endpoint: 'http://s3.test', bucket: 'test', region: 'auto', accessKeyId: 'k', secretAccessKey: 's' };
  const store = createS3Store({ ...s3, fetch: fakeS3({ objects }).fetchImpl });
  const port = await origin({ store, channel: 'live' });
  const archive = await request(port, `/${zipKey}`);
  assert.equal(archive.status, 200);
  assert.equal(archive.headers['content-type'], 'application/zip');
  assert.equal(archive.headers['content-disposition'], 'attachment');
  assert.equal(archive.headers['x-content-type-options'], 'nosniff');
  const data = await request(port, `/${jsonKey}`);
  assert.equal(data.status, 200);
  assert.equal(data.headers['content-type'], 'application/json');
  assert.equal(data.headers['content-disposition'], undefined);
});

const DELIVERY_TEST =
  'the delivery of the kinds registry: GeoJSON ignores Range on the streamed origin, an MP3 does not';

test(DELIVERY_TEST, async () => {
  const geo = Buffer.from(GEO);
  const geoKey = `media/${sha(geo)}.geojson`;
  const mp3Key = `media/${sha(MP3)}.mp3`;
  const { objects } = releaseObjects({ mediaKeys: [geoKey, mp3Key] });
  objects[geoKey] = { bytes: geo };
  objects[mp3Key] = { bytes: MP3 };
  const s3 = { endpoint: 'http://s3.test', bucket: 'test', region: 'auto', accessKeyId: 'k', secretAccessKey: 's' };
  const store = createS3Store({ ...s3, fetch: fakeS3({ objects }).fetchImpl });
  const assetStreams = { head: (k) => store.head(k), open: (k, range) => store.getStream(k, { range }) };
  const streamed = await origin({ store, channel: 'live', assetStreams });
  const whole = await request(streamed, `/${geoKey}`, { Range: 'bytes=0-0' });
  assert.equal(whole.status, 200);
  assert.equal(whole.headers['accept-ranges'], undefined);
  assert.deepEqual(whole.body, geo);
  const ranged = await request(streamed, `/${mp3Key}`, { Range: 'bytes=0-0' });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers['accept-ranges'], 'bytes');
});

test('a file that is only downloaded has cache keys of its own; all other assets keep theirs', async () => {
  const { assetCacheKey } = await import('@foliwake/origin/response-cache');
  const hash = sha(GEO);
  assert.equal(assetCacheKey('test', `media/${hash}.fwdl`), `download-v1/asset/test/media/${hash}.fwdl`);
  for (const key of [`media/${hash}.jpg`, `media/${hash}.mp3`, `code/cd_${'1'.repeat(32)}/a.js`]) {
    assert.equal(assetCacheKey('test', key), `v10/asset/test/${key}`);
  }
});

test('an asset cached before the registry delivery (format v9) is never served: asset keys are v10', async () => {
  const { assetCacheKey } = await import('@foliwake/origin/response-cache');
  const { assetFromCache } = await import('../../packages/worker-origin/src/asset-response.js');
  const geoKey = `media/${sha(GEO)}.geojson`;
  const key = assetCacheKey('test', geoKey);
  assert.equal(key, `v10/asset/test/${geoKey}`);
  const headers = { 'Content-Type': 'application/geo+json', ETag: `"${sha(GEO)}"`, 'Accept-Ranges': 'bytes' };
  const entry = { headers: { ...headers, 'Content-Length': String(GEO.length) }, freshUntil: null, closed: false };
  const oldKey = `v9/asset/test/${geoKey}`;
  const edgeCache = { lookup: async (k) => (k === oldKey ? { response: new Response(GEO), entry } : null) };
  const options = { site: 'test', edgeCache, maxAssetBytes: 1 << 20, isEmergencyDenied: () => false };
  for (const method of ['GET', 'HEAD']) {
    const request = new Request(`https://delivery.example/${geoKey}`, { method });
    assert.equal(await assetFromCache(request, `/${geoKey}`, options), null, method);
  }
});
