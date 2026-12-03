// Deployment ordering of branch previews (BranchRefRecord.sequence): a delayed older workflow
// run can neither overwrite a newer branch revision nor retire a newer
// revival; the check is part of the branch ref CAS, so a race between two
// runs is decided at the store, not by workflow cancellation.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { cleanup, fakeCode, readJson, setup, sha, tempDb } from './helpers.js';
import { branchLabel, createBranchManager } from '../../dist/branches/index.js';

after(cleanup);

const refOf = (store, branch) => readJson(store, `branches/${branchLabel(branch)}/ref.json`);

test('an older sequence never overwrites a newer branch revision; a re-run is a noop', async () => {
  const { store, manager } = await setup();
  const [a, b] = [await fakeCode(store), await fakeCode(store)];
  const [revA, revB] = [sha(), sha()];
  const newer = await manager.select({ branch: 'feature/x', codeRelease: b, sourceRevision: revB, sequence: 200 });
  assert.equal(newer.state, 'done', JSON.stringify(newer));
  assert.equal((await refOf(store, 'feature/x')).sequence, 200);

  const older = await manager.select({ branch: 'feature/x', codeRelease: a, sourceRevision: revA, sequence: 100 });
  assert.equal(older.state, 'failed');
  assert.equal(older.code, 'BRANCH_SUPERSEDED');
  assert.match(older.message, /sequence 200.*sequence 100/);
  const sameSequenceOtherTarget = await manager.select({ branch: 'feature/x', codeRelease: a, sourceRevision: revA, sequence: 200 });
  assert.equal(sameSequenceOtherTarget.code, 'BRANCH_SUPERSEDED');
  const rerun = await manager.select({ branch: 'feature/x', codeRelease: b, sourceRevision: revB, sequence: 200 });
  assert.equal(rerun.state, 'noop');
  const resolved = await manager.resolve('feature/x');
  assert.equal(resolved.codeRelease, b);
  assert.equal(resolved.sequence, 200);
  manager.close();
});

test('a newer sequence for the same code re-selects it, so its sequence is recorded', async () => {
  const { store, manager } = await setup();
  const a = await fakeCode(store);
  const b = await fakeCode(store);
  const [revA, revB] = [sha(), sha()];
  assert.equal((await manager.select({ branch: 'f', codeRelease: a, sourceRevision: revA, sequence: 10 })).state, 'done');
  // The branch is pushed back to A (run 12) while run 11 (B) is still delayed.
  const again = await manager.select({ branch: 'f', codeRelease: a, sourceRevision: revA, sequence: 12 });
  assert.equal(again.state, 'done');
  assert.equal(again.generation, 2);
  const delayed = await manager.select({ branch: 'f', codeRelease: b, sourceRevision: revB, sequence: 11 });
  assert.equal(delayed.code, 'BRANCH_SUPERSEDED');
  assert.equal((await manager.resolve('f')).codeRelease, a);
  manager.close();
});

test('unordered (manual) updates keep working and do not reset the recorded sequence', async () => {
  const { store, manager } = await setup();
  const [a, b] = [await fakeCode(store), await fakeCode(store)];
  assert.equal((await manager.select({ branch: 'm', codeRelease: a, sourceRevision: sha(), sequence: 5 })).state, 'done');
  assert.equal((await manager.select({ branch: 'm', codeRelease: b, sourceRevision: sha() })).state, 'done');
  // A manual update keeps the recorded sequence: a delayed older run still loses.
  assert.equal((await refOf(store, 'm')).sequence, 5);
  assert.equal((await manager.select({ branch: 'm', codeRelease: a, sourceRevision: sha(), sequence: 4 })).code, 'BRANCH_SUPERSEDED');
  assert.equal((await manager.resolve('m')).codeRelease, b);
  for (const bad of [0, -1, 1.5, '7', Number.MAX_SAFE_INTEGER + 1]) {
    const res = await manager.select({ branch: 'm', codeRelease: a, sourceRevision: sha(), sequence: bad });
    assert.equal(res.code, 'BRANCH_REQUEST_INVALID', String(bad));
  }
  manager.close();
});

test('delete: an older delete cannot retire a newer revival; a newer delete blocks older updates', async () => {
  const { store, manager } = await setup();
  const [a, b, c] = [await fakeCode(store), await fakeCode(store), await fakeCode(store)];
  assert.equal((await manager.select({ branch: 'feature/y', codeRelease: a, sourceRevision: sha(), sequence: 10 })).state, 'done');
  const deleted = await manager.remove({ branch: 'feature/y', sequence: 20 });
  assert.equal(deleted.state, 'done', JSON.stringify(deleted));
  assert.equal((await refOf(store, 'feature/y')).sequence, 20);
  // A delayed update from before the deletion does not revive the branch.
  const stale = await manager.select({ branch: 'feature/y', codeRelease: b, sourceRevision: sha(), sequence: 15 });
  assert.equal(stale.code, 'BRANCH_SUPERSEDED');
  assert.ok((await manager.resolve('feature/y')).retired);
  // The branch is pushed again: revived with a new generation.
  const revived = await manager.select({ branch: 'feature/y', codeRelease: c, sourceRevision: sha(), sequence: 30 });
  assert.equal(revived.state, 'done');
  // A delayed delete from before the revival (sequence 25) changes nothing.
  const lateDelete = await manager.remove({ branch: 'feature/y', sequence: 25 });
  assert.equal(lateDelete.state, 'failed');
  assert.equal(lateDelete.code, 'BRANCH_SUPERSEDED');
  const after = await manager.resolve('feature/y');
  assert.equal(after.retired, null);
  assert.equal(after.codeRelease, c);
  manager.close();
});

test('delete of an already deleted branch with a newer sequence records it; an equal re-run is a noop', async () => {
  const { store, manager } = await setup();
  const [a, b] = [await fakeCode(store), await fakeCode(store)];
  await manager.select({ branch: 'z', codeRelease: a, sourceRevision: sha(), sequence: 1 });
  assert.equal((await manager.remove({ branch: 'z', sequence: 2 })).state, 'done');
  assert.equal((await manager.remove({ branch: 'z', sequence: 2 })).state, 'noop');
  assert.equal((await manager.remove({ branch: 'z', sequence: 4 })).state, 'noop');
  assert.equal((await refOf(store, 'z')).sequence, 4);
  assert.equal((await manager.select({ branch: 'z', codeRelease: b, sourceRevision: sha(), sequence: 3 })).code, 'BRANCH_SUPERSEDED');
  manager.close();
});

test('race at the CAS: an older run that read before a newer commit loses and is superseded', async () => {
  const { store, dbPath } = await setup();
  const [a, b] = [await fakeCode(store), await fakeCode(store)];
  const newerManager = await createBranchManager({ store, dbPath: await tempDb() });
  let raced = false;
  // The older run (sequence 7) has read the ref and written its intent; just
  // before its CAS the newer run (sequence 8) commits from another machine.
  const olderManager = await createBranchManager({
    store,
    dbPath,
    hooks: {
      async beforeCas() {
        if (raced) return;
        raced = true;
        const res = await newerManager.select({ branch: 'race', codeRelease: b, sourceRevision: sha(), sequence: 8 });
        assert.equal(res.state, 'done');
      },
    },
  });
  await olderManager.select({ branch: 'race', codeRelease: a, sourceRevision: sha() }); // create the branch (unordered)
  raced = false;
  const older = await olderManager.select({ branch: 'race', codeRelease: a, sourceRevision: sha(), sequence: 7 });
  assert.equal(older.state, 'failed');
  assert.equal(older.code, 'BRANCH_SUPERSEDED', JSON.stringify(older));
  const ref = await refOf(store, 'race');
  assert.equal(ref.sequence, 8);
  assert.equal((await newerManager.resolve('race')).codeRelease, b);
  olderManager.close();
  newerManager.close();
});

test('race at the CAS: a newer run that loses to an older one reports a conflict; its re-run wins', async () => {
  const { store, dbPath } = await setup();
  const [a, b, c] = [await fakeCode(store), await fakeCode(store), await fakeCode(store)];
  const olderManager = await createBranchManager({ store, dbPath: await tempDb() });
  let raced = false;
  const newerManager = await createBranchManager({
    store,
    dbPath,
    hooks: {
      async beforeCas() {
        if (raced) return;
        raced = true;
        assert.equal((await olderManager.select({ branch: 'r2', codeRelease: b, sourceRevision: sha(), sequence: 5 })).state, 'done');
      },
    },
  });
  raced = true;
  await newerManager.select({ branch: 'r2', codeRelease: a, sourceRevision: sha() });
  raced = false;
  const rev = sha();
  const lost = await newerManager.select({ branch: 'r2', codeRelease: c, sourceRevision: rev, sequence: 6 });
  assert.equal(lost.code, 'BRANCH_CONFLICT');
  const rerun = await newerManager.select({ branch: 'r2', codeRelease: c, sourceRevision: rev, sequence: 6 });
  assert.equal(rerun.state, 'done');
  assert.equal((await newerManager.resolve('r2')).codeRelease, c);
  olderManager.close();
  newerManager.close();
});
