// The asset domain of the shared bindings module (docs/contracts/media-catalog.md §6, §7): the golden vectors of pages,
// what a bound version keeps in a collector, the grammar of references, and the map of a source snapshot.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { bindingsDigest } from '../../dist/bindings/records.js';
import { bindingRoots } from '../../dist/bindings/retention.js';
import { ASSET_OBJECTS, AssetIndex, assetBinding, nameOf } from '../../dist/catalog/index.js';
import { fieldOccurrence } from '../../dist/content/page-assets.js';
import { nearestNames } from '../../dist/content/near-names.js';
import { pageInputDigest } from '../../dist/shared/page-inputs.js';
import { parseManifest } from '../../dist/sources/snapshot-manifest.js';
import { createMemoryStore } from '../../dist/store/memory.js';

const { pages } = JSON.parse(
  await readFile(new URL('../fixtures/media-catalog/binding.json', import.meta.url), 'utf8'),
);
const ITEM = 'as_7k2m9x4q1c8v5b3n6d0f';
const PINNED = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

for (const { name, metadata, uses, bindings_digest: digest } of pages) {
  test(`golden page "${name}": its record, key and digests`, () => {
    const bound = assetBinding({ uses: uses.record.uses, versions: metadata.assets.versions });
    assert.deepEqual(bound.binding, metadata.assets);
    assert.equal(bound.upload.key, uses.key);
    assert.equal(bound.upload.bytes.length, uses.bytes);
    assert.equal(bindingsDigest({ assets: bound.binding }), digest);
  });
}

test('a retained page keeps its uses record and the object of each bound version, by its class', async () => {
  const channel = { entries: pages.map(({ metadata }) => ({ metadata })) };
  const { keys } = await bindingRoots(createMemoryStore(), [channel], { assets: ASSET_OBJECTS });
  const expected = [
    ...pages.map(({ uses }) => uses.key),
    `private/${'b'.repeat(64)}.png`,
    `media/${'e'.repeat(64)}.mp3`,
  ];
  assert.deepEqual([...keys].sort(), expected.sort());
});

test('the forms of a reference', () => {
  const forms = {
    'asset:maps/old-town': { by: 'path', path: 'maps/old-town' },
    [`asset:~${ITEM}`]: { by: 'id', id: ITEM },
    'asset:maps/old-town@2': 'version',
    [`asset:~${ITEM}@2`]: 'version',
    'asset:@org/logo': 'library',
    'asset:Maps/Old': 'form',
    'asset:maps/old-town.png': 'form',
    'asset:': 'form',
    'asset:~as_short': 'form',
  };
  for (const [reference, expected] of Object.entries(forms)) assert.deepEqual(nameOf(reference), expected, reference);
});

test('an item is found by its path, a former path and its id; near names count former paths', () => {
  const item = { id: ITEM, kind: 'image', path: 'maps/old-town', aliases: ['town/map'] };
  const index = new AssetIndex({ items: { [ITEM]: item } });
  for (const name of ['maps/old-town', 'town/map']) assert.equal(index.find({ by: 'path', path: name }), item);
  assert.equal(index.find({ by: 'id', id: ITEM }), item);
  assert.equal(index.find({ by: 'path', path: 'constructor' }), null);
  assert.deepEqual(index.near('town/mapp'), ['town/map']);
});

test('at most three near names, nearest first, and none that is far', () => {
  const names = ['maps/a1', 'maps/a2', 'maps/a34', 'maps/a', 'something/else'];
  assert.deepEqual(nearestNames('maps/a1', names, 3), ['maps/a1', 'maps/a', 'maps/a2']);
  assert.deepEqual(nearestNames('zzzz', names, 3), []);
});

test('a field of a component fence as an occurrence', () => {
  assert.equal(fieldOccurrence(2, 'steps[0].image.src'), 'block:2:steps-0-image-src');
  assert.equal(fieldOccurrence(1, 'image.src'), 'block:1:image-src');
});

test('the source identity holds which item a name means, and nothing on a page without items', () => {
  const markdownBytes = Buffer.from('x');
  const plain = pageInputDigest({ markdownBytes });
  assert.equal(pageInputDigest({ markdownBytes, assets: {} }), plain);
  assert.equal(pageInputDigest({ markdownBytes, assets: undefined }), plain);
  const named = (id) => pageInputDigest({ markdownBytes, assets: { 'asset:a': id } });
  assert.notEqual(named('as_1'), plain);
  assert.notEqual(named('as_1'), named('as_2'));
});

const SNAPSHOT = {
  schema: 'source-snapshot/1',
  site: 's',
  source: 'c',
  plugin: 'p',
  packageVersion: '1',
  normalizationVersion: '1',
  config_digest: PINNED,
  consistency: 'observed-current',
  revision: null,
  binding: null,
  items: [],
  files: {},
  diagnostics: { warnings: 0 },
  created_at: '2026-01-01T00:00:00Z',
};
const MAPS = {
  'a map': [{ 'asset:a': { item: ITEM, ref: 'asset:a' } }, true],
  'no map': [undefined, true],
  'an id of another form': [{ 'asset:a': { item: 'as_x', ref: 'asset:a' } }, false],
  'a missing reference': [{ 'asset:a': { item: ITEM } }, false],
  'a list': [[], false],
};
for (const [name, [assets, accepted]] of Object.entries(MAPS)) {
  test(`a snapshot manifest with ${name} is ${accepted ? 'read back as it is' : 'refused'}`, () => {
    const record = assets === undefined ? SNAPSHOT : { ...SNAPSHOT, assets };
    if (accepted) assert.deepEqual(parseManifest(record, 'c', 'm'), record);
    else assert.throws(() => parseManifest(record, 'c', 'm'), /not a source snapshot manifest/);
  });
}
