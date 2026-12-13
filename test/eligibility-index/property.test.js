// The main property of the format: membership(build(S)) == S, for random sets of both kinds, uniform and
// skewed, on both channels; and the same through a merge of random batches.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildEligibilityIndex,
  lookupMember,
  packCodeMembers,
  packMediaMembers,
  packedCodeHas,
  packedMediaHas,
  parseRoot,
  parseShard,
} from '@foliwake/release-formats/eligibility';

import { SITE, codeIds, mediaMember, mediaMembers, mergeFromStore, piecesOf, readAll, seeded } from './helpers.js';

function randomSets(random) {
  const prefix = random() < 0.3 ? ['a', 'ab', 'abc', 'abcd'][Math.floor(random() * 4)] : '';
  const media = mediaMembers(random, Math.floor(random() * 4000), prefix);
  const code = [32, 33, 64].flatMap((digits) => codeIds(random, Math.floor(random() * 60), digits));
  const legacy = mediaMembers(random, Math.floor(random() * 200));
  return { code, media, legacy };
}

/** Packed shards by digest, packed once per test like the origin's cache (kept with their place). */
function packedLookup(cache, pieces, place, key) {
  if (!cache.has(place.digest)) {
    const members = parseShard(pieces.get(place.digest), place).value.members;
    cache.set(place.digest, place.set === 'code' ? packCodeMembers(members) : packMediaMembers(members));
  }
  const packed = cache.get(place.digest);
  return place.set === 'code' ? packedCodeHas(packed, key) : packedMediaHas(packed, key);
}

/** The answer of the index for a key: through the packed shard always, through the JSON shard when `json`. */
function answer(root, pieces, cache, set, key, json) {
  const first = lookupMember(root, set, key);
  if (first.kind !== 'needs_shard') return first.kind;
  const packed = packedLookup(cache, pieces, first.place, key) ? 'member' : 'not_member';
  if (json) assert.equal(lookupMember(root, set, key, pieces.get(first.place.digest)).kind, packed, key);
  return packed;
}

/** Every member answers `member`; random strangers answer by their presence. JSON lookups on a sample. */
function checkMembership(random, root, pieces, set, members) {
  const cache = new Map();
  const inSet = new Set(members);
  members.forEach((member, i) => assert.equal(answer(root, pieces, cache, set, member, i % 40 === 0), 'member'));
  for (let i = 0; i < 200; i += 1) {
    const stranger = set === 'code' ? codeIds(random, 1, 32 + (i % 33))[0] : mediaMember(random);
    const expected = inSet.has(stranger) ? 'member' : 'not_member';
    assert.equal(answer(root, pieces, cache, set, stranger, i % 10 === 0), expected, stranger);
  }
}

test('membership(build(S)) == S for random sets, both channels', () => {
  const random = seeded(50);
  for (let round = 0; round < 12; round += 1) {
    const channel = round % 2 ? 'preview' : 'live';
    const { code, media, legacy } = randomSets(random);
    const sets = channel === 'live' ? { code, media } : { code, media, 'preview/media': legacy };
    const built = buildEligibilityIndex({ site: SITE, channel, sets });
    assert.equal(built.status, 'indexed');
    const pieces = piecesOf(built);
    const read = readAll(built.root.digest, pieces, channel);
    for (const [set, members] of Object.entries(sets)) {
      assert.deepEqual(read.sets[set], [...new Set(members)].sort(), `${channel} ${set}`);
      assert.equal(read.root.sets[set].count, new Set(members).size);
      checkMembership(random, read.root, pieces, set, members);
    }
  }
});

test('membership(merge of random batches) == S, and its bytes equal one build', () => {
  const random = seeded(51);
  for (let round = 0; round < 4; round += 1) {
    const { code, media } = randomSets(random);
    const empty = buildEligibilityIndex({ site: SITE, channel: 'live', sets: { code: [], media: [] } });
    const pieces = piecesOf(empty);
    let digest = empty.root.digest;
    for (let start = 0; start < Math.max(media.length, code.length);) {
      const end = start + 1 + Math.floor(random() * 700);
      const merged = mergeFromStore(digest, { media: media.slice(start, end), code: code.slice(start, end) }, pieces);
      if (merged.status === 'indexed') piecesOf(merged, pieces);
      digest = merged.root.digest;
      start = end;
    }
    const whole = buildEligibilityIndex({ site: SITE, channel: 'live', sets: { code, media } });
    assert.equal(digest, whole.root.digest);
    const root = parseRoot(pieces.get(digest), { digest, site: SITE, channel: 'live' }).value;
    checkMembership(random, root, pieces, 'media', media);
    checkMembership(random, root, pieces, 'code', code);
  }
});
