// The catch-up's bounds and the parent filter: no root is accepted past the
// deadline (a late read, a late rebuild, a slow summary merge, a late build); record bytes are reserved from the
// store's size before an eager store reads them, and a store that cannot say a size is not walked; a malformed
// starting release or a record canonical JSON refuses is unreadable; the parent's own media hide a candidate
// only when its content record is exactly the parent's; a content release read once is not read again.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { withinDeadline } from '../../dist/publish/eligibility-plan-parts.js';
import { randomHex, seeded } from './helpers.js';
import { history, slowOn, stepOver, tamperable } from './history.js';
import { newCodeId, newSrId, putSiteRelease, readIndex, siteRelease } from './store-helpers.js';

const random = seeded(23);
const media = (count = 1) => Array.from({ length: count }, () => `media/${randomHex(random, 64)}.png`);
const keyOf = (digest) => `eligibility/sha256/${digest.slice('sha256:'.length)}`;
const EPOCH_7 = { eligibility: { epoch: 7, unindexed: 'overflow' } };

/** A history whose catch-up reads of `match` take 40 s once armed. */
function slowHistory(match) {
  const clock = { now: 0 };
  const store = slowOn(tamperable(), clock, match);
  return { clock, store, chain: history(store, 'live', { nowMs: () => clock.now }) };
}

test('a late content read: the catch-up gives no root', async () => {
  const { clock, chain } = slowHistory((key) => key.startsWith('content-releases/'));
  await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
  for (let at = 0; at < 3; at += 1) await chain.commit({ media: media(1), legacy: true });
  clock.armed = true;
  const written = await chain.commit({ media: media(1) });
  assert.equal(written.record.eligibility, undefined);
  assert.match(written.intent.eligibility_warnings[0].message, /time bound/);
});

test('a late rebuild gives { epoch, unindexed: damaged_base }', async () => {
  const { clock, store, chain } = slowHistory((key) => key.startsWith('content-releases/'));
  await chain.commit({ code: newCodeId(), kind: 'code_release' });
  const parent = await chain.commit({ media: media(1) });
  store.hide(keyOf(parent.record.eligibility.root));
  clock.armed = true;
  const written = await chain.commit({ media: media(1) });
  assert.deepEqual(written.record.eligibility, { epoch: 0, unindexed: 'damaged_base' });
});

test('a slow summary merge gives { epoch, unindexed: damaged_base }', async () => {
  const { clock, chain } = slowHistory((key) => key.startsWith('eligibility/sha256/'));
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(1) });
  await chain.commit({ media: media(1), legacy: true });
  clock.armed = true;
  const written = await chain.commit({ media: media(1) });
  assert.deepEqual(written.record.eligibility, { epoch: 0, unindexed: 'damaged_base' });
});

test('a plan finished after the deadline is not accepted with a root', () => {
  const plan = { field: { epoch: 3, root: `sha256:${'a'.repeat(64)}` }, pieces: [{}], warnings: [] };
  const budget = { deadline: 10, nowMs: () => 11 };
  assert.deepEqual(withinDeadline(plan, budget).field, { epoch: 3, unindexed: 'damaged_base' });
  assert.equal(withinDeadline(plan, { deadline: 10, nowMs: () => 10 }), plan);
});

/** A store that reads every object whole when it is opened (as the SQLite store does), counting the bytes. */
function eager(base) {
  const consumed = { bytes: 0 };
  const isRecord = (key) => /^(site|content)-releases\//.test(key);
  const count = (key, result) => {
    if (result.status === 'ok' && isRecord(key)) consumed.bytes += result.body.byteLength;
    return result;
  };
  const store = {
    ...base,
    kind: base.kind,
    log: base.log,
    keys: () => base.keys(),
    get: async (key) => count(key, await base.get(key)),
    async getStream(key) {
      const got = count(key, await base.get(key));
      if (got.status !== 'ok') return got;
      const stream = new ReadableStream({ start: (c) => (c.enqueue(got.body), c.close()) });
      return { status: 'ok', stream, size: got.body.byteLength, token: null, contentRange: null, contentType: null };
    },
  };
  return { store, consumed };
}

test('an eager store is never asked for record bytes beyond the budget; without a size, no walk', async () => {
  const base = tamperable();
  const chain = history(base, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
  for (let at = 0; at < 6; at += 1) await chain.commit({ media: media(40), legacy: true });
  const code = chain.releases[0].record.code_release;
  const { store, consumed } = eager(base);
  const bounded = history(store, 'live', { bounds: { releases: 32, bytes: 6000, ms: 30_000 } });
  const written = await bounded.commit({ parent: chain.head(), code, media: media(1) });
  assert.equal(written.record.eligibility, undefined);
  assert.ok(consumed.bytes <= 6000, `the store read ${consumed.bytes} bytes of records, bound 6000`);

  const sizeless = { ...eager(base).store, head: undefined };
  const unbounded = await history(sizeless, 'live').commit({ parent: chain.head(), code, media: media(1) });
  assert.equal(unbounded.record.eligibility, undefined);
  assert.match(unbounded.intent.eligibility_warnings[0].message, /cannot be bounded/);
});

test('a malformed starting release, or a record canonical JSON refuses, is unreadable', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
  const content = chain.releases[0].record.content_release;
  const bad = newSrId();
  await putSiteRelease(store, 'live', bad, siteRelease({ parent: chain.head(), content, code: null }));
  const fromBad = await history(store, 'live').commit({ parent: bad, code: newCodeId(), media: media(1) });
  assert.equal(fromBad.record.eligibility, undefined);
  assert.match(fromBad.intent.eligibility_warnings[0].message, /no valid code release/);

  await chain.commit({ media: media(1), legacy: true, extra: EPOCH_7 });
  const bytes = Buffer.from('{"entries":{},"html_contract":0.5,"schema":"content-release/1"}');
  const floatId = `cr_${createHash('sha256').update(bytes).digest('hex')}`;
  await store.putCreateOnly(`content-releases/${floatId}.json`, bytes);
  const floating = newSrId();
  const record = siteRelease({ parent: chain.head(), content: floatId, code: chain.releases[0].record.code_release });
  await putSiteRelease(store, 'live', floating, record);
  const kept = await history(store, 'live').commit({ parent: floating, code: record.code_release, media: media(1) });
  assert.deepEqual(kept.record.eligibility, { epoch: 7, unindexed: 'damaged_base' });
});

test("the parent's media hide a candidate only when its content record is exactly the parent's", async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release' });
  const parent = await chain.commit({ media: [] });
  const added = media(1)[0];
  const entries = { '/x': { page_id: 'x', body: 'sha256:00', metadata: {}, media: [added] } };
  const forged = { schema: 'content-release/1', html_contract: 2, entries };
  const { attachEligibility } = stepOver(store);
  const record = siteRelease({
    parent: parent.id,
    content: parent.record.content_release,
    code: parent.record.code_release,
  });
  await attachEligibility({}, record, {
    channel: 'live',
    parent: { id: parent.id, record: parent.record, content: forged },
    entries,
  });
  const sets = (await readIndex(store, 'live', record.eligibility.root)).sets;
  assert.ok(sets.media.includes(added.slice('media/'.length)), 'the new key is merged, not filtered out');
});

test('a content release read before an unusable summary is not read again: an exact byte budget suffices', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  const first = await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true, media: media(1) });
  const shared = media(30);
  const summary = await chain.commit({
    media: shared,
    legacy: true,
    extra: { eligibility: { epoch: 2, unindexed: 'overflow' } },
  });
  const repeat = await chain.commit({ media: shared, legacy: true });
  const size = async (key) => (await store.head(key)).size;
  const contentKey = (sr) => `content-releases/${sr.record.content_release}.json`;
  const exact =
    (await size(`site-releases/${summary.id}.json`)) +
    (await size(`site-releases/${first.id}.json`)) +
    (await size(contentKey(summary))) +
    (await size(contentKey(first)));
  const code = first.record.code_release;
  const bounded = history(store, 'live', { bounds: { releases: 32, bytes: exact, ms: 30_000 } });
  const written = await bounded.commit({ parent: repeat.id, code, media: media(1) });
  assert.equal(written.record.eligibility.epoch, 2);
  assert.ok(written.record.eligibility.root, JSON.stringify(written.intent));
});
