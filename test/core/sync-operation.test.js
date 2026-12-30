// A sync as a core operation, on real local Markdown sources: the boundary
// before selection (cancellation, a lost claim), and recovery of an all-source
// sync that stopped between sources. Plus who may call the new mutations.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createCaller } from '../../dist/core/index.js';
import { createExecutor } from '../../dist/core/operations/executor.js';
import { recoverSite } from '../../dist/core/operations/recover.js';
import { openOperationTable } from '../../dist/core/operations/table.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { readSelection } from '../../dist/sources/snapshots.js';
import { NO_PUBLISHED, installPlugins, makeFolder, makeSite, registryOf, removeDir, tempDir } from '../sources/helpers.js';
import { coreErrorOf, fakeRuntime, memberOf, operator } from './helpers.js';
import { recoverUnderLock } from './publisher-recovery.js';

let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('core-sync-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(() => Promise.all([deployment, ...dirs].map(removeDir)));

async function twoSources() {
  const dir = await tempDir('core-sync');
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  await makeFolder(path.join(dir, 'guides'), [{ file: 'intro.md', id: 'intro', pagePath: '/guides/intro', title: 'Guide' }]);
  const sources = [
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
    { id: 'guides', plugin: 'local-markdown', owns: ['/guides'], settings: { root: './guides' } },
  ];
  return makeSite({ dir, sources, registry, id: 'acme' });
}

const coreSite = { id: 'acme', org: 'acme-org', privateValues: { words: [] } };
const runtimeOf = (site) => ({
  logDetail: () => {},
  sites: async () => [coreSite],
  siteSettings: async () => site,
  openPublisher: async () => ({
    recover: (options) => recoverUnderLock(site, options),
    runInvalidations: async () => ({ processed: 0, pending: 0 }),
    status: async () => ({ live: null, pendingInvalidations: 0 }),
    close: () => {},
  }),
  openBranches: async () => ({ recover: async () => [], close: () => {} }),
});

/** The work of a one-source sync with the operation's hooks; `beforeSelect` runs after reading, before the lease of the selection. */
const syncWork = (site, source, beforeSelect) => async (work) => {
  work.cancellable(true);
  const result = await syncSource(site, source, { registry, publishedPages: NO_PUBLISHED, signal: work.signal, linkAttempt: work.linkAttempt, beforeSelection: work.commitBoundary, hooks: { beforeSelect: () => beforeSelect(work) } });
  return { outcome: { state: result.accepted ? 'succeeded' : result.status === 'cancelled' ? 'cancelled' : 'failed', ...(result.accepted ? {} : { error: { code: result.code, category: 'refused', retryable: false, message: 'x' } }) } };
};

async function run(site, handler) {
  const executor = createExecutor({ handlers: { sync: handler }, leaseMs: 60_000, heartbeatMs: 30_000 });
  const accepted = await executor.submit({ runtime: runtimeOf(site), grant: operator, site: coreSite, kind: 'sync', input: { site: 'acme' }, idempotencyKey: null });
  await executor.close();
  const table = await openOperationTable(site.dbPath);
  try {
    return table.get('acme', accepted.id).operation;
  } finally {
    table.close();
  }
}

test('a cancel request recorded just before the selection: nothing is selected, the operation is cancelled', async () => {
  const site = await twoSources();
  const operation = await run(site, syncWork(site, 'content', async (work) => {
    const caller = createCaller(runtimeOf(site), { grant: operator });
    assert.equal((await caller.operations.cancel({ site: 'acme', id: work.operation.id })).cancelRequested, true);
  }));
  assert.equal(operation.state, 'cancelled');
  assert.equal(await readSelection(site, 'content'), null, 'nothing selected');
});

test('past the boundary the sync is no longer cancellable', async () => {
  const site = await twoSources();
  let cancelAfter = null;
  const operation = await run(site, async (work) => {
    const done = await syncWork(site, 'content', async () => {})(work);
    cancelAfter = await createCaller(runtimeOf(site), { grant: operator }).operations.cancel({ site: 'acme', id: work.operation.id });
    return done;
  });
  assert.equal(cancelAfter.cancelRequested, false, 'refused: the selection was already made');
  assert.equal(operation.state, 'succeeded');
  assert.ok(await readSelection(site, 'content'));
});

test('a worker whose claim recovery took before the selection selects nothing', async () => {
  const site = await twoSources();
  const operation = await run(site, syncWork(site, 'content', async (work) => {
    const table = await openOperationTable(site.dbPath);
    const row = table.get('acme', work.operation.id);
    table.claim(row.operation.id, { state: 'running', generation: row.claimGeneration }, { host: 'elsewhere', pid: 1, start: null }, Date.now() + 60_000);
    table.close();
  }));
  assert.equal(operation.state, 'running', 'the old worker wrote nothing');
  assert.equal(await readSelection(site, 'content'), null);
});

test('recovery of an all-source sync that stopped between sources: the unstarted one is reported, never run', async () => {
  const site = await twoSources();
  const table = await openOperationTable(site.dbPath);
  const { row } = table.accept({ kind: 'sync', org: 'acme-org', site: 'acme', input: {}, principal: 'operator:cli', idempotencyKey: null, requestHash: 'h', leaseUntil: Date.now() + 60_000, now: new Date() });
  const generation = table.claim(row.operation.id, { state: 'queued', generation: 0 }, { host: 'elsewhere', pid: 1, start: null }, Date.now() - 1);
  table.progress(row.operation.id, generation, { steps: [{ name: 'sync content', state: 'running' }, { name: 'sync guides', state: 'pending' }] });
  // Source content ran to its selection; the process died before guides started.
  const link = (db, source, sequence) => db.prepare('INSERT INTO core_operation_links (operation_id, kind, ref) VALUES (?, ?, ?)').run(row.operation.id, 'attempt', `${source}#${sequence}`);
  assert.equal((await syncSource(site, 'content', { registry, publishedPages: NO_PUBLISHED, linkAttempt: link })).status, 'selected');
  const answer = await recoverSite(runtimeOf(site), coreSite, { waitMs: null });
  const recovered = answer.operations.find((operation) => operation.id === row.operation.id);
  assert.equal(recovered.state, 'failed');
  assert.equal(recovered.error.code, 'SYNC_INCOMPLETE');
  assert.deepEqual(recovered.steps, [{ name: 'sync content', state: 'succeeded' }, { name: 'sync guides', state: 'failed' }]);
  assert.equal(await readSelection(site, 'guides'), null, 'recovery did not run it');
  table.close();
});

test('recovery after a source was cancelled while it waited (no attempt) and the step was stored: cancelled, never succeeded', async () => {
  const site = await twoSources();
  const table = await openOperationTable(site.dbPath);
  const { row } = table.accept({ kind: 'sync', org: 'acme-org', site: 'acme', input: {}, principal: 'operator:cli', idempotencyKey: null, requestHash: 'h', leaseUntil: Date.now() + 60_000, now: new Date() });
  const generation = table.claim(row.operation.id, { state: 'queued', generation: 0 }, { host: 'elsewhere', pid: 1, start: null }, Date.now() - 1);
  const link = (db, source, sequence) => db.prepare('INSERT INTO core_operation_links (operation_id, kind, ref) VALUES (?, ?, ?)').run(row.operation.id, 'attempt', `${source}#${sequence}`);
  assert.equal((await syncSource(site, 'content', { registry, publishedPages: NO_PUBLISHED, linkAttempt: link })).status, 'selected');
  // guides was cancelled while it waited for another sync: no attempt; its step was stored, then the process died.
  table.progress(row.operation.id, generation, { steps: [{ name: 'sync content', state: 'succeeded' }, { name: 'sync guides', state: 'cancelled' }] });
  const answer = await recoverSite(runtimeOf(site), coreSite, { waitMs: null });
  const recovered = answer.operations.find((operation) => operation.id === row.operation.id);
  assert.equal(recovered.state, 'cancelled', JSON.stringify(recovered));
  assert.deepEqual(recovered.steps, [{ name: 'sync content', state: 'succeeded' }, { name: 'sync guides', state: 'cancelled' }]);
  table.close();
});

const LIVE = `sr_${'0'.repeat(32)}`;
for (const [name, call] of Object.entries({
  'sources.sync': (core) => core.sources.sync({ site: 'acme', target: { all: true } }),
  'channels.unpublish': (core) => core.channels.unpublish({ site: 'acme', pages: ['home'], expect: { live: LIVE } }),
  'channels.rollback': (core) => core.channels.rollback({ site: 'acme', to: LIVE, expect: { live: LIVE } }),
  'channels.unpreview': (core) => core.channels.unpreview({ site: 'acme', path: '/home', expect: { preview: LIVE } }),
  'sources.replacePage': (core) => core.sources.replacePage({ site: 'acme', path: '/home', with: 'file-1', confirm: false }),
})) {
  test(`${name}: a grant of another organisation gets FORBIDDEN, no grant UNAUTHORIZED; nothing is accepted`, async () => {
    const { runtime } = fakeRuntime({ org: 'acme-org' });
    assert.equal((await coreErrorOf(call(createCaller(runtime, { grant: memberOf('other-org') })))).coreError.code, 'FORBIDDEN');
    assert.equal((await coreErrorOf(call(createCaller(runtime, { grant: null })))).coreError.code, 'UNAUTHORIZED');
  });
}
