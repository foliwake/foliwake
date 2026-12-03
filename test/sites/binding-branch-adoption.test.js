// Adoption must prove that pending branch work belongs to the
// destination bucket. Code IDs are content-derived (two sites built from the
// same commit share them), so the evidence is the random selection record.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createBranchManager } from '../../dist/branches/index.js';
import { createPublisher } from '../../dist/publish/index.js';
import { adoptSite } from '../../dist/sites/binding.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { sha } from '../branches/helpers.js';
import { makeProject } from '../publish/sites-helpers.js';

// A real legacy single-site installation of `site` in `store` (its own state).
async function legacyLive(store, site) {
  const otherState = await mkdtemp(path.join(os.tmpdir(), 'legacy-state-'));
  const publisher = await createPublisher({ store, dbPath: path.join(otherState, 'p.sqlite'), cwd: site.codeRoot, contentRoot: site.contentRoot, site: 'local', settleDelayMs: 1 });
  const init = await publisher.init({ requestedBy: 'test' });
  publisher.close();
  await rm(otherState, { recursive: true, force: true });
  return init.codeRelease;
}

// Leaves a branch selection pending in `dbPath` by crashing at `hook`.
async function pendingSelection(store, dbPath, hook, codeRelease, branch) {
  const manager = await createBranchManager({ store, dbPath, hooks: { [hook]: async () => { throw new Error('crash'); } } });
  await assert.rejects(manager.select({ branch, codeRelease, sourceRevision: sha() }), /crash/);
  manager.close();
}

async function setup() {
  const project = await makeProject({ ids: ['b'] });
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'adopt-state-'));
  const dbPath = path.join(stateDir, 'publisher.sqlite');
  return { project, stateDir, dbPath, site: { ...project.site('b'), stateDir, dbPath }, cleanup: async () => { await rm(stateDir, { recursive: true, force: true }); await project.cleanup(); } };
}

for (const hook of ['afterIntent', 'beforeCas']) {
  test(`same frontend commit in two sites: a foreign pending selection (crash at ${hook}) blocks adoption`, async () => {
    const { project, dbPath, site, cleanup } = await setup();
    try {
      // A and B are built from the same commit, so they share the code release ID.
      const storeA = createMemoryStore();
      const storeB = createMemoryStore();
      const codeA = await legacyLive(storeA, project.site('b'));
      const codeB = await legacyLive(storeB, project.site('b'));
      assert.equal(codeA, codeB);
      await pendingSelection(storeA, dbPath, hook, codeA, 'foreign-a');

      const before = storeB.keys();
      await assert.rejects(adoptSite({ store: storeB, site }), (error) => error.code === 'SITE_STATE_CONFLICT' && /foreign-a/.test(error.message));
      assert.deepEqual(storeB.keys(), before, 'no binding and no branch written to B');
    } finally {
      await cleanup();
    }
  });
}

test('own pending selection with its record uploaded (commit_pending) is adoptable', async () => {
  const { project, dbPath, site, cleanup } = await setup();
  try {
    const storeB = createMemoryStore();
    const codeB = await legacyLive(storeB, project.site('b'));
    await pendingSelection(storeB, dbPath, 'beforeCas', codeB, 'main');
    const result = await adoptSite({ store: storeB, site });
    assert.equal(result.state, 'adopted', JSON.stringify(result));
  } finally {
    await cleanup();
  }
});

test('own request that never uploaded anything (requested) is refused with instructions', async () => {
  const { project, dbPath, site, cleanup } = await setup();
  try {
    const storeB = createMemoryStore();
    const codeB = await legacyLive(storeB, project.site('b'));
    await pendingSelection(storeB, dbPath, 'afterIntent', codeB, 'main');
    await assert.rejects(adoptSite({ store: storeB, site }), (error) => error.code === 'SITE_STATE_CONFLICT' && /foliwake operation recover/.test(error.message));
  } finally {
    await cleanup();
  }
});
