// A connector site on its way to a new default: valid content of the target code can be invalid
// under live code. A migration's sync reads and checks it against the pinned target; an ordinary
// sync goes on using live code.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { readLiveSiteBlocks, readMigrationSiteBlocks } from '../../dist/operations/site-content.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { resolveContentRoot } from '../../dist/sources/snapshots.js';
import { NO_PUBLISHED, installPlugins, makeFolder, makeSite, registryOf, removeDir, tempDir } from '../sources/helpers.js';
import { cleanupAll, commitCode, dbIn, git, live, open, setup } from './helpers.js';

const PLAIN = '---\nid: lesson\npath: /lessons/lesson\ntitle: Lesson\n---\n# Lesson\n';
const IMAGE_LIKE_METADATA = '---\nid: lesson\npath: /lessons/lesson\ntitle: Lesson\n---\n:::section-metadata\n\nnote: ![x](missing.png)\n\n:::\n\n# Lesson\n';

let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('migration-sources-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await cleanupAll();
  await Promise.all([deployment, ...dirs].map(removeDir));
});

const ordinarySync = (site, store, sourceId) => syncSource(site, sourceId, { registry, publishedPages: NO_PUBLISHED, siteBlocks: () => readLiveSiteBlocks(store) });

async function publisherOnSnapshots(t, { ws, store, site }) {
  const root = await resolveContentRoot(site, { registry, persistIdentity: false, publishedPages: NO_PUBLISHED });
  t.after(() => root.dispose());
  const snapshots = await open(ws, store, { contentRoot: root.root, sourceRoots: root.sourceRoots, dbPath: dbIn(ws) });
  t.after(() => snapshots.close());
  return { snapshots, pageIds: [...root.pages.keys()] };
}

// Live code with no default and the lesson live; prepared code with the default; and now the
// connector-like source holds a lesson that is valid only under that default.
async function siteOnTheWay(t) {
  const { ws, store, publisher } = await setup();
  t.after(() => publisher.close());
  const dir = await tempDir('migration-sources');
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  await mkdir(path.join(dir, 'lessons'), { recursive: true });
  await writeFile(path.join(dir, 'lessons', 'lesson.md'), PLAIN);
  const sources = [
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
    { id: 'lessons', plugin: 'local-markdown', owns: ['/lessons'], settings: { root: './lessons' } },
  ];
  const site = makeSite({ dir, sources, registry });
  assert.equal((await ordinarySync(site, store, 'content')).status, 'selected');
  assert.equal((await ordinarySync(site, store, 'lessons')).status, 'selected');
  const { snapshots, pageIds } = await publisherOnSnapshots(t, { ws, store, site });
  const first = await snapshots.publish({ pages: pageIds });
  assert.equal(first.state, 'committed', JSON.stringify(first));

  await writeFile(path.join(ws, 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
  git(ws, 'add', 'site.yaml');
  commitCode(ws, 'the default');
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  await writeFile(path.join(dir, 'lessons', 'lesson.md'), IMAGE_LIKE_METADATA);
  const lesson = pageIds.find((id) => id !== 'home');
  return { ws, store, publisher, site, lesson, code: prepared.codeRelease };
}

test('the deadlock: under live code the sync rejects the lesson, and promoting the default first is refused', async (t) => {
  const { store, publisher, site, code } = await siteOnTheWay(t);
  const synced = await ordinarySync(site, store, 'lessons');
  assert.equal(synced.accepted, false, JSON.stringify(synced));
  assert.ok(synced.diagnostics.some((d) => d.code === 'SOURCE_MEDIA_INCOMPLETE'), JSON.stringify(synced.diagnostics));
  const promoted = await publisher.promoteCode({ codeRelease: code, requestedBy: 'test' });
  assert.equal(promoted.code, 'AUTHORING_DEFAULT_CHANGED', JSON.stringify(promoted));
});

test('a sync pinned to the target code accepts it, and the migration prepares and commits from that snapshot', async (t) => {
  const context = await siteOnTheWay(t);
  const { store, site, code } = context;
  const pinned = await readMigrationSiteBlocks(store, code, ['local-markdown']);
  assert.equal(pinned.authoringDefault, 'blocks-v3');
  const synced = await syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, siteBlocks: async () => pinned });
  assert.equal(synced.status, 'selected', JSON.stringify(synced.diagnostics));

  const { snapshots } = await publisherOnSnapshots(t, context);
  const prepared = await snapshots.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  const committed = await snapshots.commitMigration({ preview: prepared.siteRelease, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(committed.state), JSON.stringify(committed));
  assert.equal((await live(store)).sr.code_release, code);

  const afterwards = await ordinarySync(site, store, 'lessons');
  assert.ok(['selected', 'unchanged'].includes(afterwards.status), JSON.stringify(afterwards.diagnostics));
});

test('before the migration commits, an ordinary sync still uses live code and ordinary preview refuses that snapshot', async (t) => {
  const context = await siteOnTheWay(t);
  const { store, site, code, lesson } = context;
  const pinned = await readMigrationSiteBlocks(store, code, ['local-markdown']);
  await syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, siteBlocks: async () => pinned });

  const { snapshots } = await publisherOnSnapshots(t, context);
  const preview = await snapshots.preview({ pages: [lesson], requestedBy: 'test' });
  assert.equal(preview.code, 'PUBLISH_CONTENT_INVALID', JSON.stringify(preview));

  const ordinary = await ordinarySync(site, store, 'lessons');
  assert.equal(ordinary.accepted, false, JSON.stringify(ordinary));
  assert.ok(ordinary.diagnostics.some((d) => d.code === 'SOURCE_MEDIA_INCOMPLETE'), JSON.stringify(ordinary.diagnostics));
});

test('the pinned code must be usable for this site, and nothing falls back to live code', async (t) => {
  const { store, code } = await siteOnTheWay(t);
  const unprepared = `cd_${'0'.repeat(64)}`;
  await assert.rejects(readMigrationSiteBlocks(store, unprepared, []), (error) => error.code === 'CODE_RELEASE_NOT_PREPARED');
  await assert.rejects(readMigrationSiteBlocks(store, code, ['drupal']), (error) => error.code === 'CODE_RELEASE_INVALID');
});

