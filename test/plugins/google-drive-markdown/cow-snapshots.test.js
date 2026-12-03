// F2: copy-on-write local snapshots through the REAL engine (google-drive-markdown over loopback Google).
// Every file of a selected snapshot is a hard link of the site's object of its digest
// (objects/sha256/<xx>/<hex>, read-only); a new snapshot links what it keeps from its base (same inode,
// no copy), and only what was read is new.
import assert from 'node:assert/strict';
import { stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { objectPath } from '../../../dist/sources/objects.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { readManifest, readSelection, snapshotFilesDir } from '../../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, setup } from '../../publish/helpers.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { DriveTree, PNG, makeDrive, makeServiceAccount, page } from './helpers.js';

const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };

describe('copy-on-write snapshots: hard links to content-addressed objects (F2)', () => {
  let site;
  let registry;
  let server;
  let restore;
  let tree;
  const ledger = new HostLedger({ dir: null });
  const sync = (extra = {}) => syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env, ...extra });
  async function selectedFiles() {
    const selection = await readSelection(site, 'lessons');
    const manifest = await readManifest(site, 'lessons', selection.snapshot);
    const dir = snapshotFilesDir(site, 'lessons', selection.snapshot);
    const out = {};
    for (const [file, digest] of Object.entries(manifest.files)) out[file] = { digest, stat: await stat(path.join(dir, ...file.split('/'))) };
    return out;
  }

  before(async () => {
    const { ws } = await setup().then((ready) => (ready.publisher.close(), ready));
    tree = new DriveTree({
      'basics/signs.md': page('signs', 'Signs', 'Road signs.\n\n![sign](images/sign.png)'),
      'basics/images/sign.png': PNG,
      'basics/lights.md': page('lights', 'Lights', 'Traffic lights.'),
    });
    const drive = makeDrive(tree, SA);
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

  test('every file of a new snapshot is its object: same inode, read-only', async () => {
    const result = await sync();
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    const files = await selectedFiles();
    assert.deepEqual(Object.keys(files).sort(), ['basics/images/sign.png', 'basics/lights.md', 'basics/signs.md']);
    for (const [file, { digest, stat: s }] of Object.entries(files)) {
      const object = await stat(objectPath(site.stateDir, digest));
      assert.equal(s.ino, object.ino, `${file} is a link of its object`);
      assert.equal(s.mode & 0o777, 0o444, `${file} is read-only`);
    }
  });

  test('a new snapshot links what it keeps from its base; only the edited page is new bytes', async () => {
    const before = await selectedFiles();
    tree.set('basics/lights.md', page('lights', 'Lights', 'Traffic lights, edited.'));
    const result = await sync();
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    const now = await selectedFiles();
    assert.equal(now['basics/signs.md'].stat.ino, before['basics/signs.md'].stat.ino, 'the kept page is the same inode');
    assert.equal(now['basics/images/sign.png'].stat.ino, before['basics/images/sign.png'].stat.ino, 'the kept image too');
    assert.notEqual(now['basics/lights.md'].stat.ino, before['basics/lights.md'].stat.ino);
    assert.notEqual(now['basics/lights.md'].digest, before['basics/lights.md'].digest);
    assert.ok(now['basics/signs.md'].stat.nlink >= 3, 'object + two snapshots');
  });

  test('an edit back to earlier bytes reuses the earlier object', async () => {
    const first = (await selectedFiles())['basics/lights.md'];
    tree.set('basics/lights.md', page('lights', 'Lights', 'Traffic lights.'));
    assert.equal((await sync()).status, 'selected');
    const back = (await selectedFiles())['basics/lights.md'];
    assert.notEqual(back.stat.ino, first.stat.ino);
    assert.equal(back.stat.ino, (await stat(objectPath(site.stateDir, back.digest))).ino);
  });
});
