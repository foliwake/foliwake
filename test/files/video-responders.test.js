// A published video at everything that answers a request for a stored file (the table of
// test/helpers/download-responders.js): an origin sends it as `video/mp4`, inline and by ranges, from the store at
// every range; whoever would hold it whole in memory refuses it and reads nothing. A file with the same author's
// extension that is only downloaded keeps its own policy (download-only-responders.test.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { RESPONDERS } from '../helpers/download-responders.js';
import { LISTED_VIDEO, assertNotSent } from '../helpers/download-site.js';
import { cleanupAll } from '../publish/helpers.js';

const T = { timeout: 120_000 };
const { bytes, etag, path: at } = LISTED_VIDEO;
const SIZE = bytes.length;

after(cleanupAll);

/** Every responder of the table has a line here. */
const EXPECTED = {
  'the live listener': 'sends',
  'the preview listener': 'sends',
  'a branch host': 'sends',
  'the preview behind the one-port gate': 'sends',
  'the Worker over its read broker': 'sends',
  'foliwake dev --remote': 'sends',
  'an origin that cannot stream': 503,
  'the history viewer': 403,
  'the review of an integration': 403,
  // A site without the setting `files`: a video is read by item and version.
  'the files API': 422,
  'the dashboard': 404,
  'foliwake dev': 404,
  'the media proxy of an application': 404,
};

function assertVideo({ status, headers }, expected) {
  assert.equal(status, expected);
  assert.equal(headers['content-type'], 'video/mp4');
  assert.equal(headers['content-disposition'], undefined, 'it is played, not saved');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['accept-ranges'], 'bytes');
}

async function assertSent({ ask }) {
  const whole = await ask(at);
  assertVideo(whole, 200);
  assert.ok(whole.body.equals(bytes));
  const head = await ask(at, { method: 'HEAD' });
  assertVideo(head, 200);
  assert.deepEqual([head.headers['content-length'], head.body.length], [String(SIZE), 0]);
  for (const [range, start, end] of [
    ['bytes=0-', 0, SIZE - 1],
    ['bytes=100-199', 100, 199],
    ['bytes=-50', SIZE - 50, SIZE - 1],
  ]) {
    const part = await ask(at, { headers: { Range: range } });
    assertVideo(part, 206);
    assert.equal(part.headers['content-range'], `bytes ${start}-${end}/${SIZE}`);
    assert.ok(part.body.equals(bytes.subarray(start, end + 1)));
  }
  const beyond = await ask(at, { headers: { Range: `bytes=${SIZE}-` } });
  assert.deepEqual([beyond.status, beyond.headers['content-range']], [416, `bytes */${SIZE}`]);
  assert.equal((await ask(at, { headers: { 'If-None-Match': etag } })).status, 304);
}

async function assertRefused({ ask, reads }, status) {
  for (const headers of [{}, { Range: 'bytes=0-9' }]) {
    const answer = await ask(at, { headers });
    assert.equal(answer.status, status);
    assertNotSent(answer, bytes, JSON.stringify(headers));
  }
  assert.deepEqual(reads, [], 'refused before it was read');
}

test('every responder is accounted for', () => {
  assert.deepEqual(Object.keys(EXPECTED).sort(), Object.keys(RESPONDERS).sort());
});

for (const [name, expected] of Object.entries(EXPECTED)) {
  describe(name, T, () => {
    let responder;
    before(async () => {
      responder = await RESPONDERS[name]();
    });
    after(() => responder?.close());

    if (expected === 'sends') test('sends a video, whole and by ranges', () => assertSent(responder));
    else test(`refuses a video with ${expected}, unread`, () => assertRefused(responder, expected));
  });
}
