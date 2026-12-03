// Published-history chain walking (review round 2, finding 2): reads are
// bounded by the requested page or target, a missing/corrupt old record
// never denies newer releases that are provable on their own, and cycles are
// detected without repeated reads. Synthetic stores, no network.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HistoryUnavailable, SiteHistory } from '../../dist/history/chain.js';

const id = (n) => `sr_${n.toString(16).padStart(32, '0')}`;
const at = (n) => new Date(Date.parse('2026-01-01T00:00:00Z') + n * 60_000).toISOString();

/** A chain of `n` releases (1 = first), head = n. `parentOf` / `missing` / `corrupt` alter it. */
function chainStore(n, { parentOf = (k) => (k > 1 ? id(k - 1) : null), missing = new Set(), corrupt = new Set(), extra = {} } = {}) {
  const counts = { reads: 0, keys: [] };
  const store = {
    async get(key) {
      counts.reads += 1;
      counts.keys.push(key);
      if (key === 'refs/live.json') return ok({ site_release: id(n), generation: n, committed_at: at(n) });
      if (Object.hasOwn(extra, key)) return ok(extra[key]);
      const match = /^site-releases\/sr_([0-9a-f]{32})\.json$/.exec(key);
      if (!match) return { status: 'missing' };
      const k = parseInt(match[1], 16);
      if (k < 1 || k > n || missing.has(k)) return { status: 'missing' };
      if (corrupt.has(k)) return { status: 'ok', body: Buffer.from('{not json'), token: 't', contentType: null };
      return ok({ site: 'hist', parent: parentOf(k), content_release: 'cr_a', code_release: 'cd_a', created_at: at(k), operation: { kind: 'content_publish', id: `op_${k}`, pages: [] } });
    },
  };
  return { store, counts };
}
const ok = (value) => ({ status: 'ok', body: Buffer.from(JSON.stringify(value)), token: 't', contentType: 'application/json' });

test('a long chain: reads are bounded by the page, not the history length', async () => {
  const { store, counts } = chainStore(200);
  const history = new SiteHistory({ site: 'hist', store });
  const first = await history.page({ limit: 2 });
  assert.deepEqual(first.entries.map((e) => e.release), [id(200), id(199)]);
  assert.equal(first.next, id(199));
  assert.ok(counts.reads <= 4, `first page read ${counts.reads} objects (ref + 3 records at most)`);
  const before = counts.reads;
  const second = await history.page({ cursor: first.next, limit: 2 });
  assert.deepEqual(second.entries.map((e) => e.release), [id(198), id(197)]);
  assert.ok(counts.reads - before <= 3, `second page read ${counts.reads - before}`);
  assert.equal(second.entries[0].liveUntil, at(199), 'child links / go-live ends are kept across pages');
  // The current release and a recent one open without walking the chain.
  const reads = counts.reads;
  assert.equal((await history.entry(id(200))).current, true);
  assert.ok((await history.entry(id(198))));
  assert.ok(counts.reads - reads <= 2, 'only the ref is re-read');
  // Time selection stops at the first match.
  const t = counts.reads;
  assert.equal((await new SiteHistory({ site: 'hist', store }).liveAt(new Date(at(195)))).entry.release, id(195));
  assert.ok(counts.reads - t <= 52, `liveAt read ${counts.reads - t} (one page of 50 + ref)`);
});

test('a missing oldest record: latest opens, recent list renders, the break is reported where it is', async () => {
  const { store } = chainStore(200, { missing: new Set([1]) });
  const history = new SiteHistory({ site: 'hist', store });
  assert.equal((await history.entry(id(200))).release, id(200));
  const recent = await history.page({ limit: 5 });
  assert.equal(recent.entries.length, 5);
  assert.equal(recent.incomplete, null);
  assert.equal((await history.liveAt(new Date(at(150)))).entry.release, id(150));
  // Walking to the end reaches the break: entries above it are still returned, with the problem.
  let cursor = null;
  let last;
  do {
    last = await history.page({ cursor, limit: 50 });
    cursor = last.next;
  } while (cursor);
  assert.equal(last.entries.at(-1).release, id(2));
  assert.match(last.incomplete, /Older history could not be read: site release sr_0+1 on the committed chain is missing/);
  await assert.rejects(history.liveAt(new Date('2025-01-01T00:00:00Z')), HistoryUnavailable, 'a time below the break cannot be answered');
});

test('a corrupt record in the middle: newer releases stay usable', async () => {
  const { store } = chainStore(20, { corrupt: new Set([10]) });
  const history = new SiteHistory({ site: 'hist', store });
  assert.ok(await history.entry(id(20)));
  assert.ok(await history.entry(id(11)));
  const all = await history.page({ limit: 50 });
  assert.deepEqual(all.entries.map((e) => e.release), Array.from({ length: 10 }, (_, i) => id(20 - i)));
  assert.match(all.incomplete, /not valid JSON/);
});

test('a cycle is detected once, without repeated reads', async () => {
  const { store, counts } = chainStore(10, { parentOf: (k) => (k === 3 ? id(8) : k > 1 ? id(k - 1) : null) });
  const history = new SiteHistory({ site: 'hist', store });
  const page = await history.page({ limit: 50 });
  assert.match(page.incomplete, /cycle at sr_0+8/);
  assert.equal(page.entries.length, 8);
  assert.ok(counts.reads <= 10, `read ${counts.reads}`);
});

test('guessed and unpublished IDs are refused with bounded reads', async () => {
  const orphan = id(0xabc);
  const extra = {
    [`site-releases/${orphan}.json`]: { site: 'hist', parent: id(150), content_release: 'cr_x', code_release: 'cd_x', created_at: at(150) + '', operation: { kind: 'content_publish', id: 'op_x', pages: [] } },
  };
  const { store, counts } = chainStore(200, { extra });
  const history = new SiteHistory({ site: 'hist', store });
  assert.equal(await history.entry(`sr_${'f'.repeat(32)}`), null);
  assert.ok(counts.reads <= 4, `guessed id: ${counts.reads} reads`);
  const before = counts.reads;
  assert.equal(await history.entry(orphan), null, 'a prepared-but-uncommitted record is not history');
  assert.ok(counts.reads - before <= 55, `orphan: ${counts.reads - before} reads (down to its prepare time only)`);
  assert.equal(await history.isPublished(id(1)), true, 'an old real release is still found');
});
