// Range on the Docker origin, live and preview: the sites `foliwake server` and
// `foliwake serve` serve (src/server/origin-sites.ts servedSite) stream code and media from their store and
// answer one byte range, as the Worker does (contract §8.6.2). A real preview and publish over a local folder
// store; the store-read origin (no asset streams) is the baseline of a whole GET.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { startSitesOrigin } from '@foliwake/origin/server';
import { servedSite, forChannel } from '../../dist/server/origin-sites.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { cleanupAll, makeWorkspace, open } from '../publish/helpers.js';

const DATA = { allow: [], maxReleaseBytes: 50 * 1024 * 1024 };
const MP3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0]), randomBytes(200 * 1024)]);
const HASH = createHash('sha256').update(MP3).digest('hex');
const ETAG = `"${HASH}"`;
const URL_PATH = `/media/${HASH}.mp3`;
const PAGE = '---\nid: talk\npath: /talk\ntitle: Talk\n---\n\n# Talk\n\n[Listen](./audio/talk.mp3)\n';
const LIVE_HOST = 'ranges.localhost';
const PREVIEW_HOST = 'preview.ranges.localhost';

const servers = [];
let store;
let publisher;
const ports = {};

function siteEntry() {
  return {
    id: 'ranges',
    liveHosts: [LIVE_HOST],
    previewBaseHost: PREVIEW_HOST,
    previewToken: null,
    defaultBranch: 'main',
    storageTarget: null,
    branchHostDomain: null,
    liveUrl: null,
    previewUrl: null,
    imageResize: null,
  };
}

async function startChannel(channel, served) {
  const server = await startSitesOrigin({ channel, port: 0, sites: forChannel([served], channel), log() {} });
  servers.push(server);
  return server.address().port;
}

function request(port, host, pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method, headers: { Host: host, ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const live = (pathname, options) => request(ports.live, LIVE_HOST, pathname, options);
const preview = (pathname, options) => request(ports.preview, PREVIEW_HOST, pathname, options);

before(async () => {
  const ws = await makeWorkspace();
  await mkdir(path.join(ws, 'content', 'audio'), { recursive: true });
  await writeFile(path.join(ws, 'content', 'audio', 'talk.mp3'), MP3);
  await writeFile(path.join(ws, 'content', 'talk.md'), PAGE);
  const endpoint = pathToFileURL(path.join(ws, 'storage')).href;
  store = openStore({ endpoint, bucket: 'ranges', region: 'us-east-1', accessKeyId: 'x', secretAccessKey: 'x' });
  await ensureBucket(store);
  publisher = await open(ws, store, { data: DATA });
  assert.ok(['committed', 'done'].includes((await publisher.init({})).state));
  assert.equal((await publisher.preview({ requestedBy: 'test' })).state, 'done');
  const served = servedSite(siteEntry(), countingReads(store));
  assert.ok(served.assetStreams, 'a served site streams its assets');
  ports.live = await startChannel('live', served);
  ports.preview = await startChannel('preview', served);
  ports.wholeLive = await startChannel('live', { ...served, assetStreams: null });
});

after(async () => {
  for (const server of servers) server.close();
  publisher?.close();
  closeLocalStores();
  await cleanupAll();
});

const CHANNELS = { live, preview };

/** What was read of the MP3 itself: 'head', 'get' or 'getStream', in order. */
const reads = [];

// The store as the served site sees it, recording each read of the MP3's key.
function countingReads(inner) {
  const note = (op, key) => {
    if (key.endsWith(`${HASH}.mp3`)) reads.push(op);
  };
  return {
    kind: inner.kind,
    get(key) {
      note('get', key);
      return inner.get(key);
    },
    head(key) {
      note('head', key);
      return inner.head(key);
    },
    getStream(key, options) {
      note('getStream', key);
      return inner.getStream(key, options);
    },
    putCreateOnly: (...args) => inner.putCreateOnly(...args),
    putIfMatch: (...args) => inner.putIfMatch(...args),
  };
}

describe('before the publish: the preview answers ranges, live does not have the file', () => {
  test('preview: one range is 206 with its bytes, and preview headers', async () => {
    const response = await preview(URL_PATH, { headers: { Range: 'bytes=500-999' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers['content-range'], `bytes 500-999/${MP3.length}`);
    assert.equal(response.headers['content-length'], '500');
    assert.equal(response.headers['accept-ranges'], 'bytes');
    assert.equal(response.headers['content-type'], 'audio/mpeg');
    assert.equal(response.headers['cache-control'], 'no-store, private', 'a preview is never cached');
    assert.equal(response.headers['x-robots-tag'], 'noindex');
    assert.equal(response.headers['x-stream-length'], undefined);
    assert.deepEqual(response.body, MP3.subarray(500, 1000));
  });

  test('a site served again over the same store keeps its asset streams, and so its handler', () => {
    assert.equal(servedSite(siteEntry(), store).assetStreams, servedSite(siteEntry(), store).assetStreams);
  });

  test('live: the previewed file is 404, by range too', async () => {
    assert.equal((await live(URL_PATH, { headers: { Range: 'bytes=0-9' } })).status, 404);
  });
});

describe('after the publish: live and preview alike', () => {
  before(async () => {
    assert.equal((await publisher.publish({ pages: ['talk'], requestedBy: 'test' })).state, 'committed');
  });

  for (const [name, get] of Object.entries(CHANNELS)) {
    test(`${name}: the three forms of one range answer 206 with exactly those bytes`, async () => {
      const cases = [
        ['bytes=0-99', 0, 99],
        [`bytes=${MP3.length - 10}-`, MP3.length - 10, MP3.length - 1],
        ['bytes=-7', MP3.length - 7, MP3.length - 1],
      ];
      for (const [range, start, end] of cases) {
        const response = await get(URL_PATH, { headers: { Range: range } });
        assert.equal(response.status, 206, range);
        assert.equal(response.headers['content-range'], `bytes ${start}-${end}/${MP3.length}`, range);
        assert.equal(response.headers['etag'], ETAG, range);
        assert.deepEqual(response.body, MP3.subarray(start, end + 1), range);
      }
    });

    test(`${name}: a range past the end is 416 with the size, never stored`, async () => {
      const response = await get(URL_PATH, { headers: { Range: `bytes=${MP3.length}-` } });
      assert.equal(response.status, 416);
      assert.equal(response.headers['content-range'], `bytes */${MP3.length}`);
      assert.match(response.headers['cache-control'], /no-store/);
    });

    test(`${name}: If-Range with the ETag keeps the range; another value or several ranges: the whole`, async () => {
      const same = await get(URL_PATH, { headers: { Range: 'bytes=0-9', 'If-Range': ETAG } });
      assert.equal(same.status, 206);
      assert.deepEqual(same.body, MP3.subarray(0, 10));
      const stale = await get(URL_PATH, { headers: { Range: 'bytes=0-9', 'If-Range': '"another"' } });
      assert.equal(stale.status, 200);
      assert.deepEqual(stale.body, MP3);
      for (const range of ['bytes=0-1,5-6', 'bytes=9-3']) {
        const whole = await get(URL_PATH, { headers: { Range: range } });
        assert.equal(whole.status, 200, range);
        assert.deepEqual(whole.body, MP3, range);
      }
      const upper = await get(URL_PATH, { headers: { Range: 'Bytes=0-1' } });
      assert.equal(upper.status, 206, 'the unit is case-insensitive');
      assert.deepEqual(upper.body, MP3.subarray(0, 2));
    });

    test(`${name}: a matching If-None-Match is 304 without a body and reads nothing of the file`, async () => {
      reads.length = 0;
      const response = await get(URL_PATH, { headers: { 'If-None-Match': ETAG, Range: 'bytes=0-9' } });
      assert.equal(response.status, 304);
      assert.equal(response.body.length, 0);
      assert.deepEqual(reads, []);
    });

    test(`${name}: HEAD ignores Range and reads the size only`, async () => {
      reads.length = 0;
      const response = await get(URL_PATH, { method: 'HEAD', headers: { Range: 'bytes=0-9' } });
      assert.equal(response.status, 200);
      assert.equal(response.headers['content-length'], String(MP3.length));
      assert.equal(response.body.length, 0);
      assert.deepEqual(reads, ['head']);
    });
  }

  test('live: a whole GET has the headers of the store-read origin, plus Accept-Ranges', async () => {
    const streamed = await live(URL_PATH);
    const read = await request(ports.wholeLive, LIVE_HOST, URL_PATH);
    assert.equal(streamed.status, 200);
    assert.deepEqual(streamed.body, read.body);
    const { 'accept-ranges': acceptRanges, ...streamedHeaders } = streamed.headers;
    assert.equal(acceptRanges, 'bytes');
    const comparable = (headers) => {
      const { date: _date, connection: _connection, 'keep-alive': _keepAlive, ...rest } = headers;
      return rest;
    };
    assert.deepEqual(comparable(streamedHeaders), comparable(read.headers));
    const ignored = await request(ports.wholeLive, LIVE_HOST, URL_PATH, { headers: { Range: 'bytes=0-9' } });
    assert.equal(ignored.status, 200, 'without asset streams Range is ignored, as before');
  });
});
