// A CI key works until its expiry, over HTTP: a leaked key stops working by itself. A key made before keys
// had an expiry keeps working and is listed without one, so its owner rotates it.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import { engineRemoteCaller as createRemoteCaller } from '../helpers/engine-caller.js';
import { coreErrorOf } from '../core/helpers.js';
import { keyFor, startTestApi } from './helpers.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const whoamiWith = (base, token) => fetch(`${base}/api/rpc/whoami`, { headers: { authorization: `Bearer ${token}` } });

/** Sets a key's expiry straight in the accounts database, as time passing (or an old database) would. */
function setExpiry(t, id, expiresAt) {
  const db = new DatabaseSync(t.auth.accountsFile);
  try {
    db.prepare('UPDATE ci_keys SET expires_at = ? WHERE id = ?').run(expiresAt, id);
  } finally {
    db.close();
  }
}

describe('CI key expiry', () => {
  let t;
  let core;
  before(async () => {
    t = await startTestApi();
    core = createRemoteCaller({ origin: t.base, token: await keyFor(t) });
  });
  after(() => t.close());

  const makeKey = (more = {}) => core.account.keys.create({ sites: ['acme'], label: 'pipeline', ...more });

  test('a new key expires after 365 days unless told otherwise', async () => {
    const { ciKey } = await makeKey();
    assert.equal(ciKey.expiresAt, ciKey.createdAt + 365 * DAY_MS);
    const listed = (await core.account.keys.ci()).find((key) => key.id === ciKey.id);
    assert.equal(listed.expiresAt, ciKey.expiresAt, 'the list shows the expiry');
  });

  test('the expiry can be chosen at creation, up to 730 days', async () => {
    const { ciKey } = await makeKey({ expiresInDays: 30 });
    assert.equal(ciKey.expiresAt, ciKey.createdAt + 30 * DAY_MS);
    await coreErrorOf(makeKey({ expiresInDays: 731 }));
    await coreErrorOf(makeKey({ expiresInDays: 0 }));
  });

  test('a key past its expiry is refused with CI_KEY_EXPIRED and a fix', async () => {
    const { key, ciKey } = await makeKey();
    assert.equal((await whoamiWith(t.base, key)).status, 200, 'it works before');
    setExpiry(t, ciKey.id, Date.now() - 1000);
    const refused = await whoamiWith(t.base, key);
    assert.equal(refused.status, 401);
    const { coreError } = (await refused.json()).error.data;
    assert.equal(coreError.code, 'CI_KEY_EXPIRED');
    assert.match(coreError.message, /new key.*CI secret/);
    // `/api/version` refuses nobody: such a key gets what a stranger gets.
    const version = await fetch(`${t.base}/api/version`, { headers: { authorization: `Bearer ${key}` } });
    assert.deepEqual([version.status, (await version.json()).engine], [200, '0.0.0']);
    const listed = (await core.account.keys.ci()).find((k) => k.id === ciKey.id);
    assert.ok(listed, 'an expired key stays listed until it is revoked');
  });

  test('a key made before expiry existed keeps working and is listed without one', async () => {
    const { key, ciKey } = await makeKey();
    setExpiry(t, ciKey.id, null);
    assert.equal((await whoamiWith(t.base, key)).status, 200);
    const listed = (await core.account.keys.ci()).find((k) => k.id === ciKey.id);
    assert.equal(listed.expiresAt, null);
  });
});
