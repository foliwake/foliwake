// `foliwake eligibility backfill` and `verify` (src/eligibility): backfill writes a head record from the whole
// history, create-only, never partial, under the storage-move fence, following a moving head for a bounded number
// of passes; the next publish builds on it. Verify reads the whole history and every piece and reports wrong
// positives, wrong negatives and missing pieces.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { buildEligibilityIndex } from '@foliwake/release-formats/eligibility';

import { backfillEligibility } from '../../dist/eligibility/backfill.js';
import { fencedWrites } from '../../dist/eligibility/fence.js';
import { verifyEligibility } from '../../dist/eligibility/verify.js';
import { SITE, randomHex, seeded } from './helpers.js';
import { history, tamperable } from './history.js';
import { assertIndexMatchesWalk, getJson, newCodeId, walkSets } from './store-helpers.js';

const random = seeded(31);
const media = (count = 1) => Array.from({ length: count }, () => `media/${randomHex(random, 64)}.png`);
const keyOf = (digest) => `eligibility/sha256/${digest.slice('sha256:'.length)}`;
const headKey = (id) => `eligibility/heads/${id}.json`;
const direct = (writes) => writes();
const temps = [];
after(() => Promise.all(temps.map((dir) => rm(dir, { recursive: true, force: true }))));

/** Points the channel's reference at `id` (the history helper writes no reference). */
function setHead(store, id, channel = 'live') {
  store.replace(`refs/${channel}.json`, JSON.stringify({ schema: 'site-ref/1', site_release: id }));
}

/** A live history written by an older publisher: no release carries a field. */
async function unindexed(releases = 4) {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
  for (let at = 0; at < releases; at += 1) await chain.commit({ media: media(2), legacy: true });
  setHead(store, chain.head());
  return { store, chain };
}

const backfill = (store, extra = {}) =>
  backfillEligibility({ store, site: SITE, channel: 'live', fenced: direct, ...extra });
const verify = (store, channel = 'live') => verifyEligibility({ store, site: SITE, channel });

test('backfill writes the head record of the history; again, the same bytes; verify passes', async () => {
  const { store, chain } = await unindexed(40);
  const first = await backfill(store);
  assert.equal(first.state, 'written');
  assert.equal(first.head, chain.head());
  const record = await getJson(store, headKey(chain.head()));
  assert.equal(record.root, first.root);
  assert.equal(record.epoch, 0);
  const expected = buildEligibilityIndex({
    site: SITE,
    channel: 'live',
    sets: await walkSets(store, 'live', chain.head()),
  });
  assert.equal(first.root, expected.root.digest, 'the canonical root of the whole history');
  assert.equal((await backfill(store)).root, first.root, 'idempotent: create-only writes of the same bytes');
  const report = await verify(store);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.source, 'head_record');
});

test('a rootless head, backfill, then a publish: { epoch, root } again, every member kept', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(1) });
  await chain.commit({ media: media(1) });
  await chain.commit({
    media: media(1),
    legacy: true,
    extra: { eligibility: { epoch: 0, unindexed: 'damaged_base' } },
  });
  setHead(store, chain.head());
  assert.equal((await backfill(store)).state, 'written');
  const added = media(1);
  const next = await chain.commit({ media: added });
  assert.equal(next.record.eligibility.epoch, 0);
  assert.ok(next.record.eligibility.root);
  await assertIndexMatchesWalk(store, 'live', next.id);
});

test('a head that moves during the run: the next pass reuses the sets it reaches, or reads everything', async () => {
  const { store, chain } = await unindexed(3);
  let moves = 1;
  const moving = async (writes) => {
    const done = await writes();
    if (moves-- > 0) {
      await chain.commit({ media: media(1), legacy: true });
      setHead(store, chain.head());
    }
    return done;
  };
  const moved = await backfill(store, { fenced: moving });
  assert.equal(moved.state, 'written');
  assert.equal(moved.head, chain.head());
  assert.equal((await verify(store)).ok, true);

  // A fork that does not reach the release indexed before (a restored store): everything is read again.
  const forkParent = chain.releases.at(-3).id;
  const fork = await chain.commit({ parent: forkParent, media: media(1), legacy: true });
  setHead(store, fork.id);
  assert.equal((await backfill(store)).state, 'written');
  assert.equal((await verify(store)).ok, true);
});

test('a head that keeps moving: at most the given passes, then a lag report', async () => {
  const { store, chain } = await unindexed(2);
  const always = async (writes) => {
    const done = await writes();
    await chain.commit({ media: media(1), legacy: true });
    setHead(store, chain.head());
    return done;
  };
  const report = await backfill(store, { fenced: always, maxPasses: 2 });
  assert.equal(report.state, 'lagging');
  assert.ok(report.behind >= 1);
});

test('never partial: unreadable, conflicting, overflowing or malformed history writes no head record', async () => {
  const missing = await unindexed(3);
  missing.store.hide(`content-releases/${missing.chain.releases[1].record.content_release}.json`);
  await assert.rejects(backfill(missing.store), { code: 'ELIGIBILITY_HISTORY_INCOMPLETE' });
  assert.ok(!missing.store.keys().some((key) => key.startsWith('eligibility/heads/')));

  const conflict = await unindexed(2);
  await conflict.store.putCreateOnly(headKey(conflict.chain.head()), Buffer.from('{"other":"bytes"}'));
  await assert.rejects(backfill(conflict.store), { code: 'ELIGIBILITY_HEAD_CONFLICT' });

  const big = tamperable();
  const skewed = history(big, 'live');
  await skewed.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
  await skewed.commit({
    media: Array.from({ length: 3700 }, () => `media/abcd${randomHex(random, 60)}.png`),
    legacy: true,
  });
  setHead(big, skewed.head());
  await assert.rejects(backfill(big), { code: 'ELIGIBILITY_INDEX_OVERFLOW' });
  assert.ok(!big.keys().some((key) => key.startsWith('eligibility/')));

  const malformed = await unindexed(1);
  await malformed.chain.commit({ media: media(1), legacy: true, extra: { eligibility: { epoch: 'x' } } });
  await malformed.chain.commit({ media: media(1), legacy: true });
  setHead(malformed.store, malformed.chain.head());
  await assert.rejects(backfill(malformed.store), { code: 'ELIGIBILITY_FIELD_MALFORMED' });
});

test('a head that names its root needs no backfill', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(1) });
  setHead(store, chain.head());
  const report = await backfill(store);
  assert.equal(report.state, 'already_indexed');
  assert.equal(report.root, chain.releases[0].record.eligibility.root);
  assert.equal((await verify(store)).source, 'field');
});

test('the storage-move fence: a site whose state is bound to other storage writes nothing', async () => {
  const { store } = await unindexed(2);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-eligibility-fence-'));
  temps.push(stateDir);
  await mkdir(stateDir, { recursive: true });
  const binding = {
    schema: 'site-state-binding/1',
    site: SITE,
    storage_target: 'http://new/bucket',
    created_at: 'x',
    adopted: false,
  };
  await writeFile(path.join(stateDir, 'site-binding.json'), JSON.stringify(binding));
  const site = { id: SITE, stateDir, storageTarget: 'http://old/bucket', dbPath: path.join(stateDir, 'state.sqlite') };
  await assert.rejects(backfill(store, { fenced: fencedWrites(site, 'eligibility backfill') }), {
    code: 'SITE_STATE_CONFLICT',
  });
  assert.ok(!store.keys().some((key) => key.startsWith('eligibility/')), 'nothing was written to the old storage');
});

test('verify: a missing shard the root still names, extra and missing members, an incomplete history', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(3) });
  const head = await chain.commit({ media: media(2) });
  setHead(store, head.id);
  assert.equal((await verify(store)).ok, true);

  const root = await getJson(store, keyOf(head.record.eligibility.root));
  store.hide(keyOf(root.sets.media.shards[0]));
  const missingShard = await verify(store);
  assert.equal(missingShard.ok, false);
  assert.ok(missingShard.problems.some((item) => item.code === 'ELIGIBILITY_SHARD_DAMAGED'));

  const sets = await walkSets(store, 'live', head.id);
  const extra = `${randomHex(random, 64)}.png`;
  const wrong = buildEligibilityIndex({
    site: SITE,
    channel: 'live',
    sets: { ...sets, media: [...sets.media.slice(1), extra] },
  });
  for (const piece of [...wrong.shards, wrong.root]) await store.putCreateOnly(keyOf(piece.digest), piece.bytes);
  const forged = await chain.commit({
    media: [],
    legacy: true,
    extra: { eligibility: { epoch: 0, root: wrong.root.digest } },
  });
  setHead(store, forged.id);
  const report = await verify(store);
  const media_ = report.differences.find((item) => item.set === 'media');
  assert.deepEqual(media_.extra.first, [extra], 'the wrong positive is named');
  assert.equal(media_.missing.count, 1, 'and the wrong negative');
  assert.ok(report.problems.some((item) => item.code === 'ELIGIBILITY_NOT_CANONICAL'));

  store.hide(`site-releases/${chain.releases[0].id}.json`);
  const incomplete = await verify(store);
  assert.equal(incomplete.ok, false);
  assert.ok(incomplete.problems.some((item) => item.code === 'ELIGIBILITY_HISTORY_INCOMPLETE'));
});
