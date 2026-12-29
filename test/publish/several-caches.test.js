// A site with several caches: every publication owes each of them its own refresh.
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import '../isolate-ledger.js';
import { createPurgerSet } from '../../dist/cdn/purger.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, dbIn, makeWorkspace, open, writeContent } from './helpers.js';

after(cleanupAll);

const PAGE = '---\nid: p\npath: /p\ntitle: P\n---\n\n# P\n';
const PAGE_TWO = '---\nid: p\npath: /p\ntitle: P\n---\n\n# P two\n';

function fakeCaches() {
  const calls = [];
  const failing = new Set();
  function member(kind, target, extra = {}) {
    return {
      kind,
      target,
      ...extra,
      async purge(request) {
        calls.push({ kind, phase: request.phase, urls: request.urls });
        if (failing.has(kind)) throw new Error(`${kind} is down`);
      },
    };
  }
  const varnish = member('varnish', 'varnish http://v');
  const cloudflare = member('cloudflare', 'cloudflare zone z', { singlePurge: true });
  return { calls, failing, varnish, cloudflare, set: createPurgerSet([varnish, cloudflare]) };
}

async function publishedSite(t, purger, options = {}) {
  const ws = await makeWorkspace();
  const publisher = await open(ws, createMemoryStore(), { purger, settleDelayMs: 0, ...options });
  t.after(() => publisher.close());
  await publisher.init({});
  await publisher.runInvalidations({ wait: true, timeoutMs: 2000 });
  await writeContent(ws, 'p.md', PAGE);
  return { ws, publisher };
}

function rowsOf(ws) {
  const db = new DatabaseSync(dbIn(ws), { readOnly: true });
  try {
    return db.prepare("SELECT phase, target, state FROM invalidations ORDER BY id").all();
  } finally {
    db.close();
  }
}

function change(ws, sql) {
  const db = new DatabaseSync(dbIn(ws));
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

/** The cache decision on record for an operation. */
function decisionOf(ws, operationId) {
  const db = new DatabaseSync(dbIn(ws), { readOnly: true });
  try {
    const { intent } = db.prepare('SELECT intent FROM operations WHERE operation_id = ?').get(operationId);
    return JSON.parse(intent).invalidation;
  } finally {
    db.close();
  }
}

/** Live is explained only by a recovery of an older version, which purged pages and nothing else. */
function forgetScope(ws) {
  change(
    ws,
    `UPDATE operations SET kind = 'recovery_purge', intent = json_remove(
       json_set(intent, '$.kind', 'recovery_purge', '$.reconciled_through', json_extract(intent, '$.target.site_release')),
       '$.target')`,
  );
}

/** A site with a release whose state database is gone. */
async function lostHistory() {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const first = await open(ws, store, { purger: null });
  await first.init({});
  await first.close();
  await rm(dbIn(ws));
  return { ws, store };
}

/** Recovery with no cache configured: its purge names none and waits. */
async function queueWithoutCache(ws, store, settleDelayMs = 0) {
  const bare = await open(ws, store, { purger: null, settleDelayMs });
  const { operations } = await bare.recover();
  await bare.runInvalidations();
  assert.deepEqual((await bare.status()).pendingByCache.map((row) => [row.target, row.pending]), [[null, 2]]);
  await bare.close();
  return operations[0].operationId;
}

test('a publication purges Varnish in two phases and Cloudflare once, each recorded', async (t) => {
  const caches = fakeCaches();
  const { publisher } = await publishedSite(t, caches.set);
  caches.calls.length = 0;
  const published = await publisher.publish({ pages: ['p'] });
  await publisher.settleInvalidation(published.operationId, { timeoutMs: 5000 });
  const byKind = (kind) => caches.calls.filter((call) => call.kind === kind).map((call) => call.phase);
  assert.deepEqual(byKind('varnish'), ['immediate', 'final']);
  assert.deepEqual(byKind('cloudflare'), ['final']);
  assert.ok(caches.calls.every((call) => call.urls.includes('/p')));
  assert.equal((await publisher.status()).pendingInvalidations, 0);
  assert.equal((await publisher.status()).operations.at(-1).state, 'done');
});

test('Cloudflare failing: Varnish is discharged, Cloudflare stays pending, the operation is not done', async (t) => {
  const caches = fakeCaches();
  const { publisher } = await publishedSite(t, caches.set);
  caches.failing.add('cloudflare');
  const published = await publisher.publish({ pages: ['p'] });
  assert.equal(published.state, 'committed');
  const settled = await publisher.settleInvalidation(published.operationId, { timeoutMs: 300 });
  assert.notEqual(settled.state, 'done');
  assert.match(settled.reason, /cloudflare is down/);
  const status = await publisher.status();
  assert.deepEqual(status.pendingByCache.map(({ target, pending }) => ({ target, pending })), [{ target: 'cloudflare zone z', pending: 1 }]);
  assert.match(status.pendingByCache[0].lastError, /cloudflare is down/);
  assert.ok(status.pendingByCache[0].attempts >= 1);

  caches.failing.delete('cloudflare');
  caches.calls.length = 0;
  const run = await publisher.runInvalidations({ wait: true, timeoutMs: 5000 });
  assert.equal(run.pending, 0);
  assert.deepEqual(caches.calls.map((call) => call.kind), ['cloudflare'], 'only the one still owed');
  const after = await publisher.status();
  assert.equal(after.pendingInvalidations, 0);
  assert.equal(after.operations.at(-1).state, 'done');
});

test('Varnish failing: Cloudflare is discharged, Varnish stays pending, the operation is not done', async (t) => {
  const caches = fakeCaches();
  const { publisher } = await publishedSite(t, caches.set);
  caches.failing.add('varnish');
  const published = await publisher.publish({ pages: ['p'] });
  await publisher.settleInvalidation(published.operationId, { timeoutMs: 300 });
  const status = await publisher.status();
  assert.deepEqual([...new Set(status.pendingByCache.map(({ target }) => target))], ['varnish http://v']);
  assert.notEqual(status.operations.at(-1).state, 'done');

  caches.failing.delete('varnish');
  caches.calls.length = 0;
  await publisher.runInvalidations({ wait: true, timeoutMs: 5000 });
  assert.equal(caches.calls.some((call) => call.kind === 'cloudflare'), false);
  assert.equal((await publisher.status()).operations.at(-1).state, 'done');
});

test('both purge after a failure of both; the audit names each cache', async (t) => {
  const caches = fakeCaches();
  const { publisher } = await publishedSite(t, caches.set);
  caches.failing.add('varnish');
  caches.failing.add('cloudflare');
  const published = await publisher.publish({ pages: ['p'] });
  await publisher.settleInvalidation(published.operationId, { timeoutMs: 200 });
  assert.equal((await publisher.status()).pendingByCache.length, 2);
  caches.failing.clear();
  await publisher.runInvalidations({ wait: true, timeoutMs: 5000 });
  assert.equal((await publisher.status()).pendingInvalidations, 0);
  const audit = publisher.purgeLog().filter((entry) => entry.operationId === published.operationId);
  assert.deepEqual([...new Set(audit.map((entry) => entry.target))].sort(), ['cloudflare zone z', 'varnish http://v']);
  assert.deepEqual([...new Set(audit.map((entry) => entry.purger))].sort(), ['cloudflare', 'varnish']);
});

test('the cache decision is stored with both targets, before the commit', async (t) => {
  const caches = fakeCaches();
  const { ws, publisher } = await publishedSite(t, caches.set);
  const published = await publisher.publish({ pages: ['p'] });
  await publisher.settleInvalidation(published.operationId, { timeoutMs: 5000 });
  const db = new DatabaseSync(dbIn(ws), { readOnly: true });
  t.after(() => db.close());
  const row = db.prepare('SELECT intent FROM operations WHERE operation_id = ?').get(published.operationId);
  const { invalidation } = JSON.parse(row.intent);
  assert.deepEqual(invalidation.caches, ['varnish http://v', 'cloudflare zone z']);
  assert.equal(invalidation.cache, 'varnish http://v + cloudflare zone z');
});

test('a publisher with one cache has one row per phase and its table is not rebuilt', async (t) => {
  const caches = fakeCaches();
  const { ws, publisher } = await publishedSite(t, caches.varnish);
  await publisher.publish({ pages: ['p'] });
  const db = new DatabaseSync(dbIn(ws), { readOnly: true });
  t.after(() => db.close());
  const indexes = db.prepare('PRAGMA index_list(invalidations)').all().map((index) => index.name);
  assert.equal(indexes.includes('invalidations_one_per_cache'), false);
  assert.ok(indexes.some((name) => name.startsWith('sqlite_autoindex')), 'the original constraint stays');
});

test('a recovery purge with no decision on record owes every cache', async (t) => {
  const caches = fakeCaches();
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const first = await open(ws, store, { purger: null });
  await first.init({});
  await writeContent(ws, 'p.md', PAGE);
  await first.publish({ pages: ['p'] });
  await first.close();
  await rm(dbIn(ws));

  const recovering = await open(ws, store, { purger: caches.set, settleDelayMs: 0 });
  t.after(() => recovering.close());
  caches.calls.length = 0;
  await recovering.recover();
  await recovering.runInvalidations({ wait: true, timeoutMs: 5000 });
  assert.ok(caches.calls.some((call) => call.kind === 'cloudflare'));
  assert.ok(caches.calls.some((call) => call.kind === 'varnish'));
  assert.equal((await recovering.status()).pendingInvalidations, 0);
});

for (const [name, only, kinds] of [
  ['Varnish', 'varnish', ['varnish', 'varnish']],
  ['Cloudflare alone', 'cloudflare', ['cloudflare']],
  ['both', 'set', ['varnish', 'cloudflare', 'varnish']],
]) {
  test(`a purge of pages alone is queued again by name: ${name}`, async (t) => {
    const caches = fakeCaches();
    const { ws, publisher } = await publishedSite(t, caches[only]);
    forgetScope(ws);
    caches.calls.length = 0;
    const { operations } = await publisher.recover();
    assert.deepEqual(operations.map((o) => o.kind), ['recovery_purge']);
    await publisher.runInvalidations({ wait: true, timeoutMs: 2000 });
    assert.deepEqual(caches.calls.map((call) => call.kind).sort(), [...kinds].sort());
    const recorded = publisher.invalidations(operations[0].operationId);
    assert.ok(recorded.every((row) => row.target !== null && row.state === 'acked'), JSON.stringify(recorded));
    assert.equal((await publisher.status()).pendingInvalidations, 0);
    assert.equal((await publisher.recover()).operations.length, 0, 'it is not queued a third time');
    const { cache, caches: each } = decisionOf(ws, operations[0].operationId);
    const names = { varnish: 'varnish http://v', cloudflare: 'cloudflare zone z' };
    const both = Object.values(names);
    assert.equal(cache, only === 'set' ? both.join(' + ') : names[only]);
    assert.deepEqual(each, only === 'set' ? both : undefined, 'each of several is on record');
  });
}

test('a whole refresh whose last phase was skipped is queued again; one that was purged is not', async (t) => {
  const caches = fakeCaches();
  const { ws, publisher } = await publishedSite(t, caches.varnish);
  forgetScope(ws);
  await publisher.recover();
  await publisher.runInvalidations({ wait: true, timeoutMs: 2000 });
  change(ws, "UPDATE invalidations SET state = 'skipped' WHERE phase = 'final'");
  assert.deepEqual((await publisher.recover()).operations.map((o) => o.kind), ['recovery_purge']);
  await publisher.runInvalidations({ wait: true, timeoutMs: 2000 });
  assert.equal((await publisher.recover()).operations.length, 0);
});

for (const [name, only, kinds] of [
  ['both', 'set', ['cloudflare', 'varnish', 'varnish']],
  ['Cloudflare alone', 'cloudflare', ['cloudflare']],
  ['Varnish alone', 'varnish', ['varnish', 'varnish']],
]) {
  test(`a purge queued without a cache is owed to each one connected afterwards: ${name}`, async (t) => {
    const caches = fakeCaches();
    const { ws, store } = await lostHistory();
    const operationId = await queueWithoutCache(ws, store);
    const connected = await open(ws, store, { purger: caches[only], settleDelayMs: 0 });
    t.after(() => connected.close());
    await connected.recover();
    await connected.runInvalidations({ wait: true, timeoutMs: 2000 });
    assert.deepEqual(caches.calls.map((call) => call.kind).sort(), kinds);
    const rows = connected.invalidations(operationId);
    assert.ok(rows.every((row) => row.target !== null && row.state === 'acked'), JSON.stringify(rows));
    assert.equal((await connected.status()).operations.at(-1).state, 'done');
    assert.equal((await connected.recover()).operations.length, 0);
  });
}

test('one of the two fails after a purge without a cache is given to both: only it is still owed', async (t) => {
  const caches = fakeCaches();
  const { ws, store } = await lostHistory();
  await queueWithoutCache(ws, store);
  caches.failing.add('cloudflare');
  const connected = await open(ws, store, { purger: caches.set, settleDelayMs: 0 });
  t.after(() => connected.close());
  await connected.runInvalidations();
  const status = await connected.status();
  assert.deepEqual(status.pendingByCache.map(({ target }) => target), ['cloudflare zone z']);
  assert.equal(status.operations.at(-1).state, 'invalidation_pending');
});

test('Varnish got the first phase and Cloudflare replaces it: the last phase waits for Varnish', async (t) => {
  const caches = fakeCaches();
  const { ws, store } = await lostHistory();
  await queueWithoutCache(ws, store, 3600000);
  const varnish = await open(ws, store, { purger: caches.varnish });
  await varnish.runInvalidations();
  await varnish.close();
  assert.deepEqual(caches.calls.map((call) => [call.kind, call.phase]), [['varnish', 'immediate']]);
  change(ws, 'UPDATE invalidations SET due_at = 0');
  const cloudflare = await open(ws, store, { purger: caches.cloudflare });
  t.after(() => cloudflare.close());
  await cloudflare.runInvalidations();
  assert.equal(caches.calls.length, 1, 'Cloudflare does not settle what Varnish is owed');
  const status = await cloudflare.status();
  assert.deepEqual(status.pendingByCache.map(({ target }) => target), ['varnish http://v']);
  assert.equal(status.operations.at(-1).state, 'invalidation_pending');
});

test('a whole refresh without the last row of one of its two caches is queued again', async (t) => {
  const caches = fakeCaches();
  const { ws, publisher } = await publishedSite(t, caches.set);
  forgetScope(ws);
  await publisher.recover();
  await publisher.runInvalidations({ wait: true, timeoutMs: 2000 });
  assert.equal((await publisher.recover()).operations.length, 0);
  change(ws, "DELETE FROM invalidations WHERE target LIKE 'cloudflare%'");
  assert.deepEqual((await publisher.recover()).operations.map((o) => o.kind), ['recovery_purge']);
});

test('a state database from a one-cache site moves to several caches and keeps its rows and their ids', async (t) => {
  const caches = fakeCaches();
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const single = await open(ws, store, { purger: caches.varnish, settleDelayMs: 3600000 });
  await single.init({});
  await writeContent(ws, 'p.md', PAGE);
  await single.publish({ pages: ['p'] });
  const before = rowsOf(ws);
  const pendingBefore = (await single.status()).pendingInvalidations;
  assert.ok(pendingBefore > 0, 'a final phase is waiting');
  await single.close();

  const several = await open(ws, store, { purger: caches.set, settleDelayMs: 0 });
  t.after(() => several.close());
  assert.deepEqual(rowsOf(ws), before, 'rows unchanged');
  assert.equal((await several.status()).pendingInvalidations, pendingBefore);

  await writeContent(ws, 'p.md', PAGE_TWO);
  caches.calls.length = 0;
  await several.publish({ pages: ['p'] });
  await several.runInvalidations({ wait: true, timeoutMs: 500 });
  assert.equal((await several.status()).pendingInvalidations, pendingBefore, 'only the earlier rows, due in an hour');
  assert.ok(caches.calls.some((call) => call.kind === 'cloudflare'));
  assert.ok(caches.calls.some((call) => call.kind === 'varnish'));
});

test('a row owed to Varnish waits when only Cloudflare is configured: never discharged by the wrong cache', async (t) => {
  const caches = fakeCaches();
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  caches.failing.add('varnish');
  const several = await open(ws, store, { purger: caches.set, settleDelayMs: 0 });
  await several.init({});
  await writeContent(ws, 'p.md', PAGE);
  await several.publish({ pages: ['p'] });
  await several.close();

  const reopened = await open(ws, store, { purger: caches.cloudflare });
  t.after(() => reopened.close());
  caches.calls.length = 0;
  await reopened.runInvalidations({ wait: true, timeoutMs: 200 });
  assert.equal(caches.calls.length, 0);
  assert.ok((await reopened.status()).pendingByCache.every(({ target }) => target === 'varnish http://v'));
});
