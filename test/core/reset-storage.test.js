// `sites.resetStoragePlan` and `sites.resetStorage` (src/core/sites/reset-storage.ts): who may, the
// confirmation, the plan, and on real local storage (`file:` buckets, two sites side by side): the
// reset deletes only its own site's objects, archives the old state instead of deleting it, binds
// again, makes release 1 and syncs; a reset that stopped goes on from its step.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { STORAGE_PREFIX, sweepStorage } from '../../dist/operations/storage-reset.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { makeProject, s3Snapshot } from '../publish/sites-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { asRole, coreErrorOf, fakeRuntime, memberOf } from './helpers.js';
import { cliModule } from '../helpers/cli-package.js';

describe('who may reset storage', () => {
  const { runtime } = fakeRuntime({ org: 'acme' });
  const calls = {
    plan: (grant) => createCaller(runtime, { grant }).sites.resetStoragePlan({ site: 'acme' }),
    reset: (grant) => createCaller(runtime, { grant }).sites.resetStorage({ site: 'acme', confirm: 'acme' }),
  };
  for (const [name, call] of Object.entries(calls)) {
    test(`${name}: another organisation FORBIDDEN, no grant UNAUTHORIZED, a developer ROLE_FORBIDS, an organisation admin INSTALLATION_REQUIRED`, async () => {
      assert.equal((await coreErrorOf(call(memberOf('other-org')))).coreError.code, 'FORBIDDEN');
      assert.equal((await coreErrorOf(call(null))).coreError.code, 'UNAUTHORIZED');
      assert.equal((await coreErrorOf(call(asRole('acme', 'developer')))).coreError.code, 'ROLE_FORBIDS');
      assert.equal((await coreErrorOf(call(asRole('acme', 'admin')))).coreError.code, 'INSTALLATION_REQUIRED');
    });
  }
});

// ---------------------------------------------------------------- real local storage

const storageRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-reset-storage-')));
const endpoint = pathToFileURL(path.join(storageRoot, 'storage')).href;
let project;
after(async () => {
  closeLocalStores();
  rmSync(storageRoot, { recursive: true, force: true });
  await project?.cleanup();
});

/** Every key of a site's local bucket and its sha256 (the filesystem store's own column). */
function bucketSnapshot(site) {
  const file = path.join(openStore(site.store).root, 'foliwake-store.sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Object.fromEntries(db.prepare('SELECT key, sha256 FROM objects ORDER BY key').all().map((row) => [row.key, row.sha256]));
  } finally {
    db.close();
  }
}

/** Runs `fn` with an installation caller over the project's configuration, closing the runtime after. */
async function withCore(fn, configFile = project.file) {
  const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
  try {
    return await fn(createOperatorCaller(runtime), runtime);
  } finally {
    await closeCore(runtime);
  }
}

const finished = (core, operation) => core.operations.wait({ site: operation.site, id: operation.id, until: 'commit', timeoutMs: 600_000 });

/** Release 1, synced sources and a preview: a site as the owner had it before a reset. */
async function makeLive(site, configFile = project.file) {
  await withCore(async (core) => {
    const prepared = await finished(core, await core.code.prepare({ site }));
    assert.equal(prepared.state, 'succeeded', JSON.stringify(prepared.error));
    const synced = await finished(core, await core.sources.sync({ site, target: { all: true }, allowWorkingFolder: true }));
    assert.equal(synced.state, 'succeeded', JSON.stringify(synced.error));
    const previewed = await finished(core, await core.channels.preview({ site, pages: null, expect: { preview: null } }));
    assert.equal(previewed.state, 'succeeded', JSON.stringify(previewed.error));
  }, configFile);
}

const tableCount = (file, table) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  } finally {
    db.close();
  }
};

describe('reset storage on local folders (two sites)', () => {
  before(async () => {
    project = await makeProject({ ids: ['a', 'b'], endpoint });
    for (const id of ['a', 'b']) await makeLive(id);
  });

  test('the plan says what is lost and changes nothing', async () => {
    const before = bucketSnapshot(project.site('a'));
    const plan = await withCore((core) => core.sites.resetStoragePlan({ site: 'a' }));
    assert.equal(plan.confirm, 'a');
    assert.ok(plan.live?.siteRelease.startsWith('sr_'), 'live is listed');
    assert.ok(plan.preview?.siteRelease.startsWith('sr_'), 'preview is listed');
    assert.equal(plan.storage.kind, 'local');
    assert.equal(plan.storage.prefix, STORAGE_PREFIX);
    assert.equal(plan.storage.objects, Object.keys(before).length);
    assert.ok(plan.history.committedReleases >= 1);
    assert.equal(typeof plan.history.pageJournal, 'number', 'the page journal is counted (a legacy content folder keeps none)');
    assert.equal(plan.code.from, 'live', 'the commit live code came from is prepared again');
    assert.match(plan.code.rev, /^[0-9a-f]{40}$/);
    assert.deepEqual(plan.steps, ['archive-state', 'clear-state', 'clear-storage', 'bind', 'code-prepare', 'sync']);
    assert.equal(plan.resume, null);
    assert.doesNotMatch(JSON.stringify(plan), new RegExp(storageRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'no path in the answer');
    assert.deepEqual(bucketSnapshot(project.site('a')), before);
  });

  test('a confirmation that is not the site id is refused; nothing changes', async () => {
    const before = bucketSnapshot(project.site('a'));
    const failure = await withCore((core) => coreErrorOf(core.sites.resetStorage({ site: 'a', confirm: 'b' })));
    assert.equal(failure.coreError.code, 'RESET_CONFIRMATION_MISMATCH');
    assert.deepEqual(bucketSnapshot(project.site('a')), before);
    assert.equal(existsSync(path.join(project.site('a').stateDir, 'archive')), false);
  });

  test('a reset that stops at code-prepare says so, and the next one goes on from there', async () => {
    const a = project.site('a');
    const otherSite = bucketSnapshot(project.site('b'));
    const oldReleases = tableCount(a.dbPath, 'operations');
    const oldLive = (await withCore((core) => core.sites.resetStoragePlan({ site: 'a' }))).live.siteRelease;

    // A commit the checkout does not have: the prepare fails after storage was emptied and bound again.
    const first = await withCore(async (core) => finished(core, await core.sites.resetStorage({ site: 'a', confirm: 'a', rev: 'no-such-branch', allowWorkingFolder: true })));
    assert.equal(first.state, 'failed');
    assert.equal(first.error.code, 'RESET_STORAGE_STOPPED');
    assert.match(first.error.message, /step "code-prepare"/);
    assert.deepEqual(first.steps.map((s) => s.state), ['succeeded', 'succeeded', 'succeeded', 'succeeded', 'failed', 'pending']);

    const plan = await withCore((core) => core.sites.resetStoragePlan({ site: 'a' }));
    assert.deepEqual(plan.resume.done, ['archive-state', 'clear-state', 'clear-storage', 'bind']);
    assert.equal(plan.live, null, 'the bucket was emptied');
    assert.deepEqual(Object.keys(bucketSnapshot(a)), ['site.json'], 'only the new binding is in the bucket');

    const second = await withCore(async (core) => finished(core, await core.sites.resetStorage({ site: 'a', confirm: 'a', allowWorkingFolder: true, rev: 'main' })));
    assert.equal(second.state, 'succeeded', JSON.stringify(second.error));
    assert.equal(second.kind, 'site.reset-storage');
    assert.equal(second.result.resumed, true);
    assert.equal(second.result.archive, plan.resume.archive, 'the same archive');
    assert.ok(second.result.objectsDeleted > 0);
    assert.equal(second.result.codePrepare.state, 'succeeded');
    assert.equal(second.result.sync.state, 'succeeded');

    // The other site's bucket is untouched, byte for byte.
    assert.deepEqual(bucketSnapshot(project.site('b')), otherSite);
    // The old state is archived, not deleted: one archive, with the old database whole.
    const archives = readdirSync(path.join(a.stateDir, 'archive'));
    assert.deepEqual(archives, [second.result.archive]);
    const archived = path.join(a.stateDir, 'archive', archives[0]);
    assert.equal(tableCount(path.join(archived, 'publisher.sqlite'), 'operations'), oldReleases);
    assert.ok(existsSync(path.join(archived, 'site-binding.json')), 'the old state binding is archived');
    assert.equal(existsSync(path.join(a.stateDir, 'reset-storage.json')), false, 'no progress record once done');

    await withCore(async (core) => {
      const status = await core.sites.status({ site: 'a' });
      assert.ok(status.live.site_release !== oldLive, 'a new release 1 is live');
      assert.equal(status.preview, null, 'nothing was previewed or published');
      const journal = (await core.operations.list({ site: 'a', limit: 200 })).operations;
      assert.deepEqual(journal.filter((o) => o.kind === 'site.reset-storage').map((o) => o.state).sort(), ['failed', 'succeeded'], 'both runs are in the journal');
      assert.ok(journal.some((o) => o.kind === 'code.prepare' && o.state === 'succeeded' && o.startedAt < first.startedAt), 'the journal from before the reset is kept');
    });
  });

  test('a running reset of the same site: busy, nothing is changed', async () => {
    // Another unfinished operation of the site: the reset is refused at once.
    const before = bucketSnapshot(project.site('b'));
    await withCore(async (core) => {
      const { openOperationTable } = await import('../../dist/core/operations/table.js');
      const table = await openOperationTable(project.site('b').dbPath);
      const { row } = table.accept({ kind: 'sync', org: 'default', site: 'b', input: {}, principal: 'operator:cli', idempotencyKey: null, requestHash: 'h', leaseUntil: Date.now() + 60_000, now: new Date() });
      try {
        assert.equal((await coreErrorOf(core.sites.resetStorage({ site: 'b', confirm: 'b' }))).coreError.code, 'RESET_STORAGE_BUSY');
      } finally {
        table.finish(row.operation.id, 0, { state: 'cancelled' }, new Date());
        table.close();
      }
    });
    assert.deepEqual(bucketSnapshot(project.site('b')), before);
  });
});

test('a bucket bound to another site is refused before anything is archived or deleted', async () => {
  const other = await makeProject({ ids: ['c'], endpoint });
  try {
    const c = other.site('c');
    const store = openStore(c.store);
    await ensureBucket(store, { create: true });
    const foreign = { schema: 'site-binding/1', site: 'z', storage_target: 'file:///elsewhere/z', created_at: new Date().toISOString(), adopted: false };
    await store.putCreateOnly('site.json', Buffer.from(JSON.stringify(foreign)), 'application/json');
    await store.putCreateOnly('keep/me', Buffer.from('x'));
    const failure = await withCore((core) => coreErrorOf(core.sites.resetStorage({ site: 'c', confirm: 'c' })), other.file);
    assert.equal(failure.coreError.code, 'RESET_STORAGE_FOREIGN');
    assert.equal((await store.get('keep/me')).status, 'ok');
    assert.equal(existsSync(path.join(c.stateDir, 'archive')), false);
    assert.equal(existsSync(path.join(c.stateDir, 'reset-storage.json')), false);
  } finally {
    await other.cleanup();
  }
});

test('the printed plan says live will be empty, and on S3 that the key must delete objects', async () => {
  const { resetPlanLines } = await cliModule('render/reset-storage.js');
  const plan = { site: 'x', confirm: 'x', live: null, preview: null, history: null, storage: { kind: 's3', prefix: '', objects: 3, bytes: 10, truncated: false }, storageProblem: null, unfinishedOperations: 0, code: { rev: null, from: 'head' }, sources: [], steps: ['bind'], resume: null };
  const text = resetPlanLines(plan).join('\n');
  assert.match(text, /Live will be EMPTY \(no pages\) until you publish again/);
  assert.match(text, /needs permission to delete objects/);
  assert.doesNotMatch(resetPlanLines({ ...plan, storage: { ...plan.storage, kind: 'local' } }).join('\n'), /permission to delete/);
});

test('a sweep deletes only keys under its prefix, site.json last', async () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-reset-sweep-')));
  try {
    const site = { id: 'x', storageTarget: 't', store: { endpoint: pathToFileURL(path.join(dir, 'storage')).href, bucket: 'foliwake-sweep', region: 'us-east-1', accessKeyId: '', secretAccessKey: '' } };
    const store = openStore(site.store);
    await ensureBucket(store, { create: true });
    for (const key of ['mine/a', 'mine/b/c', 'other/a', 'mine', 'site.json']) await store.putCreateOnly(key, Buffer.from(key));
    assert.equal(await sweepStorage(site, 'mine/'), 2);
    assert.equal((await store.get('mine/a')).status, 'missing');
    for (const key of ['other/a', 'mine', 'site.json']) assert.equal((await store.get(key)).status, 'ok', `${key} kept`);
  } finally {
    closeLocalStores();
    rmSync(dir, { recursive: true, force: true });
  }
});

// The same on an S3 bucket: the local SeaweedFS of docker-compose.yml with its test keys (never a real bucket).
const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
const skip = process.env.FOLIWAKE_SKIP_STORE === '1' || process.env.FOLIWAKE_S3_ENDPOINT || !reachable ? 'local SeaweedFS not reachable, FOLIWAKE_SKIP_STORE=1, or FOLIWAKE_S3_ENDPOINT set' : false;

describe('reset storage on S3 buckets (local SeaweedFS, two sites)', { skip }, () => {
  let s3;
  before(async () => {
    s3 = await makeProject({ ids: ['s', 't'] });
    for (const id of ['s', 't']) await makeLive(id, s3.file);
  });
  after(async () => {
    if (!s3) return;
    for (const id of ['s', 't']) await deleteTestBucket(s3.site(id).store).catch(() => {});
    await s3.cleanup();
  });

  test('only the reset site\'s bucket is emptied; it is bound again and has a new release 1', async () => {
    const other = await s3Snapshot(s3.site('t').store);
    const plan = await withCore((core) => core.sites.resetStoragePlan({ site: 's' }), s3.file);
    assert.equal(plan.storage.kind, 's3');
    assert.ok(plan.storage.objects > 0);
    const operation = await withCore(async (core) => finished(core, await core.sites.resetStorage({ site: 's', confirm: 's', allowWorkingFolder: true })), s3.file);
    assert.equal(operation.state, 'succeeded', JSON.stringify(operation.error));
    assert.equal(operation.result.objectsDeleted, plan.storage.objects);
    assert.deepEqual(await s3Snapshot(s3.site('t').store), other, 'the other site\'s bucket is untouched');
    const status = await withCore((core) => core.sites.status({ site: 's' }), s3.file);
    assert.notEqual(status.live.site_release, plan.live.siteRelease);
    assert.equal(status.preview, null);
  });
});
