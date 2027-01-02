import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { startOrigin } from '@foliwake/origin/server';
import { DEFAULT_SITE_CONFIG } from '@foliwake/release-formats/site-config';
import { settingsDelivery } from '../../dist/sites/redirect-delivery.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { codeProvenanceKey, codeProvenanceRecord, codeReleaseId, codeReleaseKey } from '../../dist/publish/records.js';
import { canonicalBytes } from '../../dist/shared/canonical.js';
import { cleanupAll, commitCode, dbIn, editFile, readJson } from './helpers.js';
import { done, inventory, listener, siteContext } from './settings-listener.js';

after(cleanupAll);

const check = settingsDelivery({ id: 'local', cache: {} });

test('the settings answer must name this challenge, site, channel, kind and a positive integer', async (t) => {
  const origin = await listener(t, 'live');
  inventory(t)({ live: [origin.url] });
  const valid = { ...origin, nonce: undefined, status: 204 };
  for (const change of [
    { nonce: 'b'.repeat(32) },
    { site: 'other' },
    { channel: 'preview' },
    { kind: 'unknown' },
    { level: '02' },
    { level: '2.0' },
    { level: 2 ** 53 },
    { status: 401 },
    { status: 503 },
  ]) {
    Object.assign(origin, valid, change);
    assert.match(await check('live', 2), /no valid answer/);
  }
  Object.assign(origin, valid, { level: 3 });
  assert.equal(await check('live', 2), null);
});

test('known listener gaps refuse activation even when the listed listener is compatible', async (t) => {
  const set = inventory(t);
  set({});
  assert.match(await check('live', 2), /No live listener/);
  const origin = await listener(t, 'live');
  set({ live: [origin.url] });
  const both = settingsDelivery({ id: 'local', cache: { several: { cloudflare: {}, varnish: true } } });
  assert.match(await both('live', 2), /Cloudflare Worker/);
  origin.kind = 'worker';
  assert.match(await both('live', 2), /Varnish/);
  origin.channel = 'preview';
  set({ preview: [origin.url] });
  assert.match(await check('preview', 2), /no valid answer/);
});

test('a protected preview advertises the installed level while keeping its challenge', async (t) => {
  const store = createMemoryStore();
  const server = await startOrigin({ store, port: 0, channel: 'preview', authToken: 'protected' });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  inventory(t)({ preview: ['http://127.0.0.1:' + server.address().port] });
  assert.equal(await check('preview', 2), null);
  assert.match(await check('preview', 3), /reported level 2/);
});

test('level 1 makes zero listener requests throughout the publication and branch lifecycle', async (t) => {
  const { publisher, branches, cwd, origin } = await siteContext(t);
  const first = done(await publisher.init());
  done(await publisher.publish({ pages: ['home'] }));
  done(await publisher.preview());
  done(await branches.bootstrap());
  await editFile(cwd, 'styles/styles.css', (text) => text + '\n/* another release */\n');
  commitCode(cwd);
  const { codeRelease, sourceRevision } = done(await publisher.prepareCode());
  done(await branches.select({ branch: 'feature', codeRelease, sourceRevision }));
  done(await publisher.promoteCode({ codeRelease }));
  done(await publisher.rollbackCode({ to: first.codeRelease }));
  const migration = done(await publisher.prepareMigration({ codeRelease }));
  done(await publisher.commitMigration({ preview: migration.siteRelease }));
  done(await publisher.rollback({ to: first.siteRelease }));
  assert.equal(origin.calls.length, 0);
});

test('the publisher and branch manager refuse a release above their own reader level without probing', async (t) => {
  const { publisher, branches, store, origin } = await siteContext(t);
  const init = done(await publisher.init());
  const record = await readJson(store, codeReleaseKey(init.codeRelease));
  record.site_settings = { version: 1, min_reader: 3, config: DEFAULT_SITE_CONFIG };
  const codeRelease = codeReleaseId(record);
  await store.putCreateOnly(codeReleaseKey(codeRelease), canonicalBytes(record));
  const code = { codeRelease, sourceRevision: init.sourceRevision };
  const key = codeProvenanceKey(codeRelease, init.sourceRevision.slice(4));
  await store.putCreateOnly(key, canonicalBytes(codeProvenanceRecord(codeRelease, init.sourceRevision, null)));
  const selected = await branches.select({ branch: 'feature', ...code });
  assert.equal(selected.code, 'BRANCH_SETTINGS_UNSUPPORTED');
  assert.match(selected.message, /requires level 3.*supports level 2.*Update/);
  assert.equal(await branches.resolve('feature'), null);
  const promoted = await publisher.promoteCode(code);
  assert.match(promoted.message, /requires level 3.*supports level 2.*Update/);
  assert.equal((await readJson(store, 'refs/live.json')).site_release, init.siteRelease);
  assert.equal(origin.calls.length, 0);
});

test('level 1 rebase and recovery reuse the code without contacting any listener', async (t) => {
  const hooks = {};
  const { publisher, store, origin, cwd } = await siteContext(t, hooks);
  done(await publisher.init());
  const { open } = await import('./helpers.js');
  const other = await open(cwd, store, { dbPath: dbIn(cwd, 'second.sqlite'), purger: null });
  t.after(() => other.close());
  await editFile(cwd, 'styles/styles.css', (text) => text + '\n/* rebase */\n');
  commitCode(cwd);
  const { codeRelease } = done(await publisher.prepareCode());
  let attempts = 0;
  hooks.beforeCas = async () => {
    attempts++;
    if (attempts === 1) done(await other.publish({ pages: ['home'] }));
    else store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous' });
  };
  const result = done(await publisher.promoteCode({ codeRelease }));
  assert.equal(attempts, 2);
  assert.ok(publisher.history(result.operationId).some(({ state }) => state === 'commit_unknown'));
  assert.equal(origin.calls.length, 0);
});

test('legacy branch code needs no probe and a stripped settings record cannot pass as legacy', async (t) => {
  const { publisher, store, branches, origin } = await siteContext(t);
  const { codeRelease, sourceRevision } = done(await publisher.init());
  const key = codeReleaseKey(codeRelease);
  const stored = await store.get(key);
  const record = JSON.parse(stored.body);
  delete record.site_settings;
  const legacy = codeReleaseId(record);
  await store.putCreateOnly(codeReleaseKey(legacy), canonicalBytes(record));
  done(await branches.select({ branch: 'legacy', codeRelease: legacy, sourceRevision }));
  await store.putIfMatch(key, canonicalBytes(record), stored.token);
  const result = await branches.select({ branch: 'legacy', codeRelease, sourceRevision });
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'BRANCH_CODE_INVALID');
  assert.match(result.message, /does not hash/);
  assert.equal((await branches.resolve('legacy')).codeRelease, legacy);
  const bootstrap = await branches.bootstrap({ branch: 'main' });
  assert.equal(bootstrap.state, 'failed');
  assert.equal(bootstrap.code, 'BRANCH_CODE_INVALID');
  assert.match(bootstrap.message, /does not hash/);
  assert.equal(await branches.resolve('main'), null);
  assert.equal(origin.calls.length, 0);
});

test('an unreachable listener cannot authorize a change', async (t) => {
  const store = createMemoryStore();
  const server = await startOrigin({ store, port: 0 });
  const url = 'http://127.0.0.1:' + server.address().port;
  await new Promise((resolve) => server.close(resolve));
  inventory(t)({ live: [url] });
  const reason = await check('live', 2);
  assert.ok(reason.includes(url));
  assert.match(reason, /no valid answer/);
});
