// P4M-02 against the real local store (SeaweedFS): two sites with the same
// page id/path (/help) and branch names in two disposable foliwake-test-*
// buckets. Every A operation leaves every B object byte-identical; binding
// refusals write nothing; an unavailable A store does not affect B.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createSiteContext } from '../../dist/sites/context.js';
import { closedPort, deleteTestBucket } from '../store/helpers.js';
import { commitFeature, dirSnapshot, helpPage, makeProject, s3Snapshot } from '../publish/sites-helpers.js';

const skip = process.env.FOLIWAKE_SKIP_STORE === '1' ? 'FOLIWAKE_SKIP_STORE=1: real-store tests skipped' : false;
const done = (out) => assert.ok(['committed', 'done'].includes(out.state), JSON.stringify(out));

describe('multi-site state isolation on SeaweedFS', { skip }, () => {
  let project;
  const ctx = {};
  const features = {};

  before(async () => {
    project = await makeProject();
    for (const id of ['a', 'b']) {
      const site = project.site(id);
      assert.ok(site.store.bucket.startsWith('foliwake-test-'));
      ctx[id] = await createSiteContext(site, { create: true }); // creates the bucket
      await ctx[id].checkBinding({ intent: 'init' });
      const publisher = await ctx[id].openPublisher();
      done(await publisher.init({ requestedBy: 'test' }));
      done(await publisher.publish({ pages: ['help'] }));
      const branches = await ctx[id].openBranches();
      assert.equal((await branches.bootstrap()).state, 'done');
      commitFeature(site.codeRoot, 'feature/hero', `hero ${id}`);
      features[id] = await publisher.prepareCode({ rev: 'feature/hero' });
      assert.equal(features[id].state, 'done', JSON.stringify(features[id]));
      assert.equal((await branches.select({ branch: 'feature/hero', codeRelease: features[id].codeRelease, sourceRevision: features[id].sourceRevision })).state, 'done');
    }
  });

  after(async () => {
    for (const id of ['a', 'b']) {
      ctx[id]?.close();
      if (project) await deleteTestBucket(project.site(id).store);
    }
    await project?.cleanup();
  });

  test('publishing, previewing, branch selection, promotion and rollbacks on A leave every B object unchanged', async () => {
    const siteB = project.site('b');
    const beforeB = await s3Snapshot(siteB.store);
    const stateB = await dirSnapshot(siteB.stateDir);
    assert.ok(Object.keys(beforeB).some((k) => k.startsWith('branches/')));
    assert.ok('refs/live.json' in beforeB && 'site.json' in beforeB);

    const A = ctx.a;
    const publisher = await A.openPublisher();
    const branches = await A.openBranches();
    const start = await publisher.status();
    await writeFile(path.join(A.site.contentRoot, 'help.md'), helpPage('Help for site A, edited on SeaweedFS.'));
    assert.equal((await publisher.preview({ pages: ['help'] })).state, 'done');
    done(await publisher.publish({ pages: ['help'] }));
    commitFeature(A.site.codeRoot, 'feature/next', 'next a');
    const next = await publisher.prepareCode({ rev: 'feature/next' });
    assert.equal((await branches.select({ branch: 'feature/hero', codeRelease: next.codeRelease, sourceRevision: next.sourceRevision })).state, 'done');
    const promoted = await publisher.promoteCode({ codeRelease: features.a.codeRelease });
    done(promoted);
    assert.equal(promoted.sourceRepository.mode, 'local');
    done(await publisher.rollbackCode({ to: start.live.code_release }));
    done(await publisher.rollback({ to: start.live.site_release }));
    done(await publisher.unpublish({ pages: ['help'] }));
    await publisher.runInvalidations({ wait: true });

    assert.deepEqual(await s3Snapshot(siteB.store), beforeB, 'B bucket byte-identical');
    assert.deepEqual(await dirSnapshot(siteB.stateDir), stateB, 'B state directory unchanged');
    const liveB = await (await ctx.b.openPublisher()).status();
    assert.equal(liveB.operations.some((o) => o.kind === 'unpublish'), false);
  });

  test('binding refusals against real buckets write nothing', async () => {
    const siteA = project.site('a');
    const siteB = project.site('b');
    const beforeA = await s3Snapshot(siteA.store);
    const stateB = await dirSnapshot(siteB.stateDir);
    // Foreign bucket: site B configured with A's bucket.
    const foreign = await createSiteContext({ ...siteB, store: siteA.store }, { ensure: false });
    for (const intent of ['init', 'use']) {
      await assert.rejects(foreign.checkBinding({ intent }), (e) => e.code === 'SITE_BINDING_CONFLICT');
    }
    await assert.rejects(foreign.adopt(), (e) => e.code === 'SITE_BINDING_CONFLICT');
    foreign.close();
    // Cross-site state reuse: site A's bucket target, B's state directory.
    const reuse = await createSiteContext({ ...siteA, stateDir: siteB.stateDir, dbPath: siteB.dbPath }, { ensure: false });
    await assert.rejects(reuse.checkBinding({ intent: 'use' }), (e) => e.code === 'SITE_STATE_CONFLICT');
    await assert.rejects(reuse.openPublisher(), (e) => e.code === 'SITE_STATE_CONFLICT');
    reuse.close();
    assert.deepEqual(await s3Snapshot(siteA.store), beforeA);
    assert.deepEqual(await dirSnapshot(siteB.stateDir), stateB);
  });

  test('an unreachable A store fails A only; B keeps publishing', async () => {
    const siteA = project.site('a');
    const port = await closedPort();
    const down = { ...siteA, store: { ...siteA.store, endpoint: `http://127.0.0.1:${port}`, timeoutMs: 2000 } };
    await assert.rejects(createSiteContext(down), (e) => e.name === 'StoreError');
    const downCtx = await createSiteContext(down, { ensure: false });
    await assert.rejects(downCtx.checkBinding({ intent: 'use' }), (e) => e.kind === 'unavailable');
    downCtx.close();

    const B = ctx.b;
    await writeFile(path.join(B.site.contentRoot, 'help.md'), helpPage('Help for site B while A is down.'));
    const publisher = await B.openPublisher();
    done(await publisher.publish({ pages: ['help'] }));
    const status = await publisher.status();
    assert.equal(status.live.generation >= 3, true);
  });
});
