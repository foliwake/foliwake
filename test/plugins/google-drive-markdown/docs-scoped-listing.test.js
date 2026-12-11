// F1: a requested scope of Google Docs documents (`docs: read`, file-ID identity) through the REAL engine
// (loopback Google). The named documents are found by file ID, the folder is NOT listed; every other item
// is kept as the selected snapshot has it, unlisted: not read, not confirmed, so not verified for live.
// A requested document that is gone is removed; anything a scoped listing cannot decide alone (a kept page
// that links to a changed path, a Markdown file named) lists the whole folder after all.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { notRereadItems } from '../../../dist/sources/scoped.js';
import { readManifest, readSelection, snapshotDir } from '../../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, setup } from '../../publish/helpers.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { forgetDocFolders } from '../../../plugins/google-drive-markdown/dist/lib/readers/doc-folders.js';
import { DocBuilder, makeDocsDrive } from './docs-helpers.js';
import { DOC_MIME, DriveTree, makeServiceAccount } from './helpers.js';

const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };
const RULES = [{ match: '{topic}/{lang}.md', path: '/lessons/{topic}/{lang}', metadata: { lang: '{lang}' } }];

const lesson = (title, ...parts) => new DocBuilder().title(title).text(...(parts.length ? parts : [`${title}.`])).json();

describe('google-drive-markdown: a requested scope of documents is listed by file ID (F1)', () => {
  const ledger = new HostLedger({ dir: null });
  let site;
  let registry;
  let server;
  let restore;
  let tree;
  let drive;
  const ids = {};
  const sync = (extra = {}) => syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env, ...extra });
  const scoped = (...nativeIds) => sync({ scope: { kind: 'items', nativeIds } });
  const listings = () => drive.requests.filter((r) => r.url.startsWith('https://www.googleapis.com/drive/v3/files?')).length;
  async function notVerified() {
    const selection = await readSelection(site, 'lessons');
    const manifest = await readManifest(site, 'lessons', selection.snapshot);
    return (await notRereadItems('lessons', snapshotDir(site, 'lessons', selection.snapshot), manifest, selection)).map((i) => i.native_id).sort();
  }
  const sorted = (...list) => [...list].sort();

  before(async () => {
    const { ws } = await setup().then((ready) => (ready.publisher.close(), ready));
    tree = new DriveTree({ 'notes/en.md': '---\ntitle: Notes\n---\n\n# Notes\n\nSee [tools](/lessons/tools/ru).\n' });
    ids.tools = tree.add('tools/ru', { mimeType: DOC_MIME, version: '3', doc: lesson('Инструменты') });
    ids.seeds = tree.add('seeds/ru', { mimeType: DOC_MIME, version: '4', doc: lesson('Семена') });
    ids.parking = tree.add('parking/ru', { mimeType: DOC_MIME, version: '5', doc: lesson('Стоянка') });
    ids.notes = tree.idOf('notes/en.md');
    drive = makeDocsDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    const registryPath = path.join(ws, 'foliwake.plugins.json');
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
    const settings = { auth: 'service-account', folderId: tree.root, identity: 'file-id', docs: 'read' };
    const lessons = { id: 'lessons', plugin: 'google-drive-markdown', owns: ['/lessons'], settings, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' }, mappings: RULES };
    site = { ...makeSite({ dir: ws, registry, sources: [lessons] }), dbPath: dbIn(ws) };
    const first = await sync();
    assert.equal(first.status, 'selected', `${first.code}: ${first.message} ${JSON.stringify(first.diagnostics)}`);
  });

  after(async () => {
    restore?.();
    await server?.close();
    await cleanupAll();
  });

  test('one document: no folder listing, the others kept unlisted (not verified), the same snapshot', async () => {
    forgetDocFolders();
    const before = (await readSelection(site, 'lessons')).snapshot;
    const from = listings();
    const result = await scoped(ids.parking);
    assert.equal(result.status, 'unchanged', `${result.code}: ${result.message}`);
    assert.equal(result.snapshot, before);
    assert.equal(listings(), from, 'the folder is not listed');
    assert.equal(result.scope.fallback, null);
    assert.deepEqual(result.scope.readRequested, [ids.parking]);
    assert.deepEqual(result.scope.confirmed, []);
    assert.deepEqual(result.scope.retained, sorted(ids.seeds, ids.notes, ids.tools));
    assert.deepEqual(result.scope.removed, []);
    assert.deepEqual(await notVerified(), sorted(ids.seeds, ids.notes, ids.tools));
  });

  test('an incremental sync lists the folder and confirms the kept items again', async () => {
    const from = listings();
    const result = await sync();
    assert.equal(result.status, 'unchanged', `${result.code}: ${result.message}`);
    assert.ok(listings() > from);
    assert.deepEqual(await notVerified(), []);
  });

  test('an edited document is read by ID: the snapshot equals what a full read selects', async () => {
    tree.files[ids.parking] = { ...tree.files[ids.parking], version: '6', doc: lesson('Стоянка', 'Новые правила.') };
    const from = listings();
    const result = await scoped(ids.parking);
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    assert.equal(listings(), from);
    const full = await sync({ incremental: false });
    assert.equal(full.status, 'unchanged', 'a full read selects the very same snapshot');
    assert.equal(full.snapshot, result.snapshot);
  });

  test('a requested document that is gone is removed, as a full listing shows it', async () => {
    tree.files[ids.parking] = { ...tree.files[ids.parking], trashed: true };
    const from = listings();
    const result = await scoped(ids.parking);
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    assert.equal(listings(), from);
    assert.deepEqual(result.scope.removed, [ids.parking]);
    const manifest = await readManifest(site, 'lessons', result.snapshot);
    assert.deepEqual(manifest.items.map((i) => i.native_id).sort(), sorted(ids.seeds, ids.notes, ids.tools));
    const full = await sync({ incremental: false });
    assert.equal(full.snapshot, result.snapshot);
  });

  test('a kept page links to a moved document: the folder is listed after all and the linking page read', async () => {
    const moved = tree.folder('road-tools');
    tree.files[ids.tools] = { ...tree.files[ids.tools], parents: [moved], version: '7' };
    const from = listings();
    const result = await scoped(ids.tools);
    assert.ok(listings() > from, 'the complete listing');
    const read = Object.fromEntries(result.scope.read.map((r) => [r.nativeId, r.reasons]));
    assert.ok(read[ids.notes]?.includes('links-to-changed-path'), JSON.stringify(result.scope.read));
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    const full = await sync({ incremental: false });
    assert.equal(full.snapshot, result.snapshot, 'exactly what a full read selects');
  });

  test('a Markdown file named: only the folder can tell, so it is listed completely', async () => {
    tree.files[ids.tools] = { ...tree.files[ids.tools], parents: [tree.folder('tools')] };
    assert.equal((await sync()).status, 'selected');
    const from = listings();
    const result = await scoped(ids.notes);
    assert.equal(result.status, 'unchanged', `${result.code}: ${result.message}`);
    assert.ok(listings() > from);
    assert.deepEqual(await notVerified(), []);
  });
});
