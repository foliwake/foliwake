// Indexed files through a source: a sync reads every block of a `.fwix` file before its snapshot can be selected. A
// committed file with a good head and a broken tail fails the sync, from a local folder and from a Git commit; behind
// a pointer the same holds for the object in the site's store, also on the next sync of an unchanged page.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { fileKindById } from '../../dist/files/kinds.js';
import { declaredBlobOf, storeBlobs } from '../../dist/files/pointed.js';
import { pointerBytes } from '../../dist/files/pointer.js';
import { storedState } from '../../dist/files/upload/stored.js';
import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { loadRegistry } from '../../dist/sources/registry.js';
import { siteWith } from '../content/data-helpers.js';
import { FWIX_TYPE, indexedFile, withBrokenTail } from '../files/indexed-helpers.js';
import { startForge } from '../plugins/git-markdown/forge.js';
import { installed } from '../plugins/git-markdown/helpers.js';
import { NO_PUBLISHED, installPlugins, makeFolder, makeSite, registryOf, removeDir, tempDir } from './helpers.js';

const T = { timeout: 120_000 };
const PAGE = '---\nid: games\npath: /games\ntitle: Games\n---\n# Games\n\n[Games](./data/games.fwix)\n';
const EXTENSIONS = ['.fwix', '.geojson', '.mp3'];
const PROJECT = 'acme/games';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const kind = fileKindById('indexed');
const blobOf = (bytes) =>
  declaredBlobOf({ sha256: sha(bytes), bytes: bytes.length, type: FWIX_TYPE }, kind, kind.formats[0]);
const pointerOf = (bytes) => pointerBytes({ sha256: sha(bytes), bytes: bytes.length, type: FWIX_TYPE });

let good;
let broken;
let forge;
let deployment;
let registry;
const dirs = [];
before(async () => {
  good = await indexedFile();
  broken = withBrokenTail(good);
  forge = await startForge();
  deployment = await tempDir('indexed-sync-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await forge?.close();
  await Promise.all([deployment, ...dirs].map(removeDir));
});

const codesOf = (synced) => (synced.diagnostics ?? []).map((diagnostic) => diagnostic.code);

async function folderSite(files) {
  const dir = await siteWith({ 'games.md': PAGE, ...files });
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  const sources = [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }];
  return { dir, site: await makeSite({ dir, sources, registry }) };
}

const syncFolder = (site, extra = {}) =>
  syncSource(site, 'content', {
    registry,
    publishedPages: NO_PUBLISHED,
    siteBlocks: async () => ({ pack: null }),
    dataExtensions: EXTENSIONS,
    ...extra,
  });

test('a local folder: a good file is selected, a broken tail fails the sync', T, async () => {
  const { dir, site } = await folderSite({ 'data/games.fwix': good });
  const first = await syncFolder(site);
  assert.equal(first.status, 'selected', JSON.stringify(first.diagnostics));
  await writeFile(path.join(dir, 'content', 'data', 'games.fwix'), broken);
  const refused = await syncFolder(site);
  assert.notEqual(refused.status, 'selected');
  assert.ok(codesOf(refused).includes('CONTENT_DATA_INVALID'), codesOf(refused).join());
});

test('a Git commit: a good file is selected, a broken tail fails the sync', T, async () => {
  const gitRegistry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
  const settings = { repository: `https://github.com/${PROJECT}`, branch: 'demo', subfolder: 'content' };
  const sources = [{ id: 'docs', plugin: 'git-markdown', owns: ['/games'], settings }];
  const options = {
    registry: gitRegistry,
    publishedPages: NO_PUBLISHED,
    minFreeBytes: 0,
    hostLedger: new HostLedger({ dir: null }),
    testSeams: { acquisition: forge.seam },
    acquisition: { idleMs: 5000 },
    dataExtensions: EXTENSIONS,
  };
  for (const [bytes, isGood] of [
    [good, true],
    [broken, false],
  ]) {
    const files = { 'content/games.md': PAGE, 'content/data/games.fwix': bytes };
    const project = isGood ? PROJECT : `${PROJECT}-broken`;
    await forge.repos.create(project, files, { branch: 'demo' });
    const dir = await tempDir('indexed-git');
    dirs.push(dir);
    const own = [{ ...sources[0], settings: { ...settings, repository: `https://github.com/${project}` } }];
    const synced = await syncSource(await makeSite({ dir, registry: gitRegistry, sources: own }), 'docs', options);
    assert.equal(synced.status === 'selected', isGood, JSON.stringify(synced.diagnostics));
    assert.equal(codesOf(synced).includes('CONTENT_DATA_INVALID'), !isGood, codesOf(synced).join());
  }
});

test('behind a pointer: a broken object of the store fails the sync, again when the page is unchanged', T, async () => {
  const store = createMemoryStore();
  await store.putCreateOnly(`media/${sha(broken)}.fwix`, broken, FWIX_TYPE);
  const { site } = await folderSite({ 'data/games.fwix.ptr': pointerOf(broken) });
  for (let round = 0; round < 2; round += 1) {
    const refused = await syncFolder(site, { pointerBlobs: storeBlobs(store, false) });
    assert.notEqual(refused.status, 'selected');
    assert.ok(codesOf(refused).includes('CONTENT_DATA_INVALID'), codesOf(refused).join());
  }
  assert.equal((await store.head(`file-facts/v1/${sha(broken)}.json`)).status, 'missing');
});

test(
  'behind a pointer: a large object without its receipt fails the sync, and nothing checks it there',
  T,
  async () => {
    const store = createMemoryStore();
    await store.putCreateOnly(`media/${sha(good)}.fwix`, good, FWIX_TYPE);
    const { site } = await folderSite({ 'data/games.fwix.ptr': pointerOf(good) });
    const pointerBlobs = storeBlobs(store, false, { largeOver: good.length - 1 });
    for (let round = 0; round < 2; round += 1) {
      const refused = await syncFolder(site, { pointerBlobs });
      assert.notEqual(refused.status, 'selected');
      assert.ok(codesOf(refused).includes('FILE_NOT_VERIFIED'), codesOf(refused).join());
    }
    assert.equal((await store.head(`file-facts/v1/${sha(good)}.json`)).status, 'missing');
    assert.deepEqual(await storeBlobs(store, false).find(blobOf(good)), { status: 'present' }); // checked: a receipt
    const accepted = await syncFolder(site, { pointerBlobs });
    assert.equal(accepted.status, 'selected', JSON.stringify(accepted.diagnostics));
  },
);

test('a cancelled sync stops the check of a file and selects nothing', T, async () => {
  const store = createMemoryStore();
  await store.putCreateOnly(`media/${sha(good)}.fwix`, good, FWIX_TYPE);
  const { site } = await folderSite({ 'data/games.fwix.ptr': pointerOf(good) });
  const controller = new AbortController();
  let outcome;
  const pointerBlobs = {
    async find(file, signal) {
      controller.abort(); // as the check begins
      outcome = await storedState(store, file, false, { signal }).catch((error) => error);
      throw outcome;
    },
  };
  const cancelled = await syncFolder(site, { pointerBlobs, signal: controller.signal });
  assert.equal(outcome?.name, 'AbortError', String(outcome));
  assert.notEqual(cancelled.status, 'selected');
  assert.equal((await store.head(`file-facts/v1/${sha(good)}.json`)).status, 'missing');
});
