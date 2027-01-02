// Folders of documents that only code waiting in preview, prepared or in the working tree names (structured-content.md
// §5.7): they never stop a sync of live, and take nothing out of it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { checkCollectionSite, parseCollection, parseModel } from '@foliwake/tabular-core';

import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { loadRegistry } from '../../dist/sources/registry.js';
import { readManifest } from '../../dist/sources/snapshots.js';
import { startForge } from '../plugins/git-markdown/forge.js';
import { installed, page, removeDir, tempDir } from '../plugins/git-markdown/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../plugins/google-docs/loopback-google.js';
import { makeDocsDrive } from '../plugins/google-drive-markdown/docs-helpers.js';
import { DriveTree, makeServiceAccount } from '../plugins/google-drive-markdown/helpers.js';
import { inlineRegistry, makeSite, NO_PUBLISHED } from '../sources/helpers.js';
import { descriptor, createPlugin } from '../../dist/sources/local-markdown/index.js';
import { placeFiles, placesCode } from './document-records.js';
import { MODEL } from './entity-site.js';

const SOURCE = 'places';
const PROJECT = 'acme/place-records';
const T = { timeout: 120_000 };
const about = { 'about.md': page('about', 'About', 'An ordinary page.', { path: '/places/about' }) };
const pageAt = (id) => page(id, id, 'A live page.', { path: `/places/${id}` });
/** The code whose collection reads documents in `folder`. */
const documentsIn = (folder) => placesCode({ source: SOURCE, path: folder });

/** Live code without a collection that reads this source. */
const OTHER_SOURCE = placesCode({ source: 'another' });

/** The code whose collection reads the table `file`. */
function tableCode(file) {
  const config = {
    schema: 'foliwake-collection/1',
    model: 'event',
    from: { source: SOURCE, path: file },
    rows: { acknowledge: 'every row of events is public' },
  };
  const model = parseModel('event', JSON.stringify(MODEL));
  return checkCollectionSite([model], [parseCollection('events', JSON.stringify(config))]);
}

const options = (registry, configs, extra) => ({
  registry,
  minFreeBytes: 0,
  publishedPages: NO_PUBLISHED,
  hostLedger: new HostLedger({ dir: null }),
  collections: async () => configs,
  ...extra,
});

/** What a sync selected, and its warnings. */
async function outcomeOf(site, result) {
  assert.equal(result.status === 'selected' || result.status === 'unchanged', true, JSON.stringify(result));
  const manifest = await readManifest(site, SOURCE, result.snapshot);
  const warnings = result.diagnostics.filter(({ severity }) => severity === 'warning');
  return { manifest, files: Object.keys(manifest.files).sort(), warnings };
}

/** A Git source with `files`; `sync` takes the codes that name collections. */
async function gitSource(t, files) {
  const dir = await tempDir('document-other-code');
  t.after(() => removeDir(dir));
  const forge = await startForge();
  t.after(() => forge.close());
  await forge.repos.create(PROJECT, files, { branch: 'demo' });
  const registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
  const settings = { repository: `https://github.com/${PROJECT}`, branch: 'demo' };
  const site = makeSite({
    dir,
    sources: [{ id: SOURCE, plugin: 'git-markdown', owns: ['/places'], settings }],
    registry,
  });
  const transport = { testSeams: { acquisition: forge.seam }, acquisition: { idleMs: 5000 } };
  const sync = (configs) => syncSource(site, SOURCE, options(registry, { waiting: null, ...configs }, transport));
  return { forge, sync, outcome: async (configs) => outcomeOf(site, await sync(configs)) };
}

const ROLES = ['waiting', 'prepared', 'workingDocuments'];

/** The warning that names `folder` and why it is left out. */
function assertLeftOut(warnings, folder, why) {
  const told = warnings.filter(({ code }) => code === 'COLLECTION_CONFIG_INVALID');
  assert.equal(told.length, 1, JSON.stringify(warnings));
  assert.match(told[0].message, new RegExp(`of code that is not live: the folder ${folder} is not read`));
  assert.match(told[0].message, why);
}

test('a folder that overlaps one of live code is left out, for every other code', T, async (t) => {
  const { outcome } = await gitSource(t, { ...about, ...placeFiles(2, 'records/') });
  const live = documentsIn('records');
  const alone = await outcome({ live });
  for (const role of ROLES) {
    for (const folder of ['records/new', 'Records']) {
      const { manifest, warnings } = await outcome({ live, [role]: documentsIn(folder) });
      assertLeftOut(warnings, folder, /overlaps the folder records of another collection/);
      assert.deepEqual(manifest.collection_documents, alone.manifest.collection_documents);
      assert.deepEqual(manifest.files, alone.manifest.files);
    }
  }
});

test('two codes that are not live: the prepared one has the folder, the other is told', T, async (t) => {
  const { outcome } = await gitSource(t, { ...about, ...placeFiles(2, 'new/records/') });
  const codes = { prepared: documentsIn('new/records'), waiting: documentsIn('new') };
  const { manifest, warnings } = await outcome({ live: OTHER_SOURCE, ...codes });
  assertLeftOut(warnings, 'new', /overlaps the folder new\/records/);
  assert.deepEqual(Object.keys(manifest.collection_documents), ['new/records']);
});

test('a table that live code reads stays readable inside such a folder', T, async (t) => {
  const rows = JSON.stringify([{ id: 'qld-1859', title: 'Queensland', ready: true }]);
  const { outcome } = await gitSource(t, { ...about, 'records/list.json': rows });
  const live = tableCode('records/list.json');
  for (const role of ROLES) {
    const { manifest, warnings } = await outcome({ live, [role]: documentsIn('records') });
    assertLeftOut(warnings, 'records', /the table records\/list\.json in it is read by live code/);
    assert.deepEqual(Object.keys(manifest.tables), ['records/list.json']);
    assert.equal(manifest.collection_documents, undefined);
  }
});

test('live pages and their pictures stay in the sync when other code names their folder', T, async (t) => {
  const { outcome } = await gitSource(t, { ...about, 'guides/one.md': pageAt('one'), 'guides/two.md': pageAt('two') });
  const live = OTHER_SOURCE;
  const before = await outcome({ live });
  assert.deepEqual(before.files, ['about.md', 'guides/one.md', 'guides/two.md']);
  for (const role of ROLES) {
    const { files, manifest, warnings } = await outcome({ live, [role]: documentsIn('guides') });
    assert.deepEqual(files, before.files);
    assert.equal(manifest.collection_documents, undefined);
    assertLeftOut(warnings, 'guides', /2 file\(s\) in it are pages or media of the selected content/);
  }
});

test('a folder of its own is read for code that is not live, and its documents are no pages', T, async (t) => {
  const { outcome } = await gitSource(t, { ...about, ...placeFiles(2, 'records/') });
  const { files, manifest, warnings } = await outcome({ live: OTHER_SOURCE, waiting: documentsIn('records') });
  assert.deepEqual(warnings, []);
  assert.deepEqual(files, ['about.md']);
  assert.equal(Object.keys(manifest.collection_documents.records).length, 4);
});

test('a connector that reads no documents stops the sync for live code only', T, async (t) => {
  const dir = await tempDir('document-unable');
  t.after(() => removeDir(dir));
  const plugin = { descriptor: { ...descriptor, id: 'unable' }, validateConfig: () => ({ ok: true }) };
  const registry = inlineRegistry({ ...createPlugin(), ...plugin });
  const site = makeSite({
    dir,
    sources: [{ id: SOURCE, plugin: 'unable', owns: ['/places'], settings: { root: dir } }],
    registry,
  });
  await writeFile(path.join(dir, 'about.md'), about['about.md']);
  const sync = (configs) => syncSource(site, SOURCE, options(registry, configs));
  const live = await sync({ live: documentsIn('records'), waiting: null });
  assert.equal(live.code, 'COLLECTION_DOCUMENTS_UNSUPPORTED', JSON.stringify(live));
  const other = await outcomeOf(site, await sync({ live: OTHER_SOURCE, waiting: documentsIn('records') }));
  assertLeftOut(other.warnings, 'records', /plugin "unable" reads no documents of collections/);
  assert.deepEqual(other.files, ['about.md']);
});

test('a folder in Drive that cannot be read is a warning for code that is not live', T, async (t) => {
  const dir = await tempDir('document-drive-other');
  t.after(() => removeDir(dir));
  const sa = makeServiceAccount();
  const tree = new DriveTree({ ...about, ...placeFiles(2, 'Records/') });
  const drive = makeDocsDrive(tree, sa);
  const network = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
  t.after(() => network.close());
  t.after(routeGoogleToLoopback({ port: network.port, ca: network.ca }));
  const file = path.join(dir, 'foliwake.plugins.json');
  await writeFile(file, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
  const registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: file } });
  const settings = { auth: 'service-account', folderId: tree.root, identity: 'file-id' };
  const source = { id: SOURCE, plugin: 'google-drive-markdown', owns: ['/places'], settings };
  const site = makeSite({
    dir,
    sources: [{ ...source, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' } }],
    registry,
  });
  const env = { network: loopbackNetwork, env: { DRIVE_SA_KEY: sa.json } };
  const sync = (configs) => syncSource(site, SOURCE, options(registry, configs, env));
  const live = await sync({ live: documentsIn('records'), waiting: null });
  assert.equal(live.code, 'SOURCE_UNSUPPORTED', JSON.stringify(live));
  const { files, warnings } = await outcomeOf(
    site,
    await sync({ live: OTHER_SOURCE, waiting: documentsIn('records') }),
  );
  assert.deepEqual(files, ['about.md']);
  assert.match(JSON.stringify(warnings), /must match the declared root exactly/);
});
