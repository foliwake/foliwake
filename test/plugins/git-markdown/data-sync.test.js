// Data files from a Git source through the real engine (registry, coordinator sync, engine acquisition against the
// forge emulator, TEST-ONLY seam): a page that links a GeoJSON file with a companion record is selected and its
// snapshot holds the data file, the record and the companion. Regression: this sync used to fail with
// SOURCE_MEDIA_INCOMPLETE ("data file ./data/schools.geojson is linked but the plugin supplied no media for it").
// A site without `data` syncs as before: the link stays an ordinary link and nothing more is downloaded.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { snapshotFilesDir } from '../../../dist/sources/snapshots.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { startForge } from './forge.js';
import { installed, page, removeDir, tempDir } from './helpers.js';

const PROJECT = 'acme/geo';
const DATA = ['.geojson', '.mp3'];
const GEOJSON = JSON.stringify({
  type: 'FeatureCollection',
  features: [{ type: 'Feature', properties: { n: 1 }, geometry: { type: 'Point', coordinates: [24, 54.9] } }],
});
const RECORD = JSON.stringify({
  schema: 'data-companions/1',
  companions: [{ file: 'schools.shp.zip', kind: 'shapefile-zip' }],
});
const SETTINGS = { repository: `https://github.com/${PROJECT}`, branch: 'demo', subfolder: 'content' };

let forge;
let registry;
const dirs = [];
before(async () => {
  forge = await startForge();
  registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
  assert.deepEqual(registry.problems, []);
  await forge.repos.create(
    PROJECT,
    {
      'content/schools/en.md': page('schools-en', 'Schools', '[Schools](../data/schools.geojson)', {
        path: '/schools',
      }),
      'content/data/schools.geojson': GEOJSON,
      'content/data/schools.geojson.companions.json': RECORD,
      'content/data/schools.shp.zip': 'PK-zip-bytes',
      'content/data/notes.csv': 'a,b\n',
    },
    { branch: 'demo' },
  );
});
after(async () => {
  await forge?.close();
  await Promise.all(dirs.map(removeDir));
});

async function site() {
  const dir = await tempDir('data-sync');
  dirs.push(dir);
  const sources = [{ id: 'docs', plugin: 'git-markdown', owns: ['/schools'], settings: SETTINGS }];
  return makeSite({ dir, registry, sources });
}

const options = (extra = {}) => ({
  registry,
  publishedPages: NO_PUBLISHED,
  minFreeBytes: 0,
  hostLedger: new HostLedger({ dir: null }),
  testSeams: { acquisition: forge.seam },
  acquisition: { idleMs: 5000 },
  ...extra,
});

const failure = (result) => `${result.code}: ${result.message} ${JSON.stringify(result.diagnostics)}`;

test('a linked GeoJSON, its record and companion reach the snapshot (no SOURCE_MEDIA_INCOMPLETE)', async () => {
  const s = await site();
  const synced = await syncSource(s, 'docs', options({ dataExtensions: DATA }));
  assert.equal(synced.status, 'selected', failure(synced));
  const codes = (synced.diagnostics ?? []).map((d) => d.code);
  assert.equal(codes.includes('SOURCE_MEDIA_INCOMPLETE'), false, JSON.stringify(synced.diagnostics));
  const files = snapshotFilesDir(s, 'docs', synced.snapshot);
  assert.deepEqual((await readdir(path.join(files, 'data'))).sort(), [
    'schools.geojson',
    'schools.geojson.companions.json',
    'schools.shp.zip',
  ]);
  assert.equal(await readFile(path.join(files, 'data', 'schools.geojson'), 'utf8'), GEOJSON);
  // The download filter: pages, the data file, its record and companion; not the unlinked CSV (not a data type).
  assert.equal(synced.acquisition.readable, 4);
});

test('a site without data: the sync is as before, the link is ordinary and no data file is downloaded', async () => {
  const s = await site();
  const synced = await syncSource(s, 'docs', options());
  assert.equal(synced.status, 'selected', failure(synced));
  const files = snapshotFilesDir(s, 'docs', synced.snapshot);
  assert.equal(await readdir(path.join(files, 'data')).catch(() => null), null);
  assert.equal(synced.acquisition.readable, 1, 'only the Markdown page is downloaded');
});
