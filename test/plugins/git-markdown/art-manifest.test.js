// Art manifests of git-markdown (plugins/git-markdown/lib/art-manifest.js): format, validation, layering.
import '../../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { mergeArtTables, parseArtManifest } from '../../../plugins/git-markdown/dist/lib/art-manifest.js';

const ID = (n) => `1DriveFile${String(n).padStart(10, '0')}`;
const manifest = (art) => JSON.stringify({ schema: 'foliwake-art/1', art });

test('a manifest maps keys (with or without art:) to a default and country overrides', () => {
  const parsed = parseArtManifest(
    manifest({
      'art:overtaking/truck-behind-car': {
        default: { drive: ID(1), sha256: 'a'.repeat(64), type: 'PNG' },
        am: { drive: ID(2) },
      },
      'signs/stop': { default: { drive: ID(3), md5: 'b'.repeat(32), size: 12 } },
    }),
  );
  assert.equal(parsed.ok, true);
  const truck = parsed.table.get('overtaking/truck-behind-car');
  assert.deepEqual([...truck.keys()], ['default', 'am']);
  assert.deepEqual(truck.get('default'), { drive: ID(1), sha256: 'a'.repeat(64), md5: null, size: null, type: 'png' });
  assert.equal(parsed.table.get('signs/stop').get('default').size, 12);
});

test('an older path list (no "art") adds no key; malformed manifests say why', () => {
  assert.deepEqual([...parseArtManifest(JSON.stringify({ files: { 'art/x.png': {} } })).table], []);
  const bad = [
    ['{', /not valid JSON/],
    [JSON.stringify({ art: {} }), /"schema"/],
    [manifest({ 'Bad Key': { default: { drive: ID(1) } } }), /not an art key/],
    [manifest({ a: { xx1: { drive: ID(1) } } }), /not "default" or a country code/],
    [manifest({ a: { default: { drive: 'short' } } }), /Drive file ID/],
    [manifest({ a: { default: { drive: ID(1), type: 'svg' } } }), /"type"/],
  ];
  for (const [text, why] of bad) {
    const parsed = parseArtManifest(text);
    assert.equal(parsed.ok, false, text);
    assert.match(parsed.message, why);
  }
});

test('layering: the repository manifest wins per key and variant over the shared library', () => {
  const library = parseArtManifest(
    manifest({ a: { default: { drive: ID(1) }, am: { drive: ID(2) } }, b: { default: { drive: ID(3) } } }),
  );
  const own = parseArtManifest(manifest({ a: { ge: { drive: ID(4) }, am: { drive: ID(5) } } }));
  const merged = mergeArtTables(library.table, own.table);
  assert.deepEqual(
    [...merged.get('a')].map(([v, e]) => [v, e.drive]),
    [
      ['default', ID(1)],
      ['am', ID(5)],
      ['ge', ID(4)],
    ],
  );
  assert.equal(merged.get('b').get('default').drive, ID(3));
  assert.equal(library.table.get('a').get('am').drive, ID(2), 'the library table is not changed');
});
