// Two existing sites (slice 4d, files API read side): an author whose membership is narrowed to `acme` may download
// from and check `acme`, and is refused on `beta`, which exists, has its own store and holds the same file. The
// refusal comes before anything opens `beta`'s store: the route resolves a site's store only after site access.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { fakeRuntime } from '../core/helpers.js';
import { keyFor, startTestApi } from '../http/helpers.js';
import { SETTINGS, mp3Bytes, sha256Of } from './upload-helpers.js';

const NARROW = 'narrow@example.com';

let t;
let key;
let audio;
const opened = [];
before(async () => {
  audio = mp3Bytes(1000);
  const stores = { acme: createMemoryStore(), beta: createMemoryStore() };
  for (const store of Object.values(stores)) {
    await store.putCreateOnly(`media/${sha256Of(audio)}.mp3`, audio, 'audio/mpeg');
  }
  const { runtime } = fakeRuntime();
  runtime.sites = async () => [
    { id: 'acme', privateValues: {} },
    { id: 'beta', privateValues: {} },
  ];
  const fileSiteOf = async (site) => {
    opened.push(site.id);
    return { id: site.id, store: stores[site.id], settings: SETTINGS, scratchDir: '/nonexistent' };
  };
  const setup = (accounts) => {
    const narrow = accounts.store.createAccount({ email: NARROW });
    accounts.store.setMembership('default', narrow.id, { role: 'author', sites: ['acme'] });
  };
  t = await startTestApi({ runtime, setup, files: { fileSiteOf } });
  key = await keyFor(t, NARROW);
});
after(() => t.close());

const download = (site) =>
  fetch(`${t.base}/api/sites/${site}/files/${sha256Of(audio)}.mp3`, { headers: { authorization: `Bearer ${key}` } });

const check = (site) =>
  fetch(`${t.base}/api/sites/${site}/files/batch`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ operation: 'check', objects: [{ sha256: sha256Of(audio), bytes: 1000, ext: 'mp3' }] }),
  });

test('a member of one site reads and checks it, and is refused on the other before its store is opened', async () => {
  assert.equal((await download('acme')).status, 200);
  assert.equal((await check('acme')).status, 200);
  const refusedDownload = await download('beta');
  const refusedCheck = await check('beta');
  assert.equal(refusedDownload.status, 403, await refusedDownload.text());
  assert.equal(refusedCheck.status, 403);
  assert.deepEqual([...new Set(opened)], ['acme'], "beta's store is never opened");
});
