// What the checks of pictures before a live write cost the store (docs/contracts/media-catalog.md §7.4): pages that
// share a uses record and an original ask for each once a pass, never more at once than the store's limit, and a uses
// record that was read is not sent again.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';
import { T, assetSite, done, picture, previewed } from './asset-site.js';

const by = { requestedBy: 'test' };
const IDS = Array.from({ length: 12 }, (_, n) => `page-${n}`);
const CHECKED = /^(private|bindings\/v1\/assets\/uses)\//;

/** Counts the requests for uses records and originals, by operation, and how many run at once. */
function counting(store) {
  const seen = { requests: [], running: 0, most: 0 };
  const watched =
    (name) =>
    async (key, ...rest) => {
      if (!CHECKED.test(key)) return store[name](key, ...rest);
      seen.requests.push(`${name} ${key.split('/')[0]}`);
      seen.running += 1;
      seen.most = Math.max(seen.most, seen.running);
      try {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return await store[name](key, ...rest);
      } finally {
        seen.running -= 1;
      }
    };
  const views = { get: watched('get'), head: watched('head'), putCreateOnly: watched('putCreateOnly') };
  const proxy = new Proxy(store, {
    get(target, property) {
      if (Object.hasOwn(views, property)) return views[property];
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { store: proxy, seen };
}

const count = (seen) =>
  Object.fromEntries([...new Set(seen)].sort().map((x) => [x, seen.filter((y) => y === x).length]));

/** `different`: every page names its picture otherwise, so that no two share a uses record. */
async function sharedSite({ limit, different = false }) {
  const { store, seen } = counting(createMemoryStore());
  const body = (id) => (different ? '![](asset:arm)\n\n'.repeat(1 + IDS.indexOf(id)) : '![](asset:arm)');
  const pages = Object.fromEntries(IDS.map((id) => [id, body(id)]));
  const seenAt = [];
  const hooks = { afterPrepared: () => void seenAt.push(seen.requests.length) };
  const site = await assetSite({ pages, store, options: { hooks, objectConcurrency: limit } });
  await site.editor.create('arm', await picture(40, 20, { r: 9, g: 9, b: 9 }), { en: 'An arm.' });
  return { site, seen, seenAt };
}

test('pages that share a uses record and an original ask once a pass, and send nothing again', T, async () => {
  const { site, seen, seenAt } = await sharedSite({ limit: 4 });
  try {
    const preview = await previewed(site);
    seen.requests.length = 0;
    done(await site.publisher.publish({ ...by, pages: IDS, expect: { preview } }));
    const [prepared, checked] = [seen.requests.slice(0, seenAt.at(-1)), seen.requests.slice(seenAt.at(-1))];
    assert.deepEqual(count(checked), { 'get bindings': 1, 'head private': 1 });
    assert.equal(count(prepared)['get bindings'], 1);
    assert.equal(count(prepared)['putCreateOnly bindings'], undefined);
  } finally {
    await site.close();
  }
});

for (const limit of [1, 3]) {
  test(`with a limit of ${limit} no more checks run at once, a rollback included`, T, async () => {
    const { site, seen } = await sharedSite({ limit, different: true });
    try {
      const preview = await previewed(site);
      seen.most = 0;
      done(await site.publisher.publish({ ...by, pages: IDS, expect: { preview } }));
      assert.ok(seen.most <= limit, `${seen.most} at once`);
      const { site_release: to } = await site.json('refs/live.json');
      done(await site.publisher.unpublish({ ...by, pages: IDS }));
      seen.requests.length = 0;
      seen.most = 0;
      done(await site.publisher.rollback({ ...by, to }));
      assert.deepEqual(count(seen.requests), { 'get bindings': IDS.length });
      assert.equal(seen.most, limit);
    } finally {
      await site.close();
    }
  });
}
