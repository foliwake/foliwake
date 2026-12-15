// Format 1 basics: member shapes, shard numbers at every width, exact size arithmetic, the site release field.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MEDIA_FILE_NAME } from '@foliwake/origin/asset-urls';
import {
  CHANNEL_SETS,
  CODE_MEMBER_PATTERN,
  ELIGIBILITY_LIMITS,
  MEDIA_MEMBER_PATTERN,
  SITE_RELEASE_PATTERN,
  isMemberOf,
  parseEligibilityField,
  shardByteLength,
  shardNumber,
  shardObject,
} from '@foliwake/release-formats/eligibility';
import { canonicalBytes } from '@foliwake/versioned-repository/canonical';

import { codeIds, mediaMembers, seeded } from './helpers.js';

const HASH = 'f'.repeat(64);

test('the constants of format 1', () => {
  assert.deepEqual(
    { ...ELIGIBILITY_LIMITS },
    { targetMembers: 1024, maxBits: 13, shardMaxBytes: 262_144, rootMaxBytes: 2_097_152 },
  );
  assert.deepEqual(CHANNEL_SETS.live, ['code', 'media']);
  assert.deepEqual(CHANNEL_SETS.preview, ['code', 'media', 'preview/media']);
});

test('a media member has the shape the origin accepts as a media file name', () => {
  assert.equal(MEDIA_MEMBER_PATTERN.source, MEDIA_FILE_NAME.source);
  assert.equal(MEDIA_MEMBER_PATTERN.flags, MEDIA_FILE_NAME.flags);
});

test('member shapes per set', () => {
  assert.ok(isMemberOf('media', `${HASH}.png`));
  assert.ok(isMemberOf('preview/media', `${HASH}.x`));
  assert.ok(isMemberOf('media', `${HASH}.${'a'.repeat(200)}`));
  for (const bad of [HASH, `${HASH}.PNG`, `${HASH}.`, `${'F'.repeat(64)}.png`, `${HASH.slice(1)}.png`, 7, null]) {
    assert.equal(isMemberOf('media', bad), false, String(bad));
  }
  assert.ok(isMemberOf('code', `cd_${'0'.repeat(64)}`));
  assert.ok(isMemberOf('code', `cd_${'a'.repeat(64)}`));
  for (const digits of [31, 32, 33, 63, 65]) {
    assert.equal(isMemberOf('code', `cd_${'a'.repeat(digits)}`), false, `${digits} digits`);
  }
  for (const bad of [`cr_${'a'.repeat(64)}`, `cd_${'A'.repeat(64)}`, `sr_${'a'.repeat(64)}`]) {
    assert.equal(isMemberOf('code', bad), false, bad);
  }
  assert.equal(isMemberOf('code', `${HASH}.png`), false);
  assert.equal(isMemberOf('media', `cd_${'a'.repeat(64)}`), false);
});

test('release ids: a prefix and exactly 64 lowercase hex digits, for both kinds', () => {
  for (const [prefix, pattern] of [
    ['sr_', SITE_RELEASE_PATTERN],
    ['cd_', CODE_MEMBER_PATTERN],
  ]) {
    assert.ok(pattern.test(`${prefix}${'0123456789abcdef'.repeat(4)}`), prefix);
    for (const digits of [0, 31, 32, 33, 63, 65, 128]) {
      assert.equal(pattern.test(`${prefix}${'a'.repeat(digits)}`), false, `${prefix} with ${digits} digits`);
    }
    assert.equal(pattern.test(`${prefix}${'A'.repeat(64)}`), false, `${prefix} upper case`);
    assert.equal(pattern.test(`${prefix}${'a'.repeat(64)}\n`), false, `${prefix} trailing newline`);
  }
  assert.equal(SITE_RELEASE_PATTERN.test(`cd_${'a'.repeat(64)}`), false);
  assert.equal(CODE_MEMBER_PATTERN.test(`sr_${'a'.repeat(64)}`), false);
});

test('the shard number is the first bits of the hex, for every width 0..13', () => {
  const member = `b7${'3'.repeat(62)}.png`; // 1011 0111 0011 0011 ...
  const top16 = 0xb733;
  for (let bits = 0; bits <= 13; bits += 1) {
    assert.equal(shardNumber('media', member, bits), top16 >>> (16 - bits), `bits ${bits}`);
  }
  const id = `cd_b733${'3'.repeat(60)}`;
  for (let bits = 0; bits <= 13; bits += 1) {
    assert.equal(shardNumber('code', id, bits), top16 >>> (16 - bits), `code, bits ${bits}`);
  }
  assert.equal(shardNumber('media', member, 0), 0);
  assert.equal(shardNumber('media', member, 1), 1);
  assert.equal(shardNumber('media', member, 13), 0xb733 >>> 3);
  assert.equal(shardNumber('code', `cd_ffff${'0'.repeat(60)}`, 13), 8191);
  assert.equal(shardNumber('code', `cd_0001${'0'.repeat(60)}`, 13), 0);
  assert.throws(() => shardNumber('media', member, 14), RangeError);
  assert.throws(() => shardNumber('media', member, -1), RangeError);
});

test('the size arithmetic equals the canonical bytes, for every set and width', () => {
  const random = seeded(1);
  for (const [set, members] of [
    ['media', mediaMembers(random, 40)],
    ['preview/media', mediaMembers(random, 3)],
    ['code', codeIds(random, 25)],
  ]) {
    for (let bits = 0; bits <= 13; bits += 1) {
      for (const count of [1, 2, members.length]) {
        const chosen = members.slice(0, count).sort();
        const shard = 8191 >>> (13 - bits);
        const actual = canonicalBytes(shardObject(set, bits, shard, chosen)).length;
        const chars = chosen.reduce((sum, member) => sum + member.length, 0);
        assert.equal(shardByteLength(set, bits, shard, chars, chosen.length), actual, `${set} ${bits} ${count}`);
      }
    }
  }
});

test('the site release field is an exclusive union of two forms', () => {
  const root = `sha256:${'a'.repeat(64)}`;
  assert.deepEqual(parseEligibilityField({ epoch: 0, root }), { ok: true, value: { epoch: 0, root } });
  assert.deepEqual(parseEligibilityField({ epoch: 3, unindexed: 'overflow' }), {
    ok: true,
    value: { epoch: 3, unindexed: 'overflow' },
  });
  assert.ok(parseEligibilityField({ epoch: 3, unindexed: 'damaged_base' }).ok);
  const malformed = [
    { epoch: 3 },
    { epoch: 3, root, unindexed: 'overflow' },
    { epoch: 3, root, extra: 1 },
    { root },
    { unindexed: 'overflow' },
    { epoch: -1, root },
    { epoch: 1.5, root },
    { epoch: '1', root },
    { epoch: 2 ** 53, root },
    { epoch: 0, root: `sha256:${'A'.repeat(64)}` },
    { epoch: 0, root: 'a'.repeat(64) },
    { epoch: 0, root: null },
    { epoch: 0, unindexed: 'other' },
    { epoch: 0, unindexed: null },
    { epoch: 0, unindexed: { toString: null } },
    { epoch: 0, root: { toString: null } },
    { epoch: { toString: null }, root },
    null,
    [],
    'sha256:x',
  ];
  for (const value of malformed) {
    const parsed = parseEligibilityField(value);
    assert.equal(parsed.ok, false, JSON.stringify(value));
    assert.equal(parsed.code, 'malformed');
  }
});

test('the field parser builds its result from the values it checked (each member read once)', () => {
  const root = `sha256:${'a'.repeat(64)}`;
  const changing = (name, first, later, rest) => {
    let reads = 0;
    const field = { ...rest };
    return Object.defineProperty(field, name, { enumerable: true, get: () => (reads++ === 0 ? first : later) });
  };
  const epoch = parseEligibilityField(changing('epoch', 1, -1, { root }));
  assert.deepEqual(epoch, { ok: true, value: { epoch: 1, root } });
  const digest = parseEligibilityField(changing('root', root, 'bogus', { epoch: 0 }));
  assert.deepEqual(digest, { ok: true, value: { epoch: 0, root } });
  const reason = parseEligibilityField(changing('unindexed', 'overflow', 'other', { epoch: 0 }));
  assert.deepEqual(reason, { ok: true, value: { epoch: 0, unindexed: 'overflow' } });
});
