// Data files in a sync (src/sources/acquire-items.ts, engine-render.ts, local-markdown): the engine render gets
// the site's data setting, so a data-only edit is a new item digest, a broken data link is reported by the sync
// like by `page check`, and local-markdown offers an MP3's narration sidecar, whose staleness the sync reports.
import assert from 'node:assert/strict';
import { readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { syncSource } from '../../dist/sources/coordinator.js';
import { readManifest, snapshotFilesDir } from '../../dist/sources/snapshots.js';
import { dataMaxBytesOf, dataMediaTypeOf } from '../../dist/sources/plugin-helpers.js';
import { NO_PUBLISHED, installPlugins, makeFolder, makeSite, registryOf, removeDir, tempDir } from './helpers.js';
import { siteWith } from '../content/data-helpers.js';

const TROOPS = { type: 'FeatureCollection', features: [] };
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
const PAGE =
  '---\nid: map\npath: /map\ntitle: Map\n---\n# Map\n\n[Army](./data/troops.geojson) [Listen](./neman.mp3)\n';
const SIDECAR = { schema: 'narration-source/1', sha256: '0'.repeat(64) };
const EXTENSIONS = ['.geojson', '.mp3'];

let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('data-digest-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await Promise.all([deployment, ...dirs].map(removeDir));
});

async function siteWithData() {
  const dir = await siteWith({
    'map.md': PAGE,
    'data/troops.geojson': TROOPS,
    'neman.mp3': MP3,
    'neman.mp3.source.json': SIDECAR,
  });
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  const sources = [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }];
  return { dir, site: await makeSite({ dir, sources, registry }) };
}

const options = { registry, publishedPages: NO_PUBLISHED, siteBlocks: async () => ({ pack: null }) };
const sync = (site) => syncSource(site, 'content', { ...options, registry, dataExtensions: EXTENSIONS });

async function mapDigest(site, synced) {
  const manifest = await readManifest(site, 'content', synced.snapshot);
  return manifest.items.find((item) => item.page_id === 'map').digest;
}

test('a data-only edit is a new item digest; the narration sidecar is in the snapshot and checked', async () => {
  const { dir, site } = await siteWithData();
  const first = await sync(site);
  assert.equal(first.status, 'selected', JSON.stringify(first.diagnostics));
  const files = snapshotFilesDir(site, 'content', first.snapshot);
  assert.ok((await readdir(files)).includes('neman.mp3.source.json'), 'the sidecar is offered and accepted');
  const stale = first.diagnostics.find((d) => d.code === 'CONTENT_DATA_NARRATION_STALE');
  assert.ok(stale, `the sync reports a stale narration: ${JSON.stringify(first.diagnostics)}`);
  const before = await mapDigest(site, first);
  await writeFile(
    path.join(dir, 'content', 'data', 'troops.geojson'),
    JSON.stringify({ ...TROOPS, bbox: [0, 0, 1, 1] }),
  );
  const second = await sync(site);
  assert.equal(second.status, 'selected', JSON.stringify(second.diagnostics));
  assert.notEqual(await mapDigest(site, second), before, 'the data-only edit changes the item digest');
});

test('a broken data link fails the sync with the data code', async () => {
  const { dir, site } = await siteWithData();
  await rm(path.join(dir, 'content', 'data', 'troops.geojson'));
  const synced = await sync(site);
  assert.notEqual(synced.status, 'selected');
  const codes = synced.diagnostics.map((d) => d.code);
  assert.ok(
    codes.some((code) => code.startsWith('CONTENT_DATA_') || code === 'SOURCE_MEDIA_INCOMPLETE'),
    codes.join(),
  );
});

test('the plugin helpers know the narration sidecar: JSON, at most 4 KB', () => {
  assert.equal(dataMediaTypeOf('audio/neman.mp3.source.json'), 'application/json');
  assert.equal(dataMaxBytesOf('audio/neman.mp3.source.json'), 4 * 1024);
});
