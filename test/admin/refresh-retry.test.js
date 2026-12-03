// The refresh queue the admin keeps running for sites that purge a Worker's cache.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import '../isolate-ledger.js';
import { startRefreshRetry } from '../../dist/admin/refresh-retry.js';

function siteWith(pendingStates, name = 'gadget') {
  const runs = [];
  return {
    id: name,
    runs,
    pending: async () => pendingStates[0],
    runQueue: async (timeoutMs) => {
      runs.push(timeoutMs);
      if (pendingStates.length > 1) pendingStates.shift();
      return { processed: 1, pending: pendingStates[0].count };
    },
  };
}

const NOTHING = { count: 0, oldestQueuedAt: null, lastError: null };
const MINUTE = 60_000;

function retryOver(sites, at) {
  const logged = [];
  const retry = startRefreshRetry({ sites: async () => sites, log: (text) => logged.push(text), now: () => at.time, intervalMs: 3_600_000 });
  return { retry, logged };
}

test('nothing pending: the queue is not opened', async () => {
  const site = siteWith([NOTHING]);
  const { retry, logged } = retryOver([site], { time: 0 });
  await retry.runOnce();
  await retry.stop();
  assert.deepEqual(site.runs, []);
  assert.deepEqual(logged, []);
});

test('pending: it runs, and a refresh that finishes says nothing', async () => {
  const site = siteWith([{ count: 1, oldestQueuedAt: 0, lastError: 'x' }, NOTHING]);
  const { retry, logged } = retryOver([site], { time: 10 * MINUTE });
  await retry.runOnce();
  await retry.stop();
  assert.equal(site.runs.length, 1);
  assert.deepEqual(logged, []);
});

test('still pending after five minutes: one alert with the last error, and again only much later', async () => {
  const at = { time: 6 * MINUTE };
  const site = siteWith([{ count: 2, oldestQueuedAt: 0, lastError: 'HTTP 403 not allowed' }]);
  const { retry, logged } = retryOver([site], at);
  await retry.runOnce();
  await retry.runOnce();
  assert.equal(logged.length, 1);
  assert.match(logged[0], /ALERT site gadget: 2 cache refresh\(es\) still pending after 6 min; last error: HTTP 403 not allowed/);
  at.time += 31 * MINUTE;
  await retry.runOnce();
  assert.equal(logged.length, 2);
  await retry.stop();
});

test('under five minutes: retried, no alert', async () => {
  const at = { time: 4 * MINUTE };
  const site = siteWith([{ count: 1, oldestQueuedAt: 0, lastError: 'x' }]);
  const { retry, logged } = retryOver([site], at);
  await retry.runOnce();
  await retry.stop();
  assert.equal(site.runs.length, 1);
  assert.deepEqual(logged, []);
});

test('one site failing does not stop the next', async () => {
  const broken = { id: 'broken', pending: async () => { throw new Error('no database'); }, runQueue: async () => ({}) };
  const site = siteWith([{ count: 1, oldestQueuedAt: 0, lastError: null }, NOTHING]);
  const { retry, logged } = retryOver([broken, site], { time: 0 });
  await retry.runOnce();
  await retry.stop();
  assert.equal(site.runs.length, 1);
  assert.match(logged[0], /site broken: the refresh queue could not run: no database/);
});

test('two passes at once are one pass', async () => {
  const site = siteWith([{ count: 1, oldestQueuedAt: 0, lastError: null }]);
  const { retry } = retryOver([site], { time: 0 });
  await Promise.all([retry.runOnce(), retry.runOnce()]);
  await retry.stop();
  assert.equal(site.runs.length, 1);
});
