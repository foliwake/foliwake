// Branch selections — create-only first ref, CAS updates, immutable
// history, conflicts, ambiguous CAS, recovery and bootstrap
// (releases contract §3.4.1, §6.6).
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';

import { branchLabel, branchRefKey, committedCodeIds, createBranchManager } from '../../dist/branches/index.js';
import { canonicalBytes } from '../../dist/shared/canonical.js';
import { allWrites, cleanup, fakeCode, fakeLive, readJson, setup, sha, writesTo } from './helpers.js';

after(cleanup);

const refOf = (store, branch) => readJson(store, branchRefKey(branchLabel(branch)));
const refBytes = async (store, branch) => (await store.get(branchRefKey(branchLabel(branch)))).body?.toString('utf8') ?? null;

describe('branch selections', () => {
  test('the first selection creates the ref create-only; later ones CAS with a parent chain', async () => {
    const { store, manager } = await setup();
    const [cd1, cd2] = [await fakeCode(store), await fakeCode(store)];
    const [rev1, rev2] = [sha(), sha()];
    const key = branchRefKey(branchLabel('feature/hero'));

    const from = store.log.length;
    const first = await manager.select({ branch: 'feature/hero', codeRelease: cd1, sourceRevision: rev1, requestedBy: 'test' });
    assert.equal(first.state, 'done', JSON.stringify(first));
    assert.equal(first.generation, 1);
    assert.deepEqual(writesTo(store, key, from).map(([op]) => op), ['putCreateOnly']);
    const ref1 = await readJson(store, key);
    assert.equal(ref1.schema, 'branch-ref/1');
    assert.equal(ref1.branch, 'feature/hero');
    assert.equal(ref1.generation, 1);
    assert.equal(ref1.selection, first.selection);
    assert.equal(ref1.operation, first.operationId);
    const sel1 = await readJson(store, `branches/${branchLabel('feature/hero')}/selections/${first.selection}.json`);
    assert.deepEqual(
      { schema: sel1.schema, branch: sel1.branch, code_release: sel1.code_release, source_revision: sel1.source_revision, parent: sel1.parent, operation: sel1.operation },
      { schema: 'branch-selection/1', branch: 'feature/hero', code_release: cd1, source_revision: rev1, parent: null, operation: { id: first.operationId, kind: 'branch_select' } },
    );

    const mid = store.log.length;
    const second = await manager.select({ branch: 'feature/hero', codeRelease: cd2, sourceRevision: rev2, requestedBy: 'test' });
    assert.equal(second.state, 'done', JSON.stringify(second));
    assert.equal(second.generation, 2);
    assert.deepEqual(writesTo(store, key, mid).map(([op]) => op), ['putIfMatch']);

    const history = await manager.history('feature/hero');
    assert.equal(history.exists, true);
    assert.deepEqual(history.selections.map((s) => [s.generation, s.codeRelease, s.sourceRevision, s.parent]), [
      [2, cd2, rev2, first.selection],
      [1, cd1, rev1, null],
    ]);
    assert.deepEqual(await committedCodeIds(store, branchLabel('feature/hero')), new Set([cd1, cd2]));
    assert.deepEqual(
      { codeRelease: (await manager.resolve('feature/hero')).codeRelease, generation: (await manager.resolve('feature/hero')).generation },
      { codeRelease: cd2, generation: 2 },
    );
    // The same code is selectable again later (a new selection, not a rewind).
    const back = await manager.select({ branch: 'feature/hero', codeRelease: cd1, sourceRevision: rev1, requestedBy: 'test' });
    assert.equal(back.generation, 3);
    manager.close();
  });

  test('selecting the current target again is a noop with no writes', async () => {
    const { store, manager } = await setup();
    const cd = await fakeCode(store);
    const rev = sha();
    await manager.select({ branch: 'main', codeRelease: cd, sourceRevision: rev });
    const from = store.log.length;
    const again = await manager.select({ branch: 'main', codeRelease: cd, sourceRevision: rev });
    assert.equal(again.state, 'noop');
    assert.equal(again.generation, 1);
    assert.deepEqual(allWrites(store, from), []);
    // Same code from another revision is a different target.
    const other = await manager.select({ branch: 'main', codeRelease: cd, sourceRevision: sha() });
    assert.equal(other.state, 'done');
    assert.equal(other.generation, 2);
    manager.close();
  });

  test('feature/hero and feature-hero are independent branches', async () => {
    const { store, manager } = await setup();
    const [a, b, c] = [await fakeCode(store), await fakeCode(store), await fakeCode(store)];
    assert.equal((await manager.select({ branch: 'feature/hero', codeRelease: a, sourceRevision: sha() })).state, 'done');
    assert.equal((await manager.select({ branch: 'feature-hero', codeRelease: b, sourceRevision: sha() })).state, 'done');
    const before = await refBytes(store, 'feature-hero');
    assert.equal((await manager.select({ branch: 'feature/hero', codeRelease: c, sourceRevision: sha() })).state, 'done');
    assert.equal(await refBytes(store, 'feature-hero'), before, 'updating one branch never writes the other');
    assert.equal((await manager.resolve('feature/hero')).codeRelease, c);
    assert.equal((await manager.resolve('feature-hero')).codeRelease, b);
    assert.deepEqual((await manager.list()).map((x) => x.branch), ['feature-hero', 'feature/hero']);
    // Selections never touch the channel pointers.
    assert.ok(!store.keys().some((k) => k.startsWith('refs/')), store.keys().join(', '));
    manager.close();
  });

  test('invalid names, traversal-like names and malformed requests write nothing', async () => {
    const { store, manager } = await setup();
    const cd = await fakeCode(store);
    const from = store.log.length;
    for (const branch of ['../main', 'a/../../refs/live', 'a//b', 'feature/', 'x.lock', '.git', 'a b', '', null]) {
      const result = await manager.select({ branch, codeRelease: cd, sourceRevision: sha() });
      assert.equal(result.state, 'failed', String(branch));
      assert.equal(result.code, 'BRANCH_NAME_INVALID', String(branch));
    }
    for (const codeRelease of ['cd_xyz', '../code-releases/x', undefined]) {
      assert.equal((await manager.select({ branch: 'main', codeRelease, sourceRevision: sha() })).code, 'BRANCH_REQUEST_INVALID');
    }
    for (const sourceRevision of [undefined, 'working-directory', 'git:abc', `git:${'a'.repeat(40)}+dirty`]) {
      assert.equal((await manager.select({ branch: 'main', codeRelease: cd, sourceRevision })).code, 'BRANCH_REQUEST_INVALID');
    }
    assert.deepEqual(allWrites(store, from), []);
    assert.deepEqual(manager.operations(), []);
    manager.close();
  });

  test('selecting a code release that was not prepared is rejected', async () => {
    const { store, manager } = await setup();
    const from = store.log.length;
    const result = await manager.select({ branch: 'main', codeRelease: `cd_${'a'.repeat(64)}`, sourceRevision: sha() });
    assert.equal(result.state, 'failed');
    assert.equal(result.code, 'BRANCH_CODE_NOT_PREPARED');
    assert.deepEqual(allWrites(store, from), []);
    // Uploading files alone is not "prepared": the record must exist.
    await store.putCreateOnly(`code/cd_${'b'.repeat(64)}/styles/styles.css`, Buffer.from('x'));
    assert.equal((await manager.select({ branch: 'main', codeRelease: `cd_${'b'.repeat(64)}`, sourceRevision: sha() })).code, 'BRANCH_CODE_NOT_PREPARED');
    manager.close();
  });

  test('a label already owned by another name is a collision, never an overwrite', async () => {
    const { store, manager } = await setup();
    const cd = await fakeCode(store);
    const label = branchLabel('feature/hero');
    await store.putCreateOnly(branchRefKey(label), canonicalBytes({ schema: 'branch-ref/1', branch: 'someone-else', generation: 1, selection: `sel_${'0'.repeat(32)}`, operation: 'op_x', committed_at: 'x' }));
    const before = await refBytes(store, 'feature/hero');
    const result = await manager.select({ branch: 'feature/hero', codeRelease: cd, sourceRevision: sha() });
    assert.equal(result.code, 'BRANCH_LABEL_COLLISION');
    assert.equal(await refBytes(store, 'feature/hero'), before);
    manager.close();
  });

  test('same-branch race: a losing update with a different target conflicts', async () => {
    const { store, dbPath } = await setup();
    const [cdBase, cdX, cdY] = [await fakeCode(store), await fakeCode(store), await fakeCode(store)];
    // The competing writer is another machine: its own state directory (one
    // state directory has one writer at a time); the race is decided by
    // the store's conditional write.
    const other = await createBranchManager({ store, dbPath: `${dbPath}.other` });
    await other.select({ branch: 'main', codeRelease: cdBase, sourceRevision: sha() });
    let winner;
    const racing = await createBranchManager({
      store,
      dbPath,
      hooks: {
        async beforeCas() {
          winner = await other.select({ branch: 'main', codeRelease: cdY, sourceRevision: sha() });
        },
      },
    });
    const loser = await racing.select({ branch: 'main', codeRelease: cdX, sourceRevision: sha() });
    assert.equal(winner.state, 'done');
    assert.equal(loser.state, 'failed', JSON.stringify(loser));
    assert.equal(loser.code, 'BRANCH_CONFLICT');
    assert.equal(loser.codeRelease, cdY, 'the result names the winning target');
    const ref = await refOf(store, 'main');
    assert.equal(ref.operation, winner.operationId);
    assert.equal(ref.generation, 2);
    // The losing selection record exists but is not on the committed chain.
    assert.ok(!(await committedCodeIds(store, branchLabel('main'))).has(cdX));
    other.close();
    racing.close();
  });

  test('same-branch race: a losing update with the same target is a noop', async () => {
    const { store, dbPath } = await setup();
    const cd = await fakeCode(store);
    const rev = sha();
    // The competing writer is another machine: its own state directory (one
    // state directory has one writer at a time); the race is decided by
    // the store's conditional write.
    const other = await createBranchManager({ store, dbPath: `${dbPath}.other` });
    let winner;
    const racing = await createBranchManager({
      store,
      dbPath,
      hooks: {
        async beforeCas() {
          winner = await other.select({ branch: 'main', codeRelease: cd, sourceRevision: rev });
        },
      },
    });
    // First selection on both sides: the loser's create-only write finds the ref.
    const loser = await racing.select({ branch: 'main', codeRelease: cd, sourceRevision: rev });
    assert.equal(winner.state, 'done');
    assert.equal(loser.state, 'noop', JSON.stringify(loser));
    assert.equal((await refOf(store, 'main')).operation, winner.operationId);
    other.close();
    racing.close();
  });

  test('a stale retry after a crash cannot overwrite a newer selection', async () => {
    const { store, dbPath } = await setup();
    const [cd1, cdX, cdY] = [await fakeCode(store), await fakeCode(store), await fakeCode(store)];
    const plain = await createBranchManager({ store, dbPath });
    await plain.select({ branch: 'main', codeRelease: cd1, sourceRevision: sha() });
    const crashing = await createBranchManager({ store, dbPath, hooks: { beforeCas() { throw new Error('crash'); } } });
    await assert.rejects(crashing.select({ branch: 'main', codeRelease: cdX, sourceRevision: sha() }), /crash/);
    crashing.close();
    const newer = await plain.select({ branch: 'main', codeRelease: cdY, sourceRevision: sha() });
    assert.equal(newer.state, 'done');
    const before = await refBytes(store, 'main');

    const recovered = await plain.recover();
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].state, 'failed');
    assert.equal(recovered[0].code, 'BRANCH_CONFLICT');
    assert.equal(await refBytes(store, 'main'), before);
    assert.equal((await plain.resolve('main')).codeRelease, cdY);
    assert.deepEqual(await plain.recover(), [], 'nothing left to recover');
    plain.close();
  });

  test('ambiguous CAS that applied: resolved as committed from the ref, no resend', async () => {
    const { store, manager } = await setup();
    const [cd1, cd2] = [await fakeCode(store), await fakeCode(store)];
    await manager.select({ branch: 'main', codeRelease: cd1, sourceRevision: sha() });
    const key = branchRefKey(branchLabel('main'));
    store.injectFault({ op: 'putIfMatch', key, when: 'after', kind: 'ambiguous' });
    const from = store.log.length;
    const result = await manager.select({ branch: 'main', codeRelease: cd2, sourceRevision: sha() });
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.equal(writesTo(store, key, from).length, 1);
    assert.equal((await refOf(store, 'main')).operation, result.operationId);
    assert.deepEqual(
      manager.operationHistory(result.operationId).map((h) => h.state),
      ['requested', 'commit_pending', 'commit_unknown', 'done'],
    );
    manager.close();
  });

  test('ambiguous CAS that did not apply: identical resend with the same precondition', async () => {
    const { store, manager } = await setup();
    const [cd1, cd2] = [await fakeCode(store), await fakeCode(store)];
    await manager.select({ branch: 'main', codeRelease: cd1, sourceRevision: sha() });
    const key = branchRefKey(branchLabel('main'));
    const calls = [];
    const putIfMatch = store.putIfMatch;
    store.putIfMatch = (k, bytes, token, ct) => {
      if (k === key) calls.push({ body: Buffer.from(bytes).toString('utf8'), token });
      return putIfMatch(k, bytes, token, ct);
    };
    store.injectFault({ op: 'putIfMatch', key, when: 'before', kind: 'ambiguous' });
    const result = await manager.select({ branch: 'main', codeRelease: cd2, sourceRevision: sha() });
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], calls[1], 'byte-identical body and If-Match token');
    assert.equal((await refOf(store, 'main')).generation, 2);
    manager.close();
  });

  test('ambiguous first (create-only) selection resolves both ways', async () => {
    const { store, manager } = await setup();
    const cd = await fakeCode(store);
    const keyA = branchRefKey(branchLabel('a'));
    store.injectFault({ op: 'putCreateOnly', key: keyA, when: 'after', kind: 'ambiguous' });
    const applied = await manager.select({ branch: 'a', codeRelease: cd, sourceRevision: sha() });
    assert.equal(applied.state, 'done', JSON.stringify(applied));
    const keyB = branchRefKey(branchLabel('b'));
    store.injectFault({ op: 'putCreateOnly', key: keyB, when: 'before', kind: 'ambiguous' });
    const resent = await manager.select({ branch: 'b', codeRelease: cd, sourceRevision: sha() });
    assert.equal(resent.state, 'done', JSON.stringify(resent));
    assert.equal((await refOf(store, 'b')).operation, resent.operationId);
    manager.close();
  });

  test('unknown outcome, then superseded: recover finds it in committed history', async () => {
    const key = branchRefKey(branchLabel('main'));
    // Reads of the ref fail from just before the CAS until clearFaults().
    const { store, manager } = await setup({
      hooks: { beforeCas: () => { if (armed) store.injectFault({ op: 'get', key, when: 'before', kind: 'unavailable', times: 100 }); } },
    });
    let armed = false;
    const [cd1, cdX, cdY] = [await fakeCode(store), await fakeCode(store), await fakeCode(store)];
    await manager.select({ branch: 'main', codeRelease: cd1, sourceRevision: sha() });
    armed = true;
    store.injectFault({ op: 'putIfMatch', key, when: 'after', kind: 'ambiguous' });
    const unknown = await manager.select({ branch: 'main', codeRelease: cdX, sourceRevision: sha() });
    assert.equal(unknown.state, 'commit_unknown', JSON.stringify(unknown));
    store.clearFaults();
    armed = false;
    const later = await manager.select({ branch: 'main', codeRelease: cdY, sourceRevision: sha() });
    assert.equal(later.state, 'done');
    assert.equal(later.generation, 3, 'the unknown CAS had applied (generation 2)');
    const [recovered] = await manager.recover();
    assert.equal(recovered.operationId, unknown.operationId);
    assert.equal(recovered.state, 'done');
    assert.match(recovered.message, /superseded/);
    assert.equal((await refOf(store, 'main')).operation, later.operationId, 'recovery wrote nothing');
    manager.close();
  });

  test('unknown outcome that did not apply, then another selection: recover conflicts', async () => {
    const key = branchRefKey(branchLabel('main'));
    // Reads of the ref fail from just before the CAS until clearFaults().
    const { store, manager } = await setup({
      hooks: { beforeCas: () => { if (armed) store.injectFault({ op: 'get', key, when: 'before', kind: 'unavailable', times: 100 }); } },
    });
    let armed = false;
    const [cd1, cdX, cdY] = [await fakeCode(store), await fakeCode(store), await fakeCode(store)];
    await manager.select({ branch: 'main', codeRelease: cd1, sourceRevision: sha() });
    armed = true;
    store.injectFault({ op: 'putIfMatch', key, when: 'before', kind: 'ambiguous' });
    const unknown = await manager.select({ branch: 'main', codeRelease: cdX, sourceRevision: sha() });
    assert.equal(unknown.state, 'commit_unknown');
    store.clearFaults();
    armed = false;
    await manager.select({ branch: 'main', codeRelease: cdY, sourceRevision: sha() });
    const before = await refBytes(store, 'main');
    const [recovered] = await manager.recover();
    assert.equal(recovered.state, 'failed');
    assert.equal(recovered.code, 'BRANCH_CONFLICT');
    assert.equal(await refBytes(store, 'main'), before);
    assert.ok(!(await committedCodeIds(store, branchLabel('main'))).has(cdX));
    manager.close();
  });

  test('crash after the CAS: a new process recovers it as committed', async () => {
    const { store, dbPath } = await setup();
    const cd = await fakeCode(store);
    const crashing = await createBranchManager({ store, dbPath, hooks: { afterCas() { throw new Error('crash after CAS'); } } });
    await assert.rejects(crashing.select({ branch: 'feature/x', codeRelease: cd, sourceRevision: sha() }), /crash after CAS/);
    crashing.close();
    const restarted = await createBranchManager({ store, dbPath });
    const [recovered] = await restarted.recover();
    assert.equal(recovered.state, 'done', JSON.stringify(recovered));
    assert.equal(recovered.generation, 1);
    assert.equal((await refOf(store, 'feature/x')).operation, recovered.operationId);
    restarted.close();
  });

  test('crash right before the first CAS: recover proves it was not applied and never sends it', async () => {
    const { store, dbPath } = await setup();
    const cd = await fakeCode(store);
    const crashing = await createBranchManager({ store, dbPath, hooks: { beforeCas() { throw new Error('crash before CAS'); } } });
    await assert.rejects(crashing.select({ branch: 'feature/y', codeRelease: cd, sourceRevision: sha() }), /crash before CAS/);
    crashing.close();
    const restarted = await createBranchManager({ store, dbPath });
    const [recovered] = await restarted.recover();
    assert.equal(recovered.state, 'failed', JSON.stringify(recovered));
    assert.equal(recovered.code, 'BRANCH_INTERRUPTED');
    assert.equal(await refOf(store, 'feature/y'), null, 'no CAS was sent');
    assert.deepEqual(await restarted.recover(), [], 'nothing left to recover');
    restarted.close();
  });

  test('crash before any upload: recover closes the selection as interrupted and never sends its CAS', async () => {
    const { store, dbPath } = await setup();
    const cd = await fakeCode(store);
    const crashing = await createBranchManager({ store, dbPath, hooks: { afterIntent() { throw new Error('crash'); } } });
    await assert.rejects(crashing.select({ branch: 'main', codeRelease: cd, sourceRevision: sha() }), /crash/);
    crashing.close();
    assert.equal(await refOf(store, 'main'), null);
    const restarted = await createBranchManager({ store, dbPath });
    const [recovered] = await restarted.recover();
    assert.equal(recovered.state, 'failed', JSON.stringify(recovered));
    assert.equal(recovered.code, 'BRANCH_INTERRUPTED');
    assert.equal(await refOf(store, 'main'), null, 'recovery wrote nothing');
    assert.deepEqual(await restarted.recover(), [], 'nothing left to recover');
    restarted.close();
  });

  test('a store failure before the CAS fails the operation and leaves the branch unchanged', async () => {
    const { store, manager } = await setup();
    const cd = await fakeCode(store);
    store.injectFault({ op: 'putCreateOnly', key: /\/selections\//, when: 'before', kind: 'unavailable' });
    const result = await manager.select({ branch: 'main', codeRelease: cd, sourceRevision: sha() });
    assert.equal(result.state, 'failed');
    assert.equal(result.code, 'BRANCH_STORE_FAILED');
    assert.equal(await refOf(store, 'main'), null);
    manager.close();
  });

  test('bootstrap seeds the default branch from live code once; later calls are noops', async () => {
    const { store, manager } = await setup({ defaultBranch: 'main' });
    assert.equal((await manager.bootstrap()).code, 'BRANCH_NO_LIVE');
    const liveCd = await fakeCode(store);
    const { sourceRevision } = await fakeLive(store, liveCd);
    const liveBefore = (await store.get('refs/live.json')).body.toString('utf8');

    const first = await manager.bootstrap({ requestedBy: 'test' });
    assert.equal(first.state, 'done', JSON.stringify(first));
    assert.equal(first.branch, 'main');
    assert.equal(first.codeRelease, liveCd);
    assert.equal(first.sourceRevision, sourceRevision);
    const [entry] = (await manager.history('main')).selections;
    assert.deepEqual(entry.operation, { id: first.operationId, kind: 'branch_bootstrap' });
    assert.equal(entry.parent, null);

    const from = store.log.length;
    const second = await manager.bootstrap();
    assert.equal(second.state, 'noop');
    assert.equal(second.selection, first.selection);
    assert.deepEqual(allWrites(store, from), []);

    // After a later selection, bootstrap still never resets the branch to live code.
    const other = await fakeCode(store);
    await manager.select({ branch: 'main', codeRelease: other, sourceRevision: sha() });
    assert.equal((await manager.bootstrap()).state, 'noop');
    assert.equal((await manager.resolve('main')).codeRelease, other);
    assert.equal((await store.get('refs/live.json')).body.toString('utf8'), liveBefore, 'live is never written');
    manager.close();
  });

  test('bootstrap honours a configured default branch and loses a race as a noop', async () => {
    const { store, dbPath } = await setup();
    const liveCd = await fakeCode(store);
    await fakeLive(store, liveCd);
    const other = await createBranchManager({ store, dbPath: `${dbPath}.other`, defaultBranch: 'trunk' }); // another machine
    let winner;
    const racing = await createBranchManager({
      store,
      dbPath,
      defaultBranch: 'trunk',
      hooks: { async beforeCas() { winner = await other.bootstrap(); } },
    });
    const loser = await racing.bootstrap();
    assert.equal(winner.state, 'done');
    assert.equal(winner.branch, 'trunk');
    assert.equal(loser.state, 'noop', JSON.stringify(loser));
    assert.equal((await refOf(store, 'trunk')).operation, winner.operationId);
    assert.equal(await refOf(store, 'main'), null);
    other.close();
    racing.close();
  });

  test('resolve/history of an unknown branch', async () => {
    const { manager } = await setup();
    assert.equal(await manager.resolve('nope'), null);
    assert.deepEqual(await manager.history('nope'), { branch: 'nope', label: branchLabel('nope'), exists: false, selections: [] });
    await assert.rejects(manager.resolve('../x'), (error) => error.code === 'BRANCH_NAME_INVALID');
    assert.deepEqual(await manager.list(), []);
    manager.close();
  });
});

// Readable-host ownership is tied to the branch incarnation
// (branch-hosts/<name>.json `generation`), so a deletion's delayed release can
// never take the host from a branch revived concurrently by another manager.
describe('readable host ownership across delete and revival', () => {
  const HOST_KEY = 'branch-hosts/feature-test.json';
  const hostOf = (store) => readJson(store, HOST_KEY);

  // A store view for manager A that runs `hook` once, right after A reads
  // the host mapping during a deletion (after its retire CAS landed).
  function racingStore(base, hook) {
    let retired = false;
    let armed = true;
    return {
      ...base,
      async putIfMatch(key, body, ...rest) {
        const result = await base.putIfMatch(key, body, ...rest);
        if (key.startsWith('branches/') && JSON.parse(body.toString('utf8')).retired) retired = true;
        return result;
      },
      async get(key) {
        const result = await base.get(key);
        if (armed && retired && key === HOST_KEY) {
          armed = false;
          await hook();
        }
        return result;
      },
    };
  }

  test('revival on another manager between retire and the delayed host release keeps the host', async () => {
    const { store: base, dbPath } = await setup();
    const [cd1, cd2] = [await fakeCode(base), await fakeCode(base)];
    let revival;
    const other = await createBranchManager({ store: base, dbPath: `${dbPath}.other` });
    const first = await createBranchManager({
      store: racingStore(base, async () => {
        revival = await other.select({ branch: 'feature/test', codeRelease: cd2, sourceRevision: sha(), requestedBy: 'test' });
      }),
      dbPath,
    });
    const created = await first.select({ branch: 'feature/test', codeRelease: cd1, sourceRevision: sha(), requestedBy: 'test' });
    assert.equal(created.host, 'feature-test');

    const deleted = await first.remove({ branch: 'feature/test' });
    assert.equal(revival.state, 'done', JSON.stringify(revival));
    assert.equal(revival.generation, 2);
    assert.equal(revival.host, 'feature-test', JSON.stringify(revival));
    const resolved = await other.resolve('feature/test');
    assert.equal(resolved.retired, null);
    assert.equal(resolved.generation, 2);
    assert.equal(resolved.host, 'feature-test', 'the revived branch keeps its readable host');
    // The retirement happened; the host belongs to the revived incarnation.
    assert.equal(deleted.state, 'done', JSON.stringify(deleted));
    assert.equal(deleted.releasedHost, null);
    const mapping = await hostOf(base);
    assert.deepEqual([mapping.state, mapping.branch, mapping.generation], ['active', 'feature/test', 2]);
    first.close();
    other.close();
  });

  test('a deletion that reads the host only after the revival leaves it alone', async () => {
    const { store: base, dbPath } = await setup();
    const [cd1, cd2] = [await fakeCode(base), await fakeCode(base)];
    const other = await createBranchManager({ store: base, dbPath: `${dbPath}.other` });
    let revived = false;
    const first = await createBranchManager({
      store: {
        ...base,
        async putIfMatch(key, body, ...rest) {
          const result = await base.putIfMatch(key, body, ...rest);
          if (!revived && key.startsWith('branches/') && JSON.parse(body.toString('utf8')).retired) {
            revived = true;
            assert.equal((await other.select({ branch: 'feature/test', codeRelease: cd2, sourceRevision: sha(), requestedBy: 'test' })).host, 'feature-test');
          }
          return result;
        },
      },
      dbPath,
    });
    await first.select({ branch: 'feature/test', codeRelease: cd1, sourceRevision: sha(), requestedBy: 'test' });
    const deleted = await first.remove({ branch: 'feature/test' });
    assert.ok(revived);
    assert.equal(deleted.releasedHost, null, JSON.stringify(deleted));
    assert.equal((await other.resolve('feature/test')).host, 'feature-test');
    assert.equal((await hostOf(base)).state, 'active');
    first.close();
    other.close();
  });

  test('a normal delete releases the host; a later revival reclaims it for the new generation', async () => {
    const { store, manager } = await setup();
    const [cd1, cd2] = [await fakeCode(store), await fakeCode(store)];
    await manager.select({ branch: 'feature/test', codeRelease: cd1, sourceRevision: sha(), requestedBy: 'test' });
    const deleted = await manager.remove({ branch: 'feature/test' });
    assert.equal(deleted.state, 'done');
    assert.equal(deleted.releasedHost, 'feature-test');
    assert.equal((await hostOf(store)).state, 'released');
    assert.equal((await manager.resolve('feature/test')).host, null);
    // Re-running the delete is a noop and does not touch the released host.
    assert.deepEqual([(await manager.remove({ branch: 'feature/test' })).state, (await hostOf(store)).state], ['noop', 'released']);

    const revived = await manager.select({ branch: 'feature/test', codeRelease: cd2, sourceRevision: sha(), requestedBy: 'test' });
    assert.equal(revived.host, 'feature-test');
    const mapping = await hostOf(store);
    assert.deepEqual([mapping.state, mapping.generation], ['active', 2]);
    manager.close();
  });
});
