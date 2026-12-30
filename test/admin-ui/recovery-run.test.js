// The one recovery of a site (admin-ui/src/recovery/run.ts) with a made-up server: what was confirmed is what is
// sent, once; a changed list is asked again; after a lost answer or a reload it asks what became of the target;
// and a question whose place is gone never blocks the next one.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { ANSWER_LIMIT_MS, createRecovery } = await importSource('recovery/run.ts');

const OPERATION = { kind: 'operation', id: 'co_1' };
const CACHE = { kind: 'cache', release: 'sr_4', generation: 4 };
const HERE = 'here';
const settled = {
  id: 'co_1',
  kind: 'rollback',
  site: 's',
  state: 'succeeded',
  result: { state: 'done', generation: 5 },
};
const stopped = { id: 'co_1', kind: 'rollback', site: 's', state: 'running', abandoned: true };
const onItsWay = (id = 'op_1') => ({
  operation_id: id,
  kind: 'content_publish',
  state: 'commit_unknown',
  pages: ['help'],
  created_at: '2026-12-05T10:00:00.000Z',
});
const statusOf = (...operations) => ({ site: 's', live: null, operations });
const failure = (status, code, message = 'x') => Promise.reject(Object.assign(new Error(message), { status, code }));
const lost = () => failure(0, 'NETWORK');
const cacheIs = (state, over = {}) => ({ release: 'sr_4', generation: 4, delivery: { state, pendingAll: 0 }, ...over });
const answerOf = (operations = [settled]) => ({
  site: 's',
  operations,
  engine: {
    interrupted: 1,
    branches: 0,
    cacheRefresh: { state: 'done', processed: 2, pending: 0, held: 0, reason: null },
    live: { generation: 5, siteRelease: 'sr_5' },
  },
});

/** A server and a tab with one place: `sent` holds the writes each request named; time moves by sleeping. */
function made(over = {}) {
  const seen = { sent: [], kept: null, steps: [] };
  let now = 1_000_000;
  const ports = {
    recover: async () => answerOf(),
    status: async () => statusOf(),
    operation: async () => settled,
    live: async () => cacheIs('complete'),
    keep: { read: () => seen.kept, write: (sent) => (seen.kept = sent), clear: () => (seen.kept = null) },
    now: () => now,
    sleep: async (ms) => void (now += ms),
    ...over,
  };
  const { recover } = ports;
  ports.recover = (waitMs, writes) => (seen.sent.push(writes), recover(writes));
  const recovery = createRecovery(ports);
  recovery.subscribe(() => seen.steps.push(recovery.state().step));
  const leave = recovery.mount(HERE, OPERATION);
  return { recovery, seen, ports, leave };
}
const turn = () => new Promise((resolve) => setImmediate(resolve));

describe('what is confirmed is what is sent', () => {
  test('nothing can go live: it is sent at once with an empty list, runs, and says what came of it', async () => {
    const { recovery, seen } = made();
    await recovery.start(OPERATION, HERE);
    assert.deepEqual(seen.steps, ['checking', 'running', 'ended']);
    assert.deepEqual(seen.sent, [[]], 'the empty list is sent too: core refuses what stopped meanwhile');
    assert.equal(recovery.state().outcome.text, 'It went live as version 5.');
    assert.equal(seen.kept, null, 'nothing is left to follow after a reload');
  });

  test('nothing is sent before a yes, nothing after a no, and with a yes exactly what was shown', async () => {
    const { recovery, seen } = made({ status: async () => statusOf(onItsWay()) });
    await recovery.start(OPERATION, HERE);
    const { step, writes } = recovery.state();
    assert.deepEqual([step, writes.map((write) => write.id), seen.sent.length], ['confirm', ['op_1'], 0]);
    assert.match(writes[0].text, /^Publication of 1 page: help/);
    recovery.cancel();
    await recovery.confirm();
    assert.deepEqual([recovery.state().step, seen.sent.length], ['ready', 0], 'a yes without a question');
    await recovery.start(OPERATION, HERE);
    await recovery.confirm();
    assert.deepEqual(seen.sent, [['op_1']]);
  });

  test('another publication stops while the question is open: refused, and asked again', async () => {
    const lists = [statusOf(onItsWay()), statusOf(onItsWay(), onItsWay('op_2'))];
    const refuse = (writes) => (writes.includes('op_2') ? answerOf() : failure(409, 'RECOVERY_NOT_CONFIRMED'));
    const { recovery, seen } = made({ status: async () => lists.shift(), recover: refuse });
    await recovery.start(OPERATION, HERE);
    await recovery.confirm();
    const again = recovery.state();
    assert.deepEqual([again.step, again.isAgain], ['confirm', true]);
    assert.deepEqual(
      again.writes.map((write) => write.id),
      ['op_1', 'op_2'],
    );
    assert.equal(seen.kept, null, 'nothing runs that a reload would follow');
    await recovery.confirm();
    assert.deepEqual(seen.sent, [['op_1'], ['op_1', 'op_2']]);
    assert.equal(recovery.state().step, 'ended');
  });

  test('what may go live cannot be read: nothing is sent, and no button offers to do it blindly', async () => {
    const { recovery, seen } = made({ status: () => failure(503, 'STORE_UNAVAILABLE', 'The storage did not answer.') });
    await recovery.start(OPERATION, HERE);
    const { outcome } = recovery.state();
    assert.equal(outcome.kind, 'unread');
    assert.match(outcome.text, /nothing was started\. The storage did not answer\.$/);
    assert.equal(seen.sent.length, 0);
  });

  test('a double click, on this button or another, and a double yes send once', async () => {
    const { recovery, seen } = made();
    await Promise.all([OPERATION, OPERATION, CACHE].map((target) => recovery.start(target, HERE)));
    assert.equal(seen.sent.length, 1);
    const asked = made({ status: async () => statusOf(onItsWay()) });
    await asked.recovery.start(OPERATION, HERE);
    await Promise.all([asked.recovery.confirm(), asked.recovery.confirm()]);
    assert.equal(asked.seen.sent.length, 1);
  });
});

describe('a place that goes away', () => {
  test('during the check: the question is withdrawn, nothing is sent, and the next start works', async () => {
    let answer;
    const status = () => new Promise((resolve) => (answer = resolve));
    const { recovery, seen, leave } = made({ status });
    const started = recovery.start(OPERATION, HERE);
    leave();
    await turn();
    assert.equal(recovery.state().step, 'ready');
    answer(statusOf(onItsWay()));
    await started;
    assert.deepEqual([recovery.state().step, seen.sent.length], ['ready', 0]);
    recovery.mount('there', CACHE);
    const next = recovery.start(CACHE, 'there');
    answer(statusOf());
    await next;
    assert.equal(seen.sent.length, 1);
  });

  test('with the question open: it is withdrawn too', async () => {
    const { recovery, leave } = made({ status: async () => statusOf(onItsWay()) });
    await recovery.start(OPERATION, HERE);
    leave();
    await turn();
    assert.equal(recovery.state().step, 'ready');
  });

  test('the place stays and shows another target: the open question is withdrawn, and the new one can be asked', async () => {
    const { recovery, seen, leave } = made({ status: async () => statusOf(onItsWay()) });
    await recovery.start(OPERATION, HERE);
    leave();
    recovery.mount(HERE, CACHE);
    await turn();
    assert.equal(recovery.state().step, 'ready');
    await recovery.start(CACHE, HERE);
    assert.deepEqual([recovery.state().step, recovery.state().target], ['confirm', CACHE]);
    assert.equal(seen.sent.length, 0);
  });

  test('the place shows another target while it runs: the new list is not asked there', async () => {
    let refuse;
    const recover = () => new Promise((resolve, reject) => (refuse = reject));
    const { recovery, leave } = made({ recover });
    const started = recovery.start(OPERATION, HERE);
    await turn();
    leave();
    recovery.mount(HERE, CACHE);
    recovery.mount('other', OPERATION);
    await turn();
    refuse(Object.assign(new Error('x'), { status: 409, code: 'RECOVERY_NOT_CONFIRMED' }));
    await started;
    assert.deepEqual([recovery.state().step, recovery.state().outcome.kind], ['ended', 'failed']);
  });

  test('while it runs: a new question has nobody to answer it, so the result says to ask again', async () => {
    let refuse;
    const recover = () => new Promise((resolve, reject) => (refuse = reject));
    const { recovery, leave } = made({ recover });
    const started = recovery.start(OPERATION, HERE);
    await turn();
    leave();
    recovery.mount('other', OPERATION);
    await turn();
    refuse(Object.assign(new Error('x'), { status: 409, code: 'RECOVERY_NOT_CONFIRMED' }));
    await started;
    assert.deepEqual([recovery.state().step, recovery.state().outcome.kind], ['ended', 'failed']);
  });

  test('a place that takes over in the same render keeps the result; the last one takes it along', async () => {
    const { recovery, leave } = made();
    await recovery.start(OPERATION, HERE);
    leave();
    const last = recovery.mount('after', OPERATION);
    await turn();
    assert.equal(recovery.state().step, 'ended');
    last();
    await turn();
    assert.equal(recovery.state().step, 'ready');
  });
});

describe('an answer that is lost, late or an error', () => {
  test('lost: it asks the operation until it is settled, and never sends again', async () => {
    const reads = [stopped, stopped, settled];
    const kept = [];
    const operation = async () => (kept.push(seen.kept?.target.id), reads.shift());
    const { recovery, seen } = made({ recover: lost, operation });
    await recovery.start(OPERATION, HERE);
    assert.deepEqual(kept, ['co_1', 'co_1', 'co_1'], 'kept for a reload while it is not known');
    assert.equal(seen.sent.length, 1);
    assert.equal(recovery.state().outcome.kind, 'done');
  });

  test('a cache answer lost: another release being complete does not count while a refresh waits', async () => {
    const newer = { release: 'sr_5', generation: 5, delivery: { state: 'complete', pendingAll: 1 } };
    const reads = [newer, { ...newer, delivery: { state: 'complete', pendingAll: 0 } }];
    const { recovery } = made({ recover: lost, live: async () => reads.shift() });
    await recovery.start(CACHE, HERE);
    assert.equal(reads.length, 0, 'the first read settled nothing');
    assert.match(recovery.state().outcome.text, /moved on to version 5/);
  });

  test('a proxy that gave up is a lost answer too; a busy site is not, and may be asked again', async () => {
    const proxied = made({ recover: () => failure(504, 'HTTP_504') });
    await proxied.recovery.start(OPERATION, HERE);
    assert.equal(proxied.recovery.state().outcome.kind, 'done');
    const busy = made({ recover: () => failure(409, 'STATE_LOCKED') });
    await busy.recovery.start(OPERATION, HERE);
    assert.equal(busy.recovery.state().outcome.kind, 'busy');
    await busy.recovery.start(OPERATION, HERE);
    assert.equal(busy.seen.sent.length, 2);
  });

  test('an error after part of the work: what is recorded now is told, not that nothing changed', async () => {
    const incomplete = () => failure(409, 'RECOVERY_INCOMPLETE', 'Another operation took the site');
    const done = made({ recover: incomplete });
    await done.recovery.start(OPERATION, HERE);
    assert.equal(done.recovery.state().outcome.text, 'It went live as version 5.');
    const open = made({ recover: incomplete, operation: async () => stopped });
    await open.recovery.start(OPERATION, HERE);
    const { outcome } = open.recovery.state();
    assert.equal(outcome.text, 'It is not finished. Another operation took the site.');
    assert.doesNotMatch(`${outcome.text} ${outcome.next}`, /nothing was changed/i);
  });

  test('no end in sight: it stops asking, says so, and offers the button again', async () => {
    const { recovery, seen, ports } = made({ recover: lost, operation: async () => stopped });
    const began = ports.now();
    await recovery.start(OPERATION, HERE);
    assert.equal(recovery.state().outcome.kind, 'lost');
    assert.ok(ports.now() - began >= ANSWER_LIMIT_MS, 'not before the server must have given up');
    assert.equal(seen.sent.length, 1);
  });

  test('a reload while it runs: the tab follows what it sent; long after, it is forgotten', async () => {
    const reads = [cacheIs('pending'), cacheIs('pending'), cacheIs('complete')];
    const { recovery, seen, ports } = made({ live: async () => reads.shift() });
    seen.kept = { target: CACHE, since: ports.now() - 5_000 };
    await recovery.resume();
    assert.deepEqual(seen.steps, ['running', 'ended']);
    assert.equal(recovery.state().outcome.text, 'Cache update complete for version 4.');
    assert.equal(seen.sent.length, 0);
    const old = made();
    old.seen.kept = { target: CACHE, since: old.ports.now() - ANSWER_LIMIT_MS - 1 };
    await old.recovery.resume();
    assert.deepEqual([old.recovery.state().step, old.seen.kept], ['ready', null]);
  });
});
