// Contract §8.7: the app hook goes out only after the caches' final purges,
// the operation is done only after the hook, and runnable hook rows of one app are sent as one.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import '../isolate-ledger.js';
import { createAppNotifier } from '../../dist/cdn/app-hook.js';
import { createPurgerSet } from '../../dist/cdn/purger.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { SECRET, fakeApp, fakeVarnish } from './app-hook-fakes.js';
import { cleanupAll, commitCode, editFile, fakeClock, live, makeWorkspace, open, writeContent } from './helpers.js';

after(cleanupAll);

const SETTLE = 15000;
const page = (id, text = id) => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n\n# ${text}\n`;

function notifierFor(app, clock, extra = {}) {
  return createAppNotifier({
    id: 'shop-app',
    url: 'https://app.example/api/webhooks/foliwake',
    secret: async () => SECRET,
    secretName: 'SHOP__APP_HOOK_SECRET',
    fetch: app.fetch,
    lookup: async () => [{ address: '8.8.8.8' }], // public; documentation ranges are refused
    now: clock.now,
    ...extra,
  });
}

async function siteWithHook(t, { probe = false } = {}) {
  const clock = fakeClock();
  const store = createMemoryStore();
  const cache = fakeVarnish(store);
  const app = fakeApp(cache);
  const notifier = notifierFor(app, clock, probe ? { probe: cache.probe } : {});
  const ws = await makeWorkspace();
  const purger = createPurgerSet([cache.purger, notifier]);
  const publisher = await open(ws, store, { purger, now: clock.now, settleDelayMs: SETTLE });
  t.after(() => publisher.close());
  await publisher.init({});
  clock.advance(SETTLE);
  await publisher.runInvalidations();
  app.hooks.length = 0;
  app.pending.length = 0;
  return { clock, store, cache, app, ws, publisher };
}

const opState = async (publisher, id) => (await publisher.status()).operations.find((o) => o.operation_id === id).state;

test('§8.1 order: no hook before the final purge is acknowledged; done only after the hook', async (t) => {
  const { clock, store, cache, app, ws, publisher } = await siteWithHook(t);
  await writeContent(ws, 'a.md', page('a'));
  cache.state.failFinal = 1;
  const result = await publisher.publish({ pages: ['a'] });
  assert.equal(result.state, 'committed');
  assert.equal(app.hooks.length, 0, 'no hook at commit');

  clock.advance(SETTLE - 1);
  await publisher.runInvalidations();
  assert.equal(app.hooks.length, 0, 'no hook before the final purge is due');

  clock.advance(1);
  await publisher.runInvalidations();
  assert.equal(app.hooks.length, 0, 'the final purge failed: no hook');
  assert.equal(await opState(publisher, result.operationId), 'invalidation_pending');

  clock.advance(1000);
  await publisher.runInvalidations();
  assert.equal(app.hooks.length, 1, 'exactly one hook once the final purge is acknowledged');
  const { body, event } = app.hooks[0];
  assert.equal(event, 'delivery.settled');
  assert.deepEqual(body.pages, ['/a']);
  assert.equal(body.all, false);
  assert.equal(body.generation, (await live(store)).ref.generation);
  assert.deepEqual(body.operation, { id: result.operationId, kind: 'content_publish' });
  assert.equal(body.verified, false, 'no cache probe configured');
  assert.equal(await opState(publisher, result.operationId), 'done');
});

test('§8.1 a failing app keeps its row pending and the operation not done', async (t) => {
  const { clock, app, ws, publisher } = await siteWithHook(t);
  app.status = 503;
  await writeContent(ws, 'a.md', page('a'));
  const result = await publisher.publish({ pages: ['a'] });
  clock.advance(SETTLE);
  await publisher.runInvalidations();
  const status = await publisher.status();
  assert.deepEqual(
    status.pendingByCache.map(({ target, pending }) => ({ target, pending })),
    [{ target: 'app shop-app', pending: 1 }],
  );
  assert.match(status.pendingByCache[0].lastError, /app shop-app answered 503/);
  assert.equal(await opState(publisher, result.operationId), 'invalidation_pending');
  app.status = 200;
  clock.advance(60000);
  await publisher.runInvalidations();
  assert.equal(await opState(publisher, result.operationId), 'done');
  assert.equal((await publisher.status()).pendingInvalidations, 0);
});

test('§8.4 three publications while the app is down: one hook, merged pages, the newest generation', async (t) => {
  const { clock, store, app, ws, publisher } = await siteWithHook(t);
  app.status = 503;
  const ops = [];
  for (const id of ['a', 'b', 'c']) {
    await writeContent(ws, `${id}.md`, page(id));
    ops.push((await publisher.publish({ pages: [id] })).operationId);
    clock.advance(SETTLE);
    await publisher.runInvalidations();
  }
  app.status = 200;
  clock.advance(60000);
  await publisher.runInvalidations();
  assert.equal(app.hooks.length, 1);
  assert.deepEqual(app.hooks[0].body.pages, ['/a', '/b', '/c']);
  assert.equal(app.hooks[0].body.generation, (await live(store)).ref.generation);
  for (const id of ops) assert.equal(await opState(publisher, id), 'done');
});

test('§8.4 a row whose caches are still owed is not merged into the hook', async (t) => {
  const { clock, cache, app, ws, publisher } = await siteWithHook(t);
  app.status = 503;
  await writeContent(ws, 'a.md', page('a'));
  const first = await publisher.publish({ pages: ['a'] });
  clock.advance(SETTLE);
  await publisher.runInvalidations();
  app.status = 200;
  cache.state.failFinal = 1;
  await writeContent(ws, 'b.md', page('b'));
  const second = await publisher.publish({ pages: ['b'] });
  clock.advance(60000);
  await publisher.runInvalidations();
  assert.equal(app.hooks.length, 1, 'the first row goes alone');
  assert.deepEqual(app.hooks[0].body.pages, ['/a']);
  assert.equal(await opState(publisher, first.operationId), 'done');
  assert.equal(await opState(publisher, second.operationId), 'invalidation_pending');
  clock.advance(60000);
  await publisher.runInvalidations();
  assert.deepEqual(
    app.hooks.map((hook) => hook.body.pages),
    [['/a'], ['/b']],
  );
});

test('§8.4 a code release among the merged rows makes the hook `all`, without pages', async (t) => {
  const { clock, app, ws, publisher } = await siteWithHook(t);
  app.status = 503;
  await writeContent(ws, 'a.md', page('a'));
  await publisher.publish({ pages: ['a'] });
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* hook */\n`);
  commitCode(ws, 'hook');
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  const promoted = await publisher.promoteCode({ codeRelease: prepared.codeRelease });
  assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
  app.status = 200;
  clock.advance(SETTLE + 60000);
  await publisher.runInvalidations();
  assert.equal(app.hooks.length, 1);
  const { body } = app.hooks[0];
  assert.equal(body.all, true);
  assert.equal('pages' in body, false);
  assert.deepEqual(body.operation, { id: promoted.operationId, kind: 'code_release' });
});

test('§8.4 60 + 60 paths merge past the limit of 100: the hook says `all`', async (t) => {
  const { clock, app, ws, publisher } = await siteWithHook(t);
  app.status = 503;
  const ids = Array.from({ length: 120 }, (_, i) => `p${i}`);
  for (const id of ids) await writeContent(ws, `${id}.md`, page(id));
  await publisher.publish({ pages: ids.slice(0, 60) });
  await publisher.publish({ pages: ids.slice(60) });
  app.status = 200;
  clock.advance(SETTLE + 60000);
  await publisher.runInvalidations();
  assert.equal(app.hooks.length, 1);
  assert.equal(app.hooks[0].body.all, true);
  assert.equal('pages' in app.hooks[0].body, false);
});
