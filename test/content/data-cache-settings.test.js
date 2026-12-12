// The data setting is part of a sync's page cache context (src/sources/engine-render.ts, files/handlers.ts
// dataCacheContext), and only when it is on: on a filled cache, turning `data` on renders a page with a data link
// again (with its data link), turning it off brings back the old HTML, changing `data.allow` starts a new cache,
// and a site without `data` keeps using the entries it had (the context is serialized exactly as before).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { buildSite } from '../../dist/content/index.js';
import { pageCacheIn } from '../../dist/content/page-cache.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { renderMaterialized } from '../../dist/sources/engine-render.js';
import { TROOPS, pageText, siteWith } from './data-helpers.js';

const dirs = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function folder(files = {}) {
  const dir = await siteWith(files);
  dirs.push(dir);
  return dir;
}

async function digestsOf(root) {
  const digests = new Map();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const absolute = path.join(entry.parentPath, entry.name);
    digests.set(path.relative(root, absolute).split(path.sep).join('/'), digestBytes(await readFile(absolute)));
  }
  return digests;
}

async function markEntries(stateDir) {
  const dir = path.join(stateDir, 'cache', 'pages');
  const names = (await readdir(dir, { recursive: true }).catch(() => [])).filter((name) => name.endsWith('.json'));
  for (const name of names) {
    const entry = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
    entry.page.result.title = `cached:${entry.page.result.title}`;
    await writeFile(path.join(dir, name), JSON.stringify(entry));
  }
}

// A sync's engine render of the folder's content, with or without data extensions.
async function syncRender(cwd, stateDir, dataExtensions) {
  const filesDir = path.join(cwd, 'content');
  const digests = await digestsOf(filesDir);
  const render = { filesDir, tmp: cwd, siteBlocks: undefined, authoringDefault: null, mapper: null, stateDir };
  const data = dataExtensions ? { dataExtensions } : {};
  const built = await renderMaterialized({ ...render, digestOf: (file) => digests.get(file), ...data });
  return built.pages.find((p) => p.source === 'p.md');
}

const FILES = { 'p.md': pageText('[Army](./data/troops.geojson)'), 'data/troops.geojson': TROOPS };

test('turning data on renders the page again; turning it off brings back the cached old HTML', async () => {
  const cwd = await folder(FILES);
  const stateDir = await folder();
  const before = await syncRender(cwd, stateDir, undefined);
  assert.equal(before.data, undefined);
  assert.doesNotMatch(before.body, /data-file/);
  await markEntries(stateDir);
  const on = await syncRender(cwd, stateDir, ['.geojson', '.mp3']);
  assert.equal(on.title, 'P', 'not the entry cached without data');
  assert.match(on.body, /data-file="geojson"/);
  assert.deepEqual(Object.keys(on.data), ['data/troops.geojson']);
  const off = await syncRender(cwd, stateDir, undefined);
  assert.equal(off.title, 'cached:P', 'the entry cached without data is used again');
  assert.equal(off.body, before.body);
});

test('changing data.allow starts a new cache', async () => {
  const cwd = await folder(FILES);
  const stateDir = await folder();
  await syncRender(cwd, stateDir, ['.geojson', '.mp3']);
  await markEntries(stateDir);
  assert.equal((await syncRender(cwd, stateDir, ['.geojson', '.mp3'])).title, 'cached:P');
  assert.equal((await syncRender(cwd, stateDir, ['.csv', '.geojson', '.mp3'])).title, 'P');
});

test('a site without data uses the cache entries of the context it always had', async () => {
  const cwd = await folder(FILES);
  const stateDir = await folder();
  const filesDir = path.join(cwd, 'content');
  const digests = await digestsOf(filesDir);
  // The sync context as it was serialized before data files existed.
  const old = { code: null, references: false, authoringDefault: null };
  const pageCache = pageCacheIn(stateDir, 'sync', old, { digestOf: (file) => digests.get(file) });
  await buildSite({ cwd: filesDir, contentRoot: filesDir, authoringDefault: null, pageCache });
  await markEntries(stateDir);
  assert.equal((await syncRender(cwd, stateDir, undefined)).title, 'cached:P');
});
