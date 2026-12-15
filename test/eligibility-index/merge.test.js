// The union of a parent's root with new members: byte-identical to a build of the union, whatever the batches;
// reads only what it must; never merges into a shard it cannot read.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { eligibilityWarnings, mergeEligibilityIndex, parseRoot } from '@foliwake/release-formats/eligibility';
import { canonicalBytes, digestBytes } from '@foliwake/versioned-repository/canonical';

import {
  SITE,
  buildLive,
  codeIds,
  mediaMembers,
  mergeFromStore,
  piecesOf,
  readAll,
  seeded,
  shuffled,
} from './helpers.js';

function parsedRoot(built) {
  const parsed = parseRoot(built.root.bytes, { digest: built.root.digest, site: SITE, channel: 'live' });
  assert.ok(parsed.ok);
  return parsed.value;
}

test('publishes in random batches give the bytes of one build of the union, step by step', () => {
  const random = seeded(20);
  const media = mediaMembers(random, 6000);
  const code = codeIds(random, 30);
  const pieces = new Map();
  let head = buildLive([], []);
  piecesOf(head, pieces);
  let digest = head.root.digest;
  const seen = { media: [], code: [] };
  let offset = 0;
  while (offset < media.length) {
    const size = 1 + Math.floor(random() * 900);
    const batch = { media: media.slice(offset, offset + size), code: code.slice(offset / 200, offset / 200 + 1) };
    offset += size;
    const merged = mergeFromStore(digest, batch, pieces);
    seen.media.push(...batch.media);
    seen.code.push(...batch.code);
    const expected = buildLive(shuffled(random, seen.media), seen.code);
    assert.equal(merged.status, 'indexed');
    assert.equal(merged.root.digest, expected.root.digest, `after ${seen.media.length} members`);
    piecesOf(merged, pieces);
    digest = merged.root.digest;
  }
  const { sets } = readAll(digest, pieces);
  assert.deepEqual(sets.media, [...media].sort());
});

test('additions already in the base: unchanged, the base root, nothing to write', () => {
  const random = seeded(21);
  const media = mediaMembers(random, 2500);
  const built = buildLive(media, ['cd_' + 'a'.repeat(64)]);
  const pieces = piecesOf(built);
  const merged = mergeFromStore(
    built.root.digest,
    { media: media.slice(10, 40), code: ['cd_' + 'a'.repeat(64)] },
    pieces,
  );
  assert.equal(merged.status, 'unchanged');
  assert.equal(merged.root.digest, built.root.digest);
  assert.deepEqual(Buffer.from(merged.root.bytes), Buffer.from(built.root.bytes));
  const empty = mergeEligibilityIndex({ base: parsedRoot(built), additions: {} });
  assert.equal(empty.status, 'unchanged');
});

test('a merge asks only for the shards its additions fall into, and writes only those', () => {
  const random = seeded(22);
  const built = buildLive(mediaMembers(random, 8000), []);
  const root = parsedRoot(built);
  assert.equal(root.sets.media.bits, 3);
  const additions = [`0${'1'.repeat(63)}.png`, `f${'2'.repeat(63)}.webp`];
  const first = mergeEligibilityIndex({ base: root, additions: { media: additions } });
  assert.equal(first.status, 'needs_shards');
  assert.deepEqual(first.digests, [root.sets.media.shards[0], root.sets.media.shards[7]].sort());
  const pieces = piecesOf(built);
  const shards = new Map(first.digests.map((digest) => [digest, pieces.get(digest)]));
  const merged = mergeEligibilityIndex({ base: root, additions: { media: additions }, shards });
  assert.equal(merged.status, 'indexed');
  assert.equal(merged.shards.length, 2);
  const next = JSON.parse(Buffer.from(merged.root.bytes).toString('utf8')).sets.media;
  assert.deepEqual(next.shards.slice(1, 7), root.sets.media.shards.slice(1, 7));
  assert.equal(next.count, 8002);
});

test('a split reads the whole set and equals the build: 1,024 + 1 members', () => {
  const random = seeded(23);
  const members = mediaMembers(random, 1025, '', 'png');
  const built = buildLive(members.slice(0, 1024));
  const merged = mergeFromStore(built.root.digest, { media: members.slice(1024) }, piecesOf(built));
  assert.equal(merged.status, 'indexed');
  assert.equal(merged.root.digest, buildLive(members).root.digest);
  assert.equal(JSON.parse(Buffer.from(merged.root.bytes).toString('utf8')).sets.media.bits, 1);
});

test('a shard that fails the parser is never merged into, nor treated as empty', () => {
  const random = seeded(24);
  const built = buildLive(mediaMembers(random, 3000), []);
  const root = parsedRoot(built);
  const digest = root.sets.media.shards[0];
  const otherDigest = root.sets.media.shards[1];
  const pieces = piecesOf(built);
  for (const bytes of [pieces.get(otherDigest), Buffer.from('{}'), new Uint8Array(0)]) {
    const merged = mergeEligibilityIndex({
      base: root,
      additions: { media: [`0${'3'.repeat(63)}.png`] },
      shards: new Map([[digest, bytes]]),
    });
    assert.equal(merged.status, 'damaged');
    assert.equal(merged.digest, digest);
    assert.equal(merged.failure.code, 'digest_mismatch');
  }
});

test('a merge that passes the ceiling is overflow: no root and no shard', () => {
  const random = seeded(25);
  const skewed = mediaMembers(random, 3800, 'abcd', 'png');
  const built = buildLive(skewed.slice(0, 3600));
  assert.equal(built.status, 'indexed');
  const merged = mergeFromStore(built.root.digest, { media: skewed.slice(3600) }, piecesOf(built));
  assert.deepEqual(Object.keys(merged).sort(), ['diagnostics', 'status']);
  assert.equal(merged.status, 'overflow');
  assert.equal(merged.diagnostics[0].code, 'ELIGIBILITY_INDEX_OVERFLOW');
});

test('additions of a set the channel does not have, or of the wrong shape, are refused', () => {
  const root = parsedRoot(buildLive([], []));
  assert.throws(() => mergeEligibilityIndex({ base: root, additions: { 'preview/media': [] } }), TypeError);
  assert.throws(() => mergeEligibilityIndex({ base: root, additions: { code: ['cd_1'] } }), TypeError);
  for (const digits of [31, 32, 33, 63, 65]) {
    const code = [`cd_${'1'.repeat(digits)}`];
    assert.throws(() => mergeEligibilityIndex({ base: root, additions: { code } }), TypeError, `${digits} digits`);
  }
});

test('additions must be arrays: a retry after needs_shards reads them again', () => {
  const id = `cd_${'5'.repeat(64)}`;
  const built = buildLive([], [`cd_${'4'.repeat(64)}`]);
  const root = parsedRoot(built);
  assert.throws(() => mergeEligibilityIndex({ base: root, additions: { code: [id].values() } }), TypeError);
  const inherited = Object.create({ code: [id].values() });
  assert.throws(() => mergeEligibilityIndex({ base: root, additions: inherited }), TypeError);
  const hidden = Object.defineProperty({}, 'code', { value: [id].values(), enumerable: false });
  assert.throws(() => mergeEligibilityIndex({ base: root, additions: hidden }), TypeError);
  const first = mergeEligibilityIndex({ base: root, additions: { code: [id] } });
  assert.equal(first.status, 'needs_shards');
  const shards = new Map(first.digests.map((digest) => [digest, piecesOf(built).get(digest)]));
  const retry = mergeEligibilityIndex({ base: root, additions: { code: [id] }, shards });
  assert.equal(retry.status, 'indexed');
  assert.equal(retry.root.digest, buildLive([], [id, `cd_${'4'.repeat(64)}`]).root.digest);
});

test('near-limit warnings: a merge covers the width and the places it changed; the full check covers all', () => {
  const random = seeded(26);
  const crowded = mediaMembers(random, 2000, 'abcd', 'png');
  const built = buildLive(crowded);
  assert.deepEqual(
    built.warnings.map(({ code }) => code),
    ['ELIGIBILITY_INDEX_NEAR_LIMIT'],
  );
  const elsewhere = `0${'6'.repeat(63)}.png`;
  const merged = mergeFromStore(built.root.digest, { media: [elsewhere] }, piecesOf(built));
  assert.equal(merged.status, 'indexed');
  assert.deepEqual(merged.warnings, [], 'the crowded shard was not touched, so the merge does not read it');
  const complete = eligibilityWarnings({ code: [], media: [...crowded, elsewhere] });
  assert.deepEqual(
    complete.map(({ code, set }) => [code, set]),
    [['ELIGIBILITY_INDEX_NEAR_LIMIT', 'media']],
  );
  const touching = mergeFromStore(built.root.digest, { media: [`abcd${'7'.repeat(60)}.png`] }, piecesOf(built));
  assert.deepEqual(
    touching.warnings.map(({ code }) => code),
    ['ELIGIBILITY_INDEX_NEAR_LIMIT'],
  );
});

test('near-limit warnings: a set at 13 bits is reported by every merge, changed or not', () => {
  const random = seeded(27);
  const media = [...mediaMembers(random, 1900, 'abc0', 'png'), ...mediaMembers(random, 1900, 'abc8', 'png')];
  const built = buildLive(media, []);
  assert.equal(parsedRoot(built).sets.media.bits, 13);
  const expected = [['ELIGIBILITY_INDEX_NEAR_LIMIT', 'media']];
  const codeOnly = mergeFromStore(built.root.digest, { code: [`cd_${'7'.repeat(64)}`] }, piecesOf(built));
  assert.equal(codeOnly.status, 'indexed');
  assert.deepEqual(
    codeOnly.warnings.map(({ code, set }) => [code, set]),
    expected,
  );
  const same = mergeFromStore(built.root.digest, { media: media.slice(0, 3) }, piecesOf(built));
  assert.equal(same.status, 'unchanged');
  assert.deepEqual(
    same.warnings.map(({ code, set }) => [code, set]),
    expected,
  );
});

test('a merge that would exceed safe integers recounts from the shards', () => {
  const root = {
    schema: 'eligibility-root/1',
    site: SITE,
    channel: 'live',
    sets: {
      code: { count: 0, bits: 0, shards: [null] },
      media: { count: Number.MAX_SAFE_INTEGER, bits: 13, shards: new Array(8192).fill(null) },
    },
  };
  const bytes = canonicalBytes(root);
  const digest = digestBytes(bytes);
  const base = parseRoot(bytes, { digest, site: SITE, channel: 'live' });
  assert.ok(base.ok);
  const member = `${'9'.repeat(64)}.png`;
  const merged = mergeEligibilityIndex({ base: base.value, additions: { media: [member] } });
  assert.equal(merged.status, 'indexed');
  assert.equal(merged.root.digest, buildLive([member]).root.digest);
});
