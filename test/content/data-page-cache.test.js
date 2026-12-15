// The page cache and data files (src/content/page-cache.ts, src/content/page-data-inputs.ts): a rendered page
// that links a data file is reused while the data file, its companion record, its companions and an MP3's
// narration sidecar are what they were (or still absent), and compiled again when one changes or appears. A page
// whose data link has a problem (a missing file) is never cached, so repairing the file shows at once.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { buildSite } from '../../dist/content/index.js';
import { pageCacheIn } from '../../dist/content/page-cache.js';
import { dataCacheContext } from '../../dist/files/kinds.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { DATA, PACK, TROOPS, pageText, siteWith } from './data-helpers.js';

const dirs = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function site(files) {
  const dir = await siteWith(files);
  dirs.push(dir);
  return dir;
}

// The digest of every file of the content root, read now (what a sync knows of its materialized files).
async function digestsOf(cwd) {
  const root = path.join(cwd, 'content');
  const digests = new Map();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const absolute = path.join(entry.parentPath, entry.name);
    digests.set(path.relative(root, absolute).split(path.sep).join('/'), digestBytes(await readFile(absolute)));
  }
  return digests;
}

async function cacheFiles(stateDir) {
  const dir = path.join(stateDir, 'cache', 'pages');
  const names = await readdir(dir, { recursive: true }).catch(() => []);
  return names.filter((name) => name.endsWith('.json')).map((name) => path.join(dir, name));
}

// Marks every cached entry, so a page read from the cache is recognizable by its title.
async function markEntries(stateDir) {
  for (const file of await cacheFiles(stateDir)) {
    const entry = JSON.parse(await readFile(file, 'utf8'));
    entry.page.result.title = `cached:${entry.page.result.title}`;
    await writeFile(file, JSON.stringify(entry));
  }
}

// A build of the site through a sync-like page cache (digests read from the folder at each build).
async function cachedBuild(cwd, stateDir) {
  const digests = await digestsOf(cwd);
  const pageCache = pageCacheIn(stateDir, 'test-data', dataCacheContext(DATA), { digestOf: (f) => digests.get(f) });
  assert.ok(pageCache, 'the built engine has a build id');
  const built = await buildSite({ cwd, siteBlocks: { pack: PACK }, data: DATA, pageCache });
  return built.pages.find((p) => p.source === 'p.md');
}

const RECORD = { schema: 'data-companions/1', companions: [{ file: 'troops.shp.zip', kind: 'shapefile-zip' }] };
const content = (file) => (cwd) => path.join(cwd, 'content', ...file.split('/'));

test('a page with a data link is reused unchanged and compiled again when its data file changes', async () => {
  const cwd = await site({ 'p.md': pageText('[Army](./data/troops.geojson)'), 'data/troops.geojson': TROOPS });
  const stateDir = await site({});
  const first = await cachedBuild(cwd, stateDir);
  assert.deepEqual(Object.keys(first.data), ['data/troops.geojson']);
  await markEntries(stateDir);
  assert.equal((await cachedBuild(cwd, stateDir)).title, 'cached:P', 'unchanged: from the cache');
  const changed = { ...TROOPS, features: TROOPS.features.slice(0, 1) };
  await writeFile(content('data/troops.geojson')(cwd), JSON.stringify(changed));
  const again = await cachedBuild(cwd, stateDir);
  assert.equal(again.title, 'P', 'a data-only edit compiles the page again');
  assert.equal(again.data['data/troops.geojson'].features, 1);
});

test('a companion record that appears, and a companion that changes, compile the page again', async () => {
  const cwd = await site({
    'p.md': pageText('[Army](./data/troops.geojson)'),
    'data/troops.geojson': TROOPS,
    'data/troops.shp.zip': 'zip-1',
  });
  const stateDir = await site({});
  assert.deepEqual((await cachedBuild(cwd, stateDir)).data['data/troops.geojson'].companions, []);
  await markEntries(stateDir);
  await writeFile(content('data/troops.geojson.companions.json')(cwd), JSON.stringify(RECORD));
  const withRecord = await cachedBuild(cwd, stateDir);
  assert.equal(withRecord.title, 'P', 'the record that was absent is a dependency');
  assert.equal(withRecord.data['data/troops.geojson'].companions.length, 1);
  await markEntries(stateDir);
  assert.equal((await cachedBuild(cwd, stateDir)).title, 'cached:P');
  await writeFile(content('data/troops.shp.zip')(cwd), 'zip-2, longer');
  const changed = await cachedBuild(cwd, stateDir);
  assert.equal(changed.title, 'P', 'a companion-only edit compiles the page again');
  assert.equal(changed.data['data/troops.geojson'].companions[0].bytes, 'zip-2, longer'.length);
});

test('a missing data file is never cached; the repaired file is seen at once', async () => {
  const cwd = await site({ 'p.md': pageText('[Army](./data/troops.geojson)') });
  const stateDir = await site({});
  const missing = await cachedBuild(cwd, stateDir);
  assert.ok(missing.diagnostics.some((d) => d.code === 'CONTENT_DATA_NOT_FOUND'));
  assert.equal((await cacheFiles(stateDir)).length, 0, 'nothing stored');
  await mkdir(path.join(cwd, 'content', 'data'), { recursive: true });
  await writeFile(content('data/troops.geojson')(cwd), JSON.stringify(TROOPS));
  const repaired = await cachedBuild(cwd, stateDir);
  assert.deepEqual(repaired.diagnostics, []);
  assert.deepEqual(Object.keys(repaired.data), ['data/troops.geojson']);
});

test('a link moved to a copy of the file with the same bytes compiles the page again: its file name differs', async () => {
  const files = { 'data/old.geojson': TROOPS, 'data/new.geojson': TROOPS };
  const cwd = await site({ 'p.md': pageText('[Army](./data/old.geojson)'), ...files });
  const stateDir = await site({});
  assert.match((await cachedBuild(cwd, stateDir)).body, / data-file-name="old\.geojson"/);
  await markEntries(stateDir);
  assert.equal((await cachedBuild(cwd, stateDir)).title, 'cached:P');
  await writeFile(content('p.md')(cwd), pageText('[Army](./data/new.geojson)'));
  const moved = await cachedBuild(cwd, stateDir);
  assert.equal(moved.title, 'P');
  assert.match(moved.body, / data-file-name="new\.geojson"/);
});
