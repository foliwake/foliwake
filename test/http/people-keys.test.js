// A key revoked through the people procedures (account.keys.revoke / revokeAll, as the
// admin's «Signed-in computers» calls them) stops an already-issued bearer token on its
// very next request, over HTTP.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { engineRemoteCaller as createRemoteCaller } from '../helpers/engine-caller.js';
import { keyFor, startTestApi } from './helpers.js';

const whoamiWith = (base, token) => fetch(`${base}/api/rpc/whoami`, { headers: { authorization: `Bearer ${token}` } });

describe('revoking signed-in computers through the people procedures', () => {
  let t;
  before(async () => {
    t = await startTestApi();
  });
  after(() => t.close());

  test('revoke: the other computer’s token is refused on its next request; this one keeps working', async () => {
    const first = await keyFor(t);
    const second = await keyFor(t);
    assert.equal((await whoamiWith(t.base, second)).status, 200, 'the second token works before');
    const core = createRemoteCaller({ origin: t.base, token: first });
    const keys = await core.account.keys.list();
    assert.equal(keys.length, 2);
    // Oldest first: the first key is the one this caller holds.
    await core.account.keys.revoke({ key: keys[1].id });
    const refused = await whoamiWith(t.base, second);
    assert.equal(refused.status, 401);
    assert.equal((await refused.json()).error.data.coreError.code, 'TOKEN_INVALID');
    assert.equal((await whoamiWith(t.base, first)).status, 200);
  });

  test('revokeAll: every token of the account, the caller’s own included, is refused next', async () => {
    const held = await keyFor(t);
    const core = createRemoteCaller({ origin: t.base, token: held });
    const { revoked } = await core.account.keys.revokeAll();
    assert.ok(revoked >= 1);
    const refused = await whoamiWith(t.base, held);
    assert.equal(refused.status, 401);
    assert.equal((await refused.json()).error.data.coreError.code, 'TOKEN_INVALID');
  });
});
