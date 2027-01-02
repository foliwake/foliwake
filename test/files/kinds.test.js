// The kinds registry v2 (src/files/kinds.ts): a kind is policy (default, ceiling, availability, delivery), a format
// is what the bytes are (extension, true aliases, media type, check). Each extension in one format of one kind,
// each data format with the type and delivery of the shared table origins read, `image` an entry that no data lookup
// returns and whose originals are of the private key class, and no kind a browser runs or renders as a page.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DATA_FILE_FORMATS, DATA_FILE_TYPES } from '@foliwake/release-formats/data-files';
import { bytesReader, bytesToCheck } from '../../dist/files/byte-reader.js';
import {
  DATA_KINDS,
  FILE_KINDS,
  allowableKinds,
  dataCacheContext,
  dataExtensionsOf,
  dataSettingsOfExtensions,
  extensionsOf,
  fileContentType,
  fileKindById,
  kindFor,
  kindForAny,
  originalKindFor,
  storedExtOf,
} from '../../dist/files/kinds.js';
import { isPrivateKey, storedKeyOf } from '../../dist/files/key-class.js';
import { WHOLE_VALIDATION_MAX } from '../../dist/files/limits.js';
import { NEVER_KIND_EXTENSIONS, registryProblems } from '../../dist/files/registry-rules.js';
import { DEFAULT_LIMITS } from '../../dist/media/index.js';

const NONE = { allow: [], maxReleaseBytes: 1 };
const NEVER = ['.html', '.htm', '.xhtml', '.svg', '.js', '.mjs', '.wasm', '.exe', '.sh'];

test('the registry: the data kinds and the image policy entry; each extension in one format', () => {
  assert.deepEqual(
    FILE_KINDS.map((kind) => kind.id),
    ['geojson', 'audio', 'text', 'indexed', 'video', 'image'],
  );
  assert.deepEqual(
    DATA_KINDS.map((kind) => kind.id),
    ['geojson', 'audio', 'text', 'indexed', 'video'],
  );
  const all = FILE_KINDS.flatMap(extensionsOf);
  assert.equal(new Set(all).size, all.length, 'no extension in two formats');
  assert.deepEqual(registryProblems(FILE_KINDS), []);
  for (const kind of FILE_KINDS) {
    assert.ok(kind.maxBytes > 0 && kind.maxBytes <= kind.ceilingBytes && kind.noun && kind.tooLargeFix, kind.id);
  }
});

test('defaults and ceilings are registry data; a kind checked whole stays within WHOLE_VALIDATION_MAX', () => {
  const sizes = Object.fromEntries(FILE_KINDS.map((kind) => [kind.id, [kind.maxBytes, kind.ceilingBytes]]));
  const MB = 1024 * 1024;
  assert.deepEqual(sizes, {
    geojson: [5 * MB, 50 * MB],
    audio: [20 * MB, 200 * MB],
    text: [5 * MB, 50 * MB],
    indexed: [100 * MB, 2048 * MB],
    video: [100 * MB, 2048 * MB],
    image: [20 * MB, 20 * MB],
  });
  for (const kind of FILE_KINDS.filter((each) => each.formats.some((format) => format.validate === 'whole'))) {
    assert.ok(kind.ceilingBytes <= WHOLE_VALIDATION_MAX, kind.id);
  }
  assert.equal(fileKindById('image').maxBytes, DEFAULT_LIMITS.maxBytes, 'the image pipeline has the same limit');
});

test('a data format has the type and delivery of the shared table that origins read', () => {
  for (const kind of DATA_KINDS) {
    for (const format of kind.formats) {
      assert.equal(format.contentType, DATA_FILE_TYPES[format.ext], format.ext);
      assert.deepEqual(DATA_FILE_FORMATS[format.ext].delivery, kind.delivery, format.ext);
    }
  }
  assert.equal(fileKindById('audio').delivery.range, true);
  assert.equal(fileKindById('geojson').delivery.range, false);
  assert.equal(fileKindById('text').delivery.range, false);
  const inParts = { range: true, rangesOnlyAbove: 8 * 1_048_576, disposition: 'inline', sandbox: false };
  assert.deepEqual(fileKindById('indexed').delivery, inParts);
  const alsoWhole = FILE_KINDS.filter((kind) => kind.id !== 'indexed');
  for (const kind of alsoWhole) assert.equal(kind.delivery.rangesOnlyAbove, null, kind.id);
});

test('the rules catch a broken entry: two formats of one extension, a never-kind, a whole check over the bound', () => {
  const [geojson, audio] = FILE_KINDS;
  const twice = { ...audio, id: 'other', formats: audio.formats };
  assert.match(registryProblems([geojson, audio, twice]).join('\n'), /\.mp3 is in two formats/);
  const html = { ...audio, id: 'page', formats: [{ ...audio.formats[0], ext: '.html' }] };
  assert.match(registryProblems([html]).join('\n'), /\.html can never be a kind/);
  const huge = { ...geojson, ceilingBytes: WHOLE_VALIDATION_MAX + 1 };
  assert.match(registryProblems([huge]).join('\n'), /whole check over WHOLE_VALIDATION_MAX/);
  const headless = { ...audio, formats: [{ ...audio.formats[0], headBytes: undefined }] };
  assert.match(registryProblems([headless]).join('\n'), /names its headBytes/);
  const indexed = fileKindById('indexed');
  const unchecked = { ...indexed, formats: [{ ...indexed.formats[0], checkWhole: undefined }] };
  assert.match(registryProblems([unchecked]).join('\n'), /\.fwix: a stream format, and only one, has checkWhole/);
  const unbounded = { ...indexed, formats: [{ ...indexed.formats[0], headBytes: undefined }] };
  assert.match(registryProblems([unbounded]).join('\n'), /\.fwix: a head check names its headBytes/);
});

test('key classes: data files are media, image originals private; the rules hold every kind to its class', () => {
  const classes = Object.fromEntries(FILE_KINDS.map((kind) => [kind.id, kind.keyClass]));
  const data = { geojson: 'media', audio: 'media', text: 'media', indexed: 'media', video: 'media' };
  assert.deepEqual(classes, { ...data, image: 'private' });
  for (const extension of ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.svg']) {
    assert.equal(originalKindFor(extension)?.id, 'image', extension);
  }
  for (const extension of ['.mp3', '.geojson', '.csv', '.fwix', '.svgz', '.html'])
    assert.equal(originalKindFor(extension), null);
  const sha = 'ab'.repeat(32);
  assert.equal(storedKeyOf('private', sha, '.png'), `private/${sha}.png`);
  assert.equal(storedKeyOf('media', sha, '.mp3'), `media/${sha}.mp3`);
  assert.ok(isPrivateKey(`private/${sha}.png`) && !isPrivateKey(`media/${sha}.png`));
  const [geojson] = FILE_KINDS;
  const deliveredPrivate = { ...geojson, keyClass: 'private' };
  assert.match(registryProblems([deliveredPrivate]).join('\n'), /geojson: its key class must be media/);
  const publicOriginal = { ...fileKindById('image'), keyClass: 'media' };
  assert.match(registryProblems([publicOriginal]).join('\n'), /image: its key class must be private/);
});

test('never a kind: types a browser runs or renders as a page', () => {
  for (const extension of NEVER) {
    assert.ok(NEVER_KIND_EXTENSIONS.includes(extension), extension);
    assert.equal(kindForAny(extension), null, extension);
    assert.equal(kindFor(extension, { allow: [extension], maxReleaseBytes: 1 }), null, extension);
    assert.equal(DATA_FILE_TYPES[extension], undefined, extension);
  }
  assert.equal(fileContentType('.html'), 'application/octet-stream');
});

test('the key keeps the format extension: .webm is never MP4, .json never .csv; image is no data kind', () => {
  assert.equal(kindForAny('.webm'), null, 'MP4 is the one video format');
  assert.equal(storedExtOf('.webm'), 'webm');
  assert.equal(fileContentType('.webm'), 'application/octet-stream');
  assert.equal(storedExtOf('.json'), 'json');
  assert.equal(storedExtOf('.csv'), 'csv');
  assert.equal(fileContentType('.json'), 'application/json');
  for (const extension of ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif']) {
    assert.equal(kindForAny(extension), null, `${extension} stays an image link`);
  }
  assert.deepEqual(fileKindById('image').formats[0].aliases, ['.jpeg']);
});

test('how much a check reads: the head of an MP3, the whole of GeoJSON and text, the signature of an image', () => {
  const size = 150 * 1024 * 1024;
  const [mp3] = fileKindById('audio').formats;
  assert.equal(bytesToCheck(mp3, size), 3);
  assert.equal(bytesToCheck(fileKindById('geojson').formats[0], 10), 10);
  assert.equal(bytesToCheck(fileKindById('image').formats[0], size), 64, 'then decoded whole on a check thread');
  const head = bytesReader(new Uint8Array([0x49, 0x44, 0x33]), size);
  assert.deepEqual(mp3.check(head, '"a.mp3"'), { ok: true }, 'a 150 MB file is checked by its 3 first bytes');
  assert.throws(() => head.read(0, 4), RangeError, 'a check cannot read past what was loaded');
});

test('lookups: nothing without the setting; `allow` kinds only when the site lists their extensions', () => {
  assert.equal(kindFor('.geojson', null), null);
  assert.equal(kindFor('.geojson', NONE)?.id, 'geojson');
  assert.equal(kindFor('.MP3'.toLowerCase(), NONE)?.id, 'audio');
  assert.equal(kindFor('.csv', NONE), null);
  assert.equal(kindFor('.csv', { allow: ['.csv'], maxReleaseBytes: 1 })?.id, 'text');
  assert.equal(kindFor('.mp4', NONE), null, 'a link to one means what it meant before there was the kind');
  assert.equal(kindFor('.json', { allow: ['.csv'], maxReleaseBytes: 1 }), null);
  assert.deepEqual(
    allowableKinds().map((kind) => kind.id),
    ['text', 'indexed', 'video'],
  );
});

test('the extensions a plugin is told, and the settings they stand for', () => {
  assert.deepEqual(dataExtensionsOf(NONE), ['.geojson', '.mp3']);
  const withCsv = { allow: ['.csv'], maxReleaseBytes: 1 };
  assert.deepEqual(dataExtensionsOf(withCsv), ['.csv', '.geojson', '.mp3']);
  assert.deepEqual(dataSettingsOfExtensions(['.mp3', '.csv', '.geojson']).allow, ['.csv']);
  assert.deepEqual(dataSettingsOfExtensions(['.html']).allow, []);
});

test('the page cache context: as before without changed limits; a changed limit starts a new cache', () => {
  assert.deepEqual(dataCacheContext(null), {});
  assert.deepEqual(dataCacheContext(NONE), { data: ['.geojson', '.mp3'] });
  const same = { audio: { maxBytes: 20 * 1024 * 1024, siteMaxBytes: null, ceilingBytes: 200 * 1024 * 1024 } };
  assert.deepEqual(dataCacheContext({ ...NONE, limits: same }), { data: ['.geojson', '.mp3'] });
  const raised = { audio: { maxBytes: 100, siteMaxBytes: 100, ceilingBytes: 200 } };
  assert.deepEqual(dataCacheContext({ ...NONE, limits: raised }), {
    data: ['.geojson', '.mp3'],
    limits: { audio: 100 },
  });
});
