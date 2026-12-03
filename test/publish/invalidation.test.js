import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, fakeClock, makeWorkspace, open, questionsPage, writeContent } from './helpers.js';

after(cleanupAll);


test('§8.2–8.4 immediate purge after commit; done only after the final purge is acknowledged', async () => {
  const clock = fakeClock();
  const calls = [];
  let failFinal = 1;
  const purger = {
    async purge(call) {
      if (call.phase === 'final' && failFinal > 0) {
        failFinal--;
        throw new Error('purge API down');
      }
      calls.push(call);
    },
  };
  const ws = await makeWorkspace();
  const publisher = await open(ws, createMemoryStore(), { purger, now: clock.now, settleDelayMs: 15000 });
  await publisher.init({});
  await publisher.runInvalidations();
  clock.advance(15000);
  failFinal = 0;
  await publisher.runInvalidations();
  calls.length = 0;
  failFinal = 1;

  await writeContent(ws, 'questions.md', questionsPage('Purge me.'));
  const result = await publisher.publish({ pages: ['questions'] });
  assert.equal(result.state, 'committed', 'not done at commit time');
  assert.deepEqual(calls, [{ site: 'local', urls: ['/questions'], allHtml: false, phase: 'immediate' }]);

  clock.advance(14999);
  await publisher.runInvalidations();
  assert.equal(calls.length, 1, 'final purge not yet due');
  let op = (await publisher.status()).operations.find((o) => o.operation_id === result.operationId);
  assert.equal(op.state, 'invalidation_pending');

  clock.advance(1);
  await publisher.runInvalidations(); // final purge fails → retried later
  op = (await publisher.status()).operations.find((o) => o.operation_id === result.operationId);
  assert.equal(op.state, 'invalidation_pending', 'a failed final purge does not complete the operation');
  assert.equal((await publisher.status()).pendingInvalidations, 1);

  clock.advance(1000);
  await publisher.runInvalidations();
  assert.deepEqual(calls.at(-1), { site: 'local', urls: ['/questions'], allHtml: false, phase: 'final' });
  op = (await publisher.status()).operations.find((o) => o.operation_id === result.operationId);
  assert.equal(op.state, 'done');
  assert.equal((await publisher.status()).pendingInvalidations, 0);
  const states = publisher.history(result.operationId).map((h) => h.state);
  assert.deepEqual(states.slice(-3), ['committed', 'invalidation_pending', 'done']);
  publisher.close();
});

test('default recording purger stores both phases in SQLite; runInvalidations({wait}) completes', async () => {
  const ws = await makeWorkspace();
  const publisher = await open(ws, createMemoryStore(), { settleDelayMs: 20 });
  const init = await publisher.init({});
  assert.equal(init.state, 'committed');
  const { pending } = await publisher.runInvalidations({ wait: true });
  assert.equal(pending, 0);
  assert.deepEqual(publisher.purgeLog().map((p) => [p.phase, p.allHtml]), [['immediate', true], ['final', true]]);
  assert.equal((await publisher.status()).operations[0].state, 'done');
  publisher.close();
});
