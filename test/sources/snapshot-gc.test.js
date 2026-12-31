// F5: retention of local snapshots (src/sources/snapshot-gc.ts) through the REAL engine (google-drive-markdown
// over loopback Google). After every accepted selection the source's snapshots that no root holds go, with
// the objects only they linked: kept are the selected one, those the newest preview names, the last 3 and those
// used in the last days the site's setting says. `source gc` is a dry run unless applied; a run that removes
// something is journaled.
import assert from 'node:assert/strict';
import { readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { objectPath } from '../../dist/sources/objects.js';
import { loadRegistry } from '../../dist/sources/registry.js';
import { runSnapshotGc } from '../../dist/sources/snapshot-gc.js';
import { readManifest, readSelection, sourceDir } from '../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, setup } from '../publish/helpers.js';
import { NO_PUBLISHED, makeSite } from './helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../plugins/google-docs/loopback-google.js';
import { DriveTree, makeDrive, makeServiceAccount, page } from '../plugins/google-drive-markdown/helpers.js';

const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };
const DAY = 24 * 60 * 60 * 1000;

describe('snapshot retention and GC (F5)', () => {
  let site;
  let registry;
  let server;
  let restore;
  let tree;
  let clock = Date.parse('2026-11-01T10:00:00.000Z');
  const ledger = new HostLedger({ dir: null });
  const sync = () => syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env, now: () => new Date(clock) });
  const snapshots = async () => (await readdir(path.join(sourceDir(site, 'lessons'), 'snapshots'))).sort();
  async function edit(n) {
    tree.set('basics/lights.md', page('lights', 'Lights', `Traffic lights, version ${n}.`));
    clock += 2 * DAY;
    const result = await sync();
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    return result.snapshot;
  }

  before(async () => {
    const { ws } = await setup().then((ready) => (ready.publisher.close(), ready));
    tree = new DriveTree({ 'basics/signs.md': page('signs', 'Signs', 'Road signs.'), 'basics/lights.md': page('lights', 'Lights', 'Traffic lights.') });
    const drive = makeDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    const registryPath = path.join(ws, 'foliwake.plugins.json');
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
    site = { ...makeSite({ dir: ws, registry, sources: [{ id: 'lessons', plugin: 'google-drive-markdown', owns: ['/lessons'], settings: { auth: 'service-account', folderId: tree.root }, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' } }] }), dbPath: dbIn(ws) };
    site.snapshots = { keepDays: 7 };
    assert.equal((await sync()).status, 'selected');
  });

  after(async () => {
    restore?.();
    await server?.close();
    await cleanupAll();
  });

  test('young snapshots are kept; once older than 7 days only the last 3 stay, and the selected one', async () => {
    const first = (await readSelection(site, 'lessons')).snapshot;
    const made = [first];
    for (let n = 1; n <= 3; n += 1) made.push(await edit(n));
    assert.deepEqual(await snapshots(), [...made].sort(), 'all four are younger than 7 days');
    clock += 10 * DAY;
    const last = await edit(4);
    const kept = await snapshots();
    assert.ok(kept.includes(last));
    assert.equal(kept.length, 3, `the last 3 used: ${kept.join(', ')}`);
    assert.ok(!kept.includes(first) && !kept.includes(made[1]));
  });

  test('a snapshot an operation names is kept; objects of removed snapshots go, shared ones stay', async () => {
    const named = (await snapshots())[0];
    const db = new DatabaseSync(site.dbPath);
    db.exec('CREATE TABLE IF NOT EXISTS operations (operation_id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL, intent TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, message TEXT)');
    const columns = 'operation_id, kind, state, intent, created_at, updated_at, message';
    const insert = `INSERT INTO operations (${columns}) VALUES ('op_1', 'preview', 'committed', ?, ?, ?, NULL)`;
    const at = '2026-11-01T10:00:00.000Z';
    const intent = { target: { generation: 1 }, inputs: { lessons: { snapshot: named } } };
    db.prepare(insert).run(JSON.stringify(intent), at, at);
    db.close();
    const namedManifest = await readManifest(site, 'lessons', named);
    for (let n = 5; n <= 7; n += 1) {
      clock += 10 * DAY;
      await edit(n);
    }
    const kept = await snapshots();
    assert.ok(kept.includes(named), 'named by the newest preview');
    assert.equal(kept.length, 4);
    for (const digest of Object.values(namedManifest.files)) assert.ok(await stat(objectPath(site.stateDir, digest)), 'its objects stay');
  });

  test('source gc: a dry run removes nothing; --apply removes and journals', async () => {
    const before = await snapshots();
    const db = new DatabaseSync(site.dbPath);
    db.exec('DELETE FROM operations');
    db.close();
    const dry = await runSnapshotGc(site, { dryRun: true, now: clock });
    assert.equal(dry.removed.length, 1);
    assert.ok(dry.objects.removed >= 1, 'the removed version of lights.md is no one else\'s');
    assert.deepEqual(await snapshots(), before);
    const applied = await runSnapshotGc(site, { dryRun: false, now: clock });
    assert.deepEqual(applied.removed, dry.removed);
    assert.deepEqual(applied.objects, dry.objects);
    assert.equal((await snapshots()).length, 3);
    const journal = new DatabaseSync(site.dbPath);
    const rows = journal.prepare('SELECT removed, objects FROM source_gc ORDER BY id').all();
    journal.close();
    assert.ok(rows.length >= 3, 'the automatic runs and this one');
    assert.deepEqual(JSON.parse(rows.at(-1).removed), dry.removed);
  });
});
