// A cache refresh wait that is stopped (core closing its executor): it ends
// between passes, and a purge already sent finishes before it returns, so the
// publisher is closed only after its refresh pass let go of the state.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createVarnishPurger } from '../../dist/cdn/varnish.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, makeWorkspace, open, questionsPage, writeContent } from './helpers.js';

after(cleanupAll);

/** A Varnish BAN endpoint whose answers wait while `gate.closed` is set. */
function gatedVarnish() {
  const gate = { closed: false, waiting: 0, release: () => {} };
  const purger = createVarnishPurger({
    endpoint: 'http://cache.test:8090',
    token: 'test-purge-token-0123456789',
    fetch: async () => {
      if (gate.closed) {
        gate.waiting += 1;
        await new Promise((resolve) => (gate.release = resolve));
      }
      return new Response('', { status: 200 });
    },
  });
  return { purger, gate };
}

async function published(settleDelayMs, cache) {
  const ws = await makeWorkspace();
  const publisher = await open(ws, createMemoryStore(), { purger: cache.purger, settleDelayMs });
  await publisher.init({ requestedBy: 'test' });
  await writeContent(ws, 'questions.md', questionsPage('Refresh me.'));
  const result = await publisher.publish({ pages: ['questions'], requestedBy: 'test' });
  assert.equal(result.state, 'committed');
  return { publisher, result };
}

test('stopped between passes: it returns at once, the refresh stays pending for recovery', async () => {
  const cache = gatedVarnish();
  const { publisher, result } = await published(60_000, cache);
  try {
    const controller = new AbortController();
    const started = Date.now();
    const settling = publisher.settleInvalidation(result.operationId, { timeoutMs: 120_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    const settled = await settling;
    assert.ok(Date.now() - started < 5000, `stopped promptly (${Date.now() - started} ms)`);
    assert.equal(settled.pending > 0, true);
    assert.equal(settled.reason, 'not awaited');
  } finally {
    publisher.close();
  }
});

test('stopped during a purge: the pass finishes first, then it returns', async () => {
  const cache = gatedVarnish();
  const { publisher, result } = await published(50, cache);
  try {
    cache.gate.closed = true;
    const controller = new AbortController();
    let returned = false;
    const settling = publisher.settleInvalidation(result.operationId, { timeoutMs: 30_000, signal: controller.signal }).then((settled) => ((returned = true), settled));
    for (let i = 0; i < 200 && cache.gate.waiting === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(cache.gate.waiting, 1, 'the final purge is in flight');
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(returned, false, 'it waits for the purge in flight');
    cache.gate.closed = false;
    cache.gate.release();
    const settled = await settling;
    assert.equal(settled.pending, 0, 'the purge that was sent is recorded');
  } finally {
    publisher.close();
  }
});
