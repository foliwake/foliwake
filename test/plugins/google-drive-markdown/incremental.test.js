// Incremental sync of google-drive-markdown through the REAL engine (fake Drive over loopback
// HTTPS, no network): a sync without a scope reads only the items whose content fingerprint
// changed, takes unchanged images from the selected snapshot, and selects EXACTLY the snapshot a
// full read of the same upstream state gives. Kept items are confirmed (verified for publication).
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { notRereadItems } from '../../../dist/sources/scoped.js';
import { readManifest, readSelection, snapshotDir } from '../../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, setup } from '../../publish/helpers.js';
import { NO_PUBLISHED, makeSite, treeBytes } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { DriveTree, JPEG, PNG, makeDrive, makeServiceAccount, page } from './helpers.js';

const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };
const jpeg = (tag) => Buffer.concat([Buffer.from(JPEG).subarray(0, 2), Buffer.from([0xff, 0xfe, 0, Buffer.byteLength(tag) + 2]), Buffer.from(tag), Buffer.from(JPEG).subarray(2)]);

describe('google-drive-markdown incremental sync (no scope: fingerprints decide)', () => {
  let site;
  let registry;
  let server;
  let restore;
  let tree;
  let drive;
  const ledger = new HostLedger({ dir: null });
  const sync = (extra = {}) => syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env, ...extra });
  const downloadedNames = (from) => drive.downloads().slice(from).map((id) => tree.files[id]?.name).sort();
  async function verifiedNow() {
    const selection = await readSelection(site, 'lessons');
    const manifest = await readManifest(site, 'lessons', selection.snapshot);
    return notRereadItems('lessons', snapshotDir(site, 'lessons', selection.snapshot), manifest, selection);
  }

  before(async () => {
    const { ws } = await setup().then((ready) => (ready.publisher.close(), ready));
    tree = new DriveTree({
      'index.md': page('lessons-home', 'Lessons', 'Start: [signs](/lessons/signs).\n\n![Road](images/road.jpg)', { path: '/lessons' }),
      'basics/signs.md': page('signs', 'Signs', 'Road signs.\n\n![Stop](images/stop.png)\n\n![Shared](../images/shared.jpg)'),
      'basics/lights.md': page('lights', 'Lights', 'Traffic lights.\n\n![Shared](../images/shared.jpg)'),
      'basics/speed.md': page('speed', 'Speed', 'Speed limits.\n\n![Limit](images/limit.jpg)'),
      'basics/parking.md': page('parking', 'Parking', 'Parking rules.'),
      'basics/old.md': page('old', 'Old', 'Soon deleted.'),
      'basics/images/stop.png': PNG,
      'basics/images/limit.jpg': jpeg('limit-1'),
      'images/road.jpg': jpeg('road-1'),
      'images/shared.jpg': jpeg('shared-1'),
    });
    drive = makeDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    const registryPath = path.join(ws, 'foliwake.plugins.json');
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
    site = { ...makeSite({ dir: ws, registry, sources: [{ id: 'lessons', plugin: 'google-drive-markdown', owns: ['/lessons'], settings: { auth: 'service-account', folderId: tree.root }, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' } }] }), dbPath: dbIn(ws) };
  });

  after(async () => {
    restore?.();
    await server?.close();
    await cleanupAll();
  });

  test('first sync reads everything (no baseline) and records fingerprints; progress counts the files read', async () => {
    const progress = [];
    const result = await sync({ onProgress: (p) => progress.push(`${p.done}/${p.total}`) });
    assert.deepEqual(progress, ['1/6', '2/6', '3/6', '4/6', '5/6', '6/6']);
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    assert.equal(result.scope.mode, 'full');
    assert.equal(result.scope.fallback.code, 'SCOPED_NO_BASELINE');
    const selection = await readSelection(site, 'lessons');
    const record = JSON.parse(await readFile(path.join(snapshotDir(site, 'lessons', selection.snapshot), 'acquisition.json'), 'utf8'));
    assert.deepEqual(Object.keys(record.fingerprints.items).sort(), ['lessons-home', 'lights', 'old', 'parking', 'signs', 'speed']);
    assert.deepEqual(Object.keys(record.fingerprints.media).sort(), ['basics/images/limit.jpg', 'basics/images/stop.png', 'images/road.jpg', 'images/shared.jpg']);
  });

  test('unchanged upstream: nothing is read again, no image is downloaded, the same snapshot stays selected and every page is verified', async () => {
    const before = (await readSelection(site, 'lessons')).snapshot;
    const from = drive.downloads().length;
    const result = await sync();
    assert.equal(result.status, 'unchanged', `${result.code}: ${result.message}`);
    assert.equal(result.snapshot, before);
    assert.equal(result.scope.mode, 'scoped');
    assert.deepEqual(result.scope.read, []);
    assert.equal(result.scope.confirmed.length, 6);
    assert.ok(downloadedNames(from).every((n) => n.endsWith('.md')), 'only the Markdown files (their ids are the native IDs)');
    assert.deepEqual(await verifiedNow(), []);
  });

  test('edits, an image change under an unchanged page, a shared image, a move, a deletion and a new page: only the affected items are read, and the snapshot equals a full read', async () => {
    tree.set('basics/parking.md', page('parking', 'Parking', 'Parking rules, edited.'));
    tree.set('basics/images/limit.jpg', jpeg('limit-2')); // speed.md itself is unchanged
    tree.set('images/shared.jpg', jpeg('shared-2')); // used by signs and lights
    const old = tree.idOf('basics/old.md');
    tree.files[old].trashed = true;
    tree.add('basics/new.md', page('new', 'New', 'A new page.\n\n![Road](../images/road.jpg)'));
    const lights = tree.idOf('basics/lights.md');
    tree.files[lights].parents = [tree.folder('advanced')]; // moved: same file, same bytes, new document path
    tree.files[lights].bytes = Buffer.from(page('lights', 'Lights', 'Traffic lights.\n\n![Shared](../images/shared.jpg)'));

    const from = drive.downloads().length;
    const incremental = await sync();
    assert.equal(incremental.status, 'selected', `${incremental.code}: ${incremental.message} ${JSON.stringify(incremental.diagnostics)}`);
    assert.equal(incremental.scope.mode, 'scoped');
    const read = Object.fromEntries(incremental.scope.read.map((r) => [r.nativeId, r.reasons]));
    assert.deepEqual(Object.keys(read).sort(), ['lights', 'new', 'parking', 'signs', 'speed']);
    assert.deepEqual(read.new, ['new']);
    assert.ok(read.parking.includes('fingerprint-changed'));
    assert.deepEqual(read.speed, ['fingerprint-changed']);
    assert.deepEqual(incremental.scope.removed, ['old']);
    assert.deepEqual(incremental.scope.confirmed, ['lessons-home']);
    // Images: only the changed ones; the new page's unchanged image and signs' stop.png come from the snapshot.
    assert.deepEqual(downloadedNames(from).filter((n) => !n.endsWith('.md')), ['limit.jpg', 'shared.jpg']);
    assert.equal(incremental.scope.media.reusedFingerprint, 2);
    assert.deepEqual(await verifiedNow(), []);
    const merged = await treeBytes(path.join(snapshotDir(site, 'lessons', incremental.snapshot), 'files'));

    // The same upstream state read completely: the very same snapshot.
    const full = await sync({ incremental: false });
    assert.equal(full.status, 'unchanged', `${full.code}: ${full.message}`);
    assert.equal(full.snapshot, incremental.snapshot);
    assert.equal(full.scope.fallback.code, 'INCREMENTAL_OFF');
    assert.equal(full.scope.read.length, 6);
    assert.deepEqual(full.items, incremental.items);
    assert.deepEqual(await treeBytes(path.join(snapshotDir(site, 'lessons', full.snapshot), 'files')), merged);
  });

  test('stale or colliding MD5: bytes changed under an unchanged md5Checksum and size are read, never kept from the snapshot', async () => {
    // Drive's sha256Checksum moves with the bytes; the md5Checksum (and the size) are pinned to the old values.
    const parking = tree.idOf('basics/parking.md');
    const parkingMd5 = tree.meta(parking).md5Checksum;
    tree.set('basics/parking.md', page('parking', 'Parking', 'Parking rules, edited.')); // same length as before
    tree.files[parking].md5 = parkingMd5;
    const road = tree.idOf('images/road.jpg');
    const roadMd5 = tree.meta(road).md5Checksum;
    const newRoad = jpeg('road-2'); // same length as road-1
    tree.set('images/road.jpg', newRoad);
    tree.files[road].md5 = roadMd5;
    try {
      const result = await sync();
      assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
      const read = result.scope.read.map((r) => r.nativeId).sort();
      for (const id of ['lessons-home', 'new']) assert.ok(read.includes(id), `${id} (uses images/road.jpg) read: ${read}`);
      const files = await treeBytes(path.join(snapshotDir(site, 'lessons', result.snapshot), 'files'));
      assert.deepEqual(Buffer.from(files['images/road.jpg'], 'base64'), newRoad, 'the new image bytes, not the snapshot\'s');
    } finally {
      tree.files[parking].md5 = undefined;
      tree.files[road].md5 = undefined;
    }
  });

  test('an image without a sha256Checksum: the pages using it are read and it is downloaded in every sync', async () => {
    const limit = tree.idOf('basics/images/limit.jpg');
    tree.files[limit].sha256 = null;
    try {
      await sync();
      const from = drive.downloads().length;
      const again = await sync();
      assert.ok(['selected', 'unchanged'].includes(again.status), `${again.code}: ${again.message}`);
      assert.deepEqual(again.scope.read.find((r) => r.nativeId === 'speed')?.reasons, ['fingerprint-unknown']);
      assert.ok(downloadedNames(from).includes('limit.jpg'));
      assert.ok(!again.scope.confirmed.includes('speed'));
    } finally {
      tree.files[limit].sha256 = undefined;
    }
  });

  test('a file without a checksum is never kept silently: the connector refuses it, the selection stays', async () => {
    const selected = await readSelection(site, 'lessons');
    tree.files[tree.idOf('basics/parking.md')].md5 = null;
    try {
      const result = await sync();
      assert.equal(result.status, 'rejected', `${result.code}: ${result.message}`);
      assert.equal(result.code, 'SOURCE_UNSUPPORTED');
      assert.deepEqual(await readSelection(site, 'lessons'), selected);
    } finally {
      tree.files[tree.idOf('basics/parking.md')].md5 = undefined;
    }
  });

  test('one sync of a source at a time (waitForRunning, as the CLI and the admin sync): the second waits for the first, then runs', async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let firstAt = null;
    const first = sync({ hooks: { beforeSelect: async ({ sequence }) => ((firstAt = sequence), gate) } });
    while (firstAt === null) await new Promise((r) => setTimeout(r, 20));
    let secondDone = false;
    const second = sync({ waitForRunning: true }).then((r) => ((secondDone = true), r));
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(secondDone, false, 'the second sync waits while the first runs');
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.ok(['selected', 'unchanged'].includes(a.status), `${a.code}: ${a.message}`);
    assert.ok(['selected', 'unchanged'].includes(b.status), `${b.code}: ${b.message}`);
    assert.ok(b.attempt > a.attempt, 'accepted after the first');
  });
});

