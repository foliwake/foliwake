// One Drive file still being saved does not fail the whole update, through the
// REAL engine (fake Drive over loopback HTTPS, the plugin's own 4 s pause): the other changes are
// selected, the unsettled page keeps its previous version with a SOURCE_ITEM_DEFERRED warning that
// says why, a live publication of it is refused until a sync reads it, and a NEW file that never
// settles still rejects the sync with the clear message (there is no previous version to keep).
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { deferredNote } from '../../../dist/sources/deferral.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { notRereadItems } from '../../../dist/sources/scoped.js';
import { readManifest, readSelection, refuseStalePages, snapshotDir, snapshotFilesDir } from '../../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, setup } from '../../publish/helpers.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { DriveTree, makeDrive, makeServiceAccount, page } from './helpers.js';

const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };
const LIGHTS = '1. Полив огорода.md';

describe('google-drive-markdown: a page still being saved is deferred, the rest of the update is taken', () => {
  let site;
  let registry;
  let server;
  let restore;
  let tree;
  const ledger = new HostLedger({ dir: null });
  const options = () => ({ registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env });
  const sync = () => syncSource(site, 'lessons', options());
  const selected = async () => {
    const selection = await readSelection(site, 'lessons');
    const manifest = await readManifest(site, 'lessons', selection.snapshot);
    const files = snapshotFilesDir(site, 'lessons', selection.snapshot);
    const text = async (nativeId) => readFile(path.join(files, manifest.items.find((i) => i.native_id === nativeId).document), 'utf8');
    return { text, notReread: await notRereadItems('lessons', snapshotDir(site, 'lessons', selection.snapshot), manifest, selection) };
  };

  before(async () => {
    const { ws } = await setup().then((ready) => (ready.publisher.close(), ready));
    tree = new DriveTree({
      [LIGHTS]: page('lights', 'Полив огорода', 'Утром — лейка.'),
      'tools.md': page('tools', 'Tools', 'Garden tools.'),
    });
    const drive = makeDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    const registryPath = path.join(ws, 'foliwake.plugins.json');
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
    const settings = { auth: 'service-account', folderId: tree.root };
    const source = { id: 'lessons', plugin: 'google-drive-markdown', owns: ['/lessons'], settings, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' } };
    site = { ...makeSite({ dir: ws, registry, sources: [source] }), dbPath: dbIn(ws) };
    const first = await sync();
    assert.equal(first.status, 'selected', `${first.code}: ${first.message}`);
  });

  after(async () => {
    restore?.();
    await server?.close();
    await cleanupAll();
  });

  test('an edit of tools.md is selected while the lesson being saved keeps its previous version, marked and not publishable', async () => {
    tree.set('tools.md', page('tools', 'Tools', 'Garden tools, edited.'));
    tree.set(LIGHTS, page('lights', 'Полив огорода', 'Утром — лейка. Вече'));
    tree.files[tree.idOf(LIGHTS)].sha256 = 'f'.repeat(64); // Drive's listing never agrees with the bytes yet
    const result = await sync();
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    const warning = result.diagnostics.find((d) => d.code === 'SOURCE_ITEM_DEFERRED');
    assert.equal(warning?.severity, 'warning');
    assert.equal(warning.nativeId, 'lights');
    assert.match(warning.message, /^1\. Полив огорода\.md is still being saved to Google Drive; wait a moment, then update the preview again\./);
    assert.match(warning.message, /Its previous version is kept in this snapshot; it cannot go live until a later sync reads it\.$/);
    assert.ok(!result.diagnostics.some((d) => d.severity === 'error'));
    assert.match(deferredNote(result.diagnostics), /Still being saved in the source, shown at the previous version: 1\. Полив огорода\.md\./);
    const now = await selected();
    assert.match(await now.text('tools'), /Garden tools, edited\./);
    assert.match(await now.text('lights'), /Утром — лейка\.\n/, 'the previous version');
    assert.deepEqual(now.notReread.map((p) => p.native_id), ['lights']);
    const guard = (channel) => refuseStalePages({ stale: [], requested: null, state: { bindings: [] }, useSelected: [], channel, notReread: now.notReread });
    assert.throws(() => guard('live'), { code: 'SOURCE_PAGE_NOT_REREAD' });
    assert.doesNotThrow(() => guard('preview'));
  });

  test('once Drive has saved it, the next sync reads it and every page is verified again', async () => {
    tree.files[tree.idOf(LIGHTS)].sha256 = undefined;
    const result = await sync();
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    assert.ok(!result.diagnostics.some((d) => d.code === 'SOURCE_ITEM_DEFERRED'));
    const now = await selected();
    assert.match(await now.text('lights'), /Вече/);
    assert.deepEqual(now.notReread, []);
  });

  test('a page whose listed size and checksum both disagree with its bytes keeps its identity and is deferred, not taken for a new file', async () => {
    const id = tree.idOf(LIGHTS);
    tree.set(LIGHTS, page('lights', 'Полив огорода', 'Утром — лейка. Днём — тень. Вечером'));
    Object.assign(tree.files[id], { sha256: 'd'.repeat(64), size: tree.files[id].bytes.byteLength + 7 });
    const result = await sync();
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    assert.deepEqual(result.diagnostics.filter((d) => d.code === 'SOURCE_ITEM_DEFERRED').map((d) => d.nativeId), ['lights']);
    Object.assign(tree.files[id], { sha256: undefined, size: undefined });
    assert.equal((await sync()).status, 'selected');
  });

  test('a new file that never settles has no previous version: the sync is rejected with the clear message', async () => {
    tree.add('new.md', page('new-lesson', 'New', 'Draft.'), { sha256: 'e'.repeat(64) });
    const result = await sync();
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'SOURCE_CHANGED');
    assert.match(result.message, /new\.md is still being saved to Google Drive; wait a moment, then update the preview again/);
  });
});

describe('google-drive-markdown: deferral without fingerprints to keep (one page, or every page still being saved)', () => {
  let server;
  let restore;
  after(async () => {
    restore?.();
    await server?.close();
    await cleanupAll();
  });

  test('a one-page source and a source whose pages are all being saved keep their previous versions, sync after sync', async () => {
    const tree = new DriveTree({ 'only.md': page('only', 'Only', 'First version.') });
    const drive = makeDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    const { ws } = await setup().then((ready) => (ready.publisher.close(), ready));
    const registryPath = path.join(ws, 'foliwake.plugins.json');
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
    const registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
    const settings = { auth: 'service-account', folderId: tree.root };
    const source = { id: 'lessons', plugin: 'google-drive-markdown', owns: ['/lessons'], settings, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' } };
    const site = { ...makeSite({ dir: ws, registry, sources: [source] }), dbPath: dbIn(ws) };
    const ledger = new HostLedger({ dir: null });
    const options = { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env };
    const sync = () => syncSource(site, 'lessons', options);
    assert.equal((await sync()).status, 'selected');
    tree.set('only.md', page('only', 'Only', 'Second versi'));
    tree.files[tree.idOf('only.md')].sha256 = 'c'.repeat(64);
    const deferred = (result) => result.diagnostics.filter((d) => d.code === 'SOURCE_ITEM_DEFERRED').map((d) => d.nativeId).sort();
    for (const round of [1, 2]) {
      const one = await sync(); // the second round's base is the first's snapshot, which recorded no item fingerprint
      assert.equal(one.accepted, true, `round ${round}: ${one.code}: ${one.message}`);
      assert.deepEqual(deferred(one), ['only']);
    }
    tree.files[tree.idOf('only.md')].sha256 = undefined;
    tree.add('second.md', page('second', 'Second', 'Text.'));
    assert.equal((await sync()).status, 'selected');
    for (const file of ['only.md', 'second.md']) tree.files[tree.idOf(file)].sha256 = 'b'.repeat(64);
    for (const round of [1, 2]) {
      const both = await sync();
      assert.equal(both.accepted, true, `round ${round}: ${both.code}: ${both.message}`);
      assert.deepEqual(deferred(both), ['only', 'second']);
    }
  });
});
