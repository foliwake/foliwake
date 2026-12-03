// The site database boundary: the server file and the sites share one
// write boundary, and nothing unknown is stored.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';

import { loadProjectConfig } from '../../dist/sites/config.js';
import { fileRevisionOf } from '../../dist/sites/server-file.js';
import { writeServerSettings, writeSites } from '../../dist/sites/site-writes.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { closeSiteStores, serverDatabaseFile } from '../../dist/sites/store/open.js';
import { readProjectSnapshot, writeComposed } from '../../dist/admin/project-snapshot.js';
import { hostedServer, plainSite, readJson } from './sites-database-helpers.js';

after(() => closeSiteStores());

test('a new live domain and a site taking the host it derives, at once: never both; the result loads', async () => {
  for (let round = 0; round < 3; round++) {
    const { file, env } = await hostedServer();
    const a = new SqliteSiteStore(serverDatabaseFile(file));
    const b = new SqliteSiteStore(serverDatabaseFile(file));
    const raw = await readJson(file);
    const fileRevision = fileRevisionOf(await readFile(file));
    const basedOn = await a.revision();
    const settings = writeServerSettings({ configFile: file, store: a, next: { ...raw, addresses: { ...raw.addresses, liveDomain: 'live2.example.test' } }, expectedFileRevision: fileRevision, basedOn, env });
    const site = writeSites({ configFile: file, store: b, writes: [{ id: 'clash', entry: plainSite('clash', { liveHosts: ['ultra.live2.example.test'], previewBaseHost: 'clash.preview.example.test' }), expect: { absent: true } }], actor: 't', action: 'create', env });
    const results = await Promise.allSettled([settings, site]);
    assert.ok(results.some((r) => r.status === 'rejected'), `round ${round}: both landed`);
    await loadProjectConfig({ file, env: {} }); // whichever won, the combined configuration is valid
    a.close();
    b.close();
  }
});

test('a settings write at a stale file or store revision changes nothing; a successful one moves the store revision', async () => {
  const { file, env } = await hostedServer();
  const store = new SqliteSiteStore(serverDatabaseFile(file));
  const raw = await readJson(file);
  const bytes = await readFile(file);
  await assert.rejects(writeServerSettings({ configFile: file, store, next: { ...raw, listeners: { livePort: 9080 } }, expectedFileRevision: 'sha256:stale', basedOn: 1, env }), { code: 'SETTINGS_CONFLICT' });
  await assert.rejects(writeServerSettings({ configFile: file, store, next: { ...raw, listeners: { livePort: 9080 } }, expectedFileRevision: fileRevisionOf(bytes), basedOn: 0, env }), { code: 'SETTINGS_CONFLICT' });
  assert.deepEqual(await readFile(file), bytes);
  assert.equal(await store.revision(), 1);
  await writeServerSettings({ configFile: file, store, next: { ...raw, listeners: { livePort: 9080 } }, expectedFileRevision: fileRevisionOf(bytes), basedOn: 1, env });
  assert.equal(await store.revision(), 2);
  assert.equal((await readJson(file)).listeners.livePort, 9080);
  store.close();
});

test('the admin never saves the file and a site in one go', async () => {
  const { file } = await hostedServer();
  const snapshot = await readProjectSnapshot(file);
  const raw = structuredClone(snapshot.raw);
  raw.listeners = { livePort: 9080 };
  raw.sites[1] = { ...raw.sites[1], previewTokenEnv: 'GADGET_X' };
  await assert.rejects(writeComposed(file, snapshot, raw, 'account:acc_test'), { code: 'CONFIG_MIXED_SAVE' });
});

test('unknown nested settings are refused, never stored (cache.password, a source setting, a credential slot)', async () => {
  const { file, env } = await hostedServer();
  const store = new SqliteSiteStore(serverDatabaseFile(file));
  const edit = async (change) => {
    const site = await store.get('ultra');
    return writeSites({ configFile: file, store, writes: [{ id: 'ultra', entry: change(structuredClone(site.entry)), expect: { revision: site.revision } }], actor: 't', action: 'update', env });
  };
  await assert.rejects(edit((e) => ({ ...e, cache: { ...e.cache, password: 'synthetic-secret-value' } })), (error) => error.problems.some((p) => /unknown key "cache.password"/.test(p)));
  await assert.rejects(edit((e) => ({ ...e, sources: e.sources.map((s) => (s.id === 'drupal' ? { ...s, settings: { ...s.settings, apiKey: 'synthetic-secret-value' } } : s)) })), (error) => error.problems.some((p) => /apiKey/.test(p)));
  await assert.rejects(edit((e) => ({ ...e, sources: e.sources.map((s) => (s.id === 'drupal' ? { ...s, credentials: { ...s.credentials, token: 'ULTRA_TOKEN' } } : s)) })), (error) => error.problems.some((p) => /unknown credential "token"/.test(p)));
  assert.equal(await store.revision(), 1);
  const history = JSON.stringify(await store.history('ultra', 10));
  assert.ok(!history.includes('synthetic-secret-value'));
  store.close();
});

test('P2 (recheck): a settings write that dies after the rename leaves the old revision; services still see the new file', async () => {
  const { createCliRuntime } = await import('../../dist/cli/core-runtime.js');
  const { watchStoredSites } = await import('../../dist/sites/watch.js');
  const { replaceServerFile } = await import('../../dist/sites/server-file.js');
  const { file } = await hostedServer();
  const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
  assert.deepEqual((await runtime.siteSettings('ultra')).liveHosts, ['ultra--default.live.example.net', 'ultra.live.example.net']);
  const project = await loadProjectConfig({ file, env: {} });
  const changes = [];
  const stop = await watchStoredSites({ project, onChange: (next) => changes.push(next), onError: (error) => changes.push(error), intervalMs: 20 });
  const store = new SqliteSiteStore(serverDatabaseFile(file));
  const raw = await readJson(file);
  const before = fileRevisionOf(await readFile(file));
  await assert.rejects(store.writeServerSettings(1, () => {
    replaceServerFile(file, { ...raw, addresses: { ...raw.addresses, liveDomain: 'live3.example.test' } }, before);
    throw new Error('the process dies here');
  }), /dies here/);
  assert.equal(await store.revision(), 1, 'the revision did not move');
  assert.deepEqual((await runtime.siteSettings('ultra')).liveHosts, ['ultra--default.live3.example.test', 'ultra.live3.example.test'], 'the runtime reloaded');
  const end = Date.now() + 5000;
  while (changes.length === 0 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
  stop();
  store.close();
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].sites.get('ultra').liveHosts, ['ultra--default.live3.example.test', 'ultra.live3.example.test']);
});
