// Contract §8.7: the race the app hook must not lose. A request that read the old
// live pointer stores the old page in the cache after the first (immediate) BAN; an app told too early
// re-reads that old page and keeps it for its whole cache lifetime. The hook goes out only after the
// final BAN, so the app's re-read gets the new generation. The control test proves the fake can lose:
// the same app told at commit (the `after: 'caches'` condition off) reads the old page.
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
const STRAGGLER_AT = 3000;
const page = (id, text = id) => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n\n# ${text}\n`;

function notifier(app, clock, options = {}) {
  const made = createAppNotifier({
    id: 'shop-app',
    url: 'https://app.example/hook',
    secret: async () => SECRET,
    secretName: 'SHOP__APP_HOOK_SECRET',
    fetch: app.fetch,
    lookup: async () => [{ address: '8.8.8.8' }], // public; documentation ranges are refused
    now: clock.now,
    probe: options.probe ?? null,
  });
  // The control: the same app subscriber without the condition, so its row runs at commit.
  return options.afterCaches === false ? { ...made, after: undefined } : made;
}

async function racingSite(t, options = {}) {
  const clock = fakeClock();
  const store = createMemoryStore();
  const cache = fakeVarnish(store);
  const app = fakeApp(cache);
  const probe = options.verify ? (path) => cache.probe(path) : null;
  const purger = createPurgerSet([cache.purger, notifier(app, clock, { ...options, probe })]);
  const ws = await makeWorkspace();
  const publisher = await open(ws, store, { purger, now: clock.now, settleDelayMs: SETTLE });
  t.after(() => publisher.close());
  for (const id of options.pages ?? ['a']) await writeContent(ws, `${id}.md`, page(id));
  await publisher.init({});
  if (options.pages) await publisher.publish({ pages: options.pages });
  clock.advance(SETTLE);
  await publisher.runInvalidations();
  app.pending.length = 0;
  app.hooks.length = 0;
  return { clock, store, cache, app, ws, publisher };
}

/** Publishes a new version of /a while a request that read the old pointer stores the old page late. */
async function publishWithStraggler({ clock, store, cache, ws, publisher }) {
  await cache.lookup('/a');
  const old = await cache.originGeneration();
  await writeContent(ws, 'a.md', page('a', 'new text'));
  const result = await publisher.publish({ pages: ['a'] });
  clock.advance(STRAGGLER_AT);
  cache.insert('/a', old.generation, old.codeRelease);
  return { result, newGeneration: (await live(store)).ref.generation, oldGeneration: old.generation };
}

test('§8.2 the race is closed: the app told after the final BAN re-reads the new generation', async (t) => {
  const site = await racingSite(t);
  const { newGeneration } = await publishWithStraggler(site);
  site.cache.state.failFinal = 1;
  site.clock.advance(SETTLE - STRAGGLER_AT);
  await site.publisher.runInvalidations();
  await site.app.revalidate();
  assert.equal(site.app.hooks.length, 0, 'the final BAN failed: no hook yet');
  site.clock.advance(2000);
  await site.publisher.runInvalidations();
  await site.app.revalidate();
  assert.equal(site.app.hooks.length, 1);
  assert.deepEqual(site.app.reads, [{ path: '/a', expected: newGeneration, got: newGeneration }]);
});

test('§8.2 control: without `after: caches` the hook goes at commit and the app keeps the old page', async (t) => {
  const site = await racingSite(t, { afterCaches: false });
  const { newGeneration, oldGeneration } = await publishWithStraggler(site);
  assert.equal(site.app.hooks.length, 1, 'told at commit');
  await site.app.revalidate();
  assert.equal(site.app.reads[0].expected, newGeneration);
  assert.equal(site.app.reads[0].got, oldGeneration, 'the fake reproduces the race the condition closes');
});

test('§8.2b the cache check sees the old generation: no hook, the row is retried with the reason', async (t) => {
  const site = await racingSite(t, { verify: true });
  site.cache.state.bansWork = false;
  const { oldGeneration, newGeneration } = await publishWithStraggler(site);
  site.clock.advance(SETTLE);
  await site.publisher.runInvalidations();
  assert.equal(site.app.hooks.length, 0);
  const [owed] = (await site.publisher.status()).pendingByCache;
  assert.equal(owed.target, 'app shop-app');
  assert.match(
    owed.lastError,
    new RegExp(`cache still serves generation ${oldGeneration} at /a \\(expected ${newGeneration}`),
  );
});

test('§8.2c 1000 pages, code release: `all`, a sample read back, a page outside it is new', async (t) => {
  const ids = Array.from({ length: 1000 }, (_, i) => `p${String(i).padStart(4, '0')}`);
  const site = await racingSite(t, { verify: true, pages: ['a', ...ids] });
  const probed = [];
  const probe = site.cache.probe;
  site.cache.probe = async (path) => (probed.push(path), probe(path));
  const outside = '/p0999';
  await site.cache.lookup(outside);
  const old = await site.cache.originGeneration();
  await editFile(site.ws, 'styles/styles.css', (text) => `${text}\n/* race */\n`);
  commitCode(site.ws, 'race');
  const prepared = await site.publisher.prepareCode({ requestedBy: 'test' });
  const promoted = await site.publisher.promoteCode({ codeRelease: prepared.codeRelease });
  assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
  site.clock.advance(STRAGGLER_AT);
  site.cache.insert(outside, old.generation, old.codeRelease);
  site.clock.advance(SETTLE);
  await site.publisher.runInvalidations();
  assert.equal(site.app.hooks.length, 1);
  const { body } = site.app.hooks[0];
  assert.equal(body.all, true);
  assert.equal('pages' in body, false);
  assert.equal(body.verified, true);
  assert.ok(probed.length > 0 && probed.length <= 8, `sample size ${probed.length}`);
  assert.ok(
    probed.some((path) => path.endsWith('.plain.html')),
    'one .plain.html in the sample',
  );
  assert.ok(!probed.includes(outside), 'the stale page is outside the sample');
  await site.app.revalidate([outside]);
  const now = (await live(site.store)).ref.generation;
  assert.deepEqual(site.app.reads, [{ path: outside, expected: now, got: now }], 'a BAN is a rule, not a list');
});
