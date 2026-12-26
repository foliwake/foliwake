// git-markdown with `driveImages` through the REAL engine sync: text from the forge emulator (engine
// Git acquisition), art/ images from the fake Google Drive over loopback HTTPS. No network.
// Checks that a Drive image lands in the snapshot at its relative path like a Git image, that the
// snapshot records which Drive file it was, that a Drive-only change is picked up, that a sync
// without changes downloads nothing, and that a new commit reuses unchanged Drive images.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { readManifest, readSelection, snapshotFilesDir } from '../../../dist/sources/snapshot-records.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { DriveTree, makeDrive, makeServiceAccount } from '../google-drive-markdown/helpers.js';
import { startForge } from './forge.js';
import { PNG, installed, makePng, page, removeDir, tempDir } from './helpers.js';

const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };
const CAR_V1 = makePng(8, 8, (x, y) => [x * 30, y * 30, 200]);
const CAR_V2 = makePng(8, 8, (x, y) => [200, x * 30, y * 30]);
const PROJECT = 'acme/lessons';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const LESSON = (text) =>
  page('overtaking', 'Overtaking', `${text}\n\n![Car](art/ge/car.png)\n\n![Road](images/road.png)`, {
    path: '/lessons/overtaking',
  });

describe('git-markdown + driveImages through the engine', () => {
  let forge;
  let registry;
  let server;
  let restore;
  let tree;
  let drive;
  const dirs = [];
  const ledger = new HostLedger({ dir: null });

  before(async () => {
    forge = await startForge();
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
    assert.deepEqual(registry.problems, []);
    tree = new DriveTree({ 'ge/car.png': CAR_V1 });
    drive = makeDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    await forge.repos.create(PROJECT, { 'lessons/overtaking.md': LESSON('First.'), 'lessons/images/road.png': PNG });
  });
  after(async () => {
    restore?.();
    await server?.close();
    await forge?.close();
    await Promise.all(dirs.map(removeDir));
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

  async function selectedFiles(site) {
    const selection = await readSelection(site, 'lessons');
    const manifest = await readManifest(site, 'lessons', selection.snapshot);
    return { filesDir: snapshotFilesDir(site, 'lessons', selection.snapshot), manifest };
  }

  /** One sync; returns its result and how many Drive downloads it made. */
  async function syncCounting(site) {
    const before = drive.counts().download;
    const result = await syncSource(site, 'lessons', options());
    return { result, downloads: drive.counts().download - before };
  }

  test('pinned bytes and versions, Drive-only change, no-change sync, new commit with unchanged art', async () => {
    const dir = await tempDir('drive-sync');
    dirs.push(dir);
    const settings = {
      repository: `https://github.com/${PROJECT}`,
      branch: 'main',
      subfolder: 'lessons',
      driveImages: { auth: 'service-account', folderId: tree.root },
    };
    const credentials = { serviceAccountKey: 'DRIVE_SA_KEY' };
    const source = { id: 'lessons', plugin: 'git-markdown', owns: ['/lessons'], settings, credentials };
    const site = makeSite({ dir, registry, sources: [source] });

    const first = await syncCounting(site);
    assert.equal(first.result.status, 'selected', `${first.result.code}: ${first.result.message}`);
    assert.equal(first.downloads, 1);
    const one = await selectedFiles(site);
    const car = await readFile(path.join(one.filesDir, 'art/ge/car.png'));
    assert.ok(car.equals(CAR_V1), 'Drive image in the snapshot');
    assert.ok((await readFile(path.join(one.filesDir, 'images/road.png'))).equals(PNG), 'Git image in the snapshot');
    const [row] = JSON.parse(one.manifest.items[0].observed.drive_art_1);
    const recorded = ['art/ge/car.png', tree.idOf('ge/car.png'), sha256(CAR_V1)];
    assert.deepEqual(row.slice(0, 3), recorded, 'the version is recorded');

    // Same commit, new bytes in Drive: the page is read again and the new bytes are selected.
    tree.set('ge/car.png', CAR_V2);
    const second = await syncCounting(site);
    assert.equal(second.result.status, 'selected', `${second.result.code}: ${second.result.message}`);
    assert.equal(second.downloads, 1);
    const two = await selectedFiles(site);
    assert.ok((await readFile(path.join(two.filesDir, 'art/ge/car.png'))).equals(CAR_V2), 'the new Drive bytes');
    assert.equal(JSON.parse(two.manifest.items[0].observed.drive_art_1)[0][2], sha256(CAR_V2));

    // Nothing changed anywhere: the page is kept by its fingerprint, nothing is downloaded.
    const third = await syncCounting(site);
    assert.equal(third.result.status, 'unchanged', `${third.result.code}: ${third.result.message}`);
    assert.equal(third.downloads, 0, 'a sync without changes downloads no Drive image');

    // A new commit, the same art: the page is read, the Drive image comes from the base snapshot.
    await forge.repos.commit(PROJECT, { 'lessons/overtaking.md': LESSON('Second.') });
    const fourth = await syncCounting(site);
    assert.equal(fourth.result.status, 'selected', `${fourth.result.code}: ${fourth.result.message}`);
    assert.equal(fourth.downloads, 0, 'an unchanged Drive image is reused by its media fingerprint');
    const four = await selectedFiles(site);
    assert.ok((await readFile(path.join(four.filesDir, 'art/ge/car.png'))).equals(CAR_V2));

    // A commit that touches no page: nothing is read, and the page keeps the Drive version it was made with.
    await forge.repos.commit(PROJECT, { 'query.yaml': 'a: 1\n' });
    const fifth = await syncCounting(site);
    assert.equal(fifth.result.status, 'selected', `${fifth.result.code}: ${fifth.result.message}`);
    assert.deepEqual([fifth.result.scope.read, fifth.downloads], [[], 0]);
    const [kept] = (await selectedFiles(site)).manifest.items;
    assert.deepEqual(kept.observed, four.manifest.items[0].observed);
  });
});
