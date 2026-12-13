// Lossless members: code ids of every accepted length and media names with their exact extension, in JSON, in
// the packed forms and through a lookup. One id or extension never answers for another.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CODE_ROW_BYTES,
  heldByteLength,
  heldLookup,
  holdShard,
  lookupMember,
  packCodeId,
  packCodeMembers,
  packMediaMembers,
  packedByteLength,
  packedCodeHas,
  packedMediaHas,
  parseRoot,
  shardPlace,
  unpackCodeId,
  unpackCodeMembers,
  unpackMediaMembers,
} from '@foliwake/release-formats/eligibility';

import { SITE, buildLive, codeIds, mediaMembers, piecesOf, seeded } from './helpers.js';

const base = 'ab'.repeat(16); // 32 digits
const CODE_PAIRS = [
  [`cd_${base}`, `cd_${base}0`], // a trailing 0 digit: 32 against 33 digits
  [`cd_${base}0`, `cd_${base}00`],
  [`cd_0${base.slice(1)}`, `cd_00${base.slice(2)}`], // leading zeroes
  [`cd_${'0'.repeat(32)}`, `cd_${'0'.repeat(33)}`],
  [`cd_${'f'.repeat(63)}`, `cd_${'f'.repeat(63)}0`], // 63 against 64
  [`cd_${'f'.repeat(63)}e`, `cd_${'f'.repeat(64)}`], // the last nibble
  [`cd_${'1'.repeat(64)}`, `cd_${'1'.repeat(63)}`],
];
const ALL_CODE = [...new Set(CODE_PAIRS.flat())].sort();

test('a code id packs into 33 bytes and back, for 32, 33, 63 and 64 digits', () => {
  for (const id of ALL_CODE) {
    const row = packCodeId(id);
    assert.equal(row.length, CODE_ROW_BYTES);
    assert.equal(row[32], id.length - 3);
    assert.equal(unpackCodeId(row), id);
  }
  assert.throws(() => packCodeId(`cd_${'1'.repeat(31)}`), TypeError);
});

test('ids that differ only by a trailing 0, leading zeroes or the last nibble stay two members', () => {
  const packed = packCodeMembers(ALL_CODE);
  assert.deepEqual(unpackCodeMembers(packed), ALL_CODE);
  for (const [a, b] of CODE_PAIRS) {
    const onlyA = packCodeMembers([a]);
    assert.ok(packedCodeHas(onlyA, a));
    assert.equal(packedCodeHas(onlyA, b), false, `${b} must not match ${a}`);
    const onlyB = packCodeMembers([b]);
    assert.equal(packedCodeHas(onlyB, a), false, `${a} must not match ${b}`);
    assert.ok(packedCodeHas(packed, a) && packedCodeHas(packed, b));
  }
  assert.equal(packedCodeHas(packed, `cd_${'2'.repeat(40)}`), false);
  assert.equal(packedCodeHas(packed, 'cd_1'), false);
  assert.throws(() => packCodeMembers([ALL_CODE[1], ALL_CODE[0]]), TypeError);
  assert.throws(() => packMediaMembers([`${'b'.repeat(64)}.png`, `${'a'.repeat(64)}.png`]), TypeError);
  assert.throws(() => packMediaMembers([`${'a'.repeat(64)}.png`, `${'a'.repeat(64)}.png`]), TypeError);
});

test('the same ids through the JSON shards of a build and a lookup', () => {
  const built = buildLive([], ALL_CODE);
  const pieces = piecesOf(built);
  const root = parseRoot(built.root.bytes, { digest: built.root.digest, site: SITE, channel: 'live' }).value;
  for (const id of ALL_CODE) {
    const first = lookupMember(root, 'code', id);
    assert.equal(first.kind, 'needs_shard');
    assert.equal(lookupMember(root, 'code', id, pieces.get(first.place.digest)).kind, 'member', id);
  }
  const absent = `cd_${base}000`;
  const place = lookupMember(root, 'code', absent);
  assert.equal(lookupMember(root, 'code', absent, pieces.get(place.place.digest)).kind, 'not_member');
});

test('packed code rows search in the JSON order of random ids of mixed lengths', () => {
  const random = seeded(40);
  const ids = [32, 33, 47, 63, 64].flatMap((digits) => codeIds(random, 300, digits)).sort();
  const packed = packCodeMembers(ids);
  assert.deepEqual(unpackCodeMembers(packed), ids);
  for (const id of ids) assert.ok(packedCodeHas(packed, id), id);
  for (const id of codeIds(random, 300, 40)) assert.equal(packedCodeHas(packed, id), ids.includes(id));
  assert.equal(packedByteLength(packed), ids.length * 33);
});

test('media: one hash under two extensions is two members; another extension is a miss', () => {
  const hash = 'c'.repeat(64);
  const members = [`${hash}.jpg`, `${hash}.png`, `${'d'.repeat(64)}.${'z'.repeat(200)}`, `${'e'.repeat(64)}.a`].sort();
  const packed = packMediaMembers(members);
  assert.deepEqual(unpackMediaMembers(packed), members);
  assert.ok(packedMediaHas(packed, `${hash}.jpg`));
  assert.ok(packedMediaHas(packed, `${hash}.png`));
  assert.equal(packedMediaHas(packed, `${hash}.webp`), false);
  assert.equal(packedMediaHas(packed, `${hash}.pn`), false);
  assert.equal(packedMediaHas(packed, `${hash}.pngx`), false);
  assert.equal(packedMediaHas(packed, `${'d'.repeat(64)}.${'z'.repeat(199)}`), false);
  assert.ok(packedMediaHas(packed, `${'d'.repeat(64)}.${'z'.repeat(200)}`));
  assert.ok(packedMediaHas(packed, `${'e'.repeat(64)}.a`));
  assert.equal(packedMediaHas(packed, hash), false);

  const built = buildLive([`${hash}.png`]);
  const root = parseRoot(built.root.bytes, { digest: built.root.digest, site: SITE, channel: 'live' }).value;
  const shard = built.shards[0].bytes;
  assert.equal(lookupMember(root, 'media', `${hash}.png`, shard).kind, 'member');
  assert.equal(lookupMember(root, 'media', `${hash}.jpg`, shard).kind, 'not_member');
});

test('packed media rows round-trip and search a random shard', () => {
  const random = seeded(41);
  const members = mediaMembers(random, 2000).sort();
  const packed = packMediaMembers(members);
  assert.deepEqual(unpackMediaMembers(packed), members);
  for (const member of members) assert.ok(packedMediaHas(packed, member));
  for (const member of mediaMembers(random, 500))
    assert.equal(packedMediaHas(packed, member), members.includes(member));
  assert.ok(packedByteLength(packed) < members.length * 36);
});

test('a lookup answers from an empty place, asks for a shard, and never answers from a damaged one', () => {
  const random = seeded(42);
  const built = buildLive(mediaMembers(random, 1500, '8'), []);
  const root = parseRoot(built.root.bytes, { digest: built.root.digest, site: SITE, channel: 'live' }).value;
  assert.equal(root.sets.media.bits, 1);
  assert.equal(root.sets.media.shards[0], null);
  assert.equal(lookupMember(root, 'media', `0${'1'.repeat(63)}.png`).kind, 'not_member', 'empty place');
  assert.equal(lookupMember(root, 'media', 'not-a-file-name').kind, 'not_member');
  const member = `8${'1'.repeat(63)}.png`;
  const asked = lookupMember(root, 'media', member);
  assert.equal(asked.kind, 'needs_shard');
  const wrong = lookupMember(root, 'media', member, Buffer.from('{}'));
  assert.equal(wrong.kind, 'damaged');
  assert.equal(wrong.failure.code, 'digest_mismatch');
  assert.throws(() => lookupMember(root, 'preview/media', member), RangeError);
});

test('a held shard answers only for the digest and place it was parsed for', () => {
  const random = seeded(43);
  const built = buildLive(mediaMembers(random, 3000), []);
  const root = parseRoot(built.root.bytes, { digest: built.root.digest, site: SITE, channel: 'live' }).value;
  const pieces = piecesOf(built);
  const member = mediaMembers(seeded(43), 1)[0];
  const place = shardPlace(root, 'media', member);
  const holding = holdShard(pieces.get(place.digest), place);
  assert.ok(holding.ok);
  const held = holding.value;
  assert.equal(heldLookup(held, place, member), 'member');
  assert.equal(heldLookup(held, place, `${member}x`), 'not_member');
  const others = [
    { ...place, set: 'preview/media' },
    { ...place, bits: place.bits + 1, shard: place.shard * 2 },
    { ...place, shard: (place.shard + 1) % 2 ** place.bits },
    { ...place, digest: built.root.digest },
  ];
  for (const other of others) assert.equal(heldLookup(held, other, member), 'other_place', JSON.stringify(other));
  assert.equal(heldByteLength(held), packedByteLength(held.packed));
});

test('a held shard is bound to the bytes of its digest: another shard of its place is refused', () => {
  const short = `cd_${'ab'.repeat(16)}`;
  const long = `${short}0`;
  const a = buildLive([], [short]).shards[0];
  const b = buildLive([], [long]).shards[0];
  const place = { set: 'code', bits: 0, shard: 0 };
  const mixed = holdShard(a.bytes, { ...place, digest: b.digest });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.code, 'digest_mismatch');
  let reads = 0;
  const shifting = {
    ...place,
    get digest() {
      reads += 1;
      return reads === 1 ? a.digest : b.digest;
    },
  };
  const once = holdShard(a.bytes, shifting);
  assert.equal(reads, 1, 'the context is read once');
  assert.equal(once.value.place.digest, a.digest);
  assert.equal(heldLookup(once.value, { ...place, digest: b.digest }, short), 'other_place');
  const held = holdShard(b.bytes, { ...place, digest: b.digest }).value;
  assert.equal(heldLookup(held, { ...place, digest: b.digest }, short), 'not_member');
  assert.equal(heldLookup(held, { ...place, digest: b.digest }, long), 'member');
});

test("a held lookup dispatches on the held place, not on a second read of the caller's place", () => {
  const id = `cd_${'3'.repeat(64)}`;
  const piece = buildLive([], [id]).shards[0];
  const place = { set: 'code', bits: 0, shard: 0, digest: piece.digest };
  const held = holdShard(piece.bytes, place).value;
  let reads = 0;
  const changing = Object.defineProperty({ ...place }, 'set', { get: () => (reads++ === 0 ? 'code' : 'media') });
  assert.equal(heldLookup(held, changing, id), 'member');
});
