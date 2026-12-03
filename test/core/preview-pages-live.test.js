// The one-page preview budget (fast preview) on a site whose pages are all live, as on the dev server:
// the preview follows live, so every other page is a copy of live with the base preview's Markdown.
// 230 pages on the local store behind a proxy that adds 60 ms to every request (about the dev store's
// latency). A base this state database committed is trusted, so a one-page preview neither copies nor
// re-reads the other pages' objects: its store requests do not grow with the site.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { withTimings } from '../../dist/observability/timings.js';
import { createS3Store } from '../../dist/store/index.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { localStoreConfig } from '../store/helpers.js';
import { latencyProxy } from './latency-proxy.js';
import { pageId, pagesSite } from './pages-site.js';

const PAGES = 230;
const LATENCY_MS = 60;
/** The budget of one page: store requests and wall time with 60 ms per request. */
const MAX_REQUESTS = 40;
const MAX_MS = 3_000;

describe('one-page preview of a live site: the budget', { timeout: 600_000, skip: SKIP_STORE }, () => {
  let s;
  let proxy;
  let store;
  const json = async (key) => JSON.parse((await store.get(key)).body.toString('utf8'));
  const entries = async (id) => {
    const sr = await json(`preview/site-releases/${id}.json`);
    return (await json(`preview/content-releases/${sr.content_release}.json`)).entries;
  };
  const entryOf = (all, id) => Object.values(all).find((entry) => entry.page_id === id);

  before(async () => {
    const upstream = localStoreConfig();
    proxy = await latencyProxy(upstream.endpoint, LATENCY_MS);
    s = await pagesSite({ count: PAGES, store: { ...upstream, endpoint: proxy.endpoint } });
    store = createS3Store({ ...s.bucket, endpoint: upstream.endpoint });
    const full = s.ok(await s.wait(await s.core.channels.preview({ site: s.site, pages: null, expect: { preview: null } })), 'full preview');
    const ids = Array.from({ length: PAGES }, (_, i) => pageId(i));
    const expect = { preview: full.result.siteRelease };
    s.ok(await s.wait(await s.core.channels.publish({ site: s.site, pages: ids, expect })), 'publish all');
  });
  after(async () => {
    await s?.close();
    await proxy?.close();
  });

  test(`one page of ${PAGES} live pages: at most ${MAX_REQUESTS} store requests and ${MAX_MS} ms`, async () => {
    const base = await s.preview();
    const beforeEntries = await entries(base);
    await s.push({ 7: 1 });
    let report;
    const t = performance.now();
    const run = () => s.runtime.runContent(s.site, { kind: 'preview', pages: ['p007'], requestedBy: 'test', wait: true });
    const outcome = await withTimings('preview', run, (r) => {
      report = r;
    });
    const ms = performance.now() - t;
    assert.equal(outcome.result.state, 'done', JSON.stringify(outcome.result));
    const afterEntries = await entries(await s.preview());
    assert.notDeepEqual(entryOf(afterEntries, 'p007'), entryOf(beforeEntries, 'p007'), 'p007 is the new version');
    for (let i = 0; i < PAGES; i += 1) {
      const id = pageId(i);
      if (id !== 'p007') assert.deepEqual(entryOf(afterEntries, id), entryOf(beforeEntries, id), `${id} unchanged`);
    }
    const totals = report.totals;
    assert.equal(totals['pages.from-live'], PAGES - 1, 'the other pages are copies of live');
    assert.equal(totals['preview.markdown.verified'] ?? 0, 0, 'no inherited Markdown read again');
    assert.equal(totals['upload.verified-existing'] ?? 0, 0, 'no copy of live read again');
    assert.ok(totals['preview.base.trusted'] >= PAGES - 1, `trusted ${totals['preview.base.trusted']}`);
    assert.ok(totals['store.requests'] <= MAX_REQUESTS, `requests ${totals['store.requests']}`);
    assert.ok(ms < MAX_MS, `${Math.round(ms)} ms`);
  });
});
