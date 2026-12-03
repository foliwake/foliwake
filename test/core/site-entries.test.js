// core sites.get / sites.update / sites.history over the site database,
// and the CLI runtime that sees a change without
// being made again (what `api serve` runs on).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { writeSites } from '../../dist/sites/site-writes.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { closeSiteStores, serverDatabaseFile } from '../../dist/sites/store/open.js';
import { hostedCopy, hostedServer, plainSite } from '../sites/sites-database-helpers.js';

after(() => closeSiteStores());

const orgAdmin = (org, role = 'admin') => ({ principal: `account:${org}-${role}`, installation: false, memberships: [{ org, role, live: true, sites: null }] });

async function server() {
  const { file, env } = await hostedServer();
  const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
  return { file, runtime };
}

const coreError = (code) => (error) => error.coreError?.code === code;

test('the installation reads and writes the whole entry at the revision it saw; a stale revision is a conflict', async () => {
  const { runtime } = await server();
  const core = createOperatorCaller(runtime);
  const got = await core.sites.get({ site: 'gadget' });
  assert.equal(got.revision, 1);
  assert.equal(got.org, 'gadget');
  assert.equal(got.serverFields, 'shown');
  assert.equal(got.entry.storage.bucket, 'foliwake-gadget');
  const saved = await core.sites.update({ site: 'gadget', expect: { revision: 1 }, entry: { ...got.entry, media: { resize: 'engine' } } });
  assert.deepEqual(saved, { site: 'gadget', revision: 2 });
  await assert.rejects(core.sites.update({ site: 'gadget', expect: { revision: 1 }, entry: got.entry }), coreError('SITE_CONFLICT'));
  await assert.rejects(core.sites.update({ site: 'gadget', expect: { revision: 2 }, entry: { ...got.entry, storage: { ...got.entry.storage, bucket: 'foliwake-elsewhere' } } }), coreError('FIELD_BOUND'));
  const history = await core.sites.history({ site: 'gadget' });
  assert.deepEqual(history.revisions.map(({ revision, action, actor, changed }) => [revision, action, actor, changed]), [[2, 'update', 'operator:cli', ['media']], [1, 'create', 'operator:migration', ['code', 'id', 'media', 'org', 'previewTokenEnv', 'sources', 'stateDir', 'storage', 'branchHostDomain'].sort()]]);
  // The runtime itself serves the change: the next read resolves the new setting.
  assert.deepEqual((await runtime.siteSettings('gadget')).imageResize, { by: 'engine' });
});

test('an invalid entry is refused with its problems, the bucket and paths hidden', async () => {
  const { runtime } = await server();
  const core = createOperatorCaller(runtime);
  const { entry } = await core.sites.get({ site: 'ultra' });
  await assert.rejects(core.sites.update({ site: 'ultra', expect: { revision: 1 }, entry: { ...entry, previewTokenEnv: 'the-secret-itself' } }), (error) => {
    assert.equal(error.coreError.code, 'SITE_CONFIG_INVALID');
    assert.ok(error.coreError.fields.some((field) => /previewTokenEnv/.test(field.message)));
    assert.ok(error.coreError.fields.every((field) => !field.message.includes('foliwake-ultra')));
    return true;
  });
});

test('an organisation admin: its own sites only, without the installation fields, which stay as they are', async () => {
  const { runtime } = await server();
  const core = createCaller(runtime, { grant: orgAdmin('gadget') });
  const got = await core.sites.get({ site: 'gadget' });
  assert.equal(got.serverFields, 'hidden');
  for (const key of ['code', 'stateDir', 'storage']) assert.equal(key in got.entry, false, key);
  const saved = await core.sites.update({ site: 'gadget', expect: { revision: 1 }, entry: { ...got.entry, previewTokenEnv: 'GADGET__NEW_TOKEN' } });
  assert.equal(saved.revision, 2);
  const stored = await createOperatorCaller(runtime).sites.get({ site: 'gadget' });
  assert.equal(stored.entry.storage.bucket, 'foliwake-gadget', 'the installation fields were kept');
  assert.equal(stored.entry.previewTokenEnv, 'GADGET__NEW_TOKEN');
  await assert.rejects(core.sites.update({ site: 'gadget', expect: { revision: 2 }, entry: { ...got.entry, org: 'default' } }), coreError('FIELD_SERVER_OWNED'));
  await assert.rejects(core.sites.update({ site: 'gadget', expect: { revision: 2 }, entry: { ...got.entry, stateDir: '/tmp/elsewhere' } }), coreError('FIELD_SERVER_OWNED'));
  const withOperator = { ...got.entry, sources: got.entry.sources.map((source) => ({ ...source, operator: { allowPrivateHosts: ['10.0.0.1'] } })) };
  await assert.rejects(core.sites.update({ site: 'gadget', expect: { revision: 2 }, entry: withOperator }), coreError('FIELD_SERVER_OWNED'));
  await assert.rejects(core.sites.get({ site: 'ultra' }), coreError('FORBIDDEN'));
  await assert.rejects(createCaller(runtime, { grant: orgAdmin('gadget', 'developer') }).sites.get({ site: 'gadget' }), coreError('ROLE_FORBIDS'));
  await assert.rejects(createCaller(runtime, { grant: orgAdmin('gadget', 'author') }).sites.history({ site: 'gadget' }), coreError('ROLE_FORBIDS'));
});

test('the runtime sees a site added by another process without being made again', async () => {
  const { file, runtime } = await server();
  assert.deepEqual((await runtime.sites()).map((site) => site.id), ['ultra', 'gadget']);
  const other = new SqliteSiteStore(serverDatabaseFile(file));
  await writeSites({ configFile: file, store: other, writes: [{ id: 'fresh', entry: plainSite('fresh'), expect: { absent: true } }], actor: 'test', action: 'create', env: {} });
  other.close();
  assert.deepEqual((await runtime.sites()).map((site) => site.id), ['ultra', 'gadget', 'fresh']);
  assert.equal((await createOperatorCaller(runtime).sites.get({ site: 'fresh' })).revision, 1);
});

test('a configuration that lists its sites in the file: SITES_IN_FILE', async () => {
  const { file } = await hostedCopy();
  const core = createOperatorCaller(createCliRuntime({ configFile: file, contentFolder: null, debug: false }));
  await assert.rejects(core.sites.get({ site: 'ultra' }), coreError('SITES_IN_FILE'));
});
