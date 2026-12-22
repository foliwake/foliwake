// References to collections in a sync (structured-content.md §6.0): both readers a sync checks pages with, the live
// code's and the migration code's (`sync --code`), know that code's collections by name when the site setting is
// on, so a link to an entity is no bad link scheme; without the setting nothing changes. A kept table that is gone
// is reported with the source and its path, never a local path.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { checkCollectionSite, parseCollection, parseModel } from '@foliwake/tabular-core';

import { loadPageEntities } from '../../dist/collections/page-entities.js';
import { siteTables } from '../../dist/collections/table-source.js';
import { readLiveSiteBlocks, readMigrationSiteBlocks } from '../../dist/operations/site-content.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { createPlugin as createLocalMarkdown } from '../../dist/sources/local-markdown/index.js';
import { readSelection, snapshotDir } from '../../dist/sources/snapshots.js';
import { readSourceInputs } from '../../dist/operations/source-inputs.js';
import { cleanupAll, commitCode, git, setup } from '../publish/helpers.js';
import {
  NO_PUBLISHED,
  inlineRegistry,
  installPlugins,
  makeFolder,
  makeSite,
  registryOf,
  removeDir,
  tempDir,
} from '../sources/helpers.js';

const T = { timeout: 120_000 };
const MODEL = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'title', type: 'string', public: true },
  ],
  display: { label: 'title' },
};
const collectionFile = (name) => ({
  schema: 'foliwake-collection/1',
  model: 'event',
  from: { source: 'lessons', path: `data/${name}.csv` },
  rows: { acknowledge: `every row of ${name} is public` },
});
const page = (body) => `---\nid: lesson\npath: /lessons/lesson\ntitle: Lesson\n---\n\n# Lesson\n\n${body}\n`;
const CSV = 'id,title\nqld-1859,Queensland\n';

let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('entity-sync-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await cleanupAll();
  await Promise.all([deployment, ...dirs].map(removeDir));
});

async function siteWith(body) {
  const dir = await tempDir('entity-sync');
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  await mkdir(path.join(dir, 'lessons', 'data'), { recursive: true });
  await writeFile(path.join(dir, 'lessons', 'lesson.md'), page(body));
  await writeFile(path.join(dir, 'lessons', 'data', 'events.csv'), CSV);
  const sources = [
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
    { id: 'lessons', plugin: 'local-markdown', owns: ['/lessons'], settings: { root: './lessons' } },
  ];
  return { dir, site: makeSite({ dir, sources, registry }) };
}

async function codeWith(ws, publisher, names) {
  await mkdir(path.join(ws, 'models'), { recursive: true });
  await mkdir(path.join(ws, 'collections'), { recursive: true });
  await writeFile(path.join(ws, 'models', 'event.json'), JSON.stringify(MODEL));
  for (const name of names) {
    await writeFile(path.join(ws, 'collections', `${name}.json`), JSON.stringify(collectionFile(name)));
  }
  git(ws, 'add', 'models', 'collections');
  commitCode(ws, `collections ${names.join(', ')}`);
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  return prepared.codeRelease;
}

const schemeProblems = (result) => result.diagnostics.filter((d) => d.code === 'CONTENT_URL_SCHEME');
const syncWith = (site, siteBlocks) =>
  syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, siteBlocks: async () => siteBlocks });

test("an ordinary sync and a sync with --code know their code's collections by name", T, async (t) => {
  const { ws, store, publisher } = await setup();
  t.after(() => publisher.close());
  const liveCode = await codeWith(ws, publisher, ['events']);
  const promoted = await publisher.promoteCode({ codeRelease: liveCode, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(promoted.state), JSON.stringify(promoted));
  const { site } = await siteWith('See [it](events:qld-1859) and [that](places:qld-1859).');

  const live = await readLiveSiteBlocks(store, { collections: true });
  assert.deepEqual([...live.references.entities.collections.keys()], ['events']);
  const liveProblems = schemeProblems(await syncWith(site, live));
  assert.deepEqual(liveProblems.length, 1, 'only places: is unknown');
  assert.match(liveProblems[0].message, /places:/);
  const off = await readLiveSiteBlocks(store);
  assert.equal(off.references.entities, undefined, 'without the setting nothing changes');
  assert.equal(schemeProblems(await syncWith(site, off)).length, 2);

  const migrationCode = await codeWith(ws, publisher, ['events', 'places']);
  const plugins = ['local-markdown'];
  const target = await readMigrationSiteBlocks(store, migrationCode, plugins, { collections: true });
  assert.deepEqual([...target.references.entities.collections.keys()], ['events', 'places']);
  assert.deepEqual(schemeProblems(await syncWith(site, target)), []);
  const plain = await readMigrationSiteBlocks(store, migrationCode, plugins);
  assert.equal(schemeProblems(await syncWith(site, plain)).length, 2);
});

/** local-markdown under another id: a source that syncs into snapshots and is no working folder. */
function snapshotMarkdown() {
  const local = createLocalMarkdown();
  return { ...local, descriptor: { ...local.descriptor, id: 'snapshot-markdown' } };
}

test('a kept table that is gone is reported by source and path, never by its local path', T, async () => {
  const { dir, site: folders } = await siteWith('No reference.');
  const site = { ...folders, sources: [folders.sources[0], { ...folders.sources[1], plugin: 'snapshot-markdown' }] };
  const model = parseModel('event', JSON.stringify(MODEL));
  const code = checkCollectionSite([model], [parseCollection('events', JSON.stringify(collectionFile('events')))]);
  const synced = await syncSource(site, 'lessons', {
    registry: inlineRegistry(snapshotMarkdown()),
    publishedPages: NO_PUBLISHED,
    collections: async () => ({ live: code, waiting: null }),
    collectionVersions: async () => {},
  });
  assert.equal(synced.status, 'selected', JSON.stringify(synced.diagnostics));
  const selection = await readSelection(site, 'lessons');
  const tables = path.join(snapshotDir(site, 'lessons', selection.snapshot), 'tables');
  for (const file of await readdir(tables)) await rm(path.join(tables, file));

  const collection = code.collections.get('events');
  await assert.rejects(siteTables(site).read(collection, model), (error) => {
    assert.equal(error.code, 'COLLECTION_TABLE_UNREADABLE');
    assert.match(error.message, /the table lessons:data\/events\.csv cannot be read \(ENOENT\)/);
    assert.ok(!error.message.includes(dir), 'no local path');
    return true;
  });
  const entities = await loadPageEntities(code, siteTables(site), 'en');
  const item = entities.collections.get('events');
  assert.equal(item.code, 'COLLECTION_TABLE_UNREADABLE');
  assert.ok(!item.message.includes(dir));
});

test('a reader made with the pinned snapshots reads them, also after a later sync selects another', T, async () => {
  const { dir, site: folders } = await siteWith('No reference.');
  const site = { ...folders, sources: [folders.sources[0], { ...folders.sources[1], plugin: 'snapshot-markdown' }] };
  const model = parseModel('event', JSON.stringify(MODEL));
  const code = checkCollectionSite([model], [parseCollection('events', JSON.stringify(collectionFile('events')))]);
  const syncNow = async () => {
    const result = await syncSource(site, 'lessons', {
      registry: inlineRegistry(snapshotMarkdown()),
      publishedPages: NO_PUBLISHED,
      collections: async () => ({ live: code, waiting: null }),
      collectionVersions: async () => {},
    });
    assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  };
  await syncNow();
  const pinned = await readSourceInputs(site);
  await writeFile(path.join(dir, 'lessons', 'data', 'events.csv'), 'id,title\nqld-1859,Queensland later\n');
  await syncNow();
  const collection = code.collections.get('events');
  const cells = async (tables) => (await tables.read(collection, model)).rows.map((row) => row.cells);
  assert.deepEqual(await cells(siteTables(site, pinned)), [['qld-1859', 'Queensland']], 'the pinned snapshot');
  assert.deepEqual(await cells(siteTables(site)), [['qld-1859', 'Queensland later']], 'the selection now');
});
