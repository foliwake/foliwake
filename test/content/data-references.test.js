// Data links on a site with the `data` setting (src/content/page-data.ts): in the body and in block fields, never in
// a heading field; the path rules of images with CONTENT_DATA_* codes; the file and its companions checked.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DATA, TROOPS, buildPage, errors, pageText } from './data-helpers.js';

const troops = { 'data/troops.geojson': TROOPS };

test('a body link to a GeoJSON file: listed in the page result with its size and feature count', async () => {
  const p = await buildPage({ 'p.md': pageText('[Army](./data/troops.geojson)'), ...troops });
  assert.deepEqual(errors(p), []);
  const bytes = Buffer.byteLength(JSON.stringify(TROOPS));
  const file = { url: '/media/data/troops.geojson', kind: 'geojson', type: 'application/geo+json', bytes };
  assert.deepEqual(p.data, { 'data/troops.geojson': { ...file, features: 2, companions: [] } });
  assert.deepEqual(p.images, []);
});

test('a link in a list field of a site block is a data link; in a heading field it is refused', async () => {
  const block = ':::story-map\n\n## Map\n\n- [Army](./data/troops.geojson)\n- [Cities](./data/troops.geojson)\n\n:::';
  const p = await buildPage({ 'p.md': pageText(block, { authoring: 'blocks-v3' }), ...troops });
  assert.deepEqual(errors(p), []);
  assert.match(
    p.body,
    /<a href="\/media\/data\/troops\.geojson" type="application\/geo\+json" data-file="geojson">Army<\/a>/,
  );
  const heading = ':::story-map\n\n## [Map](./data/troops.geojson)\n\n:::';
  const refused = await buildPage({ 'p.md': pageText(heading, { authoring: 'blocks-v3' }), ...troops });
  const [problem] = errors(refused);
  assert.equal(problem.code, 'BLOCKS_INLINE_UNSUPPORTED');
  assert.equal(problem.message, 'A data link is not allowed in heading fields; put it in a text or list field.');
});

test('a link to an ordinary page or another file type is not touched', async () => {
  const body = '[Other](./other.md) [Notes](./notes.csv) [Site](https://example.org/a.geojson)';
  const p = await buildPage({ 'p.md': pageText(body), ...troops });
  assert.deepEqual(errors(p), []);
  assert.equal(p.data, undefined);
  assert.match(p.body, /<a href="\.\/notes\.csv">Notes<\/a>/);
});

test('path problems: outside the folder, a hidden folder, letter case, a missing file, a query', async () => {
  const cases = {
    '[a](../troops.geojson)': [
      'CONTENT_DATA_OUTSIDE_ROOT',
      'Data file "../troops.geojson" points outside the content folder.',
    ],
    '[a](./.hidden/troops.geojson)': [
      'CONTENT_DATA_PATH',
      'Data file path "./.hidden/troops.geojson" contains a hidden file or folder.',
    ],
    '[a](./data/Troops.geojson)': [
      'CONTENT_DATA_NOT_FOUND',
      'Data file "./data/Troops.geojson" was not found (the name on disk is "troops.geojson").',
    ],
    '[a](./data/army.geojson)': ['CONTENT_DATA_NOT_FOUND', 'Data file "./data/army.geojson" was not found.'],
    '[a](./data/troops.geojson?x=1)': [
      'CONTENT_DATA_PATH',
      'Data file path "./data/troops.geojson?x=1" must not contain a query or fragment.',
    ],
  };
  for (const [body, [code, message]] of Object.entries(cases)) {
    const p = await buildPage({ 'p.md': pageText(body), '.hidden/troops.geojson': TROOPS, ...troops });
    const [problem] = errors(p);
    assert.equal(problem?.code, code, body);
    assert.equal(problem.message, message, body);
    assert.ok(problem.fix, body);
    assert.equal(problem.line, 9, body);
    assert.equal(problem.column, 1, body);
    assert.equal(p.body, null, body);
  }
});

test('the bytes: invalid GeoJSON and a file over 5 MB are refused at the link', async () => {
  const invalid = await buildPage({
    'p.md': pageText('[a](./data/bad.geojson)'),
    'data/bad.geojson': { type: 'Point', coordinates: [24, 154] },
  });
  assert.equal(errors(invalid)[0].code, 'CONTENT_DATA_INVALID');
  assert.equal(
    errors(invalid)[0].message,
    '"./data/bad.geojson" is not valid GeoJSON: the geometry has a latitude of 154.',
  );
  const padding = ' '.repeat(6.2 * 1024 * 1024);
  const large = await buildPage({
    'p.md': pageText('[a](./data/big.geojson)'),
    'data/big.geojson': `${JSON.stringify(TROOPS)}${padding}`,
  });
  assert.equal(errors(large)[0].code, 'CONTENT_DATA_TOO_LARGE');
  const size = Buffer.byteLength(`${JSON.stringify(TROOPS)}${padding}`);
  const ceiling = 'the installation allows up to 50 MB (52428800 bytes)';
  const limits = `this site's geojson limit is 5 MB (5242880 bytes); ${ceiling}`;
  assert.equal(errors(large)[0].message, `"./data/big.geojson" is 6.2 MB (${size} bytes), over the limit: ${limits}.`);
  const command = '`foliwake site set files.limits.geojson.maxBytes <bytes>`, or in the project file';
  const raise = `Or raise "files.limits.geojson.maxBytes" up to 50 MB (52428800 bytes): ${command}.`;
  assert.equal(errors(large)[0].fix, `Simplify the shapes or split the file. ${raise}`);
});

test('companions: listed with the record; a named file that is missing is refused', async () => {
  const record = { schema: 'data-companions/1', companions: [{ file: 'troops.shp.zip', kind: 'shapefile-zip' }] };
  const files = {
    'p.md': pageText('[a](./data/troops.geojson)'),
    ...troops,
    'data/troops.geojson.companions.json': record,
  };
  const p = await buildPage({ ...files, 'data/troops.shp.zip': new Uint8Array([0x50, 0x4b, 3, 4]) });
  assert.deepEqual(errors(p), []);
  assert.equal(p.data['data/troops.geojson'].record, 'data/troops.geojson.companions.json');
  const companion = { name: 'data/troops.shp.zip', kind: 'shapefile-zip', type: 'application/zip', bytes: 4 };
  assert.deepEqual(p.data['data/troops.geojson'].companions, [companion]);
  assert.doesNotMatch(p.body, /shp\.zip/, 'a companion file is not in the HTML');
  const missing = await buildPage(files);
  const [problem] = errors(missing);
  assert.equal(problem.code, 'CONTENT_DATA_COMPANION');
  assert.equal(problem.message, '"troops.geojson.companions.json" names "troops.shp.zip", which was not found.');
  assert.equal(problem.fix, 'Build the data again, or remove the entry.');
});

test('text files only with an allow list; never HTML', async () => {
  const files = { 'p.md': pageText('[Table](./data/t.csv)'), 'data/t.csv': 'a,b\n1,2\n' };
  assert.equal((await buildPage(files)).data, undefined);
  const allowed = await buildPage(files, { data: { ...DATA, allow: ['.csv'] } });
  assert.equal(allowed.data['data/t.csv'].type, 'text/csv; charset=utf-8');
  assert.match(allowed.body, /type="text\/csv; charset=utf-8" data-file="text"/);
});
