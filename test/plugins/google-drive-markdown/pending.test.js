// Pending edits of a google-drive-markdown source through the REAL engine (fake Drive over loopback
// HTTPS, no network): the read-only check lists the folder as a sync does and compares it with the
// selected snapshot. It names changed, new and removed files with Drive's modifiedTime and the
// editor's display name only (never the e-mail address or photo), reads no page, begins no attempt
// and writes no snapshot.
import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { sourcePending } from '../../../dist/sources/pending.js';
import { readLatestAttempts } from '../../../dist/sources/attempts.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { cleanupAll, dbIn, setup } from '../../publish/helpers.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { DriveTree, makeDrive, makeServiceAccount, page } from './helpers.js';

const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };

describe('google-drive-markdown pending edits (read-only check against the selected snapshot)', () => {
  let site;
  let registry;
  let server;
  let restore;
  let tree;
  let drive;
  const ledger = new HostLedger({ dir: null });
  const options = () => ({ registry, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env, scratchDir: path.join(os.tmpdir(), `foliwake-pending-test-${process.pid}`) });
  const snapshots = async () => (await readdir(path.join(site.stateDir, 'sources', 'lessons', 'snapshots'))).sort();

  before(async () => {
    const { ws } = await setup().then((ready) => (ready.publisher.close(), ready));
    tree = new DriveTree({
      'index.md': page('lessons-home', 'Lessons', 'Start.', { path: '/lessons' }),
      'basics/signs.md': page('signs', 'Signs', 'Road signs.'),
      'basics/lights.md': page('lights', 'Lights', 'Traffic lights.'),
      'basics/old.md': page('old', 'Old', 'Soon deleted.'),
    });
    drive = makeDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    const registryPath = path.join(ws, 'foliwake.plugins.json');
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
    site = { ...makeSite({ dir: ws, registry, sources: [{ id: 'lessons', plugin: 'google-drive-markdown', owns: ['/lessons'], settings: { auth: 'service-account', folderId: tree.root }, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' } }] }), dbPath: dbIn(ws) };
    const first = await syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env });
    assert.equal(first.status, 'selected', `${first.code}: ${first.message}`);
  });

  after(async () => {
    restore?.();
    await server?.close();
    await cleanupAll();
  });

  test('nothing changed upstream: ok, no changes, and the warm cache downloads nothing', async () => {
    const downloads = drive.counts().download;
    const answer = await sourcePending(site, 'lessons', options());
    assert.equal(answer.status, 'ok', `${answer.code}: ${answer.reason}`);
    assert.deepEqual(answer.counts, { changed: 0, new: 0, removed: 0, unknown: 0 });
    assert.deepEqual(answer.changes, []);
    assert.equal(drive.counts().download, downloads, 'unchanged files come from the item cache');
  });

  test('an edit, a new file and a deleted file are named with time and editor name only; nothing is stored', async () => {
    const attemptsBefore = (await readLatestAttempts(site.dbPath, site.id)).get('lessons').latest.sequence;
    const snapshotsBefore = await snapshots();
    tree.set('basics/signs.md', page('signs', 'Signs', 'Road signs, edited.'), { modifiedTime: '2026-11-16T14:21:00.000Z', editor: 'Anna ‮Karenina\u0007 with a very long display name that goes on and on and on beyond eighty characters' });
    tree.add('basics/speed.md', page('speed', 'Speed', 'New lesson.'), { modifiedTime: '2026-11-16T14:25:00.000Z', editor: 'Boris' });
    tree.trash('basics/old.md');
    const answer = await sourcePending(site, 'lessons', options());
    assert.equal(answer.status, 'ok', `${answer.code}: ${answer.reason}`);
    assert.deepEqual(answer.counts, { changed: 1, new: 1, removed: 1, unknown: 0 });
    const byKind = Object.fromEntries(answer.changes.map((c) => [c.kind, c]));
    assert.match(byKind.changed.pageId, /signs/, 'the page of the file in the selected snapshot');
    assert.equal(byKind.changed.path, 'basics/signs.md');
    assert.equal(byKind.changed.modifiedAt, '2026-11-16T14:21:00.000Z');
    const name = byKind.changed.modifiedBy.name;
    assert.ok([...name].length <= 80, 'cut to 80 characters');
    assert.ok(name.startsWith('Anna Karenina'), `control and bidi characters removed: ${JSON.stringify(name)}`);
    assert.equal(byKind.new.pageId, null);
    assert.equal(byKind.new.path, 'basics/speed.md');
    assert.deepEqual(byKind.new.modifiedBy, { name: 'Boris' });
    assert.match(byKind.removed.pageId, /old/);
    // Latest edit first.
    assert.deepEqual(answer.changes.map((c) => c.kind), ['new', 'changed', 'removed']);
    const text = JSON.stringify(answer);
    assert.ok(!text.includes('editor@example.invalid') && !text.includes('photo'), 'never an e-mail address or photo');
    // Read-only: no attempt begun, no snapshot written.
    assert.equal((await readLatestAttempts(site.dbPath, site.id)).get('lessons').latest.sequence, attemptsBefore);
    assert.deepEqual(await snapshots(), snapshotsBefore);
  });

  test('the sync that takes the edits in keeps no editor name anywhere in the state directory', async () => {
    const result = await syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env });
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    const { execFileSync } = await import('node:child_process');
    const found = (() => {
      try {
        return execFileSync('grep', ['-rl', '-e', 'Boris', '-e', 'Karenina', site.stateDir], { encoding: 'utf8' });
      } catch {
        return '';
      }
    })();
    assert.equal(found, '', 'editor names are never stored');
    const answer = await sourcePending(site, 'lessons', options());
    assert.deepEqual(answer.counts, { changed: 0, new: 0, removed: 0, unknown: 0 }, 'after the sync nothing is pending');
  });

  test('Drive refusing access: unavailable with the source code, never a throw', async () => {
    tree.fail.push((req) => (req.url.includes('/drive/v3/files') ? new Response(JSON.stringify({ error: { code: 403, errors: [{ reason: 'insufficientFilePermissions' }] } }), { status: 403, headers: { 'content-type': 'application/json' } }) : undefined));
    try {
      const answer = await sourcePending(site, 'lessons', options());
      assert.equal(answer.status, 'unavailable');
      assert.match(answer.code, /^SOURCE_/);
      assert.deepEqual(answer.changes, []);
    } finally {
      tree.fail.pop();
    }
  });
});
