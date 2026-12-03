// AC8: "Content/code publishes preserve each
// other's current reference on retry" — exercised through RECOVERY, not only
// through an in-process 412. Releases contract §3.5, §6.3, §6.5, §6.6.
//
// (a) A content publish stops before its CAS outcome is known (crash at
//     commit_pending, or ambiguous CAS + failed read-back → commit_unknown);
//     another operator promotes a code release; recover() proves non-commit,
//     rebases the content onto the promoted code and commits.
// (b) Symmetric: a code promotion is interrupted the same way; another operator
//     publishes content; recover() rebases the code onto the new content.
// The final live pointer must carry BOTH changes (content_release AND
// code_release), and the operation states must follow §3.5.
//
// Operators A and B use separate workspaces and separate SQLite files (one
// state directory each); A is closed and re-opened on the same path only
// sequentially, so the tests stay valid with a per-state-directory lock.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, editFile, helpPage, live, makeWorkspace, open, questionsPage, writeContent } from './helpers.js';

after(cleanupAll);

class Crash extends Error {}

const casCount = (store, from = 0) => store.log.slice(from).filter(([op, key]) => op === 'putIfMatch' && key === 'refs/live.json').length;
const bodyOf = async (store, entry) => (await store.get(`blobs/sha256/${entry.body.slice(7)}`)).body.toString('utf8');

async function prepareVariant(publisher, ws, label) {
  await editFile(ws, 'styles/styles.css', (t) => `${t}\n/* ${label} */\n`);
  const sha = commitCode(ws, label);
  const result = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(result.state, 'done', JSON.stringify(result));
  return { ...result, sha };
}

/**
 * Store + operator A (whose next CAS is interrupted per `mode`) + operator B.
 * A is initialized and home/questions/help are live.
 */
async function operators(mode) {
  const store = createMemoryStore();
  const wsA = await makeWorkspace();
  const wsB = await makeWorkspace();
  let armed = false;
  const hooks = {
    beforeCas: async () => {
      if (!armed) return;
      armed = false;
      if (mode === 'crash') throw new Crash('crash at commit_pending, before the CAS');
      // CAS rejected before it applied, its outcome reported as ambiguous; the read-back fails too.
      store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous' });
      store.injectFault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable' });
    },
  };
  const dbA = path.join(wsA, '.foliwake', 'a.sqlite');
  const A = await open(wsA, store, { hooks, dbPath: dbA });
  const init = await A.init({});
  assert.equal(init.state, 'committed');
  assert.equal((await A.publish({ pages: ['home', 'questions', 'help'] })).state, 'committed');
  const B = await open(wsB, store, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite') });
  return { store, wsA, wsB, A, B, dbA, c0: init.codeRelease, arm: () => (armed = true) };
}

/** Runs A's interrupted operation; returns its operation ID with live unchanged. */
async function interruptA(r, mode, run) {
  const before = await live(r.store);
  r.arm();
  let operationId;
  if (mode === 'crash') {
    await assert.rejects(run(), Crash);
  } else {
    const result = await run();
    assert.equal(result.state, 'commit_unknown', JSON.stringify(result));
    operationId = result.operationId;
  }
  r.store.clearFaults();
  const pending = (await r.A.status()).operations.filter((o) => o.state === 'commit_pending' || o.state === 'commit_unknown');
  assert.equal(pending.length, 1, JSON.stringify(pending));
  operationId ??= pending[0].operation_id;
  assert.equal(pending[0].operation_id, operationId);
  assert.equal(pending[0].state, mode === 'crash' ? 'commit_pending' : 'commit_unknown');
  r.A.close(); // A's worker is gone
  assert.equal((await live(r.store)).ref.site_release, before.ref.site_release, 'A did not commit');
  return operationId;
}

for (const mode of ['crash', 'unknown']) {
  test(`AC8 (a) ${mode}: interrupted content publish, code promotion commits, recover() rebases content onto the promoted code`, async () => {
    const r = await operators(mode);
    const base = await live(r.store);
    await writeContent(r.wsA, 'questions.md', questionsPage('Content from A, interrupted.'));
    const opId = await interruptA(r, mode, () => r.A.publish({ pages: ['questions'] }));

    const c1 = await prepareVariant(r.B, r.wsB, 'C1 from B');
    const promoted = await r.B.promoteCode({ codeRelease: c1.codeRelease });
    assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
    const afterPromotion = await live(r.store);
    assert.equal(afterPromotion.sr.code_release, c1.codeRelease);
    assert.equal(afterPromotion.sr.content_release, base.sr.content_release);

    const A = await open(r.wsA, r.store, { dbPath: r.dbA });
    const mark = r.store.log.length;
    const report = await A.recover();
    const op = report.operations.find((o) => o.operationId === opId);
    assert.ok(op, JSON.stringify(report.operations));
    assert.ok(['committed', 'done'].includes(op.state), `content op rebased and committed: ${JSON.stringify(op)}`);
    assert.equal(casCount(r.store, mark), 1, 'exactly one CAS: the rebased one (the stale identical CAS is never sent)');

    const now = await live(r.store);
    assert.equal(now.ref.operation, opId);
    assert.equal(now.ref.generation, afterPromotion.ref.generation + 1);
    assert.equal(now.sr.parent, afterPromotion.ref.site_release, 'parented on the promotion');
    assert.equal(now.sr.code_release, c1.codeRelease, 'live keeps the promoted code');
    assert.notEqual(now.sr.content_release, base.sr.content_release, 'live has the new content release');
    assert.match(await bodyOf(r.store, now.cr.entries['/questions']), /Content from A, interrupted/);
    assert.deepEqual(now.cr.entries['/'], base.cr.entries['/'], 'other pages preserved');
    assert.deepEqual(now.cr.entries['/help'], base.cr.entries['/help']);
    const history = A.history(opId).map((h) => h.state);
    assert.ok(history.includes('rebasing'), `went through rebasing: ${history.join(' → ')}`);
    assert.ok(history.indexOf('commit_unknown') < history.indexOf('rebasing'));
    const promotedStatus = (await r.B.status()).operations.find((o) => o.operation_id === promoted.operationId);
    assert.ok(['committed', 'invalidation_pending', 'done'].includes(promotedStatus.state), promotedStatus.state);
    A.close();
    r.B.close();
  });

  test(`AC8 (b) ${mode}: interrupted code promotion, content publish commits, recover() rebases code onto the new content`, async () => {
    const r = await operators(mode);
    const c1 = await prepareVariant(r.A, r.wsA, 'C1 from A');
    const base = await live(r.store);
    const opId = await interruptA(r, mode, () => r.A.promoteCode({ codeRelease: c1.codeRelease }));

    await writeContent(r.wsB, 'help.md', helpPage('Content from B, committed while A was down.'));
    const published = await r.B.publish({ pages: ['help'] });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    const afterPublish = await live(r.store);
    assert.equal(afterPublish.sr.code_release, r.c0);

    const A = await open(r.wsA, r.store, { dbPath: r.dbA });
    const mark = r.store.log.length;
    const report = await A.recover();
    const op = report.operations.find((o) => o.operationId === opId);
    assert.ok(op, JSON.stringify(report.operations));
    assert.ok(['committed', 'done'].includes(op.state), `code op rebased and committed: ${JSON.stringify(op)}`);
    assert.equal(op.codeRelease, c1.codeRelease);
    assert.equal(casCount(r.store, mark), 1, 'exactly one CAS: the rebased one');

    const now = await live(r.store);
    assert.equal(now.ref.operation, opId);
    assert.equal(now.ref.generation, afterPublish.ref.generation + 1);
    assert.equal(now.sr.parent, afterPublish.ref.site_release);
    assert.equal(now.sr.code_release, c1.codeRelease, 'promoted code is live');
    assert.equal(now.sr.content_release, afterPublish.sr.content_release, 'live keeps B\'s new content release');
    assert.match(await bodyOf(r.store, now.cr.entries['/help']), /Content from B, committed while A was down/);
    assert.notEqual(now.sr.content_release, base.sr.content_release);
    const history = A.history(opId).map((h) => h.state);
    assert.ok(history.includes('rebasing'), `went through rebasing: ${history.join(' → ')}`);
    assert.ok(A.invalidations(opId).every((row) => row.all_html === 1), 'code change purges all HTML');
    A.close();
    r.B.close();
  });
}

test('AC8 (b′) interrupted code promotion, a DIFFERENT code release commits meanwhile → recover() ends in conflict; live keeps the winner', async () => {
  const r = await operators('crash');
  const c1 = await prepareVariant(r.A, r.wsA, 'C1 from A');
  const opId = await interruptA(r, 'crash', () => r.A.promoteCode({ codeRelease: c1.codeRelease }));
  const c2 = await prepareVariant(r.B, r.wsB, 'C2 from B');
  assert.equal((await r.B.promoteCode({ codeRelease: c2.codeRelease })).state, 'committed');
  const winner = await live(r.store);

  const A = await open(r.wsA, r.store, { dbPath: r.dbA });
  const mark = r.store.log.length;
  const op = (await A.recover()).operations.find((o) => o.operationId === opId);
  assert.equal(op.state, 'conflict', JSON.stringify(op));
  assert.equal(op.code, 'PUBLISH_CONFLICT');
  assert.equal(casCount(r.store, mark), 0);
  const now = await live(r.store);
  assert.equal(now.ref.site_release, winner.ref.site_release);
  assert.equal(now.sr.code_release, c2.codeRelease);
  A.close();
  r.B.close();
});

test('AC8 (a′) interrupted content publish, the SAME page is published by B meanwhile → recover() ends in conflict; live keeps B', async () => {
  const r = await operators('unknown');
  await writeContent(r.wsA, 'questions.md', questionsPage('A version.'));
  const opId = await interruptA(r, 'unknown', () => r.A.publish({ pages: ['questions'] }));
  await writeContent(r.wsB, 'questions.md', questionsPage('B version.'));
  assert.equal((await r.B.publish({ pages: ['questions'] })).state, 'committed');
  const winner = await live(r.store);

  const A = await open(r.wsA, r.store, { dbPath: r.dbA });
  const mark = r.store.log.length;
  const op = (await A.recover()).operations.find((o) => o.operationId === opId);
  assert.equal(op.state, 'conflict', JSON.stringify(op));
  assert.equal(op.code, 'PUBLISH_CONFLICT');
  assert.equal(casCount(r.store, mark), 0);
  const now = await live(r.store);
  assert.equal(now.ref.site_release, winner.ref.site_release);
  assert.match(await bodyOf(r.store, now.cr.entries['/questions']), /B version/);
  A.close();
  r.B.close();
});
