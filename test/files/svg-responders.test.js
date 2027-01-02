// A published SVG picture at everything that answers a request for a stored file (the table of
// test/helpers/download-responders.js). Whoever sends it says with every answer that a browser may run and load nothing
// of it, also when the bytes hold a script that the check of an upload would refuse (docs/contracts/media-catalog.md
// §8.3).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { RESPONDERS } from '../helpers/download-responders.js';
import { LISTED_SVG, assertNotSent } from '../helpers/download-site.js';
import { SAFE, svgHeaders } from '../helpers/svg.js';
import { cleanupAll } from '../publish/helpers.js';

const T = { timeout: 120_000 };
const { bytes, etag, path: at } = LISTED_SVG;

after(cleanupAll);

/** What a range of ten bytes and a browser that has the file are answered: by parts, or with the whole file again. */
const IN_PARTS = { range: 206, known: 304 };
const WHOLE = { range: 200, known: 200 };

/** Every responder of the table has a line here: how it sends the picture; null: it does not. */
const SENDS = {
  'the live listener': IN_PARTS,
  'the preview listener': IN_PARTS,
  'a branch host': IN_PARTS,
  'the preview behind the one-port gate': IN_PARTS,
  'the Worker over its read broker': IN_PARTS,
  'foliwake dev --remote': WHOLE,
  'an origin that cannot stream': WHOLE,
  'the history viewer': { range: 200, known: 304 },
  'the review of an integration': WHOLE,
  // By its hash an original is sent by nobody, and `foliwake dev` shows the pictures of its own folder.
  'the files API': null,
  'the dashboard': null,
  'foliwake dev': null,
  'the media proxy of an application': WHOLE,
};

test('every responder is accounted for', () => {
  assert.deepEqual(Object.keys(SENDS).sort(), Object.keys(RESPONDERS).sort());
});

/** The requests of the table, each with the status and the bytes it is answered. */
const requestsOf = ({ range, known }) => [
  ['GET', {}, 200, bytes],
  ['GET', {}, 200, bytes], // this one may come from a cache
  ['HEAD', {}, 200, Buffer.alloc(0)],
  ['GET', { Range: 'bytes=0-9' }, range, range === 206 ? bytes.subarray(0, 10) : bytes],
  ['GET', { 'If-None-Match': etag }, known, known === 304 ? Buffer.alloc(0) : bytes],
];

for (const [name, sends] of Object.entries(SENDS)) {
  describe(name, T, () => {
    let responder;
    before(async () => {
      responder = await RESPONDERS[name]();
    });
    after(() => responder?.close());

    test(sends ? 'sends it with the policy, each time' : 'does not send it', async () => {
      for (const [method, headers, status, body] of requestsOf(sends ?? WHOLE)) {
        const answer = await responder.ask(at, { method, headers });
        const what = `${method} ${JSON.stringify(headers)}`;
        if (sends === null) {
          assertNotSent(answer, bytes, what);
          continue;
        }
        assert.equal(answer.status, status, what);
        assert.deepEqual(svgHeaders(answer.headers), SAFE, what);
        assert.ok(answer.body.equals(body), `${what}: ${answer.body.length} bytes`);
      }
    });
  });
}
