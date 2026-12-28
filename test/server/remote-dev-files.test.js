// The files of a deployed site in `foliwake dev --remote` (src/server/remote-dev-files.ts): a real origin behind it, so
// that what a player's requests get is what the site answers; then sites that answer something else than the file.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import { after, afterEach, before, describe, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { fileRequestHeaders } from '../../dist/server/remote-dev-files.js';
import { classifyRemoteRoute, createRemoteDevServer } from '../../dist/server/remote-dev.js';
import { deployedSite } from '../helpers/download-responders.js';
import { CODE_RELEASE, chainRecords, putRecords } from '../helpers/download-site.js';
import { recording, sha256Of } from './linked-site.js';

const T = { timeout: 60_000 };
const HASH = '0123456789abcdef'.repeat(4);
const ETAG = `"${HASH}"`;

const closing = (server) => new Promise((resolve) => server.close(resolve));
const listening = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const originOf = (server) => `http://127.0.0.1:${server.address().port}`;

const servers = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await closing(server);
  }
});

/** `dev --remote` over `origin`; `log`: what its terminal says. */
async function start(origin, options = {}) {
  const log = [];
  const target = { channel: 'live', origin, auth: null, from: 'test' };
  const say = (text) => log.push(text);
  const server = createRemoteDevServer({ cwd: os.tmpdir(), target, authorization: null, log: say, ...options });
  await listening(server);
  servers.push(server);
  return { log, server, get: (at, init) => fetch(`${originOf(server)}${at}`, init) };
}

test('which addresses are files of the site', () => {
  for (const ext of ['mp3', 'csv', 'json', 'txt', 'geojson', 'fwix', 'zip', 'fwdl']) {
    const path = `/media/${HASH}.${ext}`;
    assert.deepEqual(classifyRemoteRoute(path), { kind: 'file', path });
    assert.deepEqual(classifyRemoteRoute(`/news/_fw${path}`), { kind: 'file', path });
  }
  for (const name of [`${HASH}.FWDL`, `${HASH}.html`, `${HASH}.pdf`, `${HASH}.mp3/`, `${HASH}.fwix/slice/16k/0.bin`]) {
    assert.deepEqual(classifyRemoteRoute(`/media/${name}`), { kind: 'not-found' }, name);
  }
});

test('what of a request is told to the site: one range and an ETag, each in its one form', () => {
  const identity = { 'Accept-Encoding': 'identity' };
  assert.deepEqual(fileRequestHeaders({ cookie: 'a=b', authorization: 'Basic x', referer: 'x' }), identity);
  const sure = { range: 'bytes=0-', 'if-range': ETAG };
  assert.deepEqual(fileRequestHeaders(sure), { ...identity, Range: 'bytes=0-', 'If-Range': ETAG });
  assert.deepEqual(fileRequestHeaders({ range: 'bytes=0-', 'if-range': 'Mon, 1 Jan 2024' }), identity);
  assert.deepEqual(fileRequestHeaders({ 'if-none-match': ETAG }), { ...identity, 'If-None-Match': ETAG });
  for (const range of ['bytes=0-1,4-5', 'items=0-1', 'bytes=-', 'bytes=a-b']) {
    assert.deepEqual(fileRequestHeaders({ range }), identity, range);
  }
});

describe('over an origin', T, () => {
  const MP3 = recording(400);
  const LARGE = Buffer.alloc(8 * 1024 * 1024 + 1, 5);
  const pathOf = (bytes, ext) => `/media/${sha256Of(bytes)}.${ext}`;
  let site;
  before(async () => {
    const store = createMemoryStore();
    const files = [
      [MP3, 'mp3'],
      [LARGE, 'fwix'],
    ].map(([bytes, ext]) => [pathOf(bytes, ext).slice(1), bytes]);
    await putRecords(store, chainRecords('', 'refs/live.json', [files.map(([key]) => key)]));
    await putRecords(store, { [`code-releases/${CODE_RELEASE}.json`]: { files: {} } });
    for (const [key, bytes] of files) await store.putCreateOnly(key, bytes, 'application/octet-stream');
    site = await deployedSite(store);
  });
  after(() => site && closing(site));

  test('a recording: whole, by range, for its headers, unchanged, and beyond its end', async () => {
    const { get } = await start(originOf(site));
    const at = pathOf(MP3, 'mp3');
    const whole = await get(at);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('content-type'), 'audio/mpeg');
    assert.equal(whole.headers.get('accept-ranges'), 'bytes');
    assert.equal(whole.headers.get('cache-control'), 'private, max-age=300');
    assert.equal(whole.headers.get('content-length'), String(MP3.length));
    assert.ok(Buffer.from(await whole.arrayBuffer()).equals(MP3));

    const etag = whole.headers.get('etag');
    const part = await get(at, { headers: { Range: 'bytes=100-199', 'If-Range': etag } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 100-199/${MP3.length}`);
    assert.ok(Buffer.from(await part.arrayBuffer()).equals(MP3.subarray(100, 200)));

    const head = await get(at, { method: 'HEAD' });
    assert.deepEqual([head.status, head.headers.get('content-length')], [200, String(MP3.length)]);
    assert.equal((await get(at, { headers: { 'If-None-Match': etag } })).status, 304);
    const beyond = await get(at, { headers: { Range: `bytes=${MP3.length}-` } });
    assert.equal(beyond.status, 416);
    assert.equal(beyond.headers.get('content-range'), `bytes */${MP3.length}`);
    assert.equal(beyond.headers.get('cache-control'), 'no-store');
  });

  test('a large indexed file: its parts, and the refusal of the site for the whole, which is no sign-in', async () => {
    const { get, log } = await start(originOf(site));
    const at = pathOf(LARGE, 'fwix');
    const part = await get(at, { headers: { Range: 'bytes=0-9' } });
    assert.deepEqual([part.status, part.headers.get('cache-control')], [206, 'no-store']);
    const whole = await get(at);
    assert.equal(whole.status, 403);
    assert.match(await whole.text(), /^This file is sent in parts only/);
    assert.deepEqual(log, []);
  });

  test('a file the site does not have', async () => {
    const { get } = await start(originOf(site));
    const missing = await get(`/media/${HASH}.mp3`);
    assert.equal(missing.status, 404);
    assert.match(await missing.text(), /Not found on live/);
  });
});

describe('a site that answers something else', T, () => {
  const AT = `/media/${HASH}.mp3`;
  const answering = (respond) => start('https://site.example.test', { fetch: async (url, init) => respond(init) });

  test('its own headers do not come through: only what is said of the bytes', async () => {
    const { get } = await answering(
      () =>
        new Response('bytes', {
          headers: { 'Set-Cookie': 'a=b', 'Content-Disposition': 'inline', ETag: '"x"', 'Content-Type': 'audio/mpeg' },
        }),
    );
    const { headers } = await get(AT);
    for (const name of ['set-cookie', 'content-disposition', 'etag']) assert.equal(headers.get(name), null, name);
  });

  const REFUSED = {
    'a page in the place of the file': [() => new Response('<p>', { headers: { 'Content-Type': 'text/html' } }), 502],
    'a refused sign-in': [() => new Response('no', { status: 401 }), 401],
    'a refusal that is not of the ranges': [
      () => new Response('no', { status: 403, headers: { 'Content-Type': 'text/plain' } }),
      403,
    ],
    'an error of the site': [() => new Response('no', { status: 500 }), 502],
    'no connection': [() => Promise.reject(new Error('no route to host')), 502],
    'a redirect to another site': [
      () => new Response(null, { status: 302, headers: { Location: 'https://other.example/x' } }),
      502,
    ],
  };
  for (const [name, [respond, status]] of Object.entries(REFUSED)) {
    test(name, async () => {
      const { get } = await answering(respond);
      const answer = await get(AT);
      assert.equal(answer.status, status);
      assert.equal(answer.headers.get('content-type'), 'text/plain; charset=utf-8');
      assert.equal(answer.headers.get('cache-control'), 'no-store');
    });
  }

  /** A body of three pieces, `every` ms apart; the last one never comes when `stalls`. */
  const slowBody = (every, stalls, init) => {
    let sent = 0;
    const pull = async (controller) => {
      if (sent === 2 && stalls) return new Promise((_, reject) => init.signal.addEventListener('abort', reject));
      await new Promise((resolve) => setTimeout(resolve, every));
      sent += 1;
      controller.enqueue(new TextEncoder().encode('piece'));
      if (sent === 3) controller.close();
    };
    return new Response(new ReadableStream({ pull }, { highWaterMark: 0 }), { headers: { 'Content-Length': '15' } });
  };

  test('a file may take longer than the time limit, as long as something comes', async () => {
    const options = { timeoutMs: 400, fetch: async (url, init) => slowBody(250, false, init) };
    const { get } = await start('https://site.example.test', options);
    assert.equal(await (await get(AT)).text(), 'piecepiecepiece');
  });

  test('a file that stops coming is cut off, and the terminal says so', async () => {
    const options = { timeoutMs: 200, fetch: async (url, init) => slowBody(1, true, init) };
    const { get, log } = await start('https://site.example.test', options);
    const answer = await get(AT);
    assert.equal(answer.status, 200);
    await assert.rejects(answer.arrayBuffer());
    assert.equal(log.length, 1);
    assert.match(log[0], /was cut off: no answer within the time limit/);
  });

  test('a browser that leaves ends the request to the site, and nothing is said', async () => {
    let signal;
    const { server, log } = await answering((init) => {
      signal = init.signal;
      return slowBody(1, true, init);
    });
    const request = http.get(`${originOf(server)}${AT}`, (response) => response.once('data', () => request.destroy()));
    request.on('error', () => {});
    for (let i = 0; i < 300 && !signal?.aborted; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(signal.aborted, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(log, []);
  });
});
