// Regression of the preview Host check (preview-host-rebinding.test.js): it in createOrigin runs only when
// `authToken == null`. FOLIWAKE_PREVIEW_TOKEN set to an empty (or short)
// string is accepted on loopback (assertBindAllowed returns early for
// loopback, so the 32-character minimum is never applied), skips the Host
// check, and the handler then accepts `Authorization: Basic base64("preview:")`.
// A DNS-rebinding page is same-origin with the listener and may set that
// header itself, so drafts are readable again.
//
// Expected: a foreign Host is refused (421) unless a token of at least
// MIN_PREVIEW_TOKEN_LENGTH protects the listener (or an empty token is
// rejected at startup). Observed: 200 with the draft.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createOrigin } from '@foliwake/origin/server';
import { cleanupAll, helpPage, setup, writeContent } from '../publish/helpers.js';
import { listen, rawGet } from './helpers.js';

after(cleanupAll);

const SECRET = 'DRAFT-ONLY-SECRET-EMPTY-TOKEN';

for (const token of ['', 'abc']) {
  test(`preview with token ${JSON.stringify(token)} on loopback answers a foreign Host`, async () => {
    const { ws, store, publisher } = await setup();
    await writeContent(ws, 'help.md', helpPage(`Draft text ${SECRET}.`));
    assert.equal((await publisher.preview({ pages: ['help'], requestedBy: 'rereview' })).state, 'done');
    publisher.close();
    const server = createOrigin({ store, channel: 'preview', authToken: token, log: () => {} });
    const port = await listen(server);
    try {
      const auth = `Basic ${Buffer.from(`preview:${token}`).toString('base64')}`;
      const rebound = await rawGet(port, '/help', `attacker.example:${port}`, { Authorization: auth });
      assert.ok(!rebound.body.includes(SECRET), `draft leaked to a foreign Host (status ${rebound.status})`);
      assert.equal(rebound.status, 421);
    } finally {
      server.close();
    }
  });
}
