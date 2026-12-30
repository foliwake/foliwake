import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, dbIn, fakeClock, live, makeWorkspace, open, questionsPage, recordingCas, setup, writeContent } from './helpers.js';

after(cleanupAll);

const casCount = (store, from = 0) => store.log.slice(from).filter(([op, key]) => op === 'putIfMatch' && key === 'refs/live.json').length;

class Crash extends Error {}

// Initialized workspace whose publisher crashes in `hookName` on the next publish.
async function crashing(hookName) {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  let armed = false;
  const hooks = {
    [hookName]: async () => {
      if (armed) {
        armed = false;
        throw new Crash(`simulated crash in ${hookName}`);
      }
    },
  };
  const publisher = await open(ws, store, { hooks });
  await publisher.init({});
  await writeContent(ws, 'questions.md', questionsPage('Crash test.'));
  return { store, ws, publisher, arm: () => (armed = true) };
}

test('6.5 store rejects an upload before CAS → failed, live unchanged', async () => {
  const { ws, store, publisher } = await setup();
  await writeContent(ws, 'questions.md', questionsPage('Upload fails.'));
  store.injectFault({ op: 'putCreateOnly', key: /^site-releases\//, when: 'before', kind: 'unavailable' });
  const mark = store.log.length;
  const result = await publisher.publish({ pages: ['questions'] });
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'PUBLISH_STORE_FAILED');
  assert.equal(casCount(store, mark), 0);
  assert.equal((await live(store)).ref.generation, 1);
  publisher.close();
});

test('6.5 crash after prepared → new publisher recover() marks it failed; live unchanged', async () => {
  const c = await crashing('afterPrepared');
  c.arm();
  await assert.rejects(c.publisher.publish({ pages: ['questions'] }), Crash);
  c.publisher.close();
  assert.equal((await live(c.store)).ref.generation, 1);

  const fresh = await open(c.ws, c.store);
  const report = await fresh.recover();
  assert.equal(report.operations.length, 1);
  assert.equal(report.operations[0].state, 'failed');
  assert.equal(report.operations[0].code, 'PUBLISH_INTERRUPTED');
  assert.equal((await live(c.store)).ref.generation, 1);
  const op = (await fresh.status()).operations.find((o) => o.kind === 'content_publish');
  assert.equal(op.state, 'failed');
  assert.equal(op.site_release, null);
  assert.equal(op.generation, null);
  fresh.close();
});

test('6.5 crash at commit_pending before the CAS was sent → recover resends the identical CAS', async () => {
  const c = await crashing('beforeCas');
  c.arm();
  const mark = c.store.log.length;
  await assert.rejects(c.publisher.publish({ pages: ['questions'] }), Crash);
  c.publisher.close();
  assert.equal(casCount(c.store, mark), 0, 'no CAS was sent');

  const fresh = await open(c.ws, c.store);
  const report = await fresh.recover();
  assert.equal(report.operations[0].state, 'committed');
  assert.equal(casCount(c.store, mark), 1);
  const { ref, cr } = await live(c.store);
  assert.equal(ref.generation, 2);
  assert.equal(ref.operation, report.operations[0].operationId);
  assert.ok(cr.entries['/questions']);
  fresh.close();
});

test('6.6 ambiguous CAS that applied → resolved as committed without a second apply', async () => {
  const { ws, store, publisher } = await setup();
  await writeContent(ws, 'questions.md', questionsPage('Ambiguous applied.'));
  store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'after', kind: 'ambiguous' });
  const mark = store.log.length;
  const result = await publisher.publish({ pages: ['questions'] });
  assert.equal(result.state, 'committed');
  assert.equal(result.generation, 2);
  assert.equal(casCount(store, mark), 1, 'exactly one CAS sent');
  const { ref } = await live(store);
  assert.equal(ref.generation, 2);
  assert.equal(ref.operation, result.operationId);
  assert.ok(publisher.history(result.operationId).some((h) => h.state === 'commit_unknown'));
  publisher.close();
});

test('6.6 ambiguous CAS that did not apply → identical CAS resent (same body, same If-Match)', async () => {
  const ws = await makeWorkspace();
  const memory = createMemoryStore();
  const { store, calls } = recordingCas(memory);
  const publisher = await open(ws, store);
  await publisher.init({});
  await writeContent(ws, 'questions.md', questionsPage('Ambiguous not applied.'));
  memory.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous' });
  const result = await publisher.publish({ pages: ['questions'] });
  assert.equal(result.state, 'committed');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body, calls[1].body);
  assert.equal(calls[0].token, calls[1].token);
  assert.equal((await live(memory)).ref.generation, 2);
  publisher.close();
});

test('6.6 unresolvable right now (GET fails) → commit_unknown; recover() later proves the commit', async () => {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  let armed = false;
  const publisher = await open(ws, store, {
    hooks: {
      beforeCas: async () => {
        if (!armed) return;
        armed = false;
        // The CAS applies but its response is lost, and the store is unreadable right after.
        store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'after', kind: 'ambiguous' });
        store.injectFault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable' });
      },
    },
  });
  await publisher.init({});
  await writeContent(ws, 'questions.md', questionsPage('Later.'));
  armed = true;
  const mark = store.log.length;
  const result = await publisher.publish({ pages: ['questions'] });
  assert.equal(result.state, 'commit_unknown');
  const report = await publisher.recover();
  assert.equal(report.operations[0].state, 'committed');
  assert.equal(casCount(store, mark), 1);
  publisher.close();
});

test('a write of live that was not confirmed refuses the recovery before anything is resolved', async () => {
  const c = await crashing('beforeCas');
  await writeContent(c.ws, 'questions.md', questionsPage('Not confirmed.'));
  c.arm();
  await assert.rejects(c.publisher.publish({ pages: ['questions'] }), Crash);
  c.publisher.close();
  const fresh = await open(c.ws, c.store);
  const [write] = (await fresh.status()).operations.filter((o) => o.state === 'commit_pending');
  const mark = c.store.log.length;
  await assert.rejects(fresh.recover({ liveWrites: [] }), { code: 'RECOVERY_NOT_CONFIRMED' });
  assert.equal(casCount(c.store, mark), 0, 'nothing was sent');
  const after = (await fresh.status()).operations.find((o) => o.operation_id === write.operation_id);
  assert.equal(after.state, 'commit_pending', 'nothing was resolved');
  const report = await fresh.recover({ liveWrites: [write.operation_id] });
  assert.equal(report.operations[0].state, 'committed');
  assert.equal((await live(c.store)).ref.generation, 2, 'the confirmed one went live');
  fresh.close();
});

test('6.7 crash after CAS before SQLite write → recover proves commit and enqueues invalidation', async () => {
  const c = await crashing('afterCas');
  c.arm();
  const mark = c.store.log.length;
  await assert.rejects(c.publisher.publish({ pages: ['questions'] }), Crash);
  c.publisher.close();
  const committedRef = (await live(c.store)).ref;
  assert.equal(committedRef.generation, 2, 'CAS applied');

  const fresh = await open(c.ws, c.store);
  const before = await fresh.status();
  assert.equal(before.operations.find((o) => o.kind === 'content_publish').state, 'commit_pending');
  const report = await fresh.recover();
  assert.equal(report.operations[0].state, 'committed');
  assert.equal(casCount(c.store, mark), 1, 'no second CAS');
  const invalidations = fresh.invalidations(committedRef.operation);
  assert.deepEqual(invalidations.map((i) => i.phase), ['immediate', 'final']);
  await fresh.runInvalidations({ wait: true });
  const op = (await fresh.status()).operations.find((o) => o.operation_id === committedRef.operation);
  assert.equal(op.state, 'done');
  assert.equal(op.generation, 2);
  assert.equal(op.site_release, committedRef.site_release);
  fresh.close();
});

test('6.7 crash after committed was recorded → recover continues the pending invalidation', async () => {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  const publisher = await open(ws, store, { settleDelayMs: 30 });
  await publisher.init({});
  await writeContent(ws, 'questions.md', questionsPage('x'));
  const result = await publisher.publish({ pages: ['questions'] });
  assert.equal(result.state, 'committed');
  publisher.close(); // "crash" with the final purge pending
  await new Promise((r) => setTimeout(r, 40));
  const fresh = await open(ws, store);
  await fresh.recover();
  const op = (await fresh.status()).operations.find((o) => o.operation_id === result.operationId);
  assert.equal(op.state, 'done');
  fresh.close();
});

test('6.8 rollback, then the stale worker resolves → committed (superseded), no second CAS', async () => {
  const c = await crashing('afterCas');
  const initSr = (await live(c.store)).ref.site_release;
  c.arm();
  await assert.rejects(c.publisher.publish({ pages: ['questions'] }), Crash);
  c.publisher.close();
  const op02 = (await live(c.store)).ref;

  const owner = await open(c.ws, c.store);
  const rb = await owner.rollback({ to: initSr, requestedBy: 'owner' });
  assert.equal(rb.state, 'committed');
  const afterRollback = await live(c.store);
  assert.equal(afterRollback.sr.parent, op02.site_release);
  const mark = c.store.log.length;
  const report = await owner.recover();
  const stale = report.operations.find((o) => o.operationId === op02.operation);
  assert.equal(stale.state, 'committed');
  assert.match(stale.message, /superseded/);
  assert.equal(casCount(c.store, mark), 0, 'stale job does not CAS again');
  assert.equal((await live(c.store)).ref.site_release, afterRollback.ref.site_release, 'rollback stays live');
  owner.close();
});

test('6.8 variant: uncommitted publish whose base predates a rollback → superseded', async () => {
  const store = createMemoryStore();
  const wsA = await makeWorkspace();
  const wsB = await makeWorkspace();
  let interleave = null;
  const A = await open(wsA, store, {
    hooks: {
      beforeCas: async () => {
        const fn = interleave;
        interleave = null;
        if (fn) await fn();
      },
    },
  });
  await A.init({});
  const initSr = (await live(store)).ref.site_release;
  const helpSr = (await A.publish({ pages: ['help'] })).siteRelease;
  const B = await open(wsB, store, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite') });
  await writeContent(wsA, 'questions.md', questionsPage('A.'));
  let rb;
  interleave = async () => {
    rb = await B.rollback({ to: initSr });
  };
  const result = await A.publish({ pages: ['questions'] });
  assert.equal(rb.state, 'committed');
  assert.equal(result.state, 'superseded');
  assert.equal(result.code, 'PUBLISH_SUPERSEDED');
  assert.equal((await live(store)).ref.site_release, rb.siteRelease);

  // A rollback with a stale base never rebases either.
  await writeContent(wsB, 'questions.md', questionsPage('B.'));
  interleave = async () => {
    await B.publish({ pages: ['questions'] });
  };
  const staleRollback = await A.rollback({ to: helpSr });
  assert.equal(staleRollback.state, 'superseded');
  A.close();
  B.close();
});

test('§11 recover() with a fresh DB while refs/live.json exists → one purge-all, both phases', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['questions'] });
  publisher.close();

  // Controlled clock: the final purge is due only after the settle delay, however
  // long recover() itself takes (with the wall clock and a 20 ms settle delay, a
  // slow machine made the final purge legitimately due inside recover()).
  const clock = fakeClock(Date.now()); // starts now: never before the records already written
  const fresh = await open(ws, store, { dbPath: dbIn(ws, 'restored.sqlite'), now: clock.now, settleDelayMs: 15000 });
  const report = await fresh.recover();
  assert.equal(report.operations.length, 1);
  assert.equal(report.operations[0].kind, 'recovery_purge');
  assert.deepEqual(fresh.purgeLog().map((p) => [p.phase, p.allHtml]), [['immediate', true]]);
  assert.equal((await fresh.status()).pendingInvalidations, 1);
  clock.advance(14999);
  await fresh.runInvalidations();
  assert.deepEqual(fresh.purgeLog().map((p) => [p.phase, p.allHtml]), [['immediate', true]], 'final purge not due before the settle delay');
  assert.equal((await fresh.status()).pendingInvalidations, 1);
  clock.advance(1);
  await fresh.runInvalidations({ wait: true });
  assert.deepEqual(fresh.purgeLog().map((p) => [p.phase, p.allHtml]), [['immediate', true], ['final', true]]);
  assert.equal((await fresh.status()).operations[0].state, 'done');
  const again = await fresh.recover();
  assert.equal(again.operations.length, 0, 'only once');
  fresh.close();

  // A fresh DB with no live reference has nothing to purge.
  const emptyWs = await makeWorkspace();
  const empty = await open(emptyWs, createMemoryStore());
  assert.equal((await empty.recover()).operations.length, 0);
  empty.close();
});

test('§11 restored older populated DB: commits it cannot explain → one purge-all, both phases', async () => {
  const { copyFile, rm: remove } = await import('node:fs/promises');
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const dbPath = dbIn(ws);
  const backup = dbIn(ws, 'backup.sqlite');

  let publisher = await open(ws, store, { dbPath, settleDelayMs: 20 });
  await publisher.init({});
  await publisher.publish({ pages: ['questions'] }); // gen 2
  await publisher.runInvalidations({ wait: true });
  assert.equal((await publisher.status()).pendingInvalidations, 0);
  publisher.close();
  await copyFile(dbPath, backup); // closed DB: WAL checkpointed into the main file

  publisher = await open(ws, store, { dbPath, settleDelayMs: 60000 });
  await writeContent(ws, 'questions.md', questionsPage('Gen 3.'));
  const gen3 = await publisher.publish({ pages: ['questions'] });
  assert.equal(gen3.generation, 3);
  assert.equal((await publisher.status()).pendingInvalidations, 1, 'final purge of gen 3 pending');
  publisher.close();

  // Restore the older backup (gen 3 and its pending purge are unknown to it).
  for (const suffix of ['', '-wal', '-shm']) await remove(`${dbPath}${suffix}`, { force: true });
  await copyFile(backup, dbPath);

  // Controlled clock (see the fresh-DB case): the final purge waits for the settle delay.
  const clock = fakeClock(Date.now()); // starts now: never before the records already written
  const restored = await open(ws, store, { dbPath, now: clock.now, settleDelayMs: 15000 });
  const before = await restored.status();
  assert.equal(before.pendingInvalidations, 0);
  assert.ok(!before.operations.some((o) => o.operation_id === gen3.operationId));
  const logBefore = restored.purgeLog().length;
  const report = await restored.recover();
  assert.equal(report.operations.length, 1);
  assert.equal(report.operations[0].kind, 'recovery_purge');
  assert.match(report.operations[0].message, /1 committed site release/);
  const fresh = () => restored.purgeLog().slice(logBefore).map((p) => [p.phase, p.allHtml, p.urls]);
  assert.deepEqual(fresh(), [['immediate', true, []]]);
  assert.equal((await restored.status()).pendingInvalidations, 1, 'final purge-all pending');
  clock.advance(14999);
  await restored.runInvalidations();
  assert.deepEqual(fresh(), [['immediate', true, []]], 'final purge not due before the settle delay');
  clock.advance(1);
  await restored.runInvalidations({ wait: true });
  assert.deepEqual(fresh(), [['immediate', true, []], ['final', true, []]]);
  assert.equal((await restored.status()).operations.find((o) => o.kind === 'recovery_purge').state, 'done');
  assert.equal((await restored.recover()).operations.length, 0, 'reconciled: not enqueued again');
  restored.close();
});

test('§11 a commit made through another database is unexplained here → purge-all; own commits are not', async () => {
  const { ws, store, publisher } = await setup();
  assert.equal((await publisher.recover()).operations.length, 0, 'own history explains live');
  const other = await open(ws, store, { dbPath: dbIn(ws, 'other.sqlite') });
  await other.recover(); // other DB: fresh → reconciles init once
  await writeContent(ws, 'questions.md', questionsPage('Other operator.'));
  assert.equal((await other.publish({ pages: ['questions'] })).state, 'committed');
  const report = await publisher.recover();
  assert.deepEqual(report.operations.map((o) => o.kind), ['recovery_purge']);
  other.close();
  publisher.close();
});
