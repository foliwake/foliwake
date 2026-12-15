// The strict parser: one refusal per rule and kind. Mutated objects are re-encoded canonically and
// re-digested, so each case fails on its own rule and not on an earlier one.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseRoot, parseShard } from '@foliwake/release-formats/eligibility';
import { canonicalBytes, digestBytes } from '@foliwake/versioned-repository/canonical';

import { SITE, buildLive, mediaMembers, seeded } from './helpers.js';

const random = seeded(30);
const built = buildLive(mediaMembers(random, 3000, '', 'png'), [`cd_${'1'.repeat(64)}`]);
const ROOT = JSON.parse(Buffer.from(built.root.bytes).toString('utf8'));
const PLACE = { set: 'media', bits: ROOT.sets.media.bits, shard: 1 };
const SHARD_DIGEST = ROOT.sets.media.shards[1];
const SHARD = JSON.parse(Buffer.from(built.shards.find((s) => s.digest === SHARD_DIGEST).bytes).toString('utf8'));

const encode = (value) => {
  const bytes = canonicalBytes(value);
  return { bytes, digest: digestBytes(bytes) };
};
const clone = (value) => structuredClone(value);
const ANY_DIGEST = `sha256:${'0'.repeat(64)}`;
const rootOf = (value, context = {}) => {
  const { bytes, digest } = encode(value);
  return parseRoot(bytes, { digest, site: SITE, channel: 'live', ...context });
};
const shardOf = (value, context = {}) => {
  const { bytes, digest } = encode(value);
  return parseShard(bytes, { digest, ...PLACE, ...context });
};

function refused(parsed, code, label) {
  assert.equal(parsed.ok, false, label);
  assert.equal(parsed.code, code, `${label}: ${parsed.message}`);
}

test('the valid pieces parse', () => {
  assert.ok(rootOf(ROOT).ok);
  assert.ok(shardOf(SHARD).ok);
});

test('every standalone object: bytes over its ceiling are refused before anything else', () => {
  const big = new Uint8Array(2 * 1024 * 1024 + 1);
  refused(parseRoot(big, { digest: ANY_DIGEST, site: SITE, channel: 'live' }), 'oversize', 'root');
  refused(parseShard(new Uint8Array(256 * 1024 + 1), { digest: ANY_DIGEST, ...PLACE }), 'oversize', 'shard');
});

test('root and shard: the bytes must hash to the digest asked for', () => {
  refused(
    parseRoot(built.root.bytes, { digest: SHARD_DIGEST, site: SITE, channel: 'live' }),
    'digest_mismatch',
    'root',
  );
  const bytes = built.shards[0].bytes;
  refused(parseShard(bytes, { digest: built.root.digest, ...PLACE }), 'digest_mismatch', 'shard');
});

test('every standalone object: only canonical JSON (spacing, duplicate keys, floats, non-JSON)', () => {
  const text = Buffer.from(built.root.bytes).toString('utf8');
  const variants = [
    `${text} `,
    text.replace('{"channel"', '{ "channel"'),
    text.replace('{"channel":"live"', '{"channel":"preview","channel":"live"'),
    text.replace('"bits":0', '"bits":0.0'),
    text.slice(0, -1),
    '﻿' + text,
    `${text}\n`,
  ];
  for (const variant of variants) {
    const bytes = Buffer.from(variant, 'utf8');
    refused(
      parseRoot(bytes, { digest: digestBytes(bytes), site: SITE, channel: 'live' }),
      'not_canonical',
      variant.slice(0, 30),
    );
  }
  const badUtf8 = Buffer.from(canonicalBytes({ ...ROOT, site: 'ab' }));
  badUtf8[badUtf8.indexOf('"ab"') + 1] = 0xff; // decodes to U+FFFD; the canonical text of that is other bytes
  const badContext = { digest: digestBytes(badUtf8), site: `\uFFFDb`, channel: 'live' };
  refused(parseRoot(badUtf8, badContext), 'not_canonical', 'invalid UTF-8');
  const unsafe = Buffer.from(text.replace(/"count":\d+/, `"count":${2 ** 53}`), 'utf8');
  const unsafeContext = { digest: digestBytes(unsafe), site: SITE, channel: 'live' };
  refused(parseRoot(unsafe, unsafeContext), 'not_canonical', 'count past safe integers');
});

test('every standalone object: an unknown schema is an unknown format; another kind is malformed', () => {
  refused(rootOf({ ...ROOT, schema: 'eligibility-root/2' }), 'unknown_format', 'root v2');
  refused(shardOf({ ...SHARD, schema: 'eligibility-shard/2' }), 'unknown_format', 'shard v2');
  // Head records do not exist in format 1: their schema is a schema this build does not know.
  refused(rootOf({ ...ROOT, schema: 'eligibility-head/1' }), 'unknown_format', 'head schema as a root');
  refused(shardOf({ ...SHARD, schema: 'eligibility-head/1' }), 'unknown_format', 'head schema as a shard');
  const { schema: _schema, ...noSchema } = ROOT;
  refused(rootOf(noSchema), 'unknown_format', 'no schema');
  refused(rootOf({ ...SHARD }), 'malformed', 'a shard asked for as a root');
  refused(shardOf({ ...ROOT }), 'malformed', 'a root asked for as a shard');
  refused(rootOf([ROOT]), 'malformed', 'array');
});

test('root: fields and context', () => {
  refused(rootOf({ ...ROOT, extra: 1 }), 'malformed', 'extra field');
  const { site: _site, ...noSite } = ROOT;
  refused(rootOf(noSite), 'malformed', 'missing site');
  refused(rootOf(ROOT, { site: 'other' }), 'wrong_context', 'another site');
  refused(rootOf(ROOT, { channel: 'preview' }), 'wrong_context', 'another channel');
  refused(rootOf({ ...ROOT, site: 7 }), 'malformed', 'site type');
  refused(rootOf({ ...ROOT, site: { toString: null } }), 'malformed', 'site as an object');
  refused(rootOf({ ...ROOT, sets: [] }), 'malformed', 'sets as an array');
});

/** The root with one change to its sets, parsed. */
function rootWithSets(change) {
  const value = clone(ROOT);
  change(value.sets);
  return rootOf(value);
}

const ROOT_SET_NAME_CASES = [
  ['unknown set name', (s) => (s.unknown = s.code)],
  ['missing set', (s) => delete s.code],
  ['a preview set in a live root', (s) => (s['preview/media'] = s.media)],
];

const ROOT_SET_ENTRY_CASES = [
  ['bits 14', (s) => (s.media.bits = 14)],
  ['bits -1', (s) => (s.media.bits = -1)],
  ['bits string', (s) => (s.media.bits = '2')],
  ['bits object', (s) => (s.media.bits = { toString: null })],
  ['array one too long', (s) => s.media.shards.push(null)],
  ['array one too short', (s) => s.media.shards.pop()],
  ['upper-case digest', (s) => (s.media.shards[0] = 'sha256:' + 'A'.repeat(64))],
  ['short digest', (s) => (s.media.shards[0] = 'sha256:' + 'a'.repeat(63))],
  ['digest type', (s) => (s.media.shards[0] = 0)],
  ['negative count', (s) => (s.media.count = -1)],
  ['count type', (s) => (s.media.count = '3')],
  ['extra field in a set', (s) => (s.media.extra = 1)],
  ['missing count', (s) => delete s.media.count],
  ['null set', (s) => (s.media = null)],
];

test('root: an unknown, missing or foreign set name is an unknown format', () => {
  for (const [label, change] of ROOT_SET_NAME_CASES) refused(rootWithSets(change), 'unknown_format', label);
});

test('root: every rule of a set entry', () => {
  for (const [label, change] of ROOT_SET_ENTRY_CASES) refused(rootWithSets(change), 'malformed', label);
});

test('root and shard: a reader without a digest is refused, never an unchecked read', () => {
  const rootContext = { site: SITE, channel: 'live' };
  assert.throws(() => parseRoot(built.root.bytes, rootContext), TypeError);
  assert.throws(() => parseRoot(built.root.bytes, { ...rootContext, digest: undefined }), TypeError);
  assert.throws(() => parseShard(built.shards[0].bytes, PLACE), TypeError);
  assert.throws(() => parseShard(built.shards[0].bytes, { ...PLACE, digest: 'sha256:x' }), TypeError);
});

test('shard: fields, its place, and members', () => {
  refused(shardOf({ ...SHARD, extra: 1 }), 'malformed', 'extra field');
  refused(shardOf({ ...SHARD, set: 'future' }), 'unknown_format', 'unknown set name');
  const { set: _set, ...noSet } = SHARD;
  refused(shardOf(noSet), 'unknown_format', 'missing set name');
  refused(shardOf({ ...SHARD, set: { toString: null } }), 'unknown_format', 'set as an object');
  refused(shardOf({ ...SHARD, bits: { toString: null } }), 'wrong_context', 'bits as an object');
  refused(shardOf({ ...SHARD, shard: { toString: null } }), 'wrong_context', 'shard as an object');
  refused(shardOf(SHARD, { set: 'preview/media' }), 'wrong_context', 'offered for another set');
  refused(shardOf(SHARD, { bits: PLACE.bits + 1, shard: 2 }), 'wrong_context', 'offered for another width');
  refused(shardOf(SHARD, { shard: 0 }), 'wrong_context', 'offered for another place');
  refused(shardOf({ ...SHARD, members: [] }), 'malformed', 'empty members');
  refused(shardOf({ ...SHARD, members: 'x' }), 'malformed', 'members not an array');
  const members = SHARD.members;
  refused(shardOf({ ...SHARD, members: [members[1], members[0]] }), 'malformed', 'unsorted');
  refused(shardOf({ ...SHARD, members: [members[0], members[0]] }), 'malformed', 'duplicate');
  refused(shardOf({ ...SHARD, members: [members[0].toUpperCase()] }), 'malformed', 'upper case');
  refused(shardOf({ ...SHARD, members: [members[0].slice(0, 64)] }), 'malformed', 'no extension');
  refused(shardOf({ ...SHARD, members: [`cd_${members[0].slice(0, 64)}`] }), 'malformed', 'a code id in media');
  const wrongPlace = `0${members[0].slice(1)}`;
  refused(shardOf({ ...SHARD, members: [wrongPlace] }), 'malformed', 'member of another place');
  assert.throws(() => parseShard(built.shards[0].bytes, { digest: SHARD_DIGEST, ...PLACE, shard: 99 }), RangeError);
});

test('code shard: ids of exactly 64 digits, no other length', () => {
  const place = { set: 'code', bits: 0, shard: 0 };
  const code = (members) => shardOf({ schema: 'eligibility-shard/1', ...place, members }, place);
  assert.ok(code([`cd_${'0'.repeat(64)}`, `cd_${'f'.repeat(64)}`]).ok, '64 digits');
  for (const digits of [31, 32, 33, 63, 65]) {
    refused(code([`cd_${'0'.repeat(digits)}`]), 'malformed', `${digits} digits`);
  }
  refused(code([`cr_${'0'.repeat(64)}`]), 'malformed', 'a content release id');
});

/** A context whose property `name` answers `first` on its first read and `later` after it. */
function shifting(context, name, first, later) {
  let reads = 0;
  return Object.defineProperty({ ...context }, name, {
    enumerable: true,
    get: () => (reads++ === 0 ? first : later),
  });
}

test('every parser reads its context once: a changing context cannot split the checks from the result', () => {
  const rootContext = shifting({ digest: built.root.digest, channel: 'live' }, 'site', SITE, 'other');
  const root = parseRoot(built.root.bytes, rootContext);
  assert.ok(root.ok);
  assert.equal(root.value.site, SITE);
  const shardContext = shifting({ digest: SHARD_DIGEST, set: 'media', bits: PLACE.bits }, 'shard', 1, 0);
  const shard = parseShard(Buffer.from(canonicalBytes(SHARD)), shardContext);
  assert.ok(shard.ok);
  assert.equal(shard.value.shard, 1);
});

test('the digest is checked on the bytes that are decoded: shadowed buffer or length properties change nothing', () => {
  const a = buildLive([], [`cd_${'1'.repeat(64)}`]).shards[0];
  const b = buildLive([], [`cd_${'2'.repeat(64)}`]).shards[0];
  assert.equal(a.bytes.length, b.bytes.length);
  const place = { set: 'code', bits: 0, shard: 0 };
  const shadowed = new Uint8Array(a.bytes);
  Object.defineProperty(shadowed, 'buffer', { value: new Uint8Array(b.bytes).buffer });
  const parsed = parseShard(shadowed, { ...place, digest: a.digest });
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value.members, [`cd_${'1'.repeat(64)}`]);
  refused(parseShard(shadowed, { ...place, digest: b.digest }), 'digest_mismatch', 'the bytes are those of A');
  const short = new Uint8Array(300 * 1024);
  Object.defineProperty(short, 'length', { value: 10 });
  refused(parseShard(short, { ...place, digest: a.digest }), 'oversize', 'a shadowed length');
});
