// The page cache in a sync (F3, src/content/page-cache.ts via sources/engine-render.ts): a second sync
// compiles only what changed, and its result is the one a sync without any cache gives.
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { syncSource } from '../../dist/sources/coordinator.js';
import { NO_PUBLISHED, installPlugins, makeFolder, makeSite, registryOf, removeDir, tempDir } from './helpers.js';

const dirs = [];
let registry;
after(() => Promise.all(dirs.map(removeDir)));
before(async () => {
  const deployment = await tempDir('page-cache-sync-plugins');
  dirs.push(deployment);
  registry = await registryOf(await installPlugins(deployment));
});

const PAGES = [
  { file: 'index.md', id: 'home', pagePath: '/', title: 'Home' },
  { file: 'help/intro.md', id: 'intro', pagePath: '/help/intro', title: 'Help intro', image: '../images/road.jpg' },
  { file: 'help/more.md', id: 'more', pagePath: '/help/more', title: 'More help' },
];

async function siteWith(label) {
  const dir = await tempDir(`page-cache-sync-${label}`);
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), PAGES);
  const sources = [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }];
  return { dir, site: makeSite({ dir, sources, registry }) };
}

async function sync(site) {
  const result = await syncSource(site, 'content', { registry, publishedPages: NO_PUBLISHED });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  // The snapshot ID covers the configuration digest, which covers the absolute content root: not compared.
  return { items: result.items, diagnostics: result.diagnostics };
}

async function edit(dir) {
  const file = path.join(dir, 'content', 'help', 'more.md');
  await writeFile(file, `${await readFile(file, 'utf8')}\nAn edited paragraph.\n`);
}

async function cacheEntries(stateDir) {
  const names = await readdir(path.join(stateDir, 'cache', 'pages'), { recursive: true }).catch(() => []);
  return names.filter((name) => name.endsWith('.json'));
}

test('a sync after an edit, with the cache of the first, equals a sync of the same content without one', async () => {
  const cached = await siteWith('cached');
  await sync(cached.site);
  const entries = await cacheEntries(cached.site.stateDir);
  assert.equal(entries.length, PAGES.length, 'every page of the first sync is cached');
  await edit(cached.dir);
  const second = await sync(cached.site);
  assert.equal((await cacheEntries(cached.site.stateDir)).length, PAGES.length + 1, 'only the edited page is new');

  const fresh = await siteWith('fresh');
  await edit(fresh.dir);
  const uncached = await sync(fresh.site);
  assert.deepEqual(second, uncached);
});
