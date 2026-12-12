// Companion records (src/files/companions.ts): `<data file>.companions.json` names prepared files of known kinds in
// the data file's folder. Pure parsing; the provider tests check the files themselves.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { companionsRecordOf, parseCompanions } from '../../dist/files/companions.js';

const bytes = (value) => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));
const parse = (record) => parseCompanions(bytes(record), 'data/troops.geojson');
const record = (...companions) => ({ schema: 'data-companions/1', companions });

test('a valid record gives content-root-relative names, kinds and content types', () => {
  assert.equal(companionsRecordOf('data/troops.geojson'), 'data/troops.geojson.companions.json');
  const parsed = parse(record({ file: 'troops.shp.zip', kind: 'shapefile-zip' }));
  assert.deepEqual(parsed, {
    ok: true,
    companions: [{ name: 'data/troops.shp.zip', kind: 'shapefile-zip', contentType: 'application/zip' }],
  });
  assert.deepEqual(parse(record()), { ok: true, companions: [] });
});

test('a file in another folder, a hidden file, an unknown kind or a wrong suffix is refused with a fix', () => {
  const other = parse(record({ file: '../troops.shp.zip', kind: 'shapefile-zip' }));
  assert.equal(other.code, 'CONTENT_DATA_COMPANION');
  assert.equal(
    other.message,
    '"troops.geojson.companions.json" names "../troops.shp.zip", which is not in the same folder.',
  );
  assert.match(other.fix, /next to the data file/);
  assert.match(parse(record({ file: '.troops.shp.zip', kind: 'shapefile-zip' })).message, /a hidden file/);
  const kind = parse(record({ file: 'troops.gpkg', kind: 'geopackage' }));
  assert.match(kind.message, /unknown kind "geopackage"/);
  assert.equal(kind.fix, 'Use one of: shapefile-zip.');
  assert.match(parse(record({ file: 'troops.zip', kind: 'shapefile-zip' })).message, /must end with "\.shp\.zip"/);
  const twice = { file: 'troops.shp.zip', kind: 'shapefile-zip' };
  assert.match(parse(record(twice, twice)).message, /names "troops.shp.zip" twice/);
});

test('broken JSON, a wrong schema, unknown keys and missing members are refused with the record shape as fix', () => {
  for (const broken of [
    '{"schema": ',
    { schema: 'data-companions/2', companions: [] },
    { schema: 'data-companions/1' },
    { ...record(), extra: 1 },
    record({ file: 'troops.shp.zip' }),
    record({ file: 'troops.shp.zip', kind: 'shapefile-zip', note: 'x' }),
    record('troops.shp.zip'),
  ]) {
    const parsed = parse(broken);
    assert.equal(parsed.ok, false, JSON.stringify(broken));
    assert.equal(parsed.code, 'CONTENT_DATA_COMPANION');
    assert.match(parsed.message, /^"troops\.geojson\.companions\.json" /);
    assert.match(parsed.fix, /\S/);
  }
});
