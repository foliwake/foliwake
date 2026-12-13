// The canonical build: determinism, round trip, the layout rule, skewed hashes, ceilings and overflow.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ELIGIBILITY_LIMITS,
  buildEligibilityIndex,
  buildHeadRecord,
  layoutBits,
  parseHeadRecord,
} from '@foliwake/release-formats/eligibility';

import { SITE, buildLive, codeIds, mediaMembers, piecesOf, randomHex, readAll, seeded, shuffled } from './helpers.js';

const { shardMaxBytes, rootMaxBytes, maxBits } = ELIGIBILITY_LIMITS;
const maxShardBytes = (built) => Math.max(...built.shards.map((shard) => shard.bytes.length));

test('the same sets give the same bytes, whatever the order or repetition of members', () => {
  const random = seeded(2);
  const media = mediaMembers(random, 3000);
  const code = codeIds(random, 40);
  const first = buildLive(media, code);
  const second = buildLive([...shuffled(random, media), ...media.slice(0, 500)], shuffled(random, code));
  assert.equal(first.status, 'indexed');
  assert.equal(second.root.digest, first.root.digest);
  assert.deepEqual(Buffer.from(second.root.bytes), Buffer.from(first.root.bytes));
  assert.deepEqual(
    second.shards.map((shard) => shard.digest),
    first.shards.map((shard) => shard.digest),
  );
});

test('a build reads back exactly: every member, nothing more, sorted per shard', () => {
  const random = seeded(3);
  const media = mediaMembers(random, 5000);
  const code = codeIds(random, 9);
  const built = buildLive(media, code);
  const { root, sets } = readAll(built.root.digest, piecesOf(built));
  assert.deepEqual(sets.media, [...media].sort());
  assert.deepEqual(sets.code, [...code].sort());
  assert.equal(root.sets.media.count, 5000);
  assert.equal(root.sets.media.bits, 3);
  assert.equal(root.sets.code.bits, 0);
});

test('empty sets: count 0, bits 0, one null place, no shard', () => {
  const built = buildLive([], []);
  assert.equal(built.status, 'indexed');
  assert.equal(built.shards.length, 0);
  const root = JSON.parse(Buffer.from(built.root.bytes).toString('utf8'));
  assert.deepEqual(root, {
    channel: 'live',
    schema: 'eligibility-root/1',
    sets: { code: { bits: 0, count: 0, shards: [null] }, media: { bits: 0, count: 0, shards: [null] } },
    site: SITE,
  });
});

test('every set of the channel must be given, and no other; members must have their set shape', () => {
  assert.throws(() => buildEligibilityIndex({ site: SITE, channel: 'live', sets: { media: [] } }), TypeError);
  assert.throws(
    () => buildEligibilityIndex({ site: SITE, channel: 'live', sets: { code: null, media: [] } }),
    TypeError,
  );
  const extra = { code: [], media: [], 'preview/media': [] };
  assert.throws(() => buildEligibilityIndex({ site: SITE, channel: 'live', sets: extra }), TypeError);
  assert.throws(() => buildEligibilityIndex({ site: SITE, channel: 'preview', sets: { code: [], media: [] } }));
  assert.throws(() => buildEligibilityIndex({ site: '', channel: 'live', sets: { code: [], media: [] } }));
  assert.throws(() => buildEligibilityIndex({ site: SITE, channel: 'branch', sets: { code: [], media: [] } }));
  assert.throws(() => buildLive([`${'a'.repeat(64)}.PNG`]), /not a member of set media/);
  assert.throws(() => buildLive([], [`cd_${'a'.repeat(31)}`]), /not a member of set code/);
  const preview = buildEligibilityIndex({
    site: SITE,
    channel: 'preview',
    sets: { code: [], media: [], 'preview/media': [`${'a'.repeat(64)}.png`] },
  });
  assert.equal(preview.status, 'indexed');
});

test('the layout width ignores order and repetition of the members it is given', () => {
  const random = seeded(11);
  const members = mediaMembers(random, 1024, '', 'png');
  assert.equal(layoutBits('media', [...members].reverse()), 0);
  assert.equal(layoutBits('media', [...members, ...members.slice(0, 600)]), 0);
  assert.throws(() => layoutBits('code', ['not-an-id']), TypeError);
});

test('layout condition 1: 1,024 members fit one shard, 1,025 split in two', () => {
  const random = seeded(4);
  const members = mediaMembers(random, 1025, '', 'png');
  assert.equal(layoutBits('media', members.slice(0, 1024).sort()), 0);
  assert.equal(layoutBits('media', members.sort()), 1);
});

test('bits never shrink along a growing set, uniform or skewed', () => {
  const random = seeded(5);
  const members = [];
  let last = 0;
  for (let step = 0; step < 40; step += 1) {
    members.push(...mediaMembers(random, 250, step % 3 === 0 ? 'ab' : ''));
    const bits = layoutBits('media', [...new Set(members)].sort());
    assert.ok(bits >= last, `step ${step}: ${bits} < ${last}`);
    last = bits;
  }
  assert.ok(last >= 4);
});

test('skew (a): 20,000 members sharing an 8-bit prefix lay out at 11 bits, every shard within the ceiling', () => {
  const random = seeded(6);
  const members = mediaMembers(random, 20_000, 'ab');
  const built = buildLive(members);
  assert.equal(built.status, 'indexed');
  const { root } = readAll(built.root.digest, piecesOf(built));
  assert.equal(root.sets.media.bits, 11, 'condition 1 alone gives 5');
  assert.equal(root.sets.media.shards.filter(Boolean).length, 8);
  assert.ok(maxShardBytes(built) <= shardMaxBytes);
});

/** The largest number of `png` members sharing a 16-bit prefix that format 1 can hold. */
function largestFittingSkew(members) {
  let low = 1;
  let high = members.length;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (layoutBits('media', members.slice(0, middle).sort()) === null) high = middle - 1;
    else low = middle;
  }
  return low;
}

test('skew (b): members sharing a 16-bit prefix fit while one shard holds them, then overflow, nothing built', () => {
  const random = seeded(7);
  const members = mediaMembers(random, 4000, 'abcd', 'png');
  const fits = largestFittingSkew(members);
  assert.ok(fits > 3500 && fits < 3800, `fits ${fits}`);
  const atLimit = buildLive(members.slice(0, fits));
  assert.equal(atLimit.status, 'indexed');
  assert.ok(maxShardBytes(atLimit) <= shardMaxBytes);
  assert.ok(maxShardBytes(atLimit) > shardMaxBytes - 80, 'the last member that fits fills the shard');
  assert.ok(atLimit.warnings.some((warning) => warning.code === 'ELIGIBILITY_INDEX_NEAR_LIMIT'));
  const over = buildLive(members.slice(0, fits + 1), codeIds(random, 3));
  assert.deepEqual(Object.keys(over).sort(), ['diagnostics', 'status']);
  assert.equal(over.status, 'overflow');
  assert.deepEqual(
    over.diagnostics.map(({ code, set }) => [code, set]),
    [['ELIGIBILITY_INDEX_OVERFLOW', 'media']],
  );
});

test('long extensions are kept whole and count toward the ceiling', () => {
  const random = seeded(8);
  const long = mediaMembers(random, 50, '', 'x'.repeat(200));
  const built = buildLive([...long, ...long.map((member) => `${member.slice(0, 64)}.png`)]);
  const { sets } = readAll(built.root.digest, piecesOf(built));
  assert.equal(sets.media.length, 100);
  assert.ok(sets.media.includes(long[0]));
});

/** Hex of every 13-bit place, plus one 12-bit place too large for one shard: forces 13 bits, every place used. */
function deepestLayout(random, member) {
  const hexes = [];
  for (let place = 0; place < 8192; place += 1) {
    const prefix = (place << 3).toString(16).padStart(4, '0');
    hexes.push(`${prefix}${'0'.repeat(60)}`);
  }
  for (const prefix of ['abc0', 'abc8']) {
    for (let i = 0; i < 1900; i += 1) hexes.push(prefix + randomHex(random, 60));
  }
  return [...new Set(hexes)].map(member);
}

test('a preview root with three sets at 13 bits, every place used, fits the root ceiling', () => {
  const random = seeded(9);
  const media = deepestLayout(random, (hex) => `${hex}.png`);
  const code = deepestLayout(random, (hex) => `cd_${hex}`);
  const sets = { code, media, 'preview/media': media };
  const built = buildEligibilityIndex({ site: SITE, channel: 'preview', sets });
  assert.equal(built.status, 'indexed');
  const { root } = readAll(built.root.digest, piecesOf(built), 'preview');
  for (const name of ['code', 'media', 'preview/media']) {
    assert.equal(root.sets[name].bits, maxBits, name);
    assert.equal(root.sets[name].shards.filter(Boolean).length, 8192, name);
  }
  assert.ok(built.root.bytes.length < rootMaxBytes, `${built.root.bytes.length}`);
  assert.ok(built.root.bytes.length > 1_800_000, `${built.root.bytes.length}`);
});

test('a root over its ceiling is overflow: no root and no shard', () => {
  const built = buildEligibilityIndex({
    site: 's'.repeat(rootMaxBytes),
    channel: 'live',
    sets: { code: [], media: [] },
  });
  assert.equal(built.status, 'overflow');
  assert.deepEqual(
    built.diagnostics.map(({ set }) => set),
    [null],
  );
  assert.equal(built.root, undefined);
});

test('large code histories are sharded: 5,000 and 200,000 ids, every object within its ceiling', () => {
  const random = seeded(10);
  for (const [count, bits] of [
    [5000, 3],
    [200_000, 8],
  ]) {
    const built = buildLive([], codeIds(random, count));
    assert.equal(built.status, 'indexed');
    const root = JSON.parse(Buffer.from(built.root.bytes).toString('utf8'));
    assert.equal(root.sets.code.bits, bits, `${count}`);
    assert.ok(maxShardBytes(built) <= shardMaxBytes);
  }
});

test('a head record is canonical and reads back', () => {
  const root = `sha256:${'c'.repeat(64)}`;
  const siteRelease = `sr_${'1'.repeat(32)}`;
  const bytes = buildHeadRecord({ site: SITE, channel: 'live', siteRelease, root, epoch: 2 });
  assert.equal(
    Buffer.from(bytes).toString('utf8'),
    `{"channel":"live","epoch":2,"root":"${root}","schema":"eligibility-head/1","site":"example",` +
      `"site_release":"${siteRelease}"}`,
  );
  const parsed = parseHeadRecord(bytes, { site: SITE, channel: 'live', siteRelease });
  assert.deepEqual(parsed, {
    ok: true,
    value: { schema: 'eligibility-head/1', site: SITE, channel: 'live', site_release: siteRelease, root, epoch: 2 },
  });
  assert.throws(() => buildHeadRecord({ site: SITE, channel: 'live', siteRelease: 'sr_1', root, epoch: 0 }));
  const asArray = [siteRelease];
  assert.throws(
    () => buildHeadRecord({ site: SITE, channel: 'live', siteRelease: asArray, root, epoch: 0 }),
    TypeError,
  );
  assert.throws(() => buildHeadRecord({ site: SITE, channel: 'live', siteRelease, root: 'x', epoch: 0 }));
  assert.throws(() => buildHeadRecord({ site: SITE, channel: 'live', siteRelease, root, epoch: -1 }));
});
