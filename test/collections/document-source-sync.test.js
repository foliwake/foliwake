import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { checkCollectionSite, derive, parseCollection, parseModel } from '@foliwake/tabular-core';
import { siteTables } from '../../dist/collections/table-source.js';
import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { readIdentityFile } from '../../dist/sources/identity.js';
import { loadRegistry } from '../../dist/sources/registry.js';
import { readManifest, readSelection, snapshotDir } from '../../dist/sources/snapshots.js';
import { startForge } from '../plugins/git-markdown/forge.js';
import { installed, page, removeDir, tempDir } from '../plugins/git-markdown/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../plugins/google-docs/loopback-google.js';
import { DocBuilder, makeDocsDrive } from '../plugins/google-drive-markdown/docs-helpers.js';
import { DOC_MIME, DriveTree, makeServiceAccount } from '../plugins/google-drive-markdown/helpers.js';
import { makeSite, NO_PUBLISHED } from '../sources/helpers.js';

const SOURCE = 'places';
const ROOT = 'place-records';
const RECORD = `${ROOT}/stone-bridge`;
const NOTES = 'PRIVATE FIELD NOTES';
const CONFIG = {
  schema: 'foliwake-collection/1',
  model: 'place',
  from: {
    source: SOURCE,
    path: ROOT,
    documents: {
      primaryLanguage: 'en',
      languages: ['en', 'fr'],
      metadata: { original_id: 'id', original_path: 'path', original_title: 'title' },
      sections: { name: { en: 'Name', fr: 'Nom' }, notes: { en: 'Notes' } },
    },
  },
  rows: { acknowledge: 'every row of places is public' },
};
const model = parseModel(
  'place',
  JSON.stringify({
    schema: 'foliwake-model/1',
    key: 'id',
    fields: [
      { name: 'id', type: 'string', public: true },
      { name: 'name', type: 'string', required: true, public: true, localized: true },
      { name: 'notes', type: 'markdown', localized: true },
      ...['original_id', 'original_path', 'original_title'].map((name) => ({ name, type: 'string' })),
    ],
  }),
);
const collection = parseCollection('places', JSON.stringify(CONFIG));
const code = checkCollectionSite([model], [collection]);
const ENGLISH = `---\nid: about\npath: /places/secret\ntitle: Collection title\n---\n\n# Name\n\nStone Bridge\n\n## Notes\n\n${NOTES}\n`;
const FRENCH = '# Nom\n\nPont de Pierre\n';
const PAGE = page('about', 'About', 'An ordinary page.', { path: '/places/about' });

function options(registry, extra = {}) {
  return {
    registry,
    minFreeBytes: 0,
    publishedPages: NO_PUBLISHED,
    hostLedger: new HostLedger({ dir: null }),
    collections: async () => ({ live: code, waiting: null }),
    ...extra,
  };
}

async function assertSelected(site, result) {
  assert.equal(result.status, 'selected', JSON.stringify(result));
  const manifest = await readManifest(site, SOURCE, result.snapshot);
  assert.deepEqual(Object.keys(manifest.files), ['about.md']);
  assert.equal(manifest.items.length, 1);
  assert.equal(manifest.items[0].document, 'about.md');
  assert.deepEqual(Object.keys(manifest.collection_documents[ROOT]).sort(), [
    'stone-bridge/en.md',
    'stone-bridge/fr.md',
  ]);
  assert.equal(
    (await readdir(path.join(snapshotDir(site, SOURCE, result.snapshot), 'collection-documents'))).length,
    2,
  );
  const row = await readRow(site, result.snapshot);
  assert.deepEqual(row.name, { en: 'Stone Bridge', fr: 'Pont de Pierre' });
  assert.equal(row.notes.en.trim(), NOTES);
  return row;
}

async function readRow(site, snapshot) {
  const tables = siteTables(site, { [SOURCE]: { snapshot } });
  const table = await tables.read(collection, model);
  return derive(table, model, collection).version.blobs.rows[0];
}

test(
  'real Git source sync uses its pinned private Markdown instead of page identity, and retains past selection on failure',
  { timeout: 120_000 },
  async (t) => {
    const dir = await tempDir('document-git');
    t.after(() => removeDir(dir));
    const forge = await startForge();
    t.after(() => forge.close());
    const project = 'acme/place-records';
    await forge.repos.create(
      project,
      {
        'content/about.md': PAGE,
        [`content/${RECORD}/en.md`]: ENGLISH,
        [`content/${RECORD}/fr.md`]: FRENCH,
      },
      { branch: 'demo' },
    );
    const registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
    const sources = [
      {
        id: SOURCE,
        plugin: 'git-markdown',
        owns: ['/places'],
        settings: { repository: `https://github.com/${project}`, branch: 'demo', subfolder: 'content' },
      },
    ];
    const site = makeSite({ dir, sources, registry });
    const run = (extra = {}) =>
      syncSource(
        site,
        SOURCE,
        options(registry, {
          testSeams: { acquisition: forge.seam },
          acquisition: { idleMs: 5000 },
          ...extra,
        }),
      );
    const first = await run();
    const row = await assertSelected(site, first);
    assert.equal(row.original_id, 'about');
    assert.equal(row.original_path, '/places/secret');
    assert.deepEqual(
      (await readIdentityFile(site.dbPath, site.id)).bindings.map((entry) => entry.native_id),
      ['about'],
    );

    await forge.repos.commit(project, {
      [`content/${RECORD}/en.md`]: ENGLISH.replace('Stone Bridge', 'Granite Bridge'),
    });
    const next = await run({ scope: { kind: 'items', nativeIds: ['about'] } });
    assert.equal(next.status, 'selected', JSON.stringify(next));
    assert.equal(next.scope.fallback.code, 'SCOPED_UNSUPPORTED');
    assert.equal((await readRow(site, next.snapshot)).name.en, 'Granite Bridge');
    assert.equal((await readRow(site, first.snapshot)).name.en, 'Stone Bridge');

    await forge.repos.commit(project, { [`content/${RECORD}/en.md`]: 'This has no mapped heading.' });
    const failure = await run();
    assert.notEqual(failure.status, 'selected');
    assert.equal(failure.code, 'INPUT_INVALID', JSON.stringify(failure));
    assert.equal((await readSelection(site, SOURCE)).snapshot, next.snapshot);
  },
);

test(
  'real Drive source sync reads Markdown and opt-in native Docs in one private snapshot',
  { timeout: 60_000 },
  async (t) => {
    const dir = await tempDir('document-drive');
    t.after(() => removeDir(dir));
    const sa = makeServiceAccount();
    const tree = new DriveTree({ 'about.md': PAGE, [`${RECORD}/fr.md`]: FRENCH });
    const doc = new DocBuilder().heading(1, 'Name').text('Stone Bridge').heading(2, 'Notes').text(NOTES).json();
    tree.add(`${RECORD}/en`, { mimeType: DOC_MIME, version: '5', doc });
    const drive = makeDocsDrive(tree, sa);
    const network = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    t.after(() => network.close());
    t.after(routeGoogleToLoopback({ port: network.port, ca: network.ca }));
    const file = path.join(dir, 'foliwake.plugins.json');
    await writeFile(file, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
    const registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: file } });
    const sources = [
      {
        id: SOURCE,
        plugin: 'google-drive-markdown',
        owns: ['/places'],
        settings: { auth: 'service-account', folderId: tree.root, identity: 'file-id', docs: 'read' },
        credentials: { serviceAccountKey: 'DRIVE_SA_KEY' },
      },
    ];
    const site = makeSite({ dir, sources, registry });
    const run = () =>
      syncSource(site, SOURCE, options(registry, { network: loopbackNetwork, env: { DRIVE_SA_KEY: sa.json } }));
    const first = await run();
    await assertSelected(site, first);
    assert.deepEqual(
      (await readIdentityFile(site.dbPath, site.id)).bindings.map((entry) => entry.native_id),
      [tree.idOf('about.md')],
    );

    tree.add(`${RECORD}/en.md`, ENGLISH);
    const failure = await run();
    assert.notEqual(failure.status, 'selected');
    assert.match(failure.message, /ambiguous collection document path/);
    assert.equal((await readSelection(site, SOURCE)).snapshot, first.snapshot);
  },
);

test('two pages with one ID are CONTENT_ID_DUPLICATE beside documents too', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('document-duplicate');
  t.after(() => removeDir(dir));
  const forge = await startForge();
  t.after(() => forge.close());
  const project = 'acme/place-records';
  const documents = { [`${RECORD}/en.md`]: ENGLISH, [`${RECORD}/fr.md`]: FRENCH };
  await forge.repos.create(project, { 'about.md': PAGE, 'again.md': PAGE, ...documents }, { branch: 'demo' });
  const registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
  const settings = { repository: `https://github.com/${project}`, branch: 'demo' };
  const source = { id: SOURCE, plugin: 'git-markdown', owns: ['/places'], settings };
  const site = makeSite({ dir, sources: [source], registry });
  const transport = { testSeams: { acquisition: forge.seam }, acquisition: { idleMs: 5000 } };
  const result = await syncSource(site, SOURCE, options(registry, transport));
  assert.equal(result.code, 'CONTENT_ID_DUPLICATE', JSON.stringify(result));
  assert.match(result.message, /about\.md/);
  assert.match(result.message, /again\.md/);
});
