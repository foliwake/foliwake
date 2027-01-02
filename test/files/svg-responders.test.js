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

/** Every responder of the table has a line here: whether it sends the picture. */
const SENDS = {
  'the live listener': true,
  'the preview listener': true,
  'a branch host': true,
  'the preview behind the one-port gate': true,
  'the Worker over its read broker': true,
  'foliwake dev --remote': true,
  'an origin that cannot stream': true,
  'the history viewer': true,
  'the review of an integration': true,
  // By its hash an original is sent by nobody, and `foliwake dev` shows the pictures of its own folder.
  'the files API': false,
  'the dashboard': false,
  'foliwake dev': false,
  'the media proxy of an application': true,
};

test('every responder is accounted for', () => {
  assert.deepEqual(Object.keys(SENDS).sort(), Object.keys(RESPONDERS).sort());
});

for (const [name, sends] of Object.entries(SENDS)) {
  describe(name, T, () => {
    let responder;
    before(async () => {
      responder = await RESPONDERS[name]();
    });
    after(() => responder?.close());

    test(sends ? 'sends it with the policy, each time' : 'does not send it', async () => {
      for (const [method, headers] of [
        ['GET', {}],
        ['GET', {}], // the second may come from a cache
        ['HEAD', {}],
        ['GET', { Range: 'bytes=0-9' }],
      ]) {
        const answer = await responder.ask(at, { method, headers });
        const what = `${method} ${JSON.stringify(headers)}: ${answer.status}`;
        if (!sends) {
          assertNotSent(answer, bytes, what);
          continue;
        }
        assert.ok([200, 206].includes(answer.status), what);
        assert.deepEqual(svgHeaders(answer.headers), SAFE, what);
        if (method === 'GET' && answer.status === 200) assert.ok(answer.body.equals(bytes), what);
      }
      const known = await responder.ask(at, { headers: { 'If-None-Match': etag } });
      if (known.status === 304) assert.equal(known.body.length, 0);
    });
  });
}
