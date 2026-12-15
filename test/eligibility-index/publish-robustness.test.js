// The publisher's eligibility step against damaged or hostile histories:
// malformed records are unreadable, never fewer or other members; an epoch met before a failed read is kept;
// sets larger than a call's argument limit; store-detected corruption; bounds enforced before a read; a head
// record that is there and refused stops summary reuse.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canonicalBytes, digestBytes } from '@foliwake/versioned-repository/canonical';
import { buildEligibilityIndex } from '@foliwake/release-formats/eligibility';

import { StoreError } from '../../dist/store/errors.js';
import { SITE, randomHex, seeded } from './helpers.js';
import { history, slowOn, tamperable } from './history.js';
import { assertIndexMatchesWalk, newCodeId, newSrId, putSiteRelease, siteRelease } from './store-helpers.js';

const random = seeded(17);
const media = (count = 1) => Array.from({ length: count }, () => `media/${randomHex(random, 64)}.png`);
const keyOf = (digest) => `eligibility/sha256/${digest.slice('sha256:'.length)}`;
const codes = (written) => (written.intent.eligibility_warnings ?? []).map((warning) => warning.code);

/** A content release whose id is the digest of its own (malformed) bytes, as a damaged history could hold. */
async function putRecordById(store, record) {
  const bytes = canonicalBytes(record);
  const id = `cr_${digestBytes(bytes).slice('sha256:'.length)}`;
  await store.putCreateOnly(`content-releases/${id}.json`, bytes);
  return id;
}

/** An older publisher's release that names `content` directly. */
async function legacyRelease(store, chain, content) {
  const id = newSrId();
  const parent = chain.head();
  const record = siteRelease({ parent, content, code: chain.releases.at(-1).record.code_release });
  await putSiteRelease(store, 'live', id, record);
  chain.releases.push({ id, record, media: [] });
  return id;
}

/** A store that throws the filesystem store's integrity error for keys `match` selects. */
function integrityFailing(base, match) {
  const fail = (key) => {
    if (match(key)) throw new StoreError('integrity', `${key}: stored bytes do not match their SHA-256`);
  };
  return {
    ...base,
    kind: base.kind,
    log: base.log,
    keys: () => base.keys(),
    get: async (key) => (fail(key), base.get(key)),
    getStream: async (key, options) => (fail(key), base.getStream(key, options)),
    head: async (key) => (fail(key), base.head(key)),
    putCreateOnly: (...args) => base.putCreateOnly(...args),
    putIfMatch: (...args) => base.putIfMatch(...args),
  };
}

test('a content release without entries, or with a non-string media key, is unreadable: no field', async () => {
  for (const bad of [{ schema: 'content-release/1', html_contract: 2 }, mediaNested()]) {
    const store = tamperable();
    const chain = history(store, 'live');
    await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
    await legacyRelease(store, chain, await putRecordById(store, bad));
    const written = await chain.commit({ media: media(1) });
    assert.equal(written.record.eligibility, undefined, JSON.stringify(bad).slice(0, 60));
    assert.deepEqual(codes(written), ['ELIGIBILITY_CATCH_UP_INCOMPLETE']);
    assert.match(written.intent.eligibility_warnings[0].message, /malformed entries/);
  }
});

function mediaNested() {
  const key = `media/${randomHex(random, 64)}.png`;
  return { schema: 'content-release/1', html_contract: 2, entries: { '/a': { page_id: 'a', media: [[key]] } } };
}

test('an epoch met before a failed content read is kept: { epoch, unindexed: damaged_base }', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release' });
  await chain.commit({ media: media(1), legacy: true, extra: { eligibility: { epoch: 7, unindexed: 'overflow' } } });
  const fieldless = await chain.commit({ media: media(1), legacy: true });
  store.hide(`content-releases/${fieldless.record.content_release}.json`);
  const written = await chain.commit({ media: media(1) });
  assert.deepEqual(written.record.eligibility, { epoch: 7, unindexed: 'damaged_base' });

  const clock = { now: 0 };
  const late = slowOn(tamperable(), clock, (key) => key.startsWith('content-releases/'));
  const slow = history(late, 'live', { nowMs: () => clock.now });
  await slow.commit({ code: newCodeId(), kind: 'code_release' });
  await slow.commit({ media: media(1), legacy: true, extra: { eligibility: { epoch: 7, unindexed: 'overflow' } } });
  for (let at = 0; at < 3; at += 1) await slow.commit({ media: media(1), legacy: true });
  clock.armed = true;
  const timed = await slow.commit({ media: media(1) });
  assert.deepEqual(timed.record.eligibility, { epoch: 7, unindexed: 'damaged_base' });
});

test('more members than a call takes as arguments: catch-up and rebuild of 200,000 files', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
  const big = await chain.commit({ media: media(200_000) });
  assert.ok(big.record.eligibility.root, 'catch-up from the first release with a large release');
  await assertIndexMatchesWalk(store, 'live', big.id);
  store.hide(keyOf(big.record.eligibility.root));
  const rebuilt = await chain.commit({ media: media(1) });
  assert.deepEqual(codes(rebuilt), ['ELIGIBILITY_INDEX_DAMAGED']);
  await assertIndexMatchesWalk(store, 'live', rebuilt.id);
});

test('store-detected corruption: an inherited shard is rebuilt; a historical record is unreadable', async () => {
  const base = tamperable();
  const chain = history(base, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(2) });
  const parent = await chain.commit({ media: media(1) });
  const shard = JSON.parse((await base.get(keyOf(parent.record.eligibility.root))).body).sets.media.shards[0];
  const store = integrityFailing(base, (key) => key === keyOf(shard));
  const code = parent.record.code_release;
  const rebuilt = await history(store, 'live').commit({ parent: parent.id, code, media: media(1) });
  assert.deepEqual(codes(rebuilt), ['ELIGIBILITY_INDEX_DAMAGED']);

  const legacy = tamperable();
  const old = history(legacy, 'live');
  await old.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
  const fieldless = await old.commit({ media: media(1), legacy: true });
  const failing = integrityFailing(legacy, (key) => key === `site-releases/${fieldless.record.parent}.json`);
  const oldCode = fieldless.record.code_release;
  const written = await history(failing, 'live').commit({ parent: fieldless.id, code: oldCode, media: media(1) });
  assert.equal(written.record.eligibility, undefined);
  assert.match(written.intent.eligibility_warnings[0].message, /SHA-256/);
});

/** A store that counts the bytes of records the walk actually reads, and the site releases it opens. */
function counting(base) {
  const counted = { recordBytes: 0, siteReleases: 0 };
  const isRecord = (key) => /^(site|content)-releases\//.test(key);
  const store = {
    ...base,
    kind: base.kind,
    log: base.log,
    keys: () => base.keys(),
    async getStream(key, options) {
      const opened = await base.getStream(key, options);
      if (opened.status !== 'ok' || !isRecord(key)) return opened;
      if (key.startsWith('site-releases/')) counted.siteReleases += 1;
      const reader = opened.stream.getReader();
      const stream = new ReadableStream(
        {
          async pull(controller) {
            const { done, value } = await reader.read();
            if (done) return controller.close();
            counted.recordBytes += value.byteLength;
            controller.enqueue(value);
          },
          cancel: () => reader.cancel(),
        },
        { highWaterMark: 0 },
      ); // nothing is pulled before the reader asks
      return { ...opened, stream };
    },
  };
  return { store, counted };
}

test('bounds before a read: no record past the byte budget, no release past the count is read', async () => {
  const base = tamperable();
  const chain = history(base, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
  for (let at = 0; at < 6; at += 1) await chain.commit({ media: media(40), legacy: true });
  const { store, counted } = counting(base);
  const bytes = history(store, 'live', { bounds: { releases: 32, bytes: 6000, ms: 30_000 } });
  const code = chain.releases[0].record.code_release;
  const byBytes = await bytes.commit({ parent: chain.head(), code, media: media(1) });
  assert.equal(byBytes.record.eligibility, undefined);
  assert.ok(counted.recordBytes <= 6000, `read ${counted.recordBytes} bytes of records, bound 6000`);

  const { store: few, counted: opened } = counting(base);
  const releases = history(few, 'live', { bounds: { releases: 3, bytes: 1 << 26, ms: 30_000 } });
  const byCount = await releases.commit({ parent: chain.head(), code, media: media(1) });
  assert.equal(byCount.record.eligibility, undefined);
  assert.equal(opened.siteReleases, 2, 'the parent counts; two more are read; the third is never fetched');
});

test('a head record that is there and refused stops summary reuse: records only, never the older root', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  // The first release names a wrong (empty) root: reusing it would lose its media.
  const empty = buildEligibilityIndex({ site: SITE, channel: 'live', sets: { code: [], media: [] } });
  await store.putCreateOnly(keyOf(empty.root.digest), empty.root.bytes);
  const wrong = { eligibility: { epoch: 0, root: empty.root.digest } };
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(2), legacy: true, extra: wrong });
  const refused = await chain.commit({ media: media(1), legacy: true });
  await store.putCreateOnly(`eligibility/heads/${refused.id}.json`, Buffer.from('{"schema":"eligibility-head/1"}'));
  await chain.commit({ media: media(1), legacy: true });
  const written = await chain.commit({ media: media(1) });
  assert.ok(written.record.eligibility.root);
  await assertIndexMatchesWalk(store, 'live', written.id);

  const direct = await chain.commit({ parent: refused.id, media: media(1) });
  assert.ok(codes(direct).includes('ELIGIBILITY_HEAD_REFUSED'));
  await assertIndexMatchesWalk(store, 'live', direct.id, undefined, 'an immediate parent with a refused head:');
});
