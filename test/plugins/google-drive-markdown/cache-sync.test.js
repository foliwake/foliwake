// google-drive-markdown through the REAL engine (fake Drive over loopback HTTPS) with the engine's
// item cache in the site's state directory: an incremental sync after one edit sends a handful of Drive
// requests (counted by kind in the timings), and a credential rotation empties the cache and makes the
// engine read and check every page again; a page that fails that check is never confirmed.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { withTimings } from '../../../dist/observability/timings.js';
import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { readSelection } from '../../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, setup } from '../../publish/helpers.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { DriveTree, PNG, makeDrive, makeServiceAccount, page } from './helpers.js';

const SA = makeServiceAccount();
const ROTATED = makeServiceAccount({ clientEmail: 'foliwake-rotated@foliwake-fixture.iam.gserviceaccount.com' });
/** One line of the rotated account's private key: a secret of the source only once it is rotated to. */
const ROTATED_KEY_LINE = ROTATED.key.private_key.split('\n')[2];

describe('google-drive-markdown: item cache through the engine', () => {
  let site;
  let registry;
  let server;
  let restore;
  let tree;
  let drive;
  const ledger = new HostLedger({ dir: null });
  /** One sync with the timings recorded; the result and every counter of the run. */
  async function sync(key = SA, extra = {}) {
    let totals;
    const options = { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env: { DRIVE_SA_KEY: key.json } };
    const run = () => syncSource(site, 'lessons', { ...options, ...extra });
    const result = await withTimings('sync', run, (report) => (totals = report.totals));
    return { result, totals };
  }
  /** Markdown downloads since `from` (drive.downloads() index). */
  const markdownSince = (from) => drive.downloads().slice(from).filter((id) => tree.files[id]?.name.endsWith('.md')).length;
  const drives = (totals) => ({
    list: totals['http.requests.drive-list'] ?? 0,
    metadata: totals['http.requests.drive-metadata'] ?? 0,
    download: totals['http.requests.drive-download'] ?? 0,
  });

  before(async () => {
    const { ws } = await setup().then((ready) => (ready.publisher.close(), ready));
    tree = new DriveTree({
      'index.md': page('lessons-home', 'Lessons', '![Road](images/road.png)', { path: '/lessons' }),
      'images/road.png': PNG,
      'basics/signs.md': page('signs', 'Signs'),
      'basics/lights.md': page('lights', 'Lights'),
      'basics/rules/speed.md': page('speed', 'Speed'),
      // Not a secret for the first account: a line of the key of the account it is rotated to.
      'advanced/keys.md': page('keys', 'Keys', `Rotation note ${ROTATED_KEY_LINE}.`),
    });
    drive = makeDrive(tree, [SA, ROTATED]);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    const registryPath = path.join(ws, 'foliwake.plugins.json');
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
    const settings = { auth: 'service-account', folderId: tree.root };
    const source = { id: 'lessons', plugin: 'google-drive-markdown', owns: ['/lessons'], settings, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' } };
    site = { ...makeSite({ dir: ws, registry, sources: [source] }), dbPath: dbIn(ws) };
  });

  after(async () => {
    restore?.();
    await server?.close();
    await cleanupAll();
  });

  test('first sync: one listing query per level, every file downloaded once, the cache filled', async () => {
    const { result, totals } = await sync();
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    // Levels: the root; basics, advanced, images; rules. Before: one query per folder (5).
    assert.deepEqual(drives(totals), { list: 3, metadata: 1, download: 5 + 1 });
    assert.equal(totals['source-cache.write'], 7, 'five pages, the folder list and the check records\' salt');
  });

  test('one edit: one listing query, the edited file and nothing else downloaded; only that page read', async () => {
    tree.set('basics/rules/speed.md', page('speed', 'Speed', 'Edited.'));
    const { result, totals } = await sync();
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    assert.deepEqual(drives(totals), { list: 1, metadata: 1, download: 1 });
    assert.equal(totals['source-cache.hit'], 6, 'four unchanged pages, the folder list and the salt');
    assert.deepEqual(result.scope.read.map((r) => r.nativeId), ['speed']);
    assert.equal(result.scope.confirmed.length, 4);
  });

  test('credential rotation: an empty cache, every page downloaded and checked again; a page that fails is never confirmed', async () => {
    const before = (await readSelection(site, 'lessons')).snapshot;
    let from = drive.downloads().length;
    const { result, totals } = await sync(ROTATED);
    assert.equal(result.scope.fallback.code, 'SCOPED_BASELINE_INCOMPATIBLE');
    assert.equal(markdownSince(from), 5, 'nothing comes from the cache of the old credentials');
    assert.equal(totals['source-cache.hit'] ?? 0, 0);
    // keys.md was fine under the first account; under the rotated one it carries a credential: refused, not kept.
    assert.equal(result.status, 'rejected', `${result.code}: ${result.message}`);
    assert.equal(result.code, 'SOURCE_INVALID_OUTPUT');
    assert.equal((await readSelection(site, 'lessons')).snapshot, before);

    tree.set('advanced/keys.md', page('keys', 'Keys', 'Rotation done.'));
    from = drive.downloads().length;
    const fixed = await sync(ROTATED);
    assert.equal(fixed.result.status, 'selected', `${fixed.result.code}: ${fixed.result.message}`);
    assert.equal(fixed.result.scope.read.length, 5, 'every page read under the new credentials');
    assert.equal(markdownSince(from), 1, 'the pages checked under the new credentials came from its cache');
  });

  test('a cached, unchanged page that carries a runtime secret of this session (a new access token) is checked and never confirmed', async () => {
    // The fake issues `ya29.fixture-drive-token-<n>-x…` in order, one per sync: the token of the sync after the next
    // one is known in advance (and is not a secret of the next sync, which caches the page).
    const next = `ya29.fixture-drive-token-${drive.tokens().length + 2}-${'x'.repeat(20)}`;
    tree.add('advanced/token.md', page('token', 'Token', `Pasted by mistake: ${next}`));
    const added = await sync(ROTATED);
    assert.equal(added.result.status, 'selected', `${added.result.code}: ${added.result.message}`);
    assert.ok(added.result.scope.read.some((r) => r.nativeId === 'token'));
    const before = (await readSelection(site, 'lessons')).snapshot;

    // Unchanged bytes from the cache, same fingerprint inputs; the access token of this sync is `next`. Both the
    // connector (no fingerprint for a cached page that fails the check) and the engine (baseline documents are
    // checked against the session's secrets) refuse to keep it; cache.test.js holds the connector's part alone.
    const from = drive.downloads().length;
    const { result, totals } = await sync(ROTATED);
    assert.ok(drive.tokens().includes(next), 'the sync was issued the token the page carries');
    assert.equal(markdownSince(from), 0, 'every page came from the cache');
    assert.ok(totals['source-cache.hit'] >= 6);
    assert.ok(!(result.scope?.confirmed ?? []).includes('token'), 'never confirmed unread');
    assert.equal(result.status, 'rejected', `${result.code}: ${result.message}`);
    assert.equal(result.code, 'SOURCE_INVALID_OUTPUT');
    assert.ok(!JSON.stringify(result).includes(next), 'the token is never shown');
    assert.equal((await readSelection(site, 'lessons')).snapshot, before);
  });
});
