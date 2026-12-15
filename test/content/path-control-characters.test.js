// Control characters in a page's file references (src/content/local-path.ts): refused as written and as a percent
// escape, for every user of the shared path rules: data links, images, the paths sources offer and the names a
// plugin's media lands at, and companion records. Malformed escapes keep their own message; Unicode, spaces and a
// literal percent sign still name files.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { dataReferencePath } from '../../dist/content/data-reference.js';
import { relativeSegments } from '../../dist/content/local-path.js';
import { imageReferencePath } from '../../dist/content/media.js';
import { parseCompanions } from '../../dist/files/companions.js';
import { mediaTargets } from '../../dist/sources/media-targets.js';
import { DATA, TROOPS, buildPage, errors, pageText } from './data-helpers.js';

const ROOT = path.resolve('/site/content');
const PAGE = path.join(ROOT, 'p.md');
/** NUL, tab, LF, CR, unit separator, DEL, and the C1 characters NEL and APC. */
const ESCAPES = ['%00', '%09', '%0A', '%0D', '%0d', '%1F', '%7F', '%C2%85', '%C2%9F'];
const MALFORMED = ['%', '%0', '%ZZ', '%E0%A4', '%FF'];
const ALLOWED = {
  'a%20b': 'a b',
  '100%25': '100%',
  '%250D': '%0D',
  '%D0%BA%D0%B0%D1%80%D1%82%D0%B0': 'карта',
  'cafe%CC%81': 'café',
  '%C2%A0': ' ',
};

const segmentsOf = (reference) => relativeSegments(ROOT, PAGE, reference);

test('the path rules: a control character is refused, escaped or not, in a folder name too', () => {
  for (const escape of ESCAPES) {
    const raw = decodeURIComponent(escape);
    for (const reference of [`a${escape}b.geojson`, `a${raw}b.geojson`, `d${escape}/b.geojson`]) {
      assert.deepEqual(segmentsOf(reference), { ok: false, problem: 'control' }, JSON.stringify(reference));
    }
  }
});

test('the path rules: malformed escapes are an encoding problem; other characters are kept', () => {
  for (const escape of MALFORMED) {
    assert.deepEqual(segmentsOf(`a${escape}.geojson`), { ok: false, problem: 'encoding' }, escape);
  }
  for (const [written, name] of Object.entries(ALLOWED)) {
    assert.deepEqual(segmentsOf(`d/${written}.geojson`), { ok: true, segments: ['d', `${name}.geojson`] }, written);
  }
});

test('a data link and an image name the refused link and how to fix it', async () => {
  const cases = { 'data/a%0Db.geojson': ['CONTENT_DATA_PATH', ''], 'img/a%0Ab.png': ['CONTENT_IMAGE_PATH', '!'] };
  for (const [reference, [code, mark]] of Object.entries(cases)) {
    const page = await buildPage({ 'p.md': pageText(`${mark}[x](./${reference})`), 'data/ab.geojson': TROOPS });
    const [problem] = errors(page);
    assert.equal(problem.code, code);
    assert.ok(problem.message.includes(`"./${reference}" contains control characters`), problem.message);
    assert.match(problem.fix, /%0D/);
    assert.equal(page.body, null);
  }
});

test('a data link and an image with a bare percent sign: the fix says to write it as %25, and that works', async () => {
  const cases = { 'data/100%.geojson': ['CONTENT_DATA_PATH', ''], 'img/100%.png': ['CONTENT_IMAGE_PATH', '!'] };
  for (const [reference, [code, mark]] of Object.entries(cases)) {
    const page = await buildPage({ 'p.md': pageText(`${mark}[x](./${reference})`) });
    const [problem] = errors(page);
    assert.equal(problem.code, code);
    assert.ok(problem.message.includes(`"./${reference}" has invalid percent-encoding`), problem.message);
    assert.match(problem.fix, /`100%25\.png` for the file `100%\.png`/);
  }
  const files = { 'p.md': pageText('[x](./data/100%25.geojson)'), 'data/100%.geojson': TROOPS };
  assert.deepEqual(errors(await buildPage(files)), []);
});

test('sources are offered no such path, and a plugin media name with one lands nowhere', async () => {
  const targetOf = mediaTargets(ROOT, 'p.md', ['.geojson']);
  const input = { contentRoot: ROOT, sourceFile: PAGE };
  for (const escape of ESCAPES) {
    assert.equal(dataReferencePath({ ...input, reference: `a${escape}.geojson` }, DATA), null, escape);
    assert.equal(imageReferencePath({ ...input, reference: `a${escape}.png` }), null, escape);
    assert.equal(await targetOf(`a${escape}.geojson`), null, escape);
    assert.equal(await targetOf(`a${escape}.png`), null, escape);
  }
  assert.equal(await targetOf('карта 100%25.geojson'), 'карта 100%.geojson');
  assert.equal(await targetOf('карта 100%25.png'), 'карта 100%.png');
});

test('a companion record cannot name a file with one either', () => {
  const companions = [{ file: 'a\u0085.shp.zip', kind: 'shapefile-zip' }];
  const record = Buffer.from(JSON.stringify({ schema: 'data-companions/1', companions }));
  const parsed = parseCompanions(record, 'data/a.geojson');
  assert.equal(parsed.code, 'CONTENT_DATA_COMPANION');
  assert.match(parsed.message, /contains control characters/);
});
