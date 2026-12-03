// Site contexts keep two sites with identical page ids/paths and
// branch names fully isolated (memory stores).
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createSiteContext } from '../../dist/sites/context.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { commitFeature, dirSnapshot, helpPage, makeProject, memorySnapshot, writesIn } from '../publish/sites-helpers.js';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

const json = async (store, key) => {
  const r = await store.get(key);
  return r.status === 'ok' ? JSON.parse(r.body.toString('utf8')) : null;
};

describe('two site contexts with the same page ids, paths and branch names', () => {
  let project;
  let A;
  let B;
  const stores = { a: createMemoryStore(), b: createMemoryStore() };
  const features = {};

  before(async () => {
    project = await makeProject();
    A = await createSiteContext(project.site('a'), { store: stores.a });
    B = await createSiteContext(project.site('b'), { store: stores.b });
    for (const ctx of [A, B]) {
      await ctx.checkBinding({ intent: 'init' });
      const publisher = await ctx.openPublisher();
      const init = await publisher.init({ requestedBy: 'test' });
      assert.ok(['committed', 'done'].includes(init.state), JSON.stringify(init));
      assert.equal(init.sourceRepository.mode, 'local');
      const published = await publisher.publish({ pages: ['help'], requestedBy: 'test' });
      assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
      const branches = await ctx.openBranches();
      assert.equal((await branches.bootstrap({ requestedBy: 'test' })).state, 'done');
      // Same feature branch name on both sites, each with its own code.
      commitFeature(ctx.site.codeRoot, 'feature/hero', `hero ${ctx.site.id}`);
      const prepared = await publisher.prepareCode({ rev: 'feature/hero' });
      assert.equal(prepared.state, 'done', JSON.stringify(prepared));
      const selected = await branches.select({ branch: 'feature/hero', codeRelease: prepared.codeRelease, sourceRevision: prepared.sourceRevision });
      assert.equal(selected.state, 'done', JSON.stringify(selected));
      features[ctx.site.id] = prepared;
      ctx.close();
    }
    // Fresh contexts (closed handles above): a new process per command.
    A = await createSiteContext(project.site('a'), { store: stores.a });
    B = await createSiteContext(project.site('b'), { store: stores.b });
  });

  after(async () => {
    A?.close();
    B?.close();
    await project?.cleanup();
  });

  test('each site has its own bindings, refs, bucket and SQLite file', async () => {
    assert.notEqual(A.site.dbPath, B.site.dbPath);
    assert.deepEqual(await json(stores.a, 'site.json'), { schema: 'site-binding/1', site: 'a', storage_target: A.site.storageTarget, created_at: (await json(stores.a, 'site.json')).created_at, adopted: false });
    assert.equal((await json(stores.b, 'site.json')).site, 'b');
    const liveA = await json(stores.a, 'refs/live.json');
    const liveB = await json(stores.b, 'refs/live.json');
    assert.equal(liveA.site, 'a');
    assert.equal(liveB.site, 'b');
    assert.notEqual(liveA.site_release, liveB.site_release);
    // No key of one store names the other's site release.
    assert.equal(stores.a.keys().some((k) => k.includes(liveB.site_release)), false);
    const pa = await A.openPublisher();
    const pb = await B.openPublisher();
    const opsA = new Set((await pa.status()).operations.map((o) => o.operation_id));
    for (const op of (await pb.status()).operations) assert.equal(opsA.has(op.operation_id), false);
    const initOp = (await pa.status()).operations.find((o) => o.kind === 'code_release');
    assert.equal(initOp.source_repository.mode, 'local');
    assert.equal(initOp.source_repository.identity, (await A.verifyRepository()).identity);
  });

  test('publish, preview, branch selection, promotion and rollbacks on A never change a B key or B state', async () => {
    const beforeB = await memorySnapshot(stores.b);
    const stateB = await dirSnapshot(B.site.stateDir);
    const liveBefore = await json(stores.a, 'refs/live.json');
    const publisher = await A.openPublisher();
    const branches = await A.openBranches();

    await writeFile(path.join(A.site.contentRoot, 'help.md'), helpPage('Help for site A, edited.'));
    const previewed = await publisher.preview({ pages: ['help'] });
    assert.equal(previewed.state, 'done', JSON.stringify(previewed));
    const published = await publisher.publish({ pages: ['help'] });
    assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));

    commitFeature(A.site.codeRoot, 'feature/other', 'other a');
    const other = await publisher.prepareCode({ rev: 'feature/other' });
    assert.equal(other.state, 'done');
    assert.equal((await branches.select({ branch: 'feature/hero', codeRelease: other.codeRelease, sourceRevision: other.sourceRevision })).state, 'done');

    const initCode = (await publisher.status()).live.code_release;
    const promoted = await publisher.promoteCode({ codeRelease: features.a.codeRelease });
    assert.ok(['committed', 'done'].includes(promoted.state), JSON.stringify(promoted));
    assert.deepEqual(promoted.sourceRepository, (await A.verifyRepository()));
    const rolledCode = await publisher.rollbackCode({ to: initCode });
    assert.ok(['committed', 'done'].includes(rolledCode.state), JSON.stringify(rolledCode));
    const rolled = await publisher.rollback({ to: liveBefore.site_release });
    assert.ok(['committed', 'done'].includes(rolled.state), JSON.stringify(rolled));
    await publisher.runInvalidations({ wait: true });
    publisher.close();
    branches.close();

    assert.notDeepEqual((await json(stores.a, 'refs/live.json')).generation, liveBefore.generation);
    assert.deepEqual(await memorySnapshot(stores.b), beforeB, 'B bucket unchanged');
    assert.deepEqual(await dirSnapshot(B.site.stateDir), stateB, 'B state directory unchanged');
    // Every purge A issued was for site a.
    const log = await A.openPublisher().then((p) => p.purgeLog());
    assert.ok(log.length > 0);
    assert.ok(log.every((entry) => entry.site === 'a'));
  });

  test('recovery after an interrupted A publication touches only A', async () => {
    const beforeB = await memorySnapshot(stores.b);
    const stateB = await dirSnapshot(B.site.stateDir);
    await writeFile(path.join(A.site.contentRoot, 'help.md'), helpPage('Help for site A, interrupted.'));
    const crashing = await A.openPublisher({ hooks: { beforeCas: () => { throw new Error('simulated crash'); } } });
    await assert.rejects(crashing.publish({ pages: ['help'] }), /simulated crash/);
    crashing.close();

    const recovered = await (await A.openPublisher()).recover();
    assert.equal(recovered.operations.length, 1);
    assert.ok(['committed', 'done'].includes(recovered.operations[0].state), JSON.stringify(recovered));
    const bRecovered = await (await B.openPublisher()).recover();
    assert.deepEqual(bRecovered.operations, []);
    assert.deepEqual(await memorySnapshot(stores.b), beforeB);
    // B's recover() opened B's database read-write but changed nothing durable.
    const afterState = await dirSnapshot(B.site.stateDir);
    assert.deepEqual(Object.keys(afterState).sort(), Object.keys(stateB).sort());
  });

  test('an A store failure fails A only; B keeps working with no fallback', async () => {
    const pa = await A.openPublisher();
    const pb = await B.openPublisher();
    const aKeys = await memorySnapshot(stores.a);
    stores.a.injectFault({ op: '*', when: 'before', kind: 'unavailable', times: 1000 });
    try {
      const failed = await pa.publish({ pages: ['help'] });
      assert.equal(failed.state, 'failed');
      assert.equal(failed.code, 'PUBLISH_STORE_FAILED');
      await assert.rejects(A.checkBinding({ intent: 'use' }), (error) => error.kind === 'unavailable');

      await writeFile(path.join(B.site.contentRoot, 'help.md'), helpPage('Help for site B, while A is down.'));
      const ok = await pb.publish({ pages: ['help'] });
      assert.ok(['committed', 'done'].includes(ok.state), JSON.stringify(ok));
      const liveB = await json(stores.b, 'refs/live.json');
      assert.equal(liveB.site, 'b');
    } finally {
      stores.a.clearFaults();
    }
    assert.deepEqual(await memorySnapshot(stores.a), aKeys, 'nothing reached A');
  });

  test('same branch name, independent selections per site', async () => {
    const ba = await A.openBranches();
    const bb = await B.openBranches();
    const fa = await ba.resolve('feature/hero');
    const fb = await bb.resolve('feature/hero');
    assert.equal(fa.label, fb.label);
    assert.notEqual(fa.codeRelease, fb.codeRelease);
    assert.equal(fb.codeRelease, features.b.codeRelease);
    assert.equal((await bb.resolve('main')).generation, 1);
  });

  test('content stays per site: /help differs, same page id and path', async () => {
    const help = async (store) => {
      const live = await json(store, 'refs/live.json');
      const sr = await json(store, `site-releases/${live.site_release}.json`);
      const cr = await json(store, `content-releases/${sr.content_release}.json`);
      const entry = cr.entries['/help'];
      return { id: entry.page_id, body: (await stores[live.site].get(`blobs/sha256/${entry.body.replace(/^sha256:/, '')}`)).body.toString('utf8') };
    };
    const a = await help(stores.a);
    const b = await help(stores.b);
    assert.equal(a.id, 'help');
    assert.equal(b.id, 'help');
    assert.match(a.body, /site A/);
    assert.match(b.body, /site B/);
    assert.doesNotMatch(b.body, /site A/);
  });
});
