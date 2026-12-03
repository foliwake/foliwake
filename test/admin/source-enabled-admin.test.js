// The dashboard's «Disable source» / «Enable source» on a server whose sites are in its database (the dev
// server's setup): `sources.disable|enable` over the admin's `/api/rpc/*`, through a REAL `foliwake admin`
// process. The admin's core runtime read the site entry from the file only, which lists no stored site,
// and answered "There is no such site." (SITE_UNKNOWN). Now the entry is read and written in the store.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { after, before, test } from 'node:test';

import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { closeSiteStores, serverDatabaseFile } from '../../dist/sites/store/open.js';
import { hostedServer } from '../sites/sites-database-helpers.js';
import { signIn, startAdmin } from './helpers.js';

let server;
let admin;

// The variables the gadget site of the fixture names, so its settings resolve in the admin.
const credentials = {
  GADGET_S3_ACCESS_KEY: 'test-access',
  GADGET_S3_SECRET_KEY: 'test-secret',
  GADGET_DRIVE_SA_KEY: '{}',
  GADGET_PREVIEW_TOKEN: 'test-preview-token',
};

before(async () => {
  server = await hostedServer();
  admin = await startAdmin(server.file, { env: { ...server.env, ...credentials } });
  await admin.signInLink(); // makes the owner
});

after(async () => {
  await admin?.stop();
  closeSiteStores();
  if (server) await rm(server.dir, { recursive: true, force: true });
});

const data = (response) => {
  assert.equal(response.status, 200, response.text);
  return response.json.result.data;
};

const storedLessons = async () => {
  const store = new SqliteSiteStore(serverDatabaseFile(server.file));
  try {
    const stored = await store.get('gadget');
    return { revision: stored.revision, lessons: stored.entry.sources.find((s) => s.id === 'lessons') };
  } finally {
    store.close();
  }
};

test('a database site: the dashboard disables and enables a source; the file stays as it is', async () => {
  const owner = await signIn(admin);
  const fileBefore = await readFile(server.file, 'utf8');
  const before = await storedLessons();

  const disabled = data(await owner.post('/api/rpc/sources.disable', { site: 'gadget', source: 'lessons' }));
  assert.deepEqual([disabled.enabled, disabled.unchanged], [false, false]);
  assert.equal(disabled.revision, String(before.revision + 1));
  assert.equal((await storedLessons()).lessons.enabled, false);

  const again = data(await owner.post('/api/rpc/sources.disable', { site: 'gadget', source: 'lessons' }));
  assert.deepEqual([again.unchanged, again.revision], [true, disabled.revision]);

  const input = { site: 'gadget', source: 'lessons', expect: { revision: disabled.revision } };
  const enabled = data(await owner.post('/api/rpc/sources.enable', input));
  assert.deepEqual([enabled.enabled, enabled.unchanged], [true, false]);
  const now = await storedLessons();
  assert.deepEqual(now.lessons, before.lessons, 'the entry is as it was before');
  assert.equal(await readFile(server.file, 'utf8'), fileBefore, 'the file names the store; no site is written to it');
});
