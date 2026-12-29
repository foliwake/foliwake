// The one recovery of a site (admin-ui/src/recovery/run.ts) with a made-up server: it asks before live may
// change, sends once however often it is pressed, and after a lost answer or a reload asks what became of the
// target instead of sending again.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { ANSWER_LIMIT_MS, createRecovery } = await importSource('recovery/run.ts');

const OPERATION = { kind: 'operation', id: 'co_1' };
const CACHE = { kind: 'cache' };
const settled = { id: 'co_1', kind: 'rollback', site: 's', state: 'succeeded', result: { generation: 5 } };
const stopped = { id: 'co_1', kind: 'rollback', site: 's', state: 'running', abandoned: true };
const onItsWay = {
  operation_id: 'op_1',
  kind: 'content_publish',
  state: 'commit_unknown',
  pages: ['help'],
  created_at: '2026-12-05T10:00:00.000Z',
};
const lost = () => Promise.reject(Object.assign(new Error('gone'), { status: 0, code: 'NETWORK' }));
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

/** A server and a tab: `over` replaces what a test is about; `sent` counts the requests; time moves by sleeping. */
function made(over = {}) {
  const seen = { sent: 0, kept: null, steps: [] };
  let now = 1_000_000;
  const ports = {
    recover: async () => answerOf(),
    status: async () => ({ site: 's', live: { generation: 4, site_release: 'sr_4' }, operations: [] }),
    operation: async () => settled,
    cacheWaits: async () => false,
    keep: { read: () => seen.kept, write: (sent) => (seen.kept = sent), clear: () => (seen.kept = null) },
    now: () => now,
    sleep: async (ms) => void (now += ms),
    ...over,
  };
  const { recover } = ports;
  ports.recover = (waitMs) => ((seen.sent += 1), recover(waitMs));
  const recovery = createRecovery(ports);
  recovery.subscribe(() => seen.steps.push(recovery.state().step));
  return { recovery, seen, ports };
}

describe('one recovery', () => {
  test('nothing can go live: it is sent at once, runs, and says what came of it', async () => {
    const { recovery, seen } = made();
    await recovery.start(OPERATION);
    assert.deepEqual(seen.steps, ['checking', 'running', 'ended']);
    assert.equal(recovery.state().outcome.text, 'Finished: it had gone through. Live is version 5.');
    assert.equal(seen.kept, null, 'nothing is left to follow after a reload');
  });

  test('a commit on its way to live: nothing is sent before a yes, and nothing after a no', async () => {
    const status = async () => ({ site: 's', live: null, operations: [onItsWay] });
    const { recovery, seen } = made({ status });
    await recovery.start(CACHE);
    assert.equal(recovery.state().step, 'confirm');
    assert.deepEqual(recovery.state().goesLive.commits, [onItsWay]);
    assert.equal(seen.sent, 0);
    recovery.cancel();
    assert.deepEqual([recovery.state().step, seen.sent], ['ready', 0]);
    await recovery.confirm();
    assert.equal(seen.sent, 0, 'a yes without a question sends nothing');
    await recovery.start(CACHE);
    await recovery.confirm();
    assert.deepEqual([recovery.state().step, seen.sent], ['ended', 1]);
  });

  test('what may go live cannot be read: it asks too', async () => {
    const { recovery, seen } = made({ status: () => Promise.reject(new Error('The storage did not answer.')) });
    await recovery.start(OPERATION);
    assert.equal(recovery.state().goesLive.unread, 'The storage did not answer.');
    assert.equal(seen.sent, 0);
  });

  test('a double click, on this button or another, sends once', async () => {
    const { recovery, seen } = made();
    await Promise.all([recovery.start(OPERATION), recovery.start(OPERATION), recovery.start(CACHE)]);
    assert.equal(seen.sent, 1);
  });

  test('a double yes sends once', async () => {
    const { recovery, seen } = made({ status: async () => ({ site: 's', live: null, operations: [onItsWay] }) });
    await recovery.start(CACHE);
    await Promise.all([recovery.confirm(), recovery.confirm()]);
    assert.equal(seen.sent, 1);
  });

  test('a lost answer: it asks the operation until it is settled, and never sends again', async () => {
    const reads = [stopped, stopped, settled];
    const kept = [];
    const operation = async () => (kept.push(seen.kept?.target.id), reads.shift());
    const { recovery, seen } = made({ recover: lost, operation });
    await recovery.start(OPERATION);
    assert.deepEqual(kept, ['co_1', 'co_1', 'co_1'], 'kept for a reload while it is not known');
    assert.equal(seen.sent, 1);
    assert.equal(reads.length, 0, 'asked three times');
    assert.equal(recovery.state().outcome.kind, 'done');
  });

  test('a proxy that gave up is a lost answer too; a refusal with a code is not', async () => {
    const gaveUp = () => Promise.reject(Object.assign(new Error('x'), { status: 504, code: 'HTTP_504' }));
    const proxied = made({ recover: gaveUp });
    await proxied.recovery.start(OPERATION);
    assert.equal(proxied.recovery.state().outcome.kind, 'done');
    const refuse = () => Promise.reject(Object.assign(new Error('held'), { status: 409, code: 'STATE_LOCKED' }));
    const busy = made({ recover: refuse });
    await busy.recovery.start(OPERATION);
    assert.equal(busy.recovery.state().outcome.kind, 'busy');
    await busy.recovery.start(OPERATION);
    assert.equal(busy.seen.sent, 2, 'a person may ask again');
  });

  test('a lost answer and no end in sight: it stops asking, says so, and offers the button again', async () => {
    const { recovery, seen, ports } = made({ recover: lost, operation: async () => stopped });
    const began = ports.now();
    await recovery.start(OPERATION);
    assert.equal(recovery.state().outcome.kind, 'lost');
    assert.ok(ports.now() - began >= ANSWER_LIMIT_MS, 'not before the server must have given up');
    assert.equal(seen.sent, 1);
  });

  test('a reload while it runs: the tab follows what it sent, without sending', async () => {
    const waits = [true, true, false];
    const { recovery, seen, ports } = made({ cacheWaits: async () => waits.shift() });
    seen.kept = { target: CACHE, since: ports.now() - 5_000 };
    await recovery.resume();
    assert.deepEqual(seen.steps, ['running', 'ended']);
    assert.equal(recovery.state().outcome.text, 'Cache update complete.');
    assert.equal(seen.sent, 0);
  });

  test('a reload long after: the old request is forgotten', async () => {
    const { recovery, seen, ports } = made();
    seen.kept = { target: CACHE, since: ports.now() - ANSWER_LIMIT_MS - 1 };
    await recovery.resume();
    assert.deepEqual([recovery.state().step, seen.kept], ['ready', null]);
  });

  test('somebody else finished it before: nothing was left to do', async () => {
    const { recovery } = made({ recover: async () => answerOf([]) });
    await recovery.start(OPERATION);
    assert.equal(recovery.state().outcome.kind, 'nothing');
  });
});
