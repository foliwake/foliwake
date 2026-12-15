// Who may use the read side of the files API (slice 4d): the download route needs `files.read` and the `check`
// batch `files.write` on the site, like every files route. Refused: another site, an author extension's key, a CI
// key (its `ci` role has no files grant), an account without a role on the site, an unsigned request.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { engineRemoteCaller as createRemoteCaller } from '../helpers/engine-caller.js';
import { OWNER, keyFor } from '../http/helpers.js';
import { mp3Bytes, sha256Of, startUploadApi } from './upload-helpers.js';

const OUTSIDER = 'outsider@example.com';

let t;
let audio;
let keys;
before(async () => {
  t = await startUploadApi();
  const store = createMemoryStore();
  t.use(store);
  audio = mp3Bytes(1000);
  await store.putCreateOnly(`media/${sha256Of(audio)}.mp3`, audio, 'audio/mpeg');
  const core = createRemoteCaller({ origin: t.api.base, token: t.ownerKey });
  const ci = await core.account.keys.create({ sites: ['acme'], label: 'pipeline' });
  t.api.auth.accounts.store.createAccount({ email: OUTSIDER }); // signed in, no role on any site
  keys = {
    outsider: await keyFor(t.api, OUTSIDER),
    extension: await keyFor(t.api, OWNER, 'foliwake-extension/0.2.0'),
    ci: ci.key,
  };
});
after(() => t.close());

const download = (token, site = 'acme') =>
  fetch(`${t.api.base}/api/sites/${site}/files/${sha256Of(audio)}.mp3`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const check = (token, site = 'acme') =>
  fetch(`${t.api.base}/api/sites/${site}/files/batch`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      operation: 'check',
      objects: [{ sha256: sha256Of(audio), bytes: audio.length, ext: 'mp3' }],
    }),
  });

const codeOf = async (response) => (await response.json()).error?.code;

test('the owner and an author may download and check', async () => {
  for (const token of [t.ownerKey, t.authorKey]) {
    assert.equal((await download(token)).status, 200);
    const checked = await check(token);
    assert.equal(checked.status, 200);
    assert.equal((await checked.json()).objects[0].status, 'present');
  }
});

test('another site, an extension key, a CI key, no role and an unsigned request are refused', async () => {
  for (const call of [download, check]) {
    assert.equal((await call(t.ownerKey, 'other')).status, 404, 'another site');
    const extension = await call(keys.extension);
    assert.equal(extension.status, 403);
    assert.equal(await codeOf(extension), 'KEY_FORBIDS');
    const ci = await call(keys.ci);
    assert.equal(ci.status, 403, 'a CI key has no files grant');
    const outsider = await call(keys.outsider);
    assert.equal(outsider.status, 403, 'an account without a role on the site');
    assert.equal(await codeOf(outsider), 'FORBIDDEN');
  }
  assert.equal((await download(null)).status, 401);
});
