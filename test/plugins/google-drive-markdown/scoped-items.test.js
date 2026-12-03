// A requested scope on google-drive-markdown (fast preview, E1) through the REAL engine (fake Drive over
// loopback HTTPS): the named items are read even when their fingerprint is unchanged; every other item is
// kept by its unchanged fingerprint (confirmed, so verified for publication) or read when it changed, so
// the selection is the same as a full read's. A requested scope never defers a page.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { deferralBase } from '../../../dist/sources/deferral.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { notRereadItems } from '../../../dist/sources/scoped.js';
import { readManifest, readSelection, snapshotDir } from '../../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, setup } from '../../publish/helpers.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { DriveTree, makeDrive, makeServiceAccount, page } from './helpers.js';

const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };

describe('google-drive-markdown scoped sync (requested items, fingerprints keep the rest)', () => {
  let site;
  let registry;
  let server;
  let restore;
  let tree;
  let drive;
  const ledger = new HostLedger({ dir: null });
  const sync = (extra = {}) => syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env, ...extra });
  const scoped = (...nativeIds) => sync({ scope: { kind: 'items', nativeIds } });
  const downloadedNames = (from) => drive.downloads().slice(from).map((id) => tree.files[id]?.name).sort();
  async function notVerified() {
    const selection = await readSelection(site, 'lessons');
    const manifest = await readManifest(site, 'lessons', selection.snapshot);
    return notRereadItems('lessons', snapshotDir(site, 'lessons', selection.snapshot), manifest, selection);
  }

  before(async () => {
    const { ws } = await setup().then((ready) => (ready.publisher.close(), ready));
    tree = new DriveTree({
      'index.md': page('lessons-home', 'Lessons', 'Start: [signs](/lessons/signs).', { path: '/lessons' }),
      'basics/signs.md': page('signs', 'Signs', 'Road signs.'),
      'basics/lights.md': page('lights', 'Lights', 'Traffic lights.'),
      'basics/parking.md': page('parking', 'Parking', 'Parking rules.'),
    });
    drive = makeDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    const registryPath = path.join(ws, 'foliwake.plugins.json');
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
    site = { ...makeSite({ dir: ws, registry, sources: [{ id: 'lessons', plugin: 'google-drive-markdown', owns: ['/lessons'], settings: { auth: 'service-account', folderId: tree.root }, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' } }] }), dbPath: dbIn(ws) };
    const first = await sync();
    assert.equal(first.status, 'selected', `${first.code}: ${first.message}`);
  });

  after(async () => {
    restore?.();
    await server?.close();
    await cleanupAll();
  });

  test('an unchanged requested item is read again; the others are confirmed by fingerprint', async () => {
    const before = (await readSelection(site, 'lessons')).snapshot;
    const from = drive.downloads().length;
    const result = await scoped('parking');
    assert.equal(result.status, 'unchanged', `${result.code}: ${result.message}`);
    assert.equal(result.snapshot, before);
    assert.equal(result.scope.mode, 'scoped');
    assert.equal(result.scope.fallback, null);
    assert.deepEqual(result.scope.requested, ['parking']);
    assert.deepEqual(result.scope.readRequested, ['parking']);
    assert.deepEqual(result.scope.readNotRequested, []);
    assert.deepEqual(result.scope.confirmed, ['lessons-home', 'lights', 'signs']);
    // Read through the engine's item cache: Drive's checksum is unchanged, so its verified bytes answer.
    assert.deepEqual(downloadedNames(from), []);
    assert.deepEqual(await notVerified(), [], 'every page is verified: read or confirmed');
  });

  test('another item that changed upstream is read too: the selection is complete, as a full read would make it', async () => {
    tree.set('basics/parking.md', page('parking', 'Parking', 'Parking rules, edited.'));
    tree.set('basics/signs.md', page('signs', 'Signs', 'Road signs, edited.'));
    const result = await scoped('parking');
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    const read = Object.fromEntries(result.scope.read.map((r) => [r.nativeId, r.reasons]));
    assert.deepEqual(Object.keys(read).sort(), ['parking', 'signs']);
    assert.ok(read.parking.includes('requested'));
    assert.ok(read.signs.includes('fingerprint-changed') && !read.signs.includes('requested'));
    assert.deepEqual(result.scope.confirmed, ['lessons-home', 'lights']);
    const full = await sync({ incremental: false });
    assert.equal(full.status, 'unchanged', 'a full read selects the very same snapshot');
    assert.equal(full.snapshot, result.snapshot);
  });

  test('a requested scope defers nothing: its plan has no deferral base', () => {
    const plan = { incremental: true, requested: true, record: { fingerprints: { authoring_default: null, items: {}, media: {} } } };
    assert.equal(deferralBase(plan, null), null);
    assert.notEqual(deferralBase({ ...plan, requested: false }, null), null, 'an incremental sync without a scope still defers');
  });
});
