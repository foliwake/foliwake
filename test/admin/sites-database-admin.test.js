// The admin on a server whose sites are in its database:
// it reads the file's settings with the stored sites, saves a site edit to the store
// at the revision it read (the write core's sites.update uses) and shared settings to
// the file, and a stale page is a conflict either way.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';

import { readProjectSnapshot } from '../../dist/admin/project-snapshot.js';
import { readProject } from '../../dist/admin/views.js';
import { createSite, updateShared, updateSite } from '../../dist/admin/writes.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { closeSiteStores, serverDatabaseFile } from '../../dist/sites/store/open.js';
import { hostedCopy, hostedServer, plainSite } from '../sites/sites-database-helpers.js';

after(() => closeSiteStores());

async function server() {
  const { file, env } = await hostedServer();
  return { file, ctx: { file, env: {}, create: false } };
}

test('the dashboard reads the stored sites; a site edit goes to the store, the file stays as it is', async () => {
  const { file, ctx } = await server();
  const snapshot = await readProjectSnapshot(file);
  const state = await readProject(snapshot, {});
  assert.deepEqual(state.entries.map((entry) => [entry.id, entry.problem]), [['ultra', null], ['gadget', null]]);
  const fileBefore = await readFile(file);
  // `org` is not a dashboard field (it is the installation's); the edit leaves it as stored.
  const { org: _org, ...gadget } = state.entries[1].raw;
  const saved = await updateSite({ ...ctx, actor: 'account:acc_000000000000000000000001' }, 'gadget', { revision: snapshot.revision, site: { ...gadget, media: { resize: 'engine' } } });
  assert.notEqual(saved.revision, snapshot.revision);
  assert.deepEqual(await readFile(file), fileBefore);
  const store = new SqliteSiteStore(serverDatabaseFile(file));
  const stored = await store.get('gadget');
  assert.equal(stored.revision, 2);
  assert.deepEqual(stored.entry.media, { resize: 'engine' });
  assert.equal(stored.org, 'gadget');
  assert.equal((await store.history('gadget', 1))[0].actor, 'account:acc_000000000000000000000001', 'the signed-in account writes, not a fixed dashboard actor');
  // The page that loaded the old revision: a conflict, nothing saved.
  await assert.rejects(updateSite(ctx, 'gadget', { revision: snapshot.revision, site: { ...gadget, previewTokenEnv: 'X_TOKEN' } }), { code: 'CONFIG_CONFLICT' });
  // A change by another process moves the dashboard's revision too.
  const now = await readProjectSnapshot(file);
  await store.write([{ id: 'ultra', entry: { ...(await store.get('ultra')).entry, previewTokenEnv: 'ULTRA_OTHER' }, expect: { revision: 1 } }], { basedOn: await store.revision(), actor: 'test', action: 'update', unchanged: () => true });
  await assert.rejects(updateSite(ctx, 'gadget', { revision: now.revision, site: { ...gadget, previewTokenEnv: 'X_TOKEN' } }), { code: 'CONFIG_CONFLICT' });
  store.close();
});

test('shared settings go to the file, which keeps naming the database; a new site goes to the store', async () => {
  const { file, ctx } = await server();
  const snapshot = await readProjectSnapshot(file);
  await updateShared(ctx, { revision: snapshot.revision, listeners: { livePort: 9080, previewPort: 9081 } });
  const written = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(written.listeners, { livePort: 9080, previewPort: 9081 });
  assert.deepEqual(written.siteStore, { kind: 'sqlite' });
  assert.equal(written.sites, undefined);
  const next = await readProjectSnapshot(file);
  await createSite(ctx, { revision: next.revision, site: plainSite('fresh') });
  const store = new SqliteSiteStore(serverDatabaseFile(file));
  assert.deepEqual((await store.list()).sites.map((site) => [site.id, site.revision]), [['ultra', 1], ['gadget', 1], ['fresh', 1]]);
  assert.equal((await store.history('fresh', 1))[0].action, 'create');
  store.close();
  assert.equal(JSON.parse(await readFile(file, 'utf8')).sites, undefined);
});
