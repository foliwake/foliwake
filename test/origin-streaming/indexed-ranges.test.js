// Indexed files delivered (releases-delivery.md §2.1, §8.6.2): the Docker origin answers one byte range of a `.fwix`
// file on preview and live, as stored and without a content encoding, 416 past the end, and 404 on live while only a
// preview lists it; `foliwake dev` answers the same ranges. A reader opens the file over those ranges and finds a
// record. A file with a broken tail is neither previewed, published nor served by dev, not even a range of its good
// head.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { encodeKey, openIndexedFile } from '@foliwake/indexed-file';
import { startOrigin } from '@foliwake/origin/server';

import { createDevServer } from '../../dist/server/server.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { FWIX_TYPE, INDEXED_DATA, KEY, indexedFile, withBrokenTail } from '../files/indexed-helpers.js';
import { cleanupAll, makeWorkspace, open } from '../publish/helpers.js';

const T = { timeout: 120_000 };
const PAGE = '---\nid: games\npath: /games\ntitle: Games\n---\n\n# Games\n\n[Games](./data/games.fwix)\n';
const DEV_PATH = '/media/data/games.fwix';

const servers = [];
const ports = {};
let good;
let mediaPath;
let dataFile;
let publisher;

const listening = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function origin(store, channel) {
  const assetStreams = { head: (key) => store.head(key), open: (key, range) => store.getStream(key, { range }) };
  const server = await startOrigin({ port: 0, log() {}, store, site: 'test', channel, assetStreams });
  servers.push(server);
  return server.address().port;
}

before(async () => {
  good = await indexedFile();
  mediaPath = `/media/${createHash('sha256').update(good).digest('hex')}.fwix`;
  const ws = await makeWorkspace();
  dataFile = path.join(ws, 'content', 'data', 'games.fwix');
  await mkdir(path.dirname(dataFile), { recursive: true });
  await writeFile(dataFile, good);
  await writeFile(path.join(ws, 'content', 'games.md'), PAGE);
  const endpoint = pathToFileURL(path.join(ws, 'storage')).href;
  const store = openStore({ endpoint, bucket: 'games', region: 'us-east-1', accessKeyId: 'x', secretAccessKey: 'x' });
  await ensureBucket(store);
  publisher = await open(ws, store, { data: INDEXED_DATA });
  assert.ok(['committed', 'done'].includes((await publisher.init({})).state));
  const previewed = await publisher.preview({ requestedBy: 'test' });
  assert.equal(previewed.state, 'done', JSON.stringify(previewed).slice(0, 600));
  const dev = createDevServer({ cwd: ws, contentRoot: path.join(ws, 'content'), data: INDEXED_DATA, log: () => {} });
  servers.push(dev);
  ports.dev = await listening(dev);
  ports.live = await origin(store, 'live');
  ports.preview = await origin(store, 'preview');
});

after(async () => {
  for (const server of servers) server.close();
  publisher?.close();
  closeLocalStores();
  await cleanupAll();
});

function get(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    request.on('error', reject);
    request.end();
  });
}

async function answersRanges(port, pathname) {
  const ranged = await get(port, pathname, { Range: 'bytes=0-65535', 'Accept-Encoding': 'gzip, br' });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers['content-range'], `bytes 0-65535/${good.length}`);
  assert.equal(ranged.headers['content-type'], FWIX_TYPE);
  assert.equal(ranged.headers['accept-ranges'], 'bytes');
  assert.equal(ranged.headers['x-content-type-options'], 'nosniff');
  assert.equal(ranged.headers['content-encoding'], undefined);
  assert.equal(ranged.headers['content-disposition'], undefined);
  assert.deepEqual(ranged.body, good.subarray(0, 65_536));
  const past = await get(port, pathname, { Range: `bytes=${good.length}-` });
  assert.equal(past.status, 416);
  assert.equal(past.headers['content-range'], `bytes */${good.length}`);
}

async function findsRecord(port, pathname) {
  const read = async (offset, length) => {
    const answer = await get(port, pathname, { Range: `bytes=${offset}-${offset + length - 1}` });
    assert.equal(answer.status, 206);
    return answer.body;
  };
  const file = await openIndexedFile({ size: good.length, read });
  const found = await file.get(encodeKey(KEY, [399]));
  assert.equal(found.payload.length, 1000);
  assert.equal(await file.get(encodeKey(KEY, [400])), null);
}

test('a previewed file: ranges on the preview, 404 on live', T, async () => {
  await answersRanges(ports.preview, mediaPath);
  await findsRecord(ports.preview, mediaPath);
  for (const headers of [{}, { Range: 'bytes=0-65535' }]) {
    const live = await get(ports.live, mediaPath, headers);
    assert.equal(live.status, 404);
    assert.match(live.headers['cache-control'], /no-store/);
  }
});

test('foliwake dev: the same ranges', T, async () => {
  await answersRanges(ports.dev, DEV_PATH);
  await findsRecord(ports.dev, DEV_PATH);
});

test('a published file: ranges on live, its kind in the entry', T, async () => {
  const published = await publisher.publish({ pages: ['games'], requestedBy: 'test' });
  assert.equal(published.state, 'committed', JSON.stringify(published).slice(0, 600));
  await answersRanges(ports.live, mediaPath);
  await findsRecord(ports.live, mediaPath);
});

test('a broken tail: not previewed, not published, and 404 in dev for a range of its good head', T, async () => {
  await writeFile(dataFile, withBrokenTail(good));
  const codesOf = (result) => (result.diagnostics ?? []).map((diagnostic) => diagnostic.code);
  const previewed = await publisher.preview({ requestedBy: 'test' });
  assert.deepEqual(previewed.leftOut.map(codesOf), [['CONTENT_DATA_INVALID']], 'the page is left out');
  const published = await publisher.publish({ pages: ['games'], requestedBy: 'test' });
  assert.equal(published.state, 'failed', JSON.stringify(published).slice(0, 600));
  assert.ok(codesOf(published).includes('CONTENT_DATA_INVALID'), JSON.stringify(published).slice(0, 600));
  assert.equal((await get(ports.dev, DEV_PATH, { Range: 'bytes=0-65535' })).status, 404);
});
