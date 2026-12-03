// Cache refresh rows and the cache configuration (fix-cache-refresh):
// - no cache configured (purger: null): live commits record `not_required`,
//   are done at once and queue nothing, so a cache connected later is never
//   purged for them;
// - the cache decision (target or no cache) is stored with the intent before
//   the CAS; recovery after a crash uses it, not its own configuration;
// - rows recorded before refresh targets existed (or for a legacy intent) are
//   always treated as a real cache's refresh: kept without a cache, purged by one;
// - refreshes recorded for a real cache are kept (never acknowledged without
//   a purge) while no cache is configured, and run once one is again;
// - Varnish purges write purge_log audit rows (operation, row, purger,
//   target; never the token); a failed purge writes none.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { createVarnishPurger } from '../../dist/cdn/varnish.js';
import { cachePurger } from '../../dist/cdn/purger.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, dbIn, fakeClock, helpPage, live, makeWorkspace, open, questionsPage, writeContent } from './helpers.js';

after(cleanupAll);

const TOKEN = 'test-purge-token-0123456789';

/** A fake Varnish BAN endpoint: records every request; `fail` makes it answer 503. */
function fakeVarnish(endpoint = 'http://cache.test:8090') {
  const calls = [];
  const state = { fail: false };
  const purger = createVarnishPurger({
    endpoint,
    token: TOKEN,
    fetch: async (url, init) => {
      const headers = { ...init.headers };
      calls.push({ url, method: init.method, path: headers['X-Ban-Path'] ?? null, allHtml: headers['X-Ban-All-Html'] === '1', allMutable: headers['X-Ban-All-Mutable'] === '1', failed: state.fail });
      return new Response('', { status: state.fail ? 503 : 200 });
    },
  });
  return { purger, calls, state, sent: () => calls.filter((c) => !c.failed) };
}

test('no cache configured: live commits are done at once, nothing is queued, the paths stay on the intent', async () => {
  const ws = await makeWorkspace();
  const publisher = await open(ws, createMemoryStore(), { purger: null, settleDelayMs: 15000 });
  try {
    const started = Date.now();
    const init = await publisher.init({ requestedBy: 'test' });
    assert.equal(init.state, 'done', JSON.stringify(init));
    assert.equal(init.invalidation, 'not_required');
    await writeContent(ws, 'questions.md', questionsPage('No cache here.'));
    const published = await publisher.publish({ pages: ['questions'], requestedBy: 'test' });
    assert.equal(published.state, 'done');
    assert.equal(published.invalidation, 'not_required');
    assert.ok(Date.now() - started < 15000, 'no settle delay is awaited');

    assert.deepEqual(publisher.invalidations(published.operationId), [], 'no refresh row');
    assert.deepEqual(publisher.purgeLog(), [], 'nothing was purged');
    assert.deepEqual(publisher.history(published.operationId).map((h) => h.state).slice(-2), ['committed', 'done']);
    const status = await publisher.status();
    assert.equal(status.pendingInvalidations, 0);
    assert.deepEqual(status.cache, { configured: false, target: null });
    const run = await publisher.runInvalidations({ wait: true, timeoutMs: 1000 });
    assert.equal(run.processed, 0);
    assert.equal(run.pending, 0);
  } finally {
    publisher.close();
  }
});

test('publications made without a cache are never purged on a cache connected later; a new publication purges only its own page', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const before = await open(ws, store, { purger: null });
  await before.init({ requestedBy: 'cli' });
  await writeContent(ws, 'questions.md', questionsPage('Published before the cache.'));
  assert.equal((await before.publish({ pages: ['questions'], requestedBy: 'cli' })).state, 'done');
  before.close();

  const cache = fakeVarnish();
  const publisher = await open(ws, store, { purger: cache.purger });
  try {
    const recovered = await publisher.recover();
    const drained = await publisher.runInvalidations({ wait: true, timeoutMs: 5000 });
    assert.equal(recovered.invalidations.processed + drained.processed, 0);
    assert.deepEqual(cache.calls, [], 'no BAN for operations committed without a cache');
    assert.equal((await publisher.status()).pendingInvalidations, 0);

    await writeContent(ws, 'help.md', helpPage('Published with the cache.'));
    const published = await publisher.publish({ pages: ['help'], requestedBy: 'cli' });
    assert.equal(published.state, 'committed');
    const settled = await publisher.settleInvalidation(published.operationId, { timeoutMs: 5000 });
    assert.equal(settled.pending, 0);
    assert.equal(settled.state, 'done');
    assert.deepEqual(cache.calls.map((c) => [c.method, c.path, c.allHtml]), [
      ['BAN', '/help', false],
      ['BAN', '/help', false],
    ], 'only the published page is purged (immediate and final); unrelated pages stay cached');
  } finally {
    publisher.close();
  }
});

// Legacy rows (target NULL: written before refresh targets existed). Their
// purge_log entries carry no operation, so nothing proves that an operation
// was handled by the recording purger: they are always treated as a real
// cache's refresh — kept while no cache is configured, purged once by a
// configured cache. This includes the gh-demo
// shape: rows of publications made without a cache by the older engine.
test('legacy rows (no target) are never resolved as not required: kept while no cache is configured, purged once by a cache', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const clock = fakeClock();
  // An engine from before this change, with no cache: the recording purger
  // acknowledged the immediate phase; the final phase was never drained (no --wait).
  const legacy = await open(ws, store, { now: clock.now, settleDelayMs: 60000 });
  await legacy.init({ requestedBy: 'cli' });
  await writeContent(ws, 'questions.md', questionsPage('Legacy, no cache.'));
  const noCacheOp = await legacy.publish({ pages: ['questions'], requestedBy: 'cli' });
  assert.equal(noCacheOp.state, 'committed');
  legacy.close();
  // The same engine with a real cache that was down: nothing acknowledged.
  const down = fakeVarnish();
  down.state.fail = true;
  const realCache = await open(ws, store, { now: clock.now, purger: down.purger, settleDelayMs: 0 });
  await writeContent(ws, 'help.md', helpPage('Legacy, real cache.'));
  const realOp = await realCache.publish({ pages: ['help'], requestedBy: 'cli' });
  assert.equal(realOp.state, 'committed');
  realCache.close();
  // What an old database looks like after the column migration: no targets, no audit fields.
  const raw = new DatabaseSync(dbIn(ws));
  raw.exec('UPDATE invalidations SET target = NULL; UPDATE purge_log SET purger = NULL, target = NULL, operation_id = NULL, invalidation_id = NULL;');
  raw.close();

  // No cache configured: every legacy row is kept, none is acknowledged or resolved.
  const none = await open(ws, store, { now: clock.now, purger: null, settleDelayMs: 60000 });
  let pendingBefore;
  try {
    pendingBefore = (await none.status()).pendingInvalidations;
    assert.ok(pendingBefore >= 3);
    const recovered = await none.recover();
    assert.equal(recovered.invalidations.notRequired, 0, JSON.stringify(recovered.invalidations));
    assert.equal(recovered.invalidations.processed, 0);
    assert.equal((await none.status()).pendingInvalidations, pendingBefore, 'kept');
    assert.deepEqual(none.invalidations(noCacheOp.operationId).map((r) => r.state), ['acked', 'pending']);
  } finally {
    none.close();
  }

  clock.advance(61000); // every legacy row is due
  const cache = fakeVarnish();
  const publisher = await open(ws, store, { now: clock.now, purger: cache.purger, settleDelayMs: 60000 });
  try {
    const recovered = await publisher.recover();
    assert.equal(recovered.invalidations.notRequired, 0, JSON.stringify(recovered.invalidations));
    for (const op of (await publisher.status()).operations) assert.equal(op.state, 'done', JSON.stringify(op));
    assert.deepEqual(publisher.invalidations(noCacheOp.operationId).map((r) => r.state), ['acked', 'acked']);
    // Each pending legacy row once, with its own paths: the init's final (all
    // HTML), /questions' final, and both /help rows (its failed immediate one is due again).
    assert.deepEqual(cache.sent().map((c) => (c.allHtml ? '*' : c.path)).sort(), ['*', '/help', '/help', '/questions']);
    assert.equal((await publisher.status()).pendingInvalidations, 0);
    const again = await publisher.recover();
    assert.equal(again.invalidations.processed, 0);
    assert.equal(cache.sent().length, 4, 'a second recover sends nothing');
  } finally {
    publisher.close();
  }
});

// Reproduction: a recording-purger purge_log entry
// within two seconds of a real cache's legacy operation on the same URL must
// not mark that operation's final refresh as not required.
test('legacy rows: a recording-purger log entry close in time to a real cache\'s operation does not cancel its final purge', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const clock = fakeClock();
  let p = await open(ws, store, { now: clock.now, settleDelayMs: 60000 });
  await p.init({});
  await writeContent(ws, 'questions.md', questionsPage('first'));
  const first = await p.publish({ pages: ['questions'] });
  p.close();
  clock.advance(1000);
  const cache = fakeVarnish();
  p = await open(ws, store, { now: clock.now, purger: cache.purger, settleDelayMs: 60000 });
  await writeContent(ws, 'questions.md', questionsPage('second'));
  const second = await p.publish({ pages: ['questions'] });
  assert.equal(second.state, 'committed');
  p.close();
  // The legacy database: the old real purger wrote no purge_log rows, the recording purger did (without fields).
  const raw = new DatabaseSync(dbIn(ws));
  raw.exec("DELETE FROM purge_log WHERE purger = 'varnish'; UPDATE purge_log SET purger = NULL, target = NULL, operation_id = NULL, invalidation_id = NULL; UPDATE invalidations SET target = NULL;");
  raw.close();
  cache.calls.length = 0;
  clock.advance(61000);
  p = await open(ws, store, { now: clock.now, purger: cache.purger, settleDelayMs: 60000 });
  try {
    const recovered = await p.recover();
    assert.equal(recovered.invalidations.notRequired, 0, JSON.stringify(recovered.invalidations));
    const rows = p.invalidations(second.operationId);
    assert.deepEqual(rows.map((r) => [r.phase, r.state, r.attempts]), [['immediate', 'acked', 1], ['final', 'acked', 1]]);
    const audit = p.purgeLog().filter((e) => e.operationId === second.operationId);
    assert.deepEqual(audit.map((e) => [e.phase, e.urls, e.target]), [['final', ['/questions'], 'varnish http://cache.test:8090']], 'the final purge was sent');
    assert.ok(cache.sent().some((c) => c.path === '/questions'));
    // The earlier recording-purger operation's legacy final row is purged too (conservative).
    assert.deepEqual(p.invalidations(first.operationId).map((r) => r.state), ['acked', 'acked']);
    assert.equal((await p.status()).pendingInvalidations, 0);
  } finally {
    p.close();
  }
});

// The cache decision is stored with the intent
// before the CAS; recovery completes the commit with it, not with the
// recovering publisher's configuration.
const storedIntent = (ws, operationId) => {
  const raw = new DatabaseSync(dbIn(ws));
  try {
    const row = raw.prepare('SELECT state, intent FROM operations WHERE operation_id = ?').get(operationId);
    return { ...JSON.parse(row.intent), state: row.state };
  } finally {
    raw.close();
  }
};

/** Publishes /questions and crashes right after the CAS (before the commit transaction). */
async function crashAfterCas(ws, store, purger) {
  let armed = false;
  const p = await open(ws, store, { purger, settleDelayMs: 0, hooks: { afterCas() { if (armed) throw new Error('crash after CAS'); } } });
  await p.init({ requestedBy: 'test' });
  await p.runInvalidations({ wait: true });
  await writeContent(ws, 'questions.md', questionsPage('Changed before the crash.'));
  armed = true;
  await assert.rejects(p.publish({ pages: ['questions'], requestedBy: 'test' }), /crash after CAS/);
  const operationId = (await live(store)).ref.operation;
  const intent = storedIntent(ws, operationId);
  assert.equal(intent.state, 'commit_pending', 'the live pointer moved; the commit transaction did not run');
  p.close();
  return { operationId, intent };
}

test('crash after the CAS, decided with a cache: recovered without a cache it is kept; with the cache back it is purged, exactly for that operation', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const original = fakeVarnish();
  const { operationId, intent } = await crashAfterCas(ws, store, original.purger);
  assert.equal(intent.invalidation.cache, 'varnish http://cache.test:8090', 'decision stored before the CAS (no token)');
  assert.doesNotMatch(JSON.stringify(intent), new RegExp(TOKEN));
  original.calls.length = 0;

  const none = await open(ws, store, { purger: null, settleDelayMs: 0 });
  try {
    const recovered = await none.recover();
    const op = recovered.operations.find((o) => o.operationId === operationId);
    assert.equal(op.state, 'committed', JSON.stringify(op));
    assert.equal(op.invalidation, undefined, 'not declared not_required');
    assert.equal(recovered.invalidations.held, 2);
    assert.deepEqual(none.invalidations(operationId).map((r) => [r.phase, r.state, r.target]), [
      ['immediate', 'pending', 'varnish http://cache.test:8090'],
      ['final', 'pending', 'varnish http://cache.test:8090'],
    ]);
    const again = await none.recover();
    assert.equal(again.invalidations.held, 2, 'still kept');
    assert.equal((await none.status()).operations.find((o) => o.operation_id === operationId).state, 'invalidation_pending');
  } finally {
    none.close();
  }

  const restored = fakeVarnish();
  const back = await open(ws, store, { purger: restored.purger, settleDelayMs: 0 });
  try {
    await back.recover();
    const run = await back.runInvalidations({ wait: true, timeoutMs: 10000 });
    assert.equal(run.pending, 0, JSON.stringify(run));
    assert.deepEqual(restored.sent().map((c) => [c.method, c.path, c.allHtml]), [
      ['BAN', '/questions', false],
      ['BAN', '/questions', false],
    ], 'immediate and final, for that operation only');
    assert.deepEqual(back.purgeLog().filter((e) => e.target === 'varnish http://cache.test:8090' && e.operationId === operationId).map((e) => e.phase), ['immediate', 'final']);
    assert.equal((await back.status()).operations.find((o) => o.operation_id === operationId).state, 'done');
    assert.equal(original.calls.length, 0);
  } finally {
    back.close();
  }
});

test('crash after the CAS, decided without a cache: recovered with a newly configured cache, nothing is purged', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const { operationId, intent } = await crashAfterCas(ws, store, null);
  assert.equal(intent.invalidation.cache, null, 'no-cache decision stored before the CAS');

  const cache = fakeVarnish();
  const publisher = await open(ws, store, { purger: cache.purger, settleDelayMs: 0 });
  try {
    const recovered = await publisher.recover();
    const op = recovered.operations.find((o) => o.operationId === operationId);
    assert.equal(op.state, 'done', JSON.stringify(op));
    assert.equal(op.invalidation, 'not_required');
    await publisher.runInvalidations({ wait: true, timeoutMs: 5000 });
    assert.deepEqual(publisher.invalidations(operationId), [], 'no refresh row');
    assert.deepEqual(cache.calls, [], 'zero purges');
    assert.equal((await publisher.status()).pendingInvalidations, 0);
  } finally {
    publisher.close();
  }
});

test('crash after the CAS, legacy intent without a stored decision: treated as a real cache\'s refresh (kept without a cache, purged with one)', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const { operationId } = await crashAfterCas(ws, store, fakeVarnish().purger);
  // An intent written by an engine before the decision was stored.
  const raw = new DatabaseSync(dbIn(ws));
  const intent = JSON.parse(raw.prepare('SELECT intent FROM operations WHERE operation_id = ?').get(operationId).intent);
  delete intent.invalidation.cache;
  raw.prepare('UPDATE operations SET intent = ? WHERE operation_id = ?').run(JSON.stringify(intent), operationId);
  raw.close();

  const none = await open(ws, store, { purger: null, settleDelayMs: 0 });
  try {
    const recovered = await none.recover();
    assert.equal(recovered.operations.find((o) => o.operationId === operationId).state, 'committed');
    assert.deepEqual(none.invalidations(operationId).map((r) => [r.phase, r.state, r.target]), [
      ['immediate', 'pending', null],
      ['final', 'pending', null],
    ]);
  } finally {
    none.close();
  }
  const cache = fakeVarnish();
  const publisher = await open(ws, store, { purger: cache.purger, settleDelayMs: 0 });
  try {
    await publisher.recover();
    await publisher.runInvalidations({ wait: true, timeoutMs: 10000 });
    assert.deepEqual(cache.sent().map((c) => c.path), ['/questions', '/questions']);
    assert.equal((await publisher.status()).operations.find((o) => o.operation_id === operationId).state, 'done');
  } finally {
    publisher.close();
  }
});

test('refreshes recorded for a cache are kept while no cache is configured and run once a cache is configured again', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const first = fakeVarnish('http://cache-a.test:8090');
  const withCache = await open(ws, store, { purger: first.purger, settleDelayMs: 20 });
  await withCache.init({ requestedBy: 'cli' });
  await withCache.runInvalidations({ wait: true });
  first.state.fail = true; // the purge service fails, then the cache is removed from the configuration
  await writeContent(ws, 'questions.md', questionsPage('Needs a purge.'));
  const op = await withCache.publish({ pages: ['questions'], requestedBy: 'cli' });
  assert.equal(op.state, 'committed');
  withCache.close();

  const none = await open(ws, store, { purger: null, settleDelayMs: 20 });
  try {
    let status = await none.status();
    assert.equal(status.pendingInvalidations, 2);
    assert.equal(status.cache.configured, false);
    const recovered = await none.recover();
    assert.equal(recovered.invalidations.processed, 0);
    assert.equal(recovered.invalidations.held, 2);
    const started = Date.now();
    const waited = await none.runInvalidations({ wait: true, timeoutMs: 60000 });
    assert.ok(Date.now() - started < 10000, 'waiting cannot finish held rows: reported at once');
    assert.equal(waited.pending, 2);
    assert.equal(waited.held, 2);
    assert.equal(waited.timedOut, false);
    assert.match(waited.reason, /no cache is configured now; they are kept/);
    const settled = await none.settleInvalidation(op.operationId, { timeoutMs: 60000 });
    assert.equal(settled.pending, 2);
    assert.match(settled.reason, /no cache is configured now/);
    status = await none.status();
    assert.equal(status.pendingInvalidations, 2, 'never acknowledged without a purge');
    assert.equal(status.operations.find((o) => o.operation_id === op.operationId).state, 'invalidation_pending');
  } finally {
    none.close();
  }

  // The cache is configured again (at another address): the kept refreshes run there.
  const second = fakeVarnish('http://cache-b.test:8090');
  const again = await open(ws, store, { purger: second.purger, settleDelayMs: 20 });
  try {
    await again.recover();
    const run = await again.runInvalidations({ wait: true, timeoutMs: 70000 });
    assert.equal(run.pending, 0, JSON.stringify(run));
    assert.ok(second.sent().length >= 1);
    assert.deepEqual([...new Set(second.sent().map((c) => `${c.url} ${c.path}`))], ['http://cache-b.test:8090/ /questions']);
    const status = await again.status();
    assert.equal(status.operations.find((o) => o.operation_id === op.operationId).state, 'done');
    const audit = again.purgeLog().filter((entry) => entry.operationId === op.operationId);
    assert.equal(audit.length, second.sent().length, 'one audit row per acknowledged purge');
    assert.ok(audit.every((entry) => entry.target === 'varnish http://cache-b.test:8090' && entry.purger === 'varnish'));
    assert.ok(audit.some((entry) => entry.phase === 'final'));
  } finally {
    again.close();
  }
});

test('Varnish purges write accurate audit rows (operation, row, purger, target; never the token); a failed purge writes none', async () => {
  const ws = await makeWorkspace();
  const cache = fakeVarnish();
  // Settle delay longer than the first retry backoff (1 s): the failed immediate
  // purge is retried and acknowledged before the final one is due.
  const publisher = await open(ws, createMemoryStore(), { purger: cache.purger, settleDelayMs: 2500 });
  try {
    const init = await publisher.init({ requestedBy: 'cli' });
    await publisher.runInvalidations({ wait: true });
    cache.state.fail = true;
    await writeContent(ws, 'questions.md', questionsPage('Audited.'));
    const op = await publisher.publish({ pages: ['questions'], requestedBy: 'cli' });
    assert.equal(op.state, 'committed');
    assert.equal(publisher.purgeLog().filter((e) => e.operationId === op.operationId).length, 0, 'a failed purge is not an audit entry');
    const failedRow = publisher.invalidations(op.operationId).find((r) => r.phase === 'immediate');
    assert.equal(failedRow.state, 'pending');
    assert.match(failedRow.last_error, /cache BAN answered 503/);
    cache.state.fail = false;
    const run = await publisher.runInvalidations({ wait: true, timeoutMs: 10000 });
    assert.equal(run.pending, 0);

    const rows = publisher.invalidations(op.operationId);
    assert.deepEqual(rows.map((r) => [r.phase, r.state, r.target]), [
      ['immediate', 'acked', 'varnish http://cache.test:8090'],
      ['final', 'acked', 'varnish http://cache.test:8090'],
    ]);
    assert.equal(rows[0].attempts, 2, 'one failed attempt, then the acknowledged one');
    const audit = publisher.purgeLog().filter((e) => e.operationId === op.operationId);
    assert.deepEqual(
      audit.map((e) => ({ site: e.site, urls: e.urls, allHtml: e.allHtml, phase: e.phase, invalidationId: e.invalidationId, purger: e.purger, target: e.target })),
      rows.map((r) => ({ site: 'local', urls: ['/questions'], allHtml: false, phase: r.phase, invalidationId: r.id, purger: 'varnish', target: 'varnish http://cache.test:8090' })),
    );
    for (const [entry, row] of audit.map((e, i) => [e, rows[i]])) assert.equal(entry.at, row.acked_at, 'audited at the acknowledgement');
    const initAudit = publisher.purgeLog().filter((e) => e.operationId === init.operationId);
    assert.deepEqual(initAudit.map((e) => [e.phase, e.allHtml]), [['immediate', true], ['final', true]]);
    assert.doesNotMatch(JSON.stringify(publisher.purgeLog()), new RegExp(TOKEN), 'no credential in the audit');
    assert.doesNotMatch(JSON.stringify(rows), new RegExp(TOKEN), 'no credential in the refresh rows');
  } finally {
    publisher.close();
  }
});

test('CLI purger choice: token → Varnish; purgeTokenEnv named but unset → a configured cache whose purges fail with the reason; nothing configured → none', async () => {
  const base = { url: 'http://127.0.0.1:18999/', port: 18999, tokenFile: '/nonexistent/foliwake-test/purge-token' };
  const varnish = await cachePurger({ cache: { ...base, token: TOKEN, tokenEnv: 'FOLIWAKE_TEST_PURGE' } });
  assert.equal(varnish.kind, 'varnish');
  assert.equal(varnish.target, 'varnish http://127.0.0.1:18999');
  const missing = await cachePurger({ cache: { ...base, token: null, tokenEnv: 'FOLIWAKE_TEST_PURGE' } });
  assert.equal(missing.target, 'varnish http://127.0.0.1:18999');
  await assert.rejects(missing.purge({ site: 's', urls: ['/'], allHtml: false, phase: 'immediate' }), /environment variable FOLIWAKE_TEST_PURGE \(cache\.purgeTokenEnv\) is not set/);
  assert.equal(await cachePurger({ cache: { ...base, token: null, tokenEnv: null } }), null);
  assert.equal(await cachePurger({ cache: { ...base, token: null } }), null);
});

// The §11 recovery purge for committed
// releases the database cannot explain must not infer "no cache" from the
// recovering publisher's configuration. Both purge-all phases are kept with
// no target until a configured purger runs them; repeated recovers add nothing.
async function reconcileWithoutThenWithCache(ws, store, dbPath, unexplainedCount) {
  const none = await open(ws, store, { dbPath, purger: null, settleDelayMs: 0 });
  let operationId;
  try {
    const recovered = await none.recover();
    const purge = recovered.operations.filter((o) => o.kind === 'recovery_purge');
    assert.equal(purge.length, 1, JSON.stringify(recovered.operations));
    operationId = purge[0].operationId;
    assert.notEqual(purge[0].invalidation, 'not_required');
    assert.match(purge[0].message, new RegExp(`${unexplainedCount} committed site release\\(s\\)`));
    assert.deepEqual(none.invalidations(operationId).map((r) => [r.phase, r.state, r.all_html, r.target]), [
      ['immediate', 'pending', 1, null],
      ['final', 'pending', 1, null],
    ]);
    // Repeated recover (as `recover --wait`): no new reconciliation, no duplicate rows, reported at once.
    const again = await none.recover();
    assert.deepEqual(again.operations, []);
    const started = Date.now();
    const waited = await none.runInvalidations({ wait: true, timeoutMs: 60000 });
    assert.ok(Date.now() - started < 10000, 'held rows are reported at once, not waited for');
    assert.equal(waited.timedOut, false);
    assert.equal(waited.pending, 2);
    assert.equal(waited.held, 2);
    const status = await none.status();
    assert.equal(status.pendingInvalidations, 2);
    assert.equal(status.operations.filter((o) => o.kind === 'recovery_purge').length, 1);
    assert.equal(status.operations.find((o) => o.operation_id === operationId).state, 'invalidation_pending');
  } finally {
    none.close();
  }
  const cache = fakeVarnish('http://cache-back.test:8090');
  const back = await open(ws, store, { dbPath, purger: cache.purger, settleDelayMs: 0 });
  try {
    const recovered = await back.recover();
    assert.deepEqual(recovered.operations, [], 'not reconciled again');
    await back.runInvalidations({ wait: true, timeoutMs: 10000 });
    // Query index (query-index.md §5): recovery purges every mutable response (then all HTML), once per phase.
    assert.deepEqual(cache.sent().map((c) => [c.method, c.allMutable, c.allHtml, c.path]), [
      ['BAN', true, false, null],
      ['BAN', false, true, null],
      ['BAN', true, false, null],
      ['BAN', false, true, null],
    ], 'purge-all, once per phase');
    assert.deepEqual(back.purgeLog().filter((e) => e.operationId === operationId).map((e) => [e.phase, e.allHtml, e.allMutable, e.target]), [
      ['immediate', true, true, 'varnish http://cache-back.test:8090'],
      ['final', true, true, 'varnish http://cache-back.test:8090'],
    ]);
    const status = await back.status();
    assert.equal(status.operations.find((o) => o.operation_id === operationId).state, 'done');
    assert.equal(status.pendingInvalidations, 0);
    await back.recover();
    assert.equal(cache.sent().length, 4, 'nothing more on a later recover');
  } finally {
    back.close();
  }
}

test('recovery purge on a fresh state database without a cache: both purge-all phases kept (no duplicates), run once the cache is back', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const cache = fakeVarnish();
  const p = await open(ws, store, { purger: cache.purger, settleDelayMs: 0 });
  await p.init({ requestedBy: 'test' });
  await p.runInvalidations({ wait: true });
  cache.state.fail = true; // the publication's refresh is still required
  await writeContent(ws, 'questions.md', questionsPage('Changed, refresh failed.'));
  assert.equal((await p.publish({ pages: ['questions'], requestedBy: 'test' })).state, 'committed');
  p.close();
  await reconcileWithoutThenWithCache(ws, store, dbIn(ws, 'fresh.sqlite'), 2);
});

test('recovery purge on a restored older backup without a cache: both purge-all phases kept (no duplicates), run once the cache is back', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const cache = fakeVarnish();
  const p = await open(ws, store, { purger: cache.purger, settleDelayMs: 0 });
  await p.init({ requestedBy: 'test' });
  await p.runInvalidations({ wait: true });
  // The backup, taken while everything was drained.
  const backup = dbIn(ws, 'backup.sqlite');
  const raw = new DatabaseSync(dbIn(ws));
  raw.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
  raw.close();
  // Publications after the backup (one purged, one still pending), then the backup is restored.
  await writeContent(ws, 'questions.md', questionsPage('After the backup.'));
  assert.equal((await p.publish({ pages: ['questions'], requestedBy: 'test' })).state, 'committed');
  await p.runInvalidations({ wait: true });
  cache.state.fail = true;
  await writeContent(ws, 'help.md', helpPage('After the backup, refresh failed.'));
  assert.equal((await p.publish({ pages: ['help'], requestedBy: 'test' })).state, 'committed');
  p.close();
  await reconcileWithoutThenWithCache(ws, store, backup, 2);
});
