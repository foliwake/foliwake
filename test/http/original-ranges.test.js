// One range of the file of a version as an HTTP answer (src/http/original-answer.ts, original-parts.ts): which part a
// request gets, that the store is asked for no more, and who is told that a file is a recording.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { after, afterEach, before, describe, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { openOriginal } from '../../dist/catalog/index.js';
import { sendFilesFailure } from '../../dist/http/files-failure.js';
import { sendOriginal } from '../../dist/http/original-answer.js';
import { assertPolicy } from '../helpers/download-site.js';

const BYTES = Buffer.from('0123456789');
const sha256 = createHash('sha256').update(BYTES).digest('hex');
const ETAG = `"${sha256}"`;
/** A header of this test's server, which stands for a player of the dashboard. */
const PLAYER = { 'x-player': '1' };

/** The ranges the store was asked for; null for the whole object. */
const asked = [];
let server;
let playedAs = null;
/** What the store answers instead of the bytes it has; null: those. */
let instead = null;
/** What the server says of answers that failed; a test that makes one fail takes its line out. */
const log = [];

before(async () => {
  const store = createMemoryStore();
  await store.putCreateOnly(`media/${sha256}.fwix`, BYTES);
  const noting = {
    getStream(key, options) {
      asked.push(options.range ?? null);
      return instead ?? store.getStream(key, options);
    },
  };
  const version = { sha256, ext: 'fwix', bytes: BYTES.length, class: 'media' };
  const find = async () => ({
    ...{ name: 'a-v1.fwix', bytes: BYTES.length, etag: ETAG, isPicture: false, playedAs },
    held: async () => 0,
    open: (reading, span) => openOriginal(noting, version, reading, span),
  });
  const runtime = { logDetail: (line) => log.push(line) };
  server = http.createServer((req, res) => {
    const sending = { asking: req, isPlayer: req.headers['x-player'] === '1' };
    sendOriginal(res, find, sending).catch((error) => sendFilesFailure(req, res, error, runtime));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterEach(() => assert.deepEqual(log.splice(0), []));
after(() => {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
});

/** One request with exactly these headers (fetch adds and drops some). */
function get(headers = {}) {
  asked.length = 0;
  return new Promise((resolve, reject) => {
    const request = http.get({ port: server.address().port, host: '127.0.0.1', headers }, (response) => {
      const pieces = [];
      response.on('data', (piece) => pieces.push(piece));
      response.on('error', () => {});
      response.on('close', () => {
        const { statusCode: status, headers: got, complete: isComplete } = response;
        resolve({ status, headers: got, isComplete, body: Buffer.concat(pieces).toString() });
      });
    });
    request.on('error', reject);
  });
}

const named = (headers) => ({ ...headers, 'content-disposition': headers['content-disposition'].split(';')[0] });

describe('one range is a part, and only it is read', () => {
  const PARTS = {
    'the first bytes': ['bytes=0-3', '0123', '0-3'],
    'the middle': ['bytes=4-6', '456', '4-6'],
    'the last bytes': ['bytes=-2', '89', '8-9'],
    'an open end': ['bytes=7-', '789', '7-9'],
    'an end beyond the file': ['bytes=8-99', '89', '8-9'],
  };
  for (const [name, [range, body, span]] of Object.entries(PARTS)) {
    test(`${name}: ${range}`, async () => {
      const got = await get({ range });
      assert.deepEqual([got.status, got.body], [206, body]);
      assert.deepEqual(asked, [`bytes=${span}`]);
      const { headers } = got;
      assert.equal(headers['content-range'], `bytes ${span}/10`);
      assert.deepEqual([headers['content-length'], headers['accept-ranges']], [String(body.length), 'bytes']);
      assert.deepEqual([headers.etag, headers['cache-control']], [ETAG, 'no-store']);
      assertPolicy({ headers: named(headers) }, name);
    });
  }

  test('one that is the whole file is a part by its status, and checked whole', async () => {
    for (const range of ['bytes=0-', 'bytes=-10', 'bytes=0-9']) {
      const { status, headers, body } = await get({ range });
      assert.deepEqual([status, headers['content-range'], body], [206, 'bytes 0-9/10', '0123456789'], range);
      assert.deepEqual(asked, [null]);
    }
  });
});

test('a range beyond the end is 416 with the size, and nothing is read', async () => {
  for (const range of ['bytes=10-', 'bytes=10-20', 'bytes=-0']) {
    const { status, headers, body } = await get({ range });
    assert.deepEqual([status, headers['content-range'], body], [416, 'bytes */10', ''], range);
    assertPolicy({ headers: named(headers) }, range);
    assert.deepEqual(asked, []);
  }
});

test('no range, several, or none that can be read: the whole file', async () => {
  for (const range of [undefined, 'bytes=0-1,4-5', 'bytes=5-2', 'bytes=a-b', 'items=0-1', 'bytes=']) {
    const { status, headers, body } = await get(range === undefined ? {} : { range });
    assert.deepEqual([status, headers['content-range'], body], [200, undefined, '0123456789'], range);
    assert.deepEqual([headers['accept-ranges'], headers.etag], ['bytes', ETAG]);
  }
});

test('If-Range: a part of this file, the whole of any other', async () => {
  const other = `"${'0'.repeat(64)}"`;
  const expected = { [ETAG]: 206, [other]: 200, [`W/${ETAG}`]: 200, 'Mon, 02 Nov 2026 09:00:00 GMT': 200 };
  for (const [ifRange, status] of Object.entries(expected)) {
    assert.equal((await get({ range: 'bytes=0-1', 'if-range': ifRange })).status, status, ifRange);
  }
});

describe('a store that gives something else than it was asked for', () => {
  /** Three bytes were asked for, `bytes=4-6`; each piece comes in a read of its own. */
  const answered = (pieces, size = 3) => {
    const left = pieces.map((text) => Buffer.from(text));
    const pull = (controller) => (left.length > 0 ? controller.enqueue(left.shift()) : controller.close());
    return { status: 'ok', stream: new ReadableStream({ pull }), size, contentRange: 'bytes 4-6/10' };
  };
  const ask = async (answer) => {
    instead = answer;
    const got = await get({ range: 'bytes=4-6' });
    instead = null;
    return got;
  };

  for (const [name, pieces] of Object.entries({ 'a byte too many': ['4', '56', '7'], 'a byte too few': ['4', '5'] })) {
    test(`${name}, after the answer began: the client is left with an incomplete one`, async () => {
      const { status, headers, isComplete, body } = await ask(answered(pieces));
      assert.deepEqual([status, headers['content-length'], isComplete, body], [206, '3', false, '4']);
      const said = log.splice(0);
      assert.equal(said.length, 1);
      assert.match(said[0], /an answer was cut off/);
    });
  }

  test('a part of another size than it says, or bytes too many in one read: refused, and no byte is sent', async () => {
    for (const answer of [answered(['456'], 4), answered(['4567']), answered(['456', '7'])]) {
      const { status, headers, isComplete, body } = await ask(answer);
      assert.deepEqual([status, isComplete], [404, true]);
      assert.equal(JSON.parse(body).error.code, 'MEDIA_ORIGINAL_MISSING');
      assert.equal(headers['content-range'], undefined);
    }
  });
});

describe('a player', () => {
  test('is told the type of a recording, with the rest of the policy', async () => {
    playedAs = 'audio/mpeg';
    const played = await get({ ...PLAYER, range: 'bytes=0-1' });
    assert.deepEqual([played.status, played.headers['content-type'], played.body], [206, 'audio/mpeg', '01']);
    assertPolicy({ headers: { ...named(played.headers), 'content-type': 'application/octet-stream' } }, 'played');
    assert.equal((await get()).headers['content-type'], 'application/octet-stream', 'anybody else saves it');
  });

  test('gets no file of another kind', async () => {
    playedAs = null;
    const { status, body } = await get(PLAYER);
    assert.deepEqual([status, JSON.parse(body).error.code], [422, 'MEDIA_KIND_UNSUPPORTED']);
    assert.deepEqual(asked, []);
  });
});
