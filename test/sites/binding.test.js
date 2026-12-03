// P4M-02: site bindings, refusals and adoption (memory stores, temp state).
// Every refusal must leave the bucket and the state directory untouched.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { createPublisher } from '../../dist/publish/index.js';
import { canonicalBytes } from '../../dist/shared/canonical.js';
import { readSiteBinding, SiteBindingError, stateBindingPath } from '../../dist/sites/binding.js';
import { createSiteContext } from '../../dist/sites/context.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { dirSnapshot, makeProject, memorySnapshot, writesIn } from '../publish/sites-helpers.js';

let project;
const contexts = [];

beforeEach(async () => {
  project = await makeProject();
});

afterEach(async () => {
  while (contexts.length) contexts.pop().close();
  await project.cleanup();
});

async function ctx(site, store) {
  const context = await createSiteContext(site, { store });
  contexts.push(context);
  return context;
}

async function initSite(id, store) {
  const context = await ctx(project.site(id), store);
  await context.checkBinding({ intent: 'init' });
  const publisher = await context.openPublisher();
  const out = await publisher.init();
  assert.ok(['committed', 'done'].includes(out.state), JSON.stringify(out));
  return { context, publisher };
}

// A legacy (single-site) installation of `site`'s sources in `store`
// and `site.dbPath`, created without any binding.
async function legacyInstall(site, store, { purger } = {}) {
  const publisher = await createPublisher({
    store,
    dbPath: site.dbPath,
    cwd: site.codeRoot,
    contentRoot: site.contentRoot,
    site: 'local',
    settleDelayMs: 20,
    ...(purger ? { purger } : {}),
  });
  const init = await publisher.init();
  assert.ok(['committed', 'done'].includes(init.state), JSON.stringify(init));
  const published = await publisher.publish({ pages: ['help'] });
  assert.equal(published.state, 'committed', JSON.stringify(published));
  publisher.close();
}

async function refusal(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof SiteBindingError, error.stack);
    assert.equal(error.code, code, error.message);
    assert.match(error.message, /Nothing was changed/);
    return true;
  });
}

async function unchanged(store, stateDir, fn) {
  const keys = await memorySnapshot(store);
  const files = await dirSnapshot(stateDir);
  const from = store.log.length;
  await fn();
  assert.deepEqual(writesIn(store, from), [], 'no store writes');
  assert.deepEqual(await memorySnapshot(store), keys);
  assert.deepEqual(await dirSnapshot(stateDir), files, 'state directory untouched');
}

test('init on an empty bucket creates both bindings once; use then passes', async () => {
  const store = createMemoryStore();
  const site = project.site('a');
  const { context } = await initSite('a', store);
  const storeBinding = await readSiteBinding(store);
  assert.equal(storeBinding.schema, 'site-binding/1');
  assert.equal(storeBinding.site, 'a');
  assert.equal(storeBinding.storage_target, site.storageTarget);
  assert.equal(storeBinding.adopted, false);
  const stateBinding = JSON.parse(await readFile(stateBindingPath(site.stateDir), 'utf8'));
  assert.equal(stateBinding.schema, 'site-state-binding/1');
  assert.equal(stateBinding.site, 'a');
  assert.equal(stateBinding.storage_target, site.storageTarget);
  const report = await context.checkBinding({ intent: 'use' });
  assert.equal(report.store.site, 'a');
  // A second init check writes nothing new; the publisher then refuses init.
  await unchanged(store, site.stateDir, () => context.checkBinding({ intent: 'init' }));
  const again = await (await context.openPublisher()).init();
  assert.equal(again.code, 'PUBLISH_ALREADY_INITIALIZED');
});

test('use without bindings is refused with instructions; nothing written', async () => {
  const store = createMemoryStore();
  const site = project.site('a');
  const context = await ctx(site, store);
  await unchanged(store, site.stateDir, () => refusal(context.checkBinding({ intent: 'use' }), 'SITE_NOT_ADOPTED'));
  await unchanged(store, site.stateDir, () => refusal(context.openPublisher(), 'SITE_NOT_ADOPTED'));
  await unchanged(store, site.stateDir, () => refusal(context.openBranches(), 'SITE_NOT_ADOPTED'));
  const described = await context.describeBinding();
  assert.equal(described.ok, false);
  assert.equal(described.problem.code, 'SITE_NOT_ADOPTED');
});

test('foreign bucket: site B pointed at A\'s bucket is refused for init, use and adopt', async () => {
  const storeA = createMemoryStore();
  await initSite('a', storeA);
  const siteB = project.site('b');
  const wrong = await ctx(siteB, storeA);
  for (const intent of ['init', 'use']) {
    await unchanged(storeA, siteB.stateDir, () => refusal(wrong.checkBinding({ intent }), 'SITE_BINDING_CONFLICT'));
  }
  await unchanged(storeA, siteB.stateDir, () => refusal(wrong.adopt(), 'SITE_BINDING_CONFLICT'));
  const binding = await readSiteBinding(storeA);
  assert.equal(binding.site, 'a');
});

test('cross-site state reuse: B configured with A\'s state directory is refused; nothing written', async () => {
  const storeA = createMemoryStore();
  const storeB = createMemoryStore();
  const siteA = project.site('a');
  await initSite('a', storeA);
  const siteB = { ...project.site('b'), stateDir: siteA.stateDir, dbPath: siteA.dbPath };
  const wrong = await ctx(siteB, storeB);
  for (const intent of ['init', 'use']) {
    await unchanged(storeB, siteA.stateDir, () => refusal(wrong.checkBinding({ intent }), 'SITE_STATE_CONFLICT'));
  }
  assert.deepEqual(storeB.keys(), []);
});

test('wrong storage target in state (bucket renamed in config) is refused; nothing written', async () => {
  const storeA = createMemoryStore();
  const siteA = project.site('a');
  await initSite('a', storeA);
  const moved = { ...siteA, store: { ...siteA.store, bucket: 'foliwake-test-moved' }, storageTarget: siteA.storageTarget.replace(/\/[^/]+$/, '/foliwake-test-moved') };
  const fresh = createMemoryStore();
  const context = await ctx(moved, fresh);
  for (const intent of ['init', 'use', 'adopt']) {
    await unchanged(fresh, siteA.stateDir, () => refusal(context.checkBinding({ intent }), 'SITE_STATE_CONFLICT'));
  }
  // The same bucket under a different target name (e.g. another endpoint): the store binding refuses.
  const aliased = { ...siteA, storageTarget: 'http://other.example:80/' + siteA.store.bucket };
  const aliasCtx = await ctx(aliased, storeA);
  await unchanged(storeA, siteA.stateDir, () => refusal(aliasCtx.checkBinding({ intent: 'use' }), 'SITE_BINDING_CONFLICT'));
});

test('populated bucket without adoption: init and use are refused with SITE_NOT_ADOPTED', async () => {
  const store = createMemoryStore();
  const site = project.site('a');
  await legacyInstall({ ...site, dbPath: path.join(project.root, 'legacy', 'publisher.sqlite') }, store);
  const context = await ctx(site, store);
  for (const intent of ['init', 'use']) {
    await unchanged(store, site.stateDir, () => refusal(context.checkBinding({ intent }), 'SITE_NOT_ADOPTED'));
  }
  await assert.rejects(context.checkBinding({ intent: 'init' }), /site adopt --site a/);
});

test('init refuses an unbound state directory that already holds publisher history', async () => {
  const site = project.site('a');
  await legacyInstall(site, createMemoryStore()); // history in a's stateDir for another bucket
  const fresh = createMemoryStore();
  const context = await ctx(site, fresh);
  await unchanged(fresh, site.stateDir, () => refusal(context.checkBinding({ intent: 'init' }), 'SITE_STATE_CONFLICT'));
  await unchanged(fresh, site.stateDir, () => refusal(context.adopt(), 'SITE_NOT_ADOPTED'));
});

test('adopting a legacy single-site install keeps refs, releases and a pending purge job; publishes nothing', async () => {
  const store = createMemoryStore();
  const site = project.site('a');
  const failing = { kind: 'failing', async purge() { throw new Error('cache down'); } };
  await legacyInstall(site, store, { purger: failing });
  const keysBefore = await memorySnapshot(store);
  const dbBefore = await readFile(site.dbPath);

  const context = await ctx(site, store);
  const from = store.log.length;
  const report = await context.adopt({ requestedBy: 'owner' });
  assert.equal(report.state, 'adopted');
  assert.equal(report.live.legacySite, 'local');
  assert.equal(report.live.chainLength, 2);
  assert.equal(report.database.existed, true);
  assert.ok(report.database.pendingInvalidations >= 2, JSON.stringify(report.database));
  assert.equal(report.missingProvenance.sourceRevision.length, 0);
  assert.equal(report.missingProvenance.sourceRepository.length, 1, 'pre-4M code has no repository identity: reported, not invented');
  // Only site.json was written; every earlier key keeps its bytes.
  assert.deepEqual(writesIn(store, from).map(([, key]) => key), ['site.json']);
  const after = await memorySnapshot(store);
  for (const [key, value] of Object.entries(keysBefore)) assert.equal(after[key], value, key);
  assert.deepEqual(Object.keys(after).filter((k) => !(k in keysBefore)), ['site.json']);
  assert.ok(dbBefore.equals(await readFile(site.dbPath)), 'database untouched by adoption');
  assert.equal((await readSiteBinding(store)).adopted, true);
  assert.equal(JSON.parse(await readFile(stateBindingPath(site.stateDir), 'utf8')).adopted, true);

  // Second adopt: a no-op that writes nothing.
  await unchanged(store, site.stateDir, async () => assert.equal((await context.adopt()).state, 'noop'));

  // The pending job survives and is processed by the adopted site's publisher.
  const publisher = await context.openPublisher();
  assert.ok((await publisher.status()).pendingInvalidations >= 2);
  const recovered = await publisher.recover();
  assert.deepEqual(recovered.operations, [], 'nothing to reconcile: the adopted history is explained by this database');
  const drained = await publisher.runInvalidations({ wait: true });
  assert.equal(drained.pending, 0);
  assert.ok(drained.processed + recovered.invalidations.processed >= 2, JSON.stringify({ recovered, drained }));
  assert.ok(publisher.purgeLog().every((entry) => entry.site === 'a'));
  const live = JSON.parse((await store.get('refs/live.json')).body.toString('utf8'));
  assert.equal(live.generation, 2, 'adoption published nothing');
});

test('adoption refuses a legacy database whose history is not in this bucket', async () => {
  const site = project.site('a');
  await legacyInstall(site, createMemoryStore()); // a's state dir: history for bucket X
  const other = createMemoryStore();
  await legacyInstall({ ...site, dbPath: path.join(project.root, 'elsewhere', 'p.sqlite') }, other); // bucket Y populated
  const context = await ctx(site, other);
  await unchanged(other, site.stateDir, () => refusal(context.adopt(), 'SITE_STATE_CONFLICT'));
  assert.equal(await readSiteBinding(other), null);
});

test('adoption with an empty state directory, then attaching state to a bound bucket', async () => {
  const store = createMemoryStore();
  const site = project.site('a');
  await legacyInstall({ ...site, dbPath: path.join(project.root, 'legacy', 'p.sqlite') }, store);
  const context = await ctx(site, store);
  const report = await context.adopt();
  assert.equal(report.state, 'adopted');
  assert.equal(report.database.existed, false);
  assert.ok(existsSync(stateBindingPath(site.stateDir)));

  // A new machine: same bucket, fresh state directory → `use` refuses, adopt attaches.
  const moved = { ...site, stateDir: path.join(project.root, 'state2'), dbPath: path.join(project.root, 'state2', 'publisher.sqlite') };
  const second = await ctx(moved, store);
  await unchanged(store, moved.stateDir, () => refusal(second.checkBinding({ intent: 'use' }), 'SITE_NOT_ADOPTED'));
  const attached = await second.adopt();
  assert.equal(attached.state, 'state_attached');
  await second.checkBinding({ intent: 'use' });
});

test('adoption reports missing older provenance and refuses a broken chain', async () => {
  const store = createMemoryStore();
  const site = project.site('a');
  const put = (key, value) => store.putCreateOnly(key, canonicalBytes(value), 'application/json');
  const cd = `cd_${randomBytes(32).toString('hex')}`;
  const cr = `cr_${randomBytes(32).toString('hex')}`;
  const sr = `sr_${randomBytes(16).toString('hex')}`;
  await put(`code-releases/${cd}.json`, { schema: 'code-release/1', html_contract: 1, files: {} });
  await put(`content-releases/${cr}.json`, { schema: 'content-release/1', html_contract: 1, entries: {} });
  await put(`site-releases/${sr}.json`, { schema: 'site-release/1', site: 'local', content_release: cr, code_release: cd, html_contract: 1, parent: null, source_revision: 'working-directory' });
  await put('refs/live.json', { schema: 'site-ref/1', site: 'local', channel: 'live', generation: 1, site_release: sr });

  // Broken: a second store whose head points to a missing parent.
  const broken = createMemoryStore();
  const sr2 = `sr_${randomBytes(16).toString('hex')}`;
  await broken.putCreateOnly(`site-releases/${sr2}.json`, canonicalBytes({ schema: 'site-release/1', content_release: cr, code_release: cd, parent: sr }), 'application/json');
  await broken.putCreateOnly('refs/live.json', canonicalBytes({ schema: 'site-ref/1', site: 'local', generation: 2, site_release: sr2 }), 'application/json');
  const brokenCtx = await ctx(site, broken);
  await unchanged(broken, site.stateDir, () => refusal(brokenCtx.adopt(), 'SITE_BINDING_CONFLICT'));

  const context = await ctx(site, store);
  const report = await context.adopt();
  assert.equal(report.state, 'adopted');
  assert.deepEqual(report.missingProvenance.sourceRevision, [cd]);
  assert.deepEqual(report.missingProvenance.sourceRepository, [cd]);
});

test('adopt on an empty bucket is refused: there is nothing to adopt', async () => {
  const store = createMemoryStore();
  const site = project.site('a');
  const context = await ctx(site, store);
  await unchanged(store, site.stateDir, () => refusal(context.adopt(), 'SITE_NOT_ADOPTED'));
});

test('readSiteBinding: null without site.json; a malformed record is a conflict', async () => {
  const store = createMemoryStore();
  assert.equal(await readSiteBinding(store), null);
  await store.putCreateOnly('site.json', Buffer.from('{"schema":"other"}'), 'application/json');
  await assert.rejects(readSiteBinding(store), (error) => error.code === 'SITE_BINDING_CONFLICT');
});
