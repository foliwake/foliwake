import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { RedirectTable } from '@foliwake/release-formats/redirect-object';
import {
  canonicalBytes,
  contentReleaseId,
  contentReleaseRecord,
  putContentRelease,
  siteReleaseKey,
} from '@foliwake/versioned-repository/foliwake-records';
import { cleanupAll, readJson } from '../publish/helpers.js';
import { publishFirst } from './site.js';

after(cleanupAll);

function moves() {
  const prefix = Array.from({ length: 1000 }, (_, i) => '/old-' + i + '/*,/blog/*,');
  const exact = Array.from({ length: 99000 }, (_, i) => '/archive/' + i + ',/new,');
  return [...prefix, ...exact].join('\n');
}

// Give both channels and the rollback target the same large page record, without rendering 20,000 bodies.
async function pages({ live, preview, store }) {
  const record = await readJson(store, siteReleaseKey(live));
  const current = await readJson(store, 'content-releases/' + record.content_release + '.json');
  const entries = { ...current.entries };
  for (let i = 1; i < 20000; i++) {
    entries['/blog/p-' + i] = { ...entries['/new'], page_id: 'p-' + i };
  }
  const content = contentReleaseRecord(entries, 2);
  const id = contentReleaseId(content);
  await putContentRelease(store, 'live', id, content);
  await putContentRelease(store, 'preview', id, content);
  for (const key of [siteReleaseKey(live), siteReleaseKey(record.parent), siteReleaseKey(preview, 'preview/')]) {
    const { body, token } = await store.get(key);
    const next = { ...JSON.parse(body), content_release: id };
    await store.putIfMatch(key, canonicalBytes(next), token);
  }
}

function counted(t) {
  const original = RedirectTable.prototype.set;
  let count = 0;
  RedirectTable.prototype.set = function (...args) {
    count++;
    return original.apply(this, args);
  };
  t.after(() => delete RedirectTable.prototype.set);
  return async (name, max, fn) => {
    count = 0;
    const start = performance.now();
    const answer = await fn();
    t.diagnostic(name + ': ' + Math.round(performance.now() - start) + ' ms, ' + count + ' table insertions');
    assert.ok(count <= max, name + ' repeated its table pass');
    return answer;
  };
}

test('100,000 redirects and 20,000 pages keep inspection work bounded per request', async (t) => {
  const context = await publishFirst(t, moves());
  await pages(context);
  const { live, preview, site, author } = context;
  const read = counted(t);
  const input = { site, channel: 'preview', limit: 3 };
  const check = await read('check', 200000, () => author.redirects.check(input));
  assert.equal(check.rows, 100000);
  assert.equal(check.problems.length, 3);
  assert.ok(check.cursor);
  const list = await read('list', 200000, () => author.redirects.list(input));
  assert.equal(list.total, 100000);
  assert.equal(list.rows.length, 3);
  assert.ok(list.cursor);
  const second = await read('next list page', 0, () => author.redirects.list({ ...input, cursor: list.cursor }));
  assert.notDeepEqual(list.rows, second.rows);
  const addresses = Array(500).fill(['/archive/99', '/archive/99/']).flat();
  const batch = await read('batch', 2200, () => author.redirects.testBatch({ site, channel: 'live', addresses }));
  assert.ok(batch.answers.every(({ destination }) => destination === '/new'));
  const options = { site, expect: { live, preview }, unpublish: true, pages: ['new'], limit: 3 };
  const review = await read('review', 400000, () => author.redirects.review(options));
  assert.equal(review.omitted, 99000);
  assert.equal(review.rows.length, 3);
  assert.ok(review.cursor);
  const plan = await read('rollback comparison', 200000, () =>
    author.channels.rollbackChanges({ site, before: live, limit: 3 }),
  );
  assert.equal(plan.redirects.total, 100000);
  assert.equal(plan.redirects.rows.length, 3);
  assert.ok(plan.redirects.cursor);
});
