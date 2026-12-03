// A preview of selected pages through core (fast preview, E2) on the local store: only those pages change,
// every other page of the preview stays byte for byte, a query index that holds a changed page is rebuilt,
// two previews from the same preview are serialized (the second is refused, nothing is lost), and one page
// of a 230-page site costs a bounded number of store requests, whatever the site's size.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { indexKey } from '../../dist/publish/indexes.js';
import { withTimings } from '../../dist/observability/timings.js';
import { createS3Store } from '../../dist/store/index.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { pagesSite } from './pages-site.js';

const QUERY = 'version: 1\nindices:\n  lessons:\n    include: ["/lessons/**"]\n    target: /lessons/query-index.json\n    properties: [title]\n';
const PAGES = 230;
/** Store requests of a one-page preview: refs, records, the page's uploads, provenance — never one per kept page. */
const MAX_REQUESTS = 30;

describe('core channels.preview of selected pages', { timeout: 300_000, skip: SKIP_STORE }, () => {
  let s;
  let store;
  const json = async (key) => JSON.parse((await store.get(key)).body.toString('utf8'));
  const previewRelease = async (id) => {
    const sr = await json(`preview/site-releases/${id}.json`);
    return { sr, cr: await json(`preview/content-releases/${sr.content_release}.json`) };
  };
  const entryOf = (cr, id) => Object.values(cr.entries).find((entry) => entry.page_id === id);

  before(async () => {
    s = await pagesSite({ count: PAGES, query: QUERY });
    store = createS3Store(s.bucket);
    s.ok(await s.wait(await s.core.channels.preview({ site: s.site, pages: null, expect: { preview: null } })), 'full preview');
  });
  after(async () => {
    await s?.close();
  });

  test('only the selected page changes; every other page stays; the index with the page is rebuilt', async () => {
    const base = await s.preview();
    const before = await previewRelease(base);
    await s.push({ 3: 1, 4: 1 }); // two pages changed upstream, one previewed
    const op = s.ok(await s.wait(await s.core.channels.preview({ site: s.site, pages: ['p003'], expect: { preview: base } })), 'one page');
    const after = await previewRelease(op.result.siteRelease);
    assert.notDeepEqual(entryOf(after.cr, 'p003'), entryOf(before.cr, 'p003'), 'p003 is the new version');
    for (let i = 0; i < PAGES; i += 1) {
      const id = `p${String(i).padStart(3, '0')}`;
      if (id !== 'p003') assert.deepEqual(entryOf(after.cr, id), entryOf(before.cr, id), `${id} unchanged (p004 too: not previewed)`);
    }
    assert.equal(after.sr.preview_update, 'selected');
    const index = after.sr.indexes['/lessons/query-index.json'];
    assert.notEqual(index.digest, before.sr.indexes['/lessons/query-index.json'].digest);
    const text = (await store.get(indexKey(index.digest, 'preview/'))).body.toString('utf8');
    assert.match(text, /Lesson 3 \(edit 1\)/, 'the index holds the new title');
    assert.doesNotMatch(text, /Lesson 4 \(edit 1\)/, 'and not the title of a page that was not previewed');
  });

  test('two previews from the same preview: one commits, the other is refused (PREVIEW_CHANGED); none is lost', async () => {
    const base = await s.preview();
    await s.push({ 5: 1, 6: 1 });
    const ops = await Promise.all(['p005', 'p006'].map(async (page) => s.wait(await s.core.channels.preview({ site: s.site, pages: [page], expect: { preview: base } }))));
    const states = ops.map((op) => op.state).sort();
    assert.deepEqual(states, ['failed', 'succeeded'], JSON.stringify(ops.map((op) => op.error)));
    assert.equal(ops.find((op) => op.state === 'failed').error.code, 'PREVIEW_CHANGED');
    const won = ops.find((op) => op.state === 'succeeded');
    assert.equal(await s.preview(), won.result.siteRelease);
  });

  test(`one page of ${PAGES}: at most ${MAX_REQUESTS} store requests, kept pages trusted, not read`, async () => {
    await s.push({ 7: 1 });
    let report;
    const t = performance.now();
    const outcome = await withTimings('preview', () => s.runtime.runContent(s.site, { kind: 'preview', pages: ['p007'], requestedBy: 'test', wait: true }), (r) => {
      report = r;
    });
    const ms = performance.now() - t;
    assert.equal(outcome.result.state, 'done', JSON.stringify(outcome.result));
    assert.ok(report.totals['store.requests'] <= MAX_REQUESTS, `requests ${report.totals['store.requests']}`);
    assert.equal(report.totals['preview.kept.verified'] ?? 0, 0);
    assert.equal(report.totals['preview.kept.trusted'], PAGES - 1);
    // Generous for CI (the dev-server budget is 3 s with ≈ 60 ms store latency; here the store is local).
    assert.ok(ms < 10_000, `${Math.round(ms)} ms`);
  });
});
