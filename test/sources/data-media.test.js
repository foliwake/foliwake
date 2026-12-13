// Data files through a source (local-markdown, src/sources/media-targets.ts): with the site's data extensions a sync
// puts the data file, its companion record and the companion file into the snapshot; without them nothing changes.
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { syncSource } from '../../dist/sources/coordinator.js';
import { snapshotFilesDir } from '../../dist/sources/snapshots.js';
import { mediaTargets } from '../../dist/sources/media-targets.js';
import {
  companionReferences,
  dataMediaFiles,
  dataMediaTypeOf,
  dataReferences,
} from '../../dist/sources/plugin-helpers.js';
import { createPlugin } from '../../dist/sources/local-markdown/index.js';
import {
  NO_PUBLISHED,
  inlineRegistry,
  installPlugins,
  makeFolder,
  makeSite,
  registryOf,
  removeDir,
  tempDir,
} from './helpers.js';
import { siteWith } from '../content/data-helpers.js';

const TROOPS = { type: 'FeatureCollection', features: [] };
const RECORD = { schema: 'data-companions/1', companions: [{ file: 'troops.shp.zip', kind: 'shapefile-zip' }] };
const PAGE = '---\nid: map\npath: /map\ntitle: Map\n---\n# Map\n\n[Army](./data/troops.geojson)\n';
const EXTENSIONS = ['.geojson', '.mp3'];

let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('data-media-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await Promise.all([deployment, ...dirs].map(removeDir));
});

async function siteWithData() {
  const dir = await siteWith({
    'map.md': PAGE,
    'data/troops.geojson': TROOPS,
    'data/troops.geojson.companions.json': RECORD,
    'data/troops.shp.zip': 'PK',
    'data/unrelated.shp.zip': 'PK',
  });
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  const sources = [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }];
  return makeSite({ dir, sources, registry });
}

const options = (extra = {}) => ({
  registry,
  publishedPages: NO_PUBLISHED,
  siteBlocks: async () => ({ pack: null }),
  ...extra,
});

test('with data extensions the snapshot holds the data file, its record and the companion it names', async () => {
  const site = await siteWithData();
  const synced = await syncSource(site, 'content', options({ dataExtensions: EXTENSIONS }));
  assert.equal(synced.status, 'selected', JSON.stringify(synced.diagnostics));
  const files = snapshotFilesDir(site, 'content', synced.snapshot);
  assert.deepEqual((await readdir(path.join(files, 'data'))).sort(), [
    'troops.geojson',
    'troops.geojson.companions.json',
    'troops.shp.zip',
  ]);
  assert.deepEqual(JSON.parse(await readFile(path.join(files, 'data', 'troops.geojson'), 'utf8')), TROOPS);
});

test('without data extensions the data link is an ordinary link: no data file in the snapshot', async () => {
  const site = await siteWithData();
  const synced = await syncSource(site, 'content', options());
  assert.equal(synced.status, 'selected', JSON.stringify(synced.diagnostics));
  const files = snapshotFilesDir(site, 'content', synced.snapshot);
  assert.equal(await readdir(path.join(files, 'data')).catch(() => null), null);
});

test('media targets: images always; data files, accepted records, named companions only with extensions', async () => {
  const dir = await siteWith({ 'data/troops.geojson.companions.json': RECORD });
  dirs.push(dir);
  const filesDir = path.join(dir, 'content');
  const imagesOnly = mediaTargets(filesDir, 'map.md');
  assert.equal(await imagesOnly('images/road.jpg'), 'images/road.jpg');
  assert.equal(await imagesOnly('./data/troops.geojson'), null);
  const targetOf = mediaTargets(filesDir, 'map.md', EXTENSIONS);
  assert.equal(await targetOf('data/troops.shp.zip'), null, 'no accepted record yet');
  assert.equal(await targetOf('data/troops.geojson.companions.json'), null, 'no accepted data file yet');
  assert.equal(await targetOf('./data/troops.geojson'), 'data/troops.geojson');
  assert.equal(await targetOf('data/troops.geojson.companions.json'), 'data/troops.geojson.companions.json');
  assert.equal(await targetOf('data/troops.shp.zip'), 'data/troops.shp.zip');
  assert.equal(await targetOf('data/unrelated.shp.zip'), null, 'a companion the record does not name');
  assert.equal(await targetOf('data/page.html'), null);
  assert.equal(await targetOf('../outside.geojson'), null);
});

test('plugin helpers: data references, companion references and media types', () => {
  const bytes = new TextEncoder().encode(PAGE);
  assert.deepEqual(dataReferences(bytes, 'map.md'), []);
  assert.deepEqual(dataReferences(bytes, 'map.md', { dataExtensions: EXTENSIONS }), [
    { reference: './data/troops.geojson', path: 'data/troops.geojson' },
  ]);
  const record = new TextEncoder().encode(JSON.stringify(RECORD));
  assert.deepEqual(companionReferences(record, 'data/troops.geojson'), ['data/troops.shp.zip']);
  assert.deepEqual(companionReferences(new TextEncoder().encode('{'), 'data/troops.geojson'), []);
  assert.equal(dataMediaTypeOf('data/troops.geojson'), 'application/geo+json');
  assert.equal(dataMediaTypeOf('data/troops.geojson.companions.json'), 'application/json');
  assert.equal(dataMediaTypeOf('data/troops.shp.zip'), 'application/zip');
  assert.equal(dataMediaTypeOf('audio/a.mp3'), 'audio/mpeg');
  assert.equal(dataMediaTypeOf('data/t.csv'), 'text/csv');
  assert.equal(dataMediaTypeOf('page.html'), null);
});

const MB = 1024 * 1024;
const oversized = (bytes) => Buffer.alloc(bytes, 0x20);

// The demo site with `files` replaced or added (content-relative path → bytes).
async function siteWithFiles(files, sync = {}) {
  const site = await siteWithData();
  const root = path.join(path.dirname(site.stateDir), 'content');
  for (const [file, bytes] of Object.entries(files)) await writeFile(path.join(root, ...file.split('/')), bytes);
  return { site, root, synced: await syncSource(site, 'content', options({ dataExtensions: EXTENSIONS, ...sync })) };
}

const codesOf = (synced) => synced.diagnostics.map((d) => d.code);

test('size limits per class: GeoJSON its kind limit on the site, companion 5 MB, record 64 KB', async () => {
  const geojson = `${JSON.stringify(TROOPS)}${' '.repeat(6 * MB)}`;
  const cases = {
    'data/troops.geojson': geojson,
    'data/troops.shp.zip': oversized(6 * MB),
    'data/troops.geojson.companions.json': `${JSON.stringify(RECORD)}${' '.repeat(70 * 1024)}`,
  };
  for (const [file, bytes] of Object.entries(cases)) {
    const { synced } = await siteWithFiles({ [file]: bytes });
    assert.notEqual(synced.status, 'selected', file);
    assert.ok(codesOf(synced).includes('CONTENT_DATA_TOO_LARGE'), `${file}: ${JSON.stringify(synced.diagnostics)}`);
    const refused = synced.diagnostics.find((d) => d.code === 'CONTENT_DATA_TOO_LARGE');
    const shown = file.replace(/\./g, '\\.');
    const geojsonLimit =
      "this site's geojson limit is 5 MB \\(5242880 bytes\\); the installation allows up to 50 MB \\(52428800 bytes\\)";
    const limit = file.endsWith('.geojson') ? geojsonLimit : 'limit \\d+';
    assert.match(refused.message, new RegExp(`^${shown} has \\d+ bytes \\(${limit}\\)$`));
  }
});

test('an MP3 keeps its 20 MB limit: 6 MB passes, over 20 MB is refused', async () => {
  const page = `${PAGE}\n[Listen](./audio/a.mp3)\n`;
  const mp3 = (size) => Buffer.concat([Buffer.from('ID3'), Buffer.alloc(size - 3)]);
  const { mkdir } = await import('node:fs/promises');
  const site = await siteWithData();
  const root = path.join(path.dirname(site.stateDir), 'content');
  await mkdir(path.join(root, 'audio'));
  await writeFile(path.join(root, 'map.md'), page);
  await writeFile(path.join(root, 'audio', 'a.mp3'), mp3(6 * MB));
  const fine = await syncSource(site, 'content', options({ dataExtensions: EXTENSIONS }));
  assert.equal(fine.status, 'selected', JSON.stringify(fine.diagnostics));
  await writeFile(path.join(root, 'audio', 'a.mp3'), mp3(20 * MB + 1));
  const large = await syncSource(site, 'content', options({ dataExtensions: EXTENSIONS }));
  assert.notEqual(large.status, 'selected');
  assert.ok(codesOf(large).includes('SOURCE_LIMIT_EXCEEDED'), JSON.stringify(large.diagnostics));
});

test('the engine refuses an oversized data file even from a plugin that does not check sizes', async () => {
  const loose = looseMarkdown();
  const registry = inlineRegistry(loose);
  const dir = await siteWith({
    'map.md': PAGE,
    'data/troops.geojson': `${JSON.stringify(TROOPS)}${' '.repeat(6 * MB)}`,
  });
  dirs.push(dir);
  const sources = [
    { id: 'content', plugin: 'loose-markdown', owns: ['/'], settings: { root: path.join(dir, 'content') } },
  ];
  const site = makeSite({ dir, sources, registry });
  const synced = await syncSource(site, 'content', { ...options({ dataExtensions: EXTENSIONS }), registry });
  assert.notEqual(synced.status, 'selected');
  assert.ok(codesOf(synced).includes('CONTENT_DATA_TOO_LARGE'), JSON.stringify(synced.diagnostics));
});

// local-markdown under another id, whose readMedia hands over any file whole (no size check).
function looseMarkdown() {
  const base = createPlugin();
  const descriptor = { ...base.descriptor, id: 'loose-markdown' };
  return {
    descriptor,
    validateConfig: base.validateConfig,
    async create(settings, ctx) {
      const session = await base.create(settings, ctx);
      const readMedia = async (request) => {
        const bytes = await readFile(path.join(settings.root, ...request.handle.split('/')));
        return { kind: 'ready', bytes, mediaType: 'application/geo+json', revision: null };
      };
      return { ...session, readPage: (...a) => session.readPage(...a), readMedia };
    },
  };
}

test('with `.json` allowed, the companion record is still a record and authorizes its companion', async () => {
  const site = await siteWithData();
  const synced = await syncSource(site, 'content', options({ dataExtensions: ['.geojson', '.json', '.mp3'] }));
  assert.equal(synced.status, 'selected', JSON.stringify(synced.diagnostics));
  const files = snapshotFilesDir(site, 'content', synced.snapshot);
  assert.ok((await readdir(path.join(files, 'data'))).includes('troops.shp.zip'));
  const dir = await siteWith({ 'data/troops.geojson.companions.json': RECORD });
  dirs.push(dir);
  const targetOf = mediaTargets(path.join(dir, 'content'), 'map.md', ['.geojson', '.json']);
  await targetOf('./data/troops.geojson');
  assert.equal(await targetOf('data/troops.geojson.companions.json'), 'data/troops.geojson.companions.json');
  assert.equal(await targetOf('data/troops.shp.zip'), 'data/troops.shp.zip');
  const unaccepted = mediaTargets(path.join(dir, 'content'), 'map.md', ['.geojson', '.json']);
  assert.equal(
    await unaccepted('data/troops.shp.zip'),
    null,
    'the record of a data file that was not accepted is plain data',
  );
});

test('generated media names are percent-encoded: a `#` in a file name reaches its record and companion', async () => {
  const record = { schema: 'data-companions/1', companions: [{ file: 'a#b.shp.zip', kind: 'shapefile-zip' }] };
  const dir = await siteWith({
    'data/a#b.geojson': TROOPS,
    'data/a#b.geojson.companions.json': record,
    'data/a#b.shp.zip': 'PK',
  });
  dirs.push(dir);
  const markdown = new TextEncoder().encode('---\nid: m\npath: /m\ntitle: M\n---\n[A](./data/a%23b.geojson)\n');
  const files = new Map([['data/a#b.geojson.companions.json', new TextEncoder().encode(JSON.stringify(record))]]);
  const access = { exists: async (p) => p.endsWith('.companions.json'), readRecord: async (p) => files.get(p) };
  const offered = await dataMediaFiles(markdown, 'map.md', { dataExtensions: EXTENSIONS }, access);
  assert.deepEqual(
    offered.map((file) => file.name),
    ['./data/a%23b.geojson', 'data/a%23b.geojson.companions.json', 'data/a%23b.shp.zip'],
  );
  const targetOf = mediaTargets(path.join(dir, 'content'), 'map.md', EXTENSIONS);
  for (const file of offered) assert.equal(await targetOf(file.name), file.path, file.name);
});

// The sync option `dataLimits` (each kind's limit on the site, src/sites/file-settings.ts dataSyncOptions).
const geojsonLimit = (maxBytes) => ({ geojson: { maxBytes, siteMaxBytes: maxBytes, ceilingBytes: 50 * 1024 * 1024 } });

async function siteWithGeoJson(bytes) {
  const dir = await siteWith({ 'map.md': PAGE, 'data/troops.geojson': bytes });
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  const sources = [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }];
  return makeSite({ dir, sources, registry });
}

test('a sync holds a data file to its kind limit on the site: raised above the default, lowered below it', async () => {
  const large = `${JSON.stringify(TROOPS)}${' '.repeat(6 * 1024 * 1024)}`;
  const byDefault = await syncSource(await siteWithGeoJson(large), 'content', options({ dataExtensions: EXTENSIONS }));
  assert.notEqual(byDefault.status, 'selected', 'over the 5 MB default');
  const raised = options({ dataExtensions: EXTENSIONS, dataLimits: geojsonLimit(10 * 1024 * 1024) });
  const accepted = await syncSource(await siteWithGeoJson(large), 'content', raised);
  assert.equal(accepted.status, 'selected', JSON.stringify(accepted.diagnostics));
  const lowered = options({ dataExtensions: EXTENSIONS, dataLimits: geojsonLimit(16) });
  const refused = await syncSource(await siteWithGeoJson(JSON.stringify(TROOPS)), 'content', lowered);
  assert.notEqual(refused.status, 'selected', 'over a lowered limit');
  assert.match(JSON.stringify(refused.diagnostics), /troops\.geojson/);
});
