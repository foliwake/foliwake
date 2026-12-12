// Data files through the origin (packages/origin/src/assets.ts): `/media/<sha256>.geojson` is 404 until a release
// lists it and then 200 with `application/geo+json`, `nosniff` and an immutable cache; a preview key is never
// served on live. An MP3 is `audio/mpeg`; through the streamed origin (the Worker's) one byte range is answered
// 206, so a player can seek; the store-read origin sends the whole file (200, no Accept-Ranges).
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

test('a published GeoJSON file: 404 before its release, then 200 geo+json; a preview key is not live', async () => {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  await mkdir(path.join(ws, 'content', 'data'), { recursive: true });
  await writeFile(path.join(ws, 'content', 'data', 'troops.geojson'), GEO);
  await writeFile(path.join(ws, 'content', 'map.md'), MAP);
  const publisher = await open(ws, store, { data: DATA });
  try {
    assert.ok(['committed', 'done'].includes((await publisher.init({})).state));
    const port = await origin({ store, site: 'test', channel: 'live' });
    const url = `/media/${sha(GEO)}.geojson`;
    assert.equal((await publisher.preview({ requestedBy: 'test' })).state, 'done');
    assert.equal((await request(port, url)).status, 404, 'only in preview: not served on live');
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

test('an MP3 is audio/mpeg; the streamed origin answers one range 206, the store-read origin the whole file', async () => {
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
