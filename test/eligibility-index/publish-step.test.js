// The publisher's eligibility step, case by case (design §6.3 to §6.6): the parent precedence table, the
// bounded catch-up and its three bounds, a broken inherited index, overflow and the near-limit warning.
// Never partial: whatever cannot be completed gives a field without a root, or no field.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildEligibilityIndex, buildHeadRecord } from '@foliwake/release-formats/eligibility';

import { SITE, randomHex, seeded } from './helpers.js';
import { history, tamperable } from './history.js';
import { assertIndexMatchesWalk, getJson, newCodeId, readIndex, walkSets } from './store-helpers.js';

const random = seeded(5);
const media = (count = 1, prefix = '') =>
  Array.from({ length: count }, () => `media/${prefix}${randomHex(random, 64 - prefix.length)}.png`);
const keyOf = (digest) => `eligibility/sha256/${digest.slice('sha256:'.length)}`;
const codes = (written) => (written.intent.eligibility_warnings ?? []).map((warning) => warning.code);

/** A live history: an indexed first release, then `legacy` releases of an older publisher. */
async function withLegacy(store, legacy, options = {}) {
  const chain = history(store, 'live', options);
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(2) });
  for (let at = 0; at < legacy; at += 1) await chain.commit({ media: media(1), legacy: true });
  return chain;
}

/** What backfill writes for a release: the canonical index of its walked sets and its head record. */
async function writeHead(store, channel, id, epoch) {
  const built = buildEligibilityIndex({ site: SITE, channel, sets: await walkSets(store, channel, id) });
  for (const piece of [...built.shards, built.root]) await store.putCreateOnly(keyOf(piece.digest), piece.bytes);
  const bytes = buildHeadRecord({ site: SITE, channel, siteRelease: id, root: built.root.digest, epoch });
  await store.putCreateOnly(`eligibility/heads/${id}.json`, bytes);
  return built.root.digest;
}

test('catch-up within its bound: 31 releases of an older publisher, then an indexed release', async () => {
  const store = tamperable();
  const chain = await withLegacy(store, 31);
  const written = await chain.commit({ media: media(1) });
  assert.equal(written.record.eligibility.epoch, 0);
  await assertIndexMatchesWalk(store, 'live', written.id);
});

test('catch-up past the release bound writes no field and names the backfill command', async () => {
  const store = tamperable();
  const chain = await withLegacy(store, 33);
  const indexKeys = () => store.keys().filter((key) => key.startsWith('eligibility/')).length;
  const before = indexKeys();
  const written = await chain.commit({ media: media(1) });
  assert.equal(written.record.eligibility, undefined, 'unknown lineage: no field, never a partial root');
  assert.deepEqual(codes(written), ['ELIGIBILITY_CATCH_UP_INCOMPLETE']);
  assert.match(written.intent.eligibility_warnings[0].message, /foliwake eligibility backfill/);
  assert.equal(indexKeys(), before, 'nothing of the index is written');
});

test('catch-up to the first release when no release carries a summary: epoch 0', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
  for (let at = 0; at < 5; at += 1) await chain.commit({ media: media(2), legacy: true });
  const written = await chain.commit({ media: media(1) });
  assert.deepEqual(Object.keys(written.record.eligibility).sort(), ['epoch', 'root']);
  assert.equal(written.record.eligibility.epoch, 0);
  await assertIndexMatchesWalk(store, 'live', written.id);
});

test('catch-up past the byte bound or the time bound writes no field', async () => {
  const bytes = tamperable();
  const small = await withLegacy(bytes, 4, { bounds: { releases: 32, bytes: 1500, ms: 30_000 } });
  const byBytes = await small.commit({ media: media(1) });
  assert.equal(byBytes.record.eligibility, undefined);
  assert.match(byBytes.intent.eligibility_warnings[0].message, /record bytes/);

  let now = 0;
  const slow = tamperable();
  const late = await withLegacy(slow, 4, { nowMs: () => (now += 20_000) });
  const byTime = await late.commit({ media: media(1) });
  assert.equal(byTime.record.eligibility, undefined);
  assert.match(byTime.intent.eligibility_warnings[0].message, /time bound/);
});

test('catch-up that meets an unreadable record writes no field', async () => {
  const store = tamperable();
  const chain = await withLegacy(store, 3);
  store.hide(`site-releases/${chain.releases[1].id}.json`);
  const written = await chain.commit({ media: media(1) });
  assert.equal(written.record.eligibility, undefined);
  assert.match(written.intent.eligibility_warnings[0].message, /missing/);
});

test('catch-up meets a rootless summary: records only, its epoch; past a bound, rootless', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(1) });
  await chain.commit({ media: media(1), legacy: true, extra: { eligibility: { epoch: 2, unindexed: 'overflow' } } });
  await chain.commit({ media: media(1), legacy: true });
  const written = await chain.commit({ media: media(1) });
  assert.equal(written.record.eligibility.epoch, 2, 'the epoch of the summary met');
  await assertIndexMatchesWalk(store, 'live', written.id);

  const bounded = tamperable();
  const short = history(bounded, 'live', { bounds: { releases: 2, bytes: 1 << 26, ms: 30_000 } });
  await short.commit({ code: newCodeId(), kind: 'code_release', media: media(1) });
  await short.commit({ media: media(1), legacy: true });
  await short.commit({ media: media(1), legacy: true, extra: { eligibility: { epoch: 2, unindexed: 'overflow' } } });
  await short.commit({ media: media(1), legacy: true });
  const cut = await short.commit({ media: media(1) });
  assert.deepEqual(cut.record.eligibility, { epoch: 2, unindexed: 'overflow' }, 'rootless, with the epoch met');
});

test('catch-up meets a malformed field: no field (unknown lineage)', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release' });
  await chain.commit({ media: media(1), legacy: true, extra: { eligibility: { epoch: 1 } } });
  await chain.commit({ media: media(1), legacy: true });
  const written = await chain.commit({ media: media(1) });
  assert.equal(written.record.eligibility, undefined);
  assert.deepEqual(codes(written), ['ELIGIBILITY_PARENT_MALFORMED']);
});

test('precedence: a rootless parent with a head record of the same epoch builds on its root', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(1) });
  const damaged = await chain.commit({
    media: media(1),
    legacy: true,
    extra: { eligibility: { epoch: 3, unindexed: 'damaged_base' } },
  });
  await writeHead(store, 'live', damaged.id, 3);
  const written = await chain.commit({ media: media(1) });
  assert.equal(written.record.eligibility.epoch, 3);
  assert.ok(written.record.eligibility.root, 'the way back from damaged_base');
  await assertIndexMatchesWalk(store, 'live', written.id);
});

test('precedence: a rootless parent without a head record is copied; one of another epoch is refused', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release' });
  const rootless = { eligibility: { epoch: 4, unindexed: 'overflow' } };
  await chain.commit({ media: media(1), legacy: true, extra: rootless });
  const keysBefore = store.keys().length;
  const copied = await chain.commit({ media: media(1) });
  assert.deepEqual(copied.record.eligibility, { epoch: 4, unindexed: 'overflow' });
  assert.deepEqual(codes(copied), ['ELIGIBILITY_UNINDEXED']);
  assert.ok(store.keys().filter((key) => key.startsWith('eligibility/')).length <= keysBefore, 'no index written');

  await writeHead(store, 'live', copied.id, 5);
  const refused = await chain.commit({ media: media(1) });
  assert.deepEqual(refused.record.eligibility, { epoch: 4, unindexed: 'overflow' });
  assert.deepEqual(codes(refused), ['ELIGIBILITY_HEAD_REFUSED', 'ELIGIBILITY_UNINDEXED']);
});

test('precedence: a fieldless parent with a head record takes its root and epoch', async () => {
  const store = tamperable();
  const chain = await withLegacy(store, 40);
  await writeHead(store, 'live', chain.head(), 6);
  const written = await chain.commit({ media: media(1) });
  assert.equal(written.record.eligibility.epoch, 6, 'no catch-up past the bound: the head record is the base');
  await assertIndexMatchesWalk(store, 'live', written.id);
});

test('precedence: a head record never overrides a field root (Q10); a malformed field gives none', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(2) });
  const indexed = await chain.commit({ media: media(1) });
  const empty = buildEligibilityIndex({ site: SITE, channel: 'live', sets: { code: [], media: [] } });
  await store.putCreateOnly(keyOf(empty.root.digest), empty.root.bytes);
  const head = buildHeadRecord({
    site: SITE,
    channel: 'live',
    siteRelease: indexed.id,
    root: empty.root.digest,
    epoch: 0,
  });
  await store.putCreateOnly(`eligibility/heads/${indexed.id}.json`, head);
  const written = await chain.commit({ media: media(1) });
  await assertIndexMatchesWalk(store, 'live', written.id);

  await chain.commit({ media: media(1), legacy: true, extra: { eligibility: { epoch: 0, root: 'sha256:xyz' } } });
  const after = await chain.commit({ media: media(1) });
  assert.equal(after.record.eligibility, undefined);
  assert.deepEqual(codes(after), ['ELIGIBILITY_PARENT_MALFORMED']);
});

test('broken base: a missing touched shard is rebuilt from records and uploaded again', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(3) });
  const parent = await chain.commit({ media: media(2) });
  const root = await readIndex(store, 'live', parent.record.eligibility.root);
  store.hide(keyOf(root.root.sets.media.shards[0]));
  const written = await chain.commit({ media: media(1) });
  assert.deepEqual(codes(written), ['ELIGIBILITY_INDEX_DAMAGED']);
  await assertIndexMatchesWalk(store, 'live', written.id);
});

test('broken base: other bytes under a shard key the rebuilt layout names again: no root, an alarm', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(3) });
  const parent = await chain.commit({ media: media(2) });
  const shard = (await readIndex(store, 'live', parent.record.eligibility.root)).root.sets.media.shards[0];
  store.replace(keyOf(shard), '{"schema":"eligibility-shard/1"}');
  // Nothing new: the base root is named and the damaged shard is not read.
  const same = await chain.commit({ media: chain.releases.at(-1).media });
  assert.deepEqual(same.record.eligibility, parent.record.eligibility);
  // Older members again (a rollback's content): the shard is read, refused, and the rebuilt set is the same
  // set, so its layout names the same digest, whose key holds other bytes. Create-only cannot fix that.
  const again = await chain.commit({ media: chain.releases[0].media });
  assert.deepEqual(again.record.eligibility, { epoch: 0, unindexed: 'damaged_base' });
  assert.deepEqual(codes(again), ['ELIGIBILITY_INDEX_DAMAGED', 'ELIGIBILITY_INDEX_CONFLICT']);
  // New members give a layout without that digest: the field has a root again.
  const fresh = await chain.commit({ parent: same.id, media: media(1) });
  assert.ok(fresh.record.eligibility.root);
  await assertIndexMatchesWalk(store, 'live', fresh.id);
});

test('broken base: a missing root is rebuilt; past the bound the release is rootless damaged_base', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(1) });
  const parent = await chain.commit({ media: media(1) });
  store.hide(keyOf(parent.record.eligibility.root));
  const rebuilt = await chain.commit({ media: media(1) });
  await assertIndexMatchesWalk(store, 'live', rebuilt.id);

  const bounded = tamperable();
  const long = history(bounded, 'live', { bounds: { releases: 3, bytes: 1 << 26, ms: 30_000 } });
  await long.commit({ code: newCodeId(), kind: 'code_release' });
  for (let at = 0; at < 4; at += 1) await long.commit({ media: media(1) });
  bounded.hide(keyOf(long.releases.at(-1).record.eligibility.root));
  const cut = await long.commit({ media: media(1) });
  assert.deepEqual(cut.record.eligibility, { epoch: 0, unindexed: 'damaged_base' });
  assert.match(cut.intent.eligibility_warnings[0].message, /foliwake eligibility backfill/);
});

test('broken base: a damaged shard the publish does not touch is not detected by it', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(2) });
  const parent = await chain.commit({ media: [...chain.releases.at(-1).media, ...media(1)] });
  const codeShard = (await readIndex(store, 'live', parent.record.eligibility.root)).root.sets.code.shards[0];
  store.replace(keyOf(codeShard), '{}');
  const written = await chain.commit({ media: [...chain.releases.at(-1).media, ...media(1)] });
  assert.ok(written.record.eligibility.root, 'the publish succeeds with a root');
  assert.equal(codes(written).length, 0);
  await assert.rejects(readIndex(store, 'live', written.record.eligibility.root), /code\/0/);
});

test('overflow: no layout fits: { epoch, unindexed: overflow }; the next release copies it', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(2) });
  const skewed = media(3700, 'abcd');
  const over = await chain.commit({ media: skewed });
  assert.deepEqual(over.record.eligibility, { epoch: 0, unindexed: 'overflow' });
  assert.deepEqual(codes(over), ['ELIGIBILITY_INDEX_OVERFLOW']);
  const next = await chain.commit({ media: media(1) });
  assert.deepEqual(next.record.eligibility, { epoch: 0, unindexed: 'overflow' }, 'sets only grow: no root again');
});

test('near limit: a set whose largest shard passes half its ceiling at 13 bits is reported, and indexed', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release' });
  const written = await chain.commit({ media: media(1850, 'beef') });
  assert.ok(written.record.eligibility.root);
  assert.deepEqual(codes(written), ['ELIGIBILITY_INDEX_NEAR_LIMIT']);
  await assertIndexMatchesWalk(store, 'live', written.id);
});

test('no index object is written when the sets do not change (unpublish, rollback): the base root', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(2) });
  const full = await chain.commit({ media: [...chain.releases.at(-1).media, ...media(2)] });
  const before = store.log.filter(([op]) => op === 'putCreateOnly').length;
  const unpublished = await chain.commit({ media: chain.releases.at(-1).media.slice(1), kind: 'unpublish' });
  assert.equal(unpublished.record.eligibility.root, full.record.eligibility.root);
  const written = store.log
    .filter(([op]) => op === 'putCreateOnly')
    .slice(before)
    .map(([, key]) => key);
  assert.ok(!written.some((key) => key.startsWith('eligibility/')), `no index object: ${written.join(', ')}`);
  const head = await getJson(store, `site-releases/${unpublished.id}.json`);
  assert.equal(head.eligibility.root, full.record.eligibility.root);
});
