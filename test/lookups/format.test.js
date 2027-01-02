// The stored objects of a lookup (docs/contracts/releases-delivery.md §3.10): golden bytes and digests, what makes a new
// version and what does not, the history, and parsers that refuse whatever is not exactly the format.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import {
  buildLookup,
  LOOKUP_LIMITS,
  lookupFileKey,
  lookupHistoryKey,
  LookupRefused,
  lookupSummary,
  lookupVersionKey,
  parseLookupFile,
  parseLookupVersion,
} from '@foliwake/release-formats/lookups';
import {
  emptyHistory,
  historyObject,
  isWithdrawn,
  parseLookupHistory,
  wasLive,
  withoutWithdrawn,
  withVersion,
  withWithdrawn,
} from '@foliwake/release-formats/lookup-history';
import { digestBytes } from '@foliwake/versioned-repository/canonical';

const T = { timeout: 30_000 };
const VECTORS = new URL('../../packages/release-formats/vectors/lookups.json', import.meta.url);
const vectors = JSON.parse(await readFile(VECTORS, 'utf8'));
const { parts, defaultLanguage, expected } = vectors;

const clone = (value) => structuredClone(value);
const bytesOf = (value) => Buffer.from(JSON.stringify(value));
const build = (change = () => {}, language = defaultLanguage) => {
  const input = clone(parts);
  change(input);
  return buildLookup(input, language);
};

test('golden vector: files, version object, keys and summary', T, () => {
  const built = build();
  assert.deepEqual(
    built.files.map((file) => file.bytes.toString('utf8')),
    expected.files,
  );
  assert.equal(built.versionBytes.toString('utf8'), expected.version);
  assert.equal(built.id, expected.id);
  assert.deepEqual(lookupSummary(built.id, built.version), expected.summary);
  assert.equal(lookupVersionKey(built.id), `lookups/versions/${built.id.slice(3)}.json`);
  const { digest } = built.files[0];
  assert.equal(digest, digestBytes(built.files[0].bytes));
  assert.equal(lookupFileKey(digest), `lookups/files/sha256/${digest.slice(7)}`);
});

test('a new version comes from a value, a record, a field, a scope, a language or the default language', T, () => {
  const { id } = build();
  assert.equal(build().id, id);
  const changes = {
    value: (input) => (input[0].records[0].fields.minutes = 6),
    record: (input) => input.forEach((part) => part.records.splice(1)),
    field: (input) => input.forEach((part) => part.records.forEach((r) => (r.fields.extra = null))),
    scope: (input) => input.forEach((part) => (part.scope = 'C')),
    language: (input) => input.splice(0, 1),
  };
  const ids = Object.values(changes).map((change) => build(change).id);
  ids.push(build(undefined, 'de').id);
  assert.equal(new Set([id, ...ids]).size, 7);
  const reordered = build((input) => {
    input[0].records[0].fields = Object.fromEntries(Object.entries(input[0].records[0].fields).reverse());
  });
  assert.equal(reordered.id, id, 'the order of the fields changes nothing');
});

test('a lookup without records, with too many files or too large a file is refused', T, () => {
  assert.throws(() => build((input) => input.forEach((part) => part.records.splice(0))), LookupRefused);
  const many = Array.from({ length: LOOKUP_LIMITS.files + 1 }, (_, i) => ({ ...parts[0], scope: `s${i}` }));
  assert.throws(() => buildLookup(many, 'de'), /65 files, and at most 64/);
  const text = 'x'.repeat(LOOKUP_LIMITS.fileBytes);
  const large = () => build((input) => (input[0].records[0].fields.title = text));
  assert.throws(large, (error) => error instanceof LookupRefused && /^de\/A has \d+ bytes/.test(error.message));
});

test('the parsers read what was built and refuse anything else', T, () => {
  const { version, versionBytes, files } = build();
  assert.deepEqual(parseLookupVersion(versionBytes), version);
  const records = parseLookupFile(files[0].bytes, version.files[0], version.fields);
  assert.deepEqual([...records.keys()], ['10', '2']);
  assert.equal(records.get('2'), JSON.stringify(JSON.parse(expected.files[0]).records[1]));

  const damagedVersions = [
    (v) => (v.schema = 'lookup-version/2'),
    (v) => (v.extra = 1),
    (v) => delete v.media,
    (v) => v.media.push('x'),
    (v) => v.fields.reverse(),
    (v) => (v.files = []),
    (v) => v.files.reverse(),
    (v) => v.files.push(v.files[0]),
    (v) => (v.files[0].digest = 'sha256:12'),
    (v) => (v.files[0].bytes = -1),
    (v) => (v.files[0].scope = '../x'),
    (v) => (v.scoped = false),
    (v) => (v.defaultLanguage = 'fr'),
  ];
  for (const damage of damagedVersions) {
    const value = clone(version);
    damage(value);
    assert.equal(parseLookupVersion(bytesOf(value)), null, damage.toString());
  }
  const damagedFiles = [
    (f) => (f.records[0].fields.cost = 1),
    (f) => delete f.records[0].fields.title,
    (f) => f.records.reverse(),
    (f) => (f.records[1].key = f.records[0].key),
    (f) => f.records.pop(),
    (f) => (f.language = 'en'),
    (f) => (f.scope = 'B'),
    (f) => (f.more = 1),
  ];
  for (const damage of damagedFiles) {
    const value = JSON.parse(expected.files[0]);
    damage(value);
    assert.equal(parseLookupFile(bytesOf(value), version.files[0], version.fields), null, damage.toString());
  }
  assert.equal(parseLookupVersion(Buffer.from('{')), null);
  assert.equal(parseLookupFile(Buffer.from('null'), version.files[0], version.fields), null);
  const longer = { ...version.files[0], bytes: version.files[0].bytes + 1 };
  assert.equal(parseLookupFile(Buffer.from(expected.files[0]), longer, version.fields), null, 'another size');
});

const idOf = (n) => `cp_${n.toString(16).padStart(64, '0')}`;
const AT = '2030-01-02T03:04:05.000Z';
const LATER = '2030-02-02T03:04:05.000Z';

test('the history: each version once, withdrawn and back, golden digest', T, () => {
  const one = withVersion(emptyHistory('recipes'), idOf(1), AT);
  const two = withVersion(one, idOf(2), LATER);
  assert.equal(withVersion(two, idOf(1), LATER), two, 'a version that was live keeps its first time');
  const withdrawn = withWithdrawn(two, [idOf(1)], LATER);
  assert.ok(wasLive(withdrawn, idOf(1)) && isWithdrawn(withdrawn, idOf(1)) && !isWithdrawn(withdrawn, idOf(2)));
  assert.equal(withWithdrawn(withdrawn, [idOf(1)], AT), withdrawn);
  assert.deepEqual(withWithdrawn(two, [idOf(1), idOf(1)], LATER), withdrawn, 'named twice, withdrawn once');
  assert.throws(() => withWithdrawn(two, [idOf(3)], LATER), /was never live/);
  assert.throws(() => withVersion(withdrawn, idOf(1), LATER), /was withdrawn/);
  assert.deepEqual(withoutWithdrawn(withdrawn, [idOf(1)]), two);
  assert.equal(withoutWithdrawn(two, [idOf(1)]), two);
  const object = historyObject(withdrawn);
  assert.equal(object.digest, expected.history);
  assert.equal(lookupHistoryKey(object.digest), `lookups/history/sha256/${object.digest.slice(7)}`);
  assert.deepEqual(parseLookupHistory(object.bytes, 'recipes'), withdrawn);
});

test('a history of another collection, or not exactly in its format, is refused; the limit holds', T, () => {
  const history = withWithdrawn(withVersion(emptyHistory('recipes'), idOf(1), AT), [idOf(1)], AT);
  assert.equal(parseLookupHistory(historyObject(history).bytes, 'places'), null);
  const damages = [
    (h) => (h.extra = 1),
    (h) => h.versions.push(h.versions[0]),
    (h) => h.versions.pop(),
    (h) => (h.versions[0].at = 'yesterday'),
    (h) => (h.versions[0].version = 'cp_1'),
    (h) => (h.schema = 'x'),
  ];
  for (const damage of damages) {
    const value = clone(history);
    damage(value);
    assert.equal(parseLookupHistory(bytesOf(value), 'recipes'), null, damage.toString());
  }
  const versions = Array.from({ length: LOOKUP_LIMITS.versions }, (_, i) => ({ version: idOf(i), at: AT }));
  const full = { ...emptyHistory('recipes'), versions };
  const { bytes } = historyObject(full);
  assert.ok(bytes.length < 600_000, `${bytes.length} bytes`);
  assert.deepEqual(parseLookupHistory(bytes, 'recipes'), full);
  assert.throws(() => withVersion(full, idOf(9_999), AT), /5000 versions/);
  assert.equal(withVersion(full, idOf(3), AT), full);
});
