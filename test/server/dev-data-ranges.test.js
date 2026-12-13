// Ranges of data files in `foliwake dev` (src/server/dev-ranges.ts), as an origin answers them (contract §8.6.2):
// one range is 206 with Content-Range, past the end 416, several ranges or a stale If-Range the whole file,
// HEAD ignores Range. A file changed on disk is checked again; one that no longer passes is a 404.
import '../isolate-ledger.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createDevServer } from '../../dist/server/server.js';
import { DATA, TROOPS, siteWith } from '../content/data-helpers.js';

const MP3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0]), Buffer.from('0123456789abcdefghij')]);
const ETAG = `"${createHash('sha256').update(MP3).digest('hex')}"`;
const URL_PATH = '/media/audio/a.mp3';

let dir;
let get;
const servers = [];

before(async () => {
  dir = await siteWith({ 'audio/a.mp3': MP3, 'data/troops.geojson': TROOPS });
  const server = createDevServer({ cwd: dir, contentRoot: path.join(dir, 'content'), data: DATA, log: () => {} });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  get = (pathname, init = {}) => fetch(`${origin}${pathname}`, init);
});

after(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  await rm(dir, { recursive: true, force: true });
});

const bytesOf = async (response) => Buffer.from(await response.arrayBuffer());

test('a whole GET names its ranges and its hash; HEAD sends the size and no body', async () => {
  const whole = await get(URL_PATH);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('accept-ranges'), 'bytes');
  assert.equal(whole.headers.get('etag'), ETAG, 'the ETag a published copy has');
  assert.equal(whole.headers.get('content-length'), String(MP3.length));
  assert.equal(whole.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await bytesOf(whole), MP3);
  const head = await get(URL_PATH, { method: 'HEAD', headers: { Range: 'bytes=0-1' } });
  assert.equal(head.status, 200, 'HEAD ignores Range');
  assert.equal(head.headers.get('content-length'), String(MP3.length));
});

test('one range is 206 with Content-Range, in each of its three forms', async () => {
  const cases = [
    ['bytes=5-9', 5, 9],
    ['bytes=20-', 20, MP3.length - 1],
    ['bytes=-4', MP3.length - 4, MP3.length - 1],
    ['bytes=10-1000', 10, MP3.length - 1],
  ];
  for (const [range, start, end] of cases) {
    const response = await get(URL_PATH, { headers: { Range: range } });
    assert.equal(response.status, 206, range);
    assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${MP3.length}`, range);
    assert.equal(response.headers.get('content-length'), String(end - start + 1), range);
    assert.equal(response.headers.get('content-type'), 'audio/mpeg', range);
    assert.deepEqual(await bytesOf(response), MP3.subarray(start, end + 1), range);
  }
});

test('a range past the end is 416 with the size; bytes=-0 too', async () => {
  for (const range of [`bytes=${MP3.length}-`, 'bytes=-0']) {
    const response = await get(URL_PATH, { headers: { Range: range } });
    assert.equal(response.status, 416, range);
    assert.equal(response.headers.get('content-range'), `bytes */${MP3.length}`, range);
    assert.equal(response.headers.get('cache-control'), 'no-store', range);
    await response.arrayBuffer();
  }
});

test('several ranges, another unit or a reversed range send the whole file', async () => {
  for (const range of ['bytes=0-1,4-5', 'items=0-1', 'bytes=9-3']) {
    const response = await get(URL_PATH, { headers: { Range: range } });
    assert.equal(response.status, 200, range);
    assert.deepEqual(await bytesOf(response), MP3, range);
  }
});

test('If-Range with the ETag honours the range; any other value sends the whole file', async () => {
  const same = await get(URL_PATH, { headers: { Range: 'bytes=0-2', 'If-Range': ETAG } });
  assert.equal(same.status, 206);
  assert.deepEqual(await bytesOf(same), MP3.subarray(0, 3));
  for (const ifRange of ['"other"', 'Tue, 01 Dec 2026 00:00:00 GMT']) {
    const other = await get(URL_PATH, { headers: { Range: 'bytes=0-2', 'If-Range': ifRange } });
    assert.equal(other.status, 200, ifRange);
    assert.deepEqual(await bytesOf(other), MP3, ifRange);
  }
});

test('a kind delivered without ranges (GeoJSON) ignores Range: the whole checked file, no Accept-Ranges', async () => {
  const response = await get('/media/data/troops.geojson', { headers: { Range: 'bytes=0-0' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('accept-ranges'), null);
  assert.equal((await bytesOf(response)).toString()[0], '{');
  assert.ok((await bytesOf(await get('/media/data/troops.geojson'))).length > 1);
});

test('a file changed on disk is checked again: a new ETag, and a 404 once it fails its check', async () => {
  const file = path.join(dir, 'content', 'audio', 'b.mp3');
  await writeFile(file, MP3);
  assert.equal((await get('/media/audio/b.mp3', { headers: { Range: 'bytes=0-0' } })).status, 206);
  const changed = Buffer.concat([MP3, Buffer.from('more')]);
  await writeFile(file, changed);
  const again = await get('/media/audio/b.mp3');
  assert.equal(again.headers.get('etag'), `"${createHash('sha256').update(changed).digest('hex')}"`);
  assert.deepEqual(await bytesOf(again), changed);
  await writeFile(file, Buffer.from('not an mp3 at all'));
  const refused = await get('/media/audio/b.mp3', { headers: { Range: 'bytes=0-0' } });
  assert.equal(refused.status, 404);
  await refused.arrayBuffer();
});

test('a matching If-None-Match is 304 before any range, on GET and HEAD', async () => {
  for (const [method, range] of [
    ['GET', undefined],
    ['HEAD', undefined],
    ['GET', 'bytes=0-1'],
    ['GET', 'bytes=999-'],
  ]) {
    const headers = { 'If-None-Match': ETAG, ...(range ? { Range: range } : {}) };
    const response = await get(URL_PATH, { method, headers });
    assert.equal(response.status, 304, `${method} ${range}`);
    assert.equal(response.headers.get('etag'), ETAG);
    await response.arrayBuffer();
  }
});

test('the range unit is case-insensitive', async () => {
  const response = await get(URL_PATH, { headers: { Range: 'Bytes=0-1' } });
  assert.equal(response.status, 206);
  assert.deepEqual(await bytesOf(response), MP3.subarray(0, 2));
});

test('one file under two extensions is checked by each kind: a GeoJSON file is not an MP3 by a link', async () => {
  const link = path.join(dir, 'content', 'data', 'troops-link.mp3');
  await symlink(path.join(dir, 'content', 'data', 'troops.geojson'), link);
  assert.equal((await get('/media/data/troops.geojson')).status, 200, 'checked and kept as GeoJSON');
  const refused = await get('/media/data/troops-link.mp3', { headers: { Range: 'bytes=0-0' } });
  assert.equal(refused.status, 404, 'the audio check runs and refuses it');
  await refused.arrayBuffer();
});

test('a reader that goes away mid-file leaves the server answering', async () => {
  const controller = new AbortController();
  const response = await get(URL_PATH, { signal: controller.signal });
  controller.abort();
  await response.arrayBuffer().catch(() => {});
  const again = await get(URL_PATH, { headers: { Range: 'bytes=0-0' } });
  assert.equal(again.status, 206);
  await again.arrayBuffer();
});
