// Art keys through the REAL engine sync: `![alt](art:<key>)` in Git, resolved through the shared library in the
// Drive art folder and the repository's own manifest, by Drive file ID; the page's country picks the variant.
// Forge emulator + loopback fake Google; no network.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createPublisher } from '../../../dist/publish/index.js';
import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { readManifest, readSelection, snapshotFilesDir } from '../../../dist/sources/snapshot-records.js';
import { resolveContentRoot } from '../../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, live, setup } from '../../publish/helpers.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { DriveTree, FOLDER_MIME, makeDrive, makeServiceAccount } from '../google-drive-markdown/helpers.js';
import { startForge } from './forge.js';
import { installed, makePng, page, removeDir, tempDir } from './helpers.js';

const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };
const TRUCK = makePng(8, 8, (x, y) => [x * 30, y * 30, 200]);
const TRUCK_AM = makePng(8, 8, (x, y) => [200, x * 30, y * 30]);
const STOP = makePng(6, 6, (x, y) => [90, x * 40, y * 40]);
const PROJECT = 'acme/keys';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const KEY = 'overtaking/truck-behind-car';
const lesson = (id, country, keys) =>
  page(id, id, keys.map((k) => `![Picture](art:${k})`).join('\n\n'), {
    path: `/lessons/${id}`,
    extra: `country: ${country}\n`,
  });

describe('git-markdown art keys through the engine', () => {
  let forge;
  let registry;
  let server;
  let restore;
  let tree;
  let drive;
  const dirs = [];
  const ledger = new HostLedger({ dir: null });
  const ids = {};

  before(async () => {
    forge = await startForge();
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
    tree = new DriveTree({ 'store/truck.png': TRUCK, 'store/am/truck.png': TRUCK_AM, 'store/stop.png': STOP });
    ids.truck = tree.idOf('store/truck.png');
    ids.truckAm = tree.idOf('store/am/truck.png');
    ids.stop = tree.idOf('store/stop.png');
    // The shared library: the default picture pinned, the Armenian override followed as it is in Drive.
    const library = {
      schema: 'foliwake-art/1',
      art: {
        [`art:${KEY}`]: {
          default: { drive: ids.truck, sha256: sha256(TRUCK), type: 'png' },
          am: { drive: ids.truckAm },
        },
      },
    };
    tree.add('art-library.json', JSON.stringify(library));
    drive = makeDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    // The repository's own manifest adds a key the library does not have.
    const own = { schema: 'foliwake-art/1', art: { 'signs/stop': { default: { drive: ids.stop } } } };
    await forge.repos.create(PROJECT, {
      'lessons/ge/overtaking.md': lesson('ge-overtaking', 'ge', [KEY, 'signs/stop']),
      'lessons/am/overtaking.md': lesson('am-overtaking', 'am', [KEY]),
      'lessons/art-manifest.json': JSON.stringify(own),
    });
  });
  after(async () => {
    restore?.();
    await server?.close();
    await forge?.close();
    await Promise.all(dirs.map(removeDir));
    await cleanupAll();
  });

  const options = () => ({
    registry,
    publishedPages: NO_PUBLISHED,
    minFreeBytes: 0,
    hostLedger: ledger,
    network: loopbackNetwork,
    env,
    testSeams: { acquisition: forge.seam },
    acquisition: { idleMs: 5000 },
  });

  async function siteWith(project = PROJECT) {
    const dir = await tempDir('art-keys-sync');
    dirs.push(dir);
    const settings = {
      repository: `https://github.com/${project}`,
      branch: 'main',
      subfolder: 'lessons',
      driveImages: { auth: 'service-account', folderId: tree.root },
    };
    const credentials = { serviceAccountKey: 'DRIVE_SA_KEY' };
    const source = { id: 'lessons', plugin: 'git-markdown', owns: ['/lessons'], settings, credentials };
    return makeSite({ dir, registry, sources: [source] });
  }

  /** One sync; returns its result and its picture downloads (the library file is read in every sync). */
  async function syncCounting(site, sourceId = 'lessons') {
    const pictures = () => drive.downloads().filter((id) => id !== tree.idOf('art-library.json')).length;
    const before = pictures();
    const result = await syncSource(site, sourceId, options());
    return { result, downloads: pictures() - before };
  }

  test('keys resolve by file ID through library + own manifest; a move in Drive changes nothing', async () => {
    const site = await siteWith();
    const first = await syncCounting(site);
    assert.equal(first.result.status, 'selected', `${first.result.code}: ${first.result.message}`);
    const selection = await readSelection(site, 'lessons');
    const filesDir = snapshotFilesDir(site, 'lessons', selection.snapshot);
    const at = (relative) => readFile(path.join(filesDir, relative));
    assert.ok((await at(`_art/default/${KEY}.png`)).equals(TRUCK));
    assert.ok((await at(`_art/am/${KEY}.png`)).equals(TRUCK_AM));
    assert.ok((await at('_art/default/signs/stop.png')).equals(STOP));
    const manifest = await readManifest(site, 'lessons', selection.snapshot);
    const ge = manifest.items.find((i) => i.native_id === 'ge-overtaking');
    const rows = JSON.parse(ge.observed.drive_art_1);
    assert.deepEqual(rows.map((r) => r[0]).sort(), [
      `art:am:${KEY}`,
      `art:default:${KEY}`,
      'art:default:signs/stop',
      'library',
    ]);

    // Pictures moved to another Drive folder: same file IDs, nothing to read again.
    const moved = tree.folder('moved');
    tree.files[ids.truck].parents = [moved];
    const second = await syncCounting(site);
    assert.equal(second.result.status, 'unchanged', `${second.result.code}: ${second.result.message}`);
    assert.equal(second.downloads, 0, 'resolved by file ID: a move in Drive downloads nothing');

    // Another key added to the library: the pages that record the library file are read again, no picture is.
    const libraryId = tree.idOf('art-library.json');
    const library = JSON.parse(tree.files[libraryId].bytes.toString());
    library.art['other/key'] = { default: { drive: ids.stop } };
    tree.set('art-library.json', JSON.stringify(library));
    const third = await syncCounting(site);
    assert.equal(third.result.status, 'selected', `${third.result.code}: ${third.result.message}`);
    assert.equal(third.downloads, 0);
    const after = await readManifest(site, 'lessons', (await readSelection(site, 'lessons')).snapshot);
    const row = JSON.parse(after.items.find((i) => i.native_id === 'ge-overtaking').observed.drive_art_1).at(-1);
    assert.deepEqual(row.slice(0, 3), ['library', libraryId, sha256(Buffer.from(JSON.stringify(library)))]);
  });

  test('an unknown key rejects the sync at its page and line; a pinned picture that changed is refused', async () => {
    await forge.repos.commit(PROJECT, { 'lessons/ge/new.md': lesson('ge-new', 'ge', ['overtaking/nothing']) });
    const site = await siteWith();
    const unknown = await syncSource(site, 'lessons', options());
    assert.equal(unknown.status, 'rejected');
    const d = unknown.diagnostics.find((x) => x.code === 'CONTENT_IMAGE_NOT_FOUND');
    assert.ok(d, JSON.stringify(unknown.diagnostics.map((x) => x.code)));
    assert.match(d.message, /art:overtaking\/nothing is not in the art manifests/);
    assert.equal(d.origin.file, 'lessons/ge/new.md');
    assert.equal(d.origin.line, 10);
    await forge.repos.commit(PROJECT, { 'lessons/ge/new.md': null });

    tree.files[ids.truck] = {
      ...tree.files[ids.truck],
      bytes: Buffer.from(TRUCK_AM),
      md5: undefined,
      sha256: undefined,
    };
    const changed = await syncSource(await siteWith(), 'lessons', options());
    assert.notEqual(changed.status, 'selected', 'the library pins the default picture by sha256');
    const codes = changed.diagnostics.map((x) => x.code);
    assert.ok(codes.includes('CONTENT_ART_MISMATCH'), JSON.stringify(codes));
    tree.files[ids.truck] = { ...tree.files[ids.truck], bytes: Buffer.from(TRUCK), md5: undefined, sha256: undefined };
  });

  /** A repository whose own manifest names `entries` (key → default entry), one page per key. */
  async function repositoryWith(project, entries) {
    const art = Object.fromEntries(Object.entries(entries).map(([key, entry]) => [key, { default: entry }]));
    const files = { 'lessons/art-manifest.json': JSON.stringify({ schema: 'foliwake-art/1', art }) };
    for (const [i, key] of Object.keys(entries).entries())
      files[`lessons/ge/page-${i}.md`] = lesson(`page-${i}`, 'ge', [key]);
    await forge.repos.create(project, files);
  }

  /** The Drive requests of one sync, by kind (files.list, downloads, files.get). */
  async function syncRequests(site) {
    const before = drive.counts();
    const result = await syncSource(site, 'lessons', options());
    const after = drive.counts();
    const delta = { list: after.list - before.list, download: after.download - before.download };
    return { result, ...delta, metadata: after.metadata - before.metadata };
  }

  test('a manifest entry whose Drive file is outside the art folder is refused and never downloaded', async () => {
    // Another site's folder the service account can also read: not below the configured art folder.
    const SECRET = makePng(5, 5, (x, y) => [x * 50, y * 50, 10]);
    const PINNED = makePng(5, 5, (x, y) => [10, x * 50, y * 50]);
    const secret = tree.add('other-site/drafts/secret.png', SECRET);
    const pinned = tree.add('other-site/pinned.png', PINNED);
    const elsewhere = 'elsewhereFolder0000xyz';
    tree.files[elsewhere] = { name: 'Other site', mimeType: FOLDER_MIME, parents: [] };
    tree.files[tree.folder('other-site')].parents = [elsewhere];
    await repositoryWith('acme/outside', {
      'leak/unpinned': { drive: secret },
      'leak/pinned': { drive: pinned, sha256: sha256(PINNED), type: 'png' },
    });
    const synced = await syncCounting(await siteWith('acme/outside'));
    assert.equal(synced.result.status, 'rejected', `${synced.result.code}: ${synced.result.message}`);
    const refused = synced.result.diagnostics.filter((d) => /is not inside the Drive art folder/.test(d.message));
    const keys = refused.map((d) => d.message.match(/art:(\S+)/)?.[1]).sort();
    assert.deepEqual(keys, ['leak/pinned', 'leak/unpinned'], JSON.stringify(synced.result.diagnostics));
    assert.ok(refused.every((d) => d.code === 'CONTENT_IMAGE_NOT_FOUND'));
    assert.equal(synced.downloads, 0, 'no byte of a file outside the art folder is read');
  });

  test('entries inside the art folder resolve at any depth; an unchanged sync makes no more requests', async () => {
    const DEEP = makePng(7, 7, (x, y) => [x * 20, 120, y * 20]);
    const DEEP_PINNED = makePng(7, 7, (x, y) => [120, y * 20, x * 20]);
    const deep = tree.add('store/a/b/c/deep.png', DEEP);
    const deepPinned = tree.add('store/a/b/pinned.png', DEEP_PINNED);
    await repositoryWith('acme/inside', {
      'deep/unpinned': { drive: deep },
      'deep/pinned': { drive: deepPinned, sha256: sha256(DEEP_PINNED), type: 'png' },
      'shallow/unpinned': { drive: ids.stop },
    });
    const site = await siteWith('acme/inside');
    const first = await syncRequests(site);
    assert.equal(first.result.status, 'selected', `${first.result.code}: ${first.result.message}`);
    const filesDir = snapshotFilesDir(site, 'lessons', (await readSelection(site, 'lessons')).snapshot);
    assert.ok((await readFile(path.join(filesDir, '_art/default/deep/unpinned.png'))).equals(DEEP));
    assert.ok((await readFile(path.join(filesDir, '_art/default/deep/pinned.png'))).equals(DEEP_PINNED));
    // Folder open + two unpinned entries, plus the scope check before downloads: the pinned file and the folders
    // c, b and a (`store` is known from the art folder's listing, so `shallow/unpinned` costs nothing).
    assert.deepEqual([first.list, first.download, first.metadata], [1, 4, 3 + 4]);
    const second = await syncRequests(site);
    assert.equal(second.result.status, 'unchanged', `${second.result.code}: ${second.result.message}`);
    // An unchanged sync downloads nothing, so it checks nothing: the same requests as without the scope check.
    assert.deepEqual([second.list, second.download, second.metadata], [1, 1, 3]);
  });

  // Pilot 2026-11-30: the git source next to another source makes a combined root (`<source-id>/` each); the
  // country comes from the source's mapping, and a key with only a country variant must resolve in a preview.
  const PILOT = 'acme/pilot';
  const PILOT_RULE = { match: 'ge/{topic}/ru.md', path: '/git/{topic}/ru', metadata: { country: 'ge' } };
  const LOCAL_OWNS = ['=/', '/help', '/questions'];
  const LOCAL = { id: 'content', plugin: 'local-markdown', owns: LOCAL_OWNS, settings: { root: './content' } };

  /** The pilot repository: one page without `country`, a key with only a Georgian variant. */
  async function createPilotRepository() {
    const own = { schema: 'foliwake-art/1', art: { 'signs/ge-only': { ge: { drive: ids.stop } } } };
    const text = '---\nid: pilot-ru\ntitle: Pilot\n---\n\n# Pilot\n\n![Sign](art:signs/ge-only)\n';
    const files = { 'lessons/ge/overtaking/ru.md': text, 'lessons/art-manifest.json': JSON.stringify(own) };
    await forge.repos.create(PILOT, files);
  }

  /** The git-markdown source of the pilot: Drive art, the country from its mapping. */
  function pilotSource() {
    const settings = {
      repository: `https://github.com/${PILOT}`,
      branch: 'main',
      subfolder: 'lessons',
      driveImages: { auth: 'service-account', folderId: tree.root },
    };
    const credentials = { serviceAccountKey: 'DRIVE_SA_KEY' };
    return { id: 'lessons-git', plugin: 'git-markdown', owns: ['/git'], settings, credentials, mappings: [PILOT_RULE] };
  }

  /** The published pages of the store's live release, as resolveContentRoot reads them. */
  async function publishedPagesOf(store) {
    const { ref, cr } = await live(store);
    const head = { channel: 'live', site_release: ref.site_release, generation: ref.generation };
    const pages = Object.entries(cr.entries).map(([p, e]) => ({
      page_id: e.page_id,
      path: p,
      channel: 'live',
      generation: ref.generation,
      current: true,
    }));
    return async () => ({ heads: { live: head, preview: null }, pages });
  }

  /** A full preview of the site's combined content root with the real publisher; returns its result. */
  async function previewCombined(site, ws, store) {
    const publishedPages = await publishedPagesOf(store);
    const content = await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages });
    assert.equal(content.layout, 'combined');
    const roots = { contentRoot: content.root, sourceRoots: content.sourceRoots, mapper: content.mapper };
    const workspace = { store, dbPath: dbIn(ws), cwd: ws, site: 'test', settleDelayMs: 5 };
    const publisher = await createPublisher({ ...workspace, ...roots });
    try {
      return await publisher.preview({ requestedBy: 'test' });
    } finally {
      publisher.close();
      await content.dispose();
    }
  }

  test('a preview of a combined root resolves a country-only key of the git source by its mapped country', async () => {
    await createPilotRepository();
    const ready = await setup();
    ready.publisher.close();
    const { ws, store } = ready;
    const site = { ...makeSite({ dir: ws, registry, sources: [LOCAL, pilotSource()] }), dbPath: dbIn(ws) };
    const synced = await syncSource(site, 'lessons-git', options());
    assert.equal(synced.status, 'selected', `${synced.code}: ${synced.message}`);

    const result = await previewCombined(site, ws, store);
    assert.equal(result.state, 'done', JSON.stringify(result));
    // Before the fix the key was looked up in the combined root's `_art/`, and the page was left out.
    assert.deepEqual(result.leftOut ?? [], [], JSON.stringify(result.leftOut));
  });
});
