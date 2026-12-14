// `foliwake eligibility backfill` and `verify` (src/eligibility): backfill writes a head record from the whole
// history, create-only, never partial, under the storage-move fence, following a moving head for a bounded number
// of passes; the next publish builds on it. Verify reads the whole history and every piece and reports wrong
// positives, wrong negatives and missing pieces.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { buildEligibilityIndex, buildHeadRecord, eligibilityHeadKey } from '@foliwake/release-formats/eligibility';

import { backfillEligibility } from '../../dist/eligibility/backfill.js';
import { fencedWrites } from '../../dist/eligibility/fence.js';
import { storeAdoption } from '../../dist/eligibility/site.js';
import { verifyEligibility } from '../../dist/eligibility/verify.js';
import { SITE, randomHex, seeded } from './helpers.js';
import { history, tamperable } from './history.js';
import { assertIndexMatchesWalk, getJson, newCodeId, readIndex, walkSets } from './store-helpers.js';

const random = seeded(31);
const media = (count = 1) => Array.from({ length: count }, () => `media/${randomHex(random, 64)}.png`);
const keyOf = (digest) => `eligibility/sha256/${digest.slice('sha256:'.length)}`;
const headKey = (id) => `eligibility/heads/${id}.json`;
const direct = (writes) => writes();
const temps = [];
after(() => Promise.all(temps.map((dir) => rm(dir, { recursive: true, force: true }))));

/** Points the channel's reference at `id` (the history helper writes no reference). */
function setHead(store, id, channel = 'live') {
  const ref = { schema: 'site-ref/1', site: SITE, channel, generation: 1, site_release: id, operation: 'op_x' };
  store.replace(`refs/${channel}.json`, JSON.stringify(ref));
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

/** The media members of the index at `root`. */
async function readMembers(store, root, channel = 'live') {
  return (await readIndex(store, channel, root)).sets.media;
}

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

  // A fork that does not reach the release indexed in the first pass (a restored store), within one run: the
  // second pass reads everything again, and nothing only the abandoned branch listed is in the index.
  const abandoned = await chain.commit({ media: media(1), legacy: true });
  setHead(store, abandoned.id);
  const forkParent = chain.releases.at(-4).id;
  let forked = false;
  const forking = async (writes) => {
    const done = await writes();
    if (!forked) {
      forked = true;
      const fork = await chain.commit({ parent: forkParent, media: media(1), legacy: true });
      setHead(store, fork.id);
    }
    return done;
  };
  const report = await backfill(store, { fenced: forking });
  assert.equal(report.state, 'written');
  const index = await getJson(store, headKey(report.head));
  const members = await readMembers(store, index.root);
  const onlyAbandoned = chain.releases.find((r) => r.id === abandoned.id).media[0].slice('media/'.length);
  assert.ok(!members.includes(onlyAbandoned), 'a member only the abandoned branch listed is not in the index');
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

test('verify refuses a head record whose epoch differs from the rootless field (publishers refuse it)', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({
    code: newCodeId(),
    kind: 'code_release',
    legacy: true,
    extra: { eligibility: { epoch: 3, unindexed: 'overflow' } },
  });
  setHead(store, chain.head());
  const sets = await walkSets(store, 'live', chain.head());
  const built = buildEligibilityIndex({ site: SITE, channel: 'live', sets });
  for (const piece of [...built.shards, built.root]) await store.putCreateOnly(keyOf(piece.digest), piece.bytes);
  const record = buildHeadRecord({
    site: SITE,
    channel: 'live',
    siteRelease: chain.head(),
    root: built.root.digest,
    epoch: 2,
  });
  await store.putCreateOnly(headKey(chain.head()), record);
  const report = await verify(store);
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((item) => item.code === 'ELIGIBILITY_HEAD_EPOCH'));
});

test('a malformed reference is an incomplete history, never "nothing to verify" or "no history"', async () => {
  for (const bad of [
    {},
    { schema: 'site-ref/1', site: SITE, channel: 'live', site_release: 7 },
    { ...{ schema: 'site-ref/1' }, site: 'other', channel: 'live', site_release: `sr_${'a'.repeat(32)}` },
  ]) {
    const { store } = await unindexed(1);
    store.replace('refs/live.json', JSON.stringify(bad));
    const report = await verify(store);
    assert.equal(report.ok, false, JSON.stringify(bad));
    assert.ok(report.problems.some((item) => item.code === 'ELIGIBILITY_HISTORY_INCOMPLETE'));
    await assert.rejects(backfill(store), { code: 'ELIGIBILITY_HISTORY_INCOMPLETE' });
  }
});

test('backfill refuses malformed ancestor fields and a lineage whose head epoch is not the highest', async () => {
  for (const field of [
    { epoch: 3 },
    { epoch: 3, root: 'sha256:xyz' },
    { epoch: 3, root: `sha256:${'a'.repeat(64)}`, unindexed: 'overflow' },
  ]) {
    const { store, chain } = await unindexed(1);
    await chain.commit({ media: media(1), legacy: true, extra: { eligibility: field } });
    await chain.commit({ media: media(1), legacy: true });
    setHead(store, chain.head());
    await assert.rejects(backfill(store), { code: 'ELIGIBILITY_FIELD_MALFORMED' }, JSON.stringify(field));
    assert.ok(!store.keys().some((key) => key.startsWith('eligibility/')), 'nothing written');
  }
  const { store, chain } = await unindexed(1);
  await chain.commit({ media: media(1), legacy: true, extra: { eligibility: { epoch: 3, unindexed: 'overflow' } } });
  await chain.commit({ media: media(1), legacy: true, extra: { eligibility: { epoch: 2, unindexed: 'overflow' } } });
  setHead(store, chain.head());
  await assert.rejects(backfill(store), { code: 'ELIGIBILITY_LINEAGE_INCONSISTENT' });
  assert.ok(!store.keys().some((key) => key.startsWith('eligibility/heads/')));
});

test('a storage move before the head record refuses it; two overlapping runs agree', async () => {
  const { store, chain } = await unindexed(2);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-eligibility-fence-'));
  temps.push(stateDir);
  const bindingFile = path.join(stateDir, 'site-binding.json');
  const bound = (target) => ({
    schema: 'site-state-binding/1',
    site: SITE,
    storage_target: target,
    created_at: 'x',
    adopted: false,
  });
  await writeFile(bindingFile, JSON.stringify(bound('http://old/bucket')));
  const site = { id: SITE, stateDir, storageTarget: 'http://old/bucket', dbPath: path.join(stateDir, 'state.sqlite') };
  const fence = fencedWrites(site, 'eligibility backfill');
  let batches = 0;
  const moving = async (writes) => {
    batches += 1;
    if (batches === 2) await writeFile(bindingFile, JSON.stringify(bound('http://new/bucket'))); // the move's fence
    return fence(writes);
  };
  await assert.rejects(backfill(store, { fenced: moving }), { code: 'SITE_STATE_CONFLICT' });
  assert.ok(!store.keys().includes(headKey(chain.head())), 'no head record after the move');

  const [one, two] = await Promise.all([backfill(store), backfill(store)]);
  assert.equal(one.root, two.root, 'two runs at once write the same bytes');
  assert.equal((await verify(store)).ok, true);
});

test('preview: backfill and verify follow the preview rules (migration code only, legacy preview media)', async () => {
  const store = tamperable();
  const chain = history(store, 'preview');
  await chain.commit({ code: newCodeId(), kind: 'preview', media: media(2), legacy: true });
  await chain.commit({ media: [...media(1), `preview/media/${randomHex(random, 64)}.png`], legacy: true });
  await chain.commit({ media: media(1), code: newCodeId(), legacy: true, extra: { preview_update: 'migration' } });
  await chain.commit({ media: media(1), code: newCodeId(), legacy: true, extra: { prepared_for_code: newCodeId() } });
  setHead(store, chain.head(), 'preview');
  const report = await backfillEligibility({ store, site: SITE, channel: 'preview', fenced: direct });
  assert.equal(report.state, 'written');
  const record = await getJson(store, `preview/eligibility/heads/${chain.head()}.json`);
  const index = await readIndex(store, 'preview', record.root);
  assert.deepEqual(index.sets, await walkSets(store, 'preview', chain.head()));
  assert.equal(index.sets.code.length, 1, 'only the migration preview code');
  assert.equal(index.sets['preview/media'].length, 1);
  assert.equal((await verify(store, 'preview')).ok, true);
});

test('verify with a damaged shard still reports a wrong positive in a readable one', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(1500), legacy: true });
  setHead(store, chain.head());
  const sets = await walkSets(store, 'live', chain.head());
  const extra = `f${randomHex(random, 63)}.png`;
  const wrong = buildEligibilityIndex({
    site: SITE,
    channel: 'live',
    sets: { ...sets, media: [...sets.media, extra] },
  });
  for (const piece of [...wrong.shards, wrong.root]) await store.putCreateOnly(keyOf(piece.digest), piece.bytes);
  const head = buildHeadRecord({
    site: SITE,
    channel: 'live',
    siteRelease: chain.head(),
    root: wrong.root.digest,
    epoch: 0,
  });
  await store.putCreateOnly(headKey(chain.head()), head);
  const root = await getJson(store, keyOf(wrong.root.digest));
  assert.ok(root.sets.media.bits >= 1, 'two media shards at least');
  store.hide(keyOf(root.sets.media.shards[0]));
  const report = await verify(store);
  const found = report.differences.find((item) => item.set === 'media');
  assert.deepEqual(found.extra.first, [extra], 'the wrong positive in the readable shard is reported');
  assert.equal(found.partial, true);
  assert.equal(found.missing.count, 0, 'nothing is called missing for the unreadable shard');
});

/** The store's own site.json, as init (adopted: false), `site adopt` or a storage move writes it. */
function bindStore(store, site, adopted) {
  const record = { schema: 'site-binding/1', site, storage_target: 'http://moved/bucket', created_at: 'x', adopted };
  store.replace('site.json', JSON.stringify(record));
}

test('legacy site names in references: accepted only in a store whose site.json records the adoption', async () => {
  for (const channel of ['live', 'preview']) {
    const store = tamperable();
    const chain = history(store, channel);
    const legacy = { site: 'local' };
    const kind = channel === 'live' ? 'code_release' : 'preview';
    await chain.commit({ code: newCodeId(), kind, legacy: true, extra: legacy });
    await chain.commit({ media: media(1), legacy: true, extra: legacy });
    const ref = (site) => ({ schema: 'site-ref/1', site, channel, generation: 2, site_release: chain.head() });
    store.replace(`refs/${channel}.json`, JSON.stringify(ref('local')));
    const resolved = async () => ({ store, site: SITE, channel, adopted: await storeAdoption(store, SITE) });
    const incomplete = { code: 'ELIGIBILITY_HISTORY_INCOMPLETE' };
    // Never adopted (init), or adopted and moved by an older engine (the flag lost), or adopted as another site.
    for (const [site, adopted] of [
      [SITE, false],
      ['other', true],
    ]) {
      bindStore(store, site, adopted);
      await assert.rejects(backfillEligibility({ ...(await resolved()), fenced: direct }), incomplete, site);
      const report = await verifyEligibility(await resolved());
      assert.ok(
        report.problems.some((item) => item.code === incomplete.code),
        `${site} ${adopted}`,
      );
      assert.equal((await store.get(eligibilityHeadKey(channel, chain.head()))).status, 'missing', 'no head record');
    }
    // Adopted (also a storage move by this engine, which keeps the flag).
    bindStore(store, SITE, true);
    assert.equal((await backfillEligibility({ ...(await resolved()), fenced: direct })).state, 'written', channel);
    assert.equal((await verifyEligibility(await resolved())).ok, true, channel);
    for (const other of ['', 'elsewhere']) {
      store.replace(`refs/${channel}.json`, JSON.stringify(ref(other)));
      const report = await verifyEligibility(await resolved());
      assert.ok(
        report.problems.some((item) => item.code === incomplete.code),
        `${other}`,
      );
    }
  }
});

test('verify calls a head record that cannot be read damaged, not absent; reads the head release once', async () => {
  const { store, chain } = await unindexed(2);
  await store.putCreateOnly(headKey(chain.head()), Buffer.alloc(8 * 1024, 0x20));
  const report = await verify(store);
  assert.ok(
    report.problems.some((item) => item.code === 'ELIGIBILITY_HEAD_DAMAGED'),
    JSON.stringify(report),
  );
  assert.ok(!report.problems.some((item) => item.code === 'ELIGIBILITY_NOT_INDEXED'));

  const reads = [];
  const counting = {
    ...store,
    get(key) {
      reads.push(key);
      return store.get(key);
    },
  };
  await verifyEligibility({ store: counting, site: SITE, channel: 'live' });
  assert.equal(reads.filter((key) => key === `site-releases/${chain.head()}.json`).length, 1);
});

test('a head that moves to a divergent history in the last pass is reported diverged, not ahead', async () => {
  const { store, chain } = await unindexed(3);
  const forkParent = chain.releases[1].id;
  const diverging = async (writes) => {
    const done = await writes();
    const fork = await chain.commit({ parent: forkParent, media: media(1), legacy: true });
    setHead(store, fork.id);
    return done;
  };
  const report = await backfill(store, { fenced: diverging, maxPasses: 1 });
  assert.equal(report.state, 'diverged');
});

test('a storage move during the history scan: the first write batch writes nothing', async () => {
  const { store } = await unindexed(2);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-eligibility-fence-'));
  temps.push(stateDir);
  const bindingFile = path.join(stateDir, 'site-binding.json');
  const bound = (target) => ({
    schema: 'site-state-binding/1',
    site: SITE,
    storage_target: target,
    created_at: 'x',
    adopted: false,
  });
  await writeFile(bindingFile, JSON.stringify(bound('http://old/bucket')));
  const site = { id: SITE, stateDir, storageTarget: 'http://old/bucket', dbPath: path.join(stateDir, 'state.sqlite') };
  let moved = false;
  const scanning = {
    ...store,
    async get(key) {
      if (!moved && key.startsWith('content-releases/')) {
        moved = true;
        await writeFile(bindingFile, JSON.stringify(bound('http://new/bucket'))); // the move fences mid-scan
      }
      return store.get(key);
    },
  };
  const fenced = fencedWrites(site, 'eligibility backfill');
  await assert.rejects(backfill(scanning, { fenced }), { code: 'SITE_STATE_CONFLICT' });
  assert.ok(moved, 'the move happened during the scan');
  assert.ok(!store.keys().some((key) => key.startsWith('eligibility/')), 'nothing written after the fence');
});
