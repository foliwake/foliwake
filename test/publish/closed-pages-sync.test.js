// Closed blocks in a synced source, whose marks come before the code that declares their right: an ordinary sync refuses
// them, `source sync --code` with the prepared code takes them, and the migration publishes both. The same way a site
// changes its right.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { readLiveSiteBlocks, readMigrationSiteBlocks } from '../../dist/operations/site-content.js';
import { blobKey } from '../../dist/publish/records.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { resolveContentRoot } from '../../dist/sources/snapshots.js';
import {
  NO_PUBLISHED,
  installPlugins,
  makeFolder,
  makeSite,
  registryOf,
  removeDir,
  tempDir,
} from '../sources/helpers.js';
import { CLUB, GOLD, preparedCode, readySite, releasedCode, siteYaml } from './closed-pages.js';
import { cleanupAll, editFile, live, open } from './helpers.js';
import { done } from './settings-listener.js';

const RULES = [{ match: '{name}.md', path: '/lessons/{name}', metadata: { topic: '{name}' } }];

let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('closed-pages-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await cleanupAll();
  await Promise.all([deployment, ...dirs].map(removeDir));
});

/** The lesson of the mapped source; `right` null: nothing of it is closed. */
function lesson(right) {
  const mark = right === null ? '' : ` {access=${right}}`;
  const front = '---\nid: reeds\ntitle: Reeds\nauthoring: blocks-v3\n---\n';
  return `${front}\n# Reeds\n\nOpen text.\n\n:::note${mark}\n\nClosed text.\n\n:::\n`;
}

/** Live code without `readers` and the lesson live, from two synced sources; the lesson's has a path mapping. */
async function syncedSite(t) {
  const site = await readySite(t);
  await mkdir(path.join(site.ws, 'components', 'note'), { recursive: true });
  const note = { fields: [{ name: 'text', type: 'text', max: null }] };
  await writeFile(path.join(site.ws, 'components', 'note', 'note.json'), JSON.stringify(note));
  await editFile(site.ws, 'components/components.json', (text) => {
    const descriptor = JSON.parse(text);
    descriptor.components.note = { css: false, js: false };
    return JSON.stringify(descriptor);
  });
  await releasedCode(site, siteYaml(null));
  const dir = await tempDir('closed-pages-sync');
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  await mkdir(path.join(dir, 'lessons'), { recursive: true });
  const sources = [
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
    { id: 'lessons', plugin: 'local-markdown', owns: ['/lessons'], settings: { root: './lessons' }, mappings: RULES },
  ];
  const synced = { ...site, sources: makeSite({ dir, sources, registry }), dir };
  await write(synced, null);
  for (const id of ['content', 'lessons']) assert.equal((await sync(synced, id)).status, 'selected');
  const publisher = await onSnapshots(t, synced);
  done(await publisher.publish({ pages: publisher.pageIds }));
  return synced;
}

const write = ({ dir }, right) => writeFile(path.join(dir, 'lessons', 'reeds.md'), lesson(right));

/** A sync as the command runs it: with live code, or with the code that `--code` names. */
async function sync({ sources, store }, id, code = null) {
  const pinned = code === null ? null : await readMigrationSiteBlocks(store, code, ['local-markdown']);
  const siteBlocks = async () => pinned ?? { ...(await readLiveSiteBlocks(store)), soft: true };
  return syncSource(sources, id, { registry, publishedPages: NO_PUBLISHED, siteBlocks });
}

/** A publisher over what the syncs have selected. */
async function onSnapshots(t, { ws, store, sources }) {
  const root = await resolveContentRoot(sources, { registry, persistIdentity: false, publishedPages: NO_PUBLISHED });
  t.after(() => root.dispose());
  const publisher = await open(ws, store, {
    contentRoot: root.root,
    sourceRoots: root.sourceRoots,
    mapper: root.mapper,
    purger: null,
    settingsDelivery: async () => null,
  });
  t.after(() => publisher.close());
  return Object.assign(publisher, { pageIds: [...root.pages.keys()] });
}

const entryOf = async ({ store }) => (await live(store)).cr.entries['/lessons/reeds'];
const textOf = async ({ store }, digest) => (await store.get(blobKey(digest))).body.toString('utf8');

test('marks and a changed right go live from a synced source through `sync --code` and a migration', async (t) => {
  const site = await syncedSite(t);
  const ordinary = await entryOf(site);
  assert.equal(ordinary.full, undefined);

  for (const [right, refusal] of [
    [CLUB, 'ACCESS_NOT_CONFIGURED'],
    [GOLD, 'ACCESS_RIGHT_UNKNOWN'],
  ]) {
    const before = await entryOf(site);
    const code = await preparedCode(site, siteYaml(right));
    await write(site, right);
    const early = await sync(site, 'lessons');
    assert.equal(early.accepted, false, JSON.stringify(early));
    assert.ok(
      early.diagnostics.some((d) => d.code === refusal),
      JSON.stringify(early.diagnostics),
    );

    const synced = await sync(site, 'lessons', code);
    assert.equal(synced.status, 'selected', JSON.stringify(synced.diagnostics));
    const publisher = await onSnapshots(t, site);
    const prepared = done(await publisher.prepareMigration({ codeRelease: code })).siteRelease;
    assert.deepEqual(await entryOf(site), before, 'live waits for the commit');
    done(await publisher.commitMigration({ preview: prepared }));

    const entry = await entryOf(site);
    assert.equal(entry.full.right, right);
    assert.equal(entry.metadata.fields.topic, 'reeds', 'the mapping of the source is kept');
    assert.match(await textOf(site, entry.full.body), /Closed text/);
    assert.doesNotMatch(await textOf(site, entry.body), /Closed text/);
    // With the code live an ordinary sync takes the marks.
    assert.equal((await sync(site, 'lessons')).accepted, true);
  }
});
