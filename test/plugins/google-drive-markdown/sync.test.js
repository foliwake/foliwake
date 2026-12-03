// google-drive-markdown end to end through the REAL engine, no network:
//   an EXPLICIT registry file {"shipped": "google-drive-markdown"} (the
//   connector is on in the engine's default file since 2026-11-17; an explicit file selects it too) → coordinator sync with the approved fetch and the
//   shared host rate ledger → the fake Drive served over HTTPS on 127.0.0.1
//   under the real Google host names (google-docs/loopback-google.js) →
//   snapshot → content build → publish (memory store) → an author edits one
//   file → sync → `page changes` (comparePages) shows exactly that page changed →
//   preview/publish of the change.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { comparePages } from '../../../dist/core/content/changes.js';
import { buildSite } from '../../../dist/content/index.js';
import { createPublisher } from '../../../dist/publish/index.js';
import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { checkSourceConnection, syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { readSelection, resolveContentRoot, snapshotFilesDir } from '../../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, live, setup } from '../../publish/helpers.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { DriveTree, JPEG, PNG, makeDrive, makeServiceAccount, page } from './helpers.js';

const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };

describe('google-drive-markdown through the engine (explicit registry file, approved fetch, memory store)', () => {
  let ws;
  let store;
  let site;
  let registry;
  let server;
  let restore;
  let tree;
  let drive;
  const ledger = new HostLedger({ dir: null });
  const sync = () => syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env });

  /** The combined content root of the selected snapshots, as preview/publish pin it. */
  async function contentRoot() {
    const { ref, cr } = await live(store);
    return resolveContentRoot(site, {
      registry,
      persistIdentity: true,
      publishedPages: async () => ({ heads: { live: { channel: 'live', site_release: ref.site_release, generation: ref.generation }, preview: null }, pages: Object.entries(cr.entries).map(([p, e]) => ({ page_id: e.page_id, path: p, channel: 'live', generation: ref.generation, current: true })) }),
    });
  }
  async function publishNow() {
    const content = await contentRoot();
    const publisher = await createPublisher({ store, dbPath: dbIn(ws), cwd: ws, contentRoot: content.root, sourceRoots: content.sourceRoots, site: 'test', settleDelayMs: 5 });
    try {
      const built = await buildSite({ cwd: content.root, contentRoot: content.root });
      const result = await publisher.publish({ requestedBy: 'test', pages: built.pages.map((p) => p.id) });
      assert.ok(result.state === 'committed' || result.state === 'done', JSON.stringify(result));
    } finally {
      publisher.close();
      await content.dispose();
    }
  }
  async function drafts() {
    const content = await contentRoot();
    try {
      const { rows } = await comparePages({ cwd: ws, contentRoot: content.root, store, sourceRoots: content.sourceRoots });
      return Object.fromEntries(rows.map((r) => [r.path ?? r.file, r.state]));
    } finally {
      await content.dispose();
    }
  }

  before(async () => {
    ({ ws, store } = await setup().then((ready) => {
      ready.publisher.close();
      return ready;
    }));
    tree = new DriveTree({
      'index.md': page('lessons-home', 'Lessons', 'Start here.\n\n![Road](images/road.jpg)', { path: '/lessons' }),
      'basics/signs.md': page('signs', 'Signs', 'Road signs.\n\n![Stop sign](images/stop.png)'),
      'basics/images/stop.png': PNG,
      'images/road.jpg': JPEG,
      'notes.txt': 'not a page',
      '.obsidian/app.json': '{}',
    });
    drive = makeDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    // An explicit FOLIWAKE_PLUGINS file that selects it (the default file selects it too).
    const registryPath = path.join(ws, 'foliwake.plugins.json');
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
    site = {
      ...makeSite({
        dir: ws,
        registry,
        sources: [
          { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: './content' } },
          { id: 'lessons', plugin: 'google-drive-markdown', owns: ['/lessons'], settings: { auth: 'service-account', folderId: tree.root }, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' } },
        ],
      }),
      dbPath: dbIn(ws),
    };
  });

  after(async () => {
    restore?.();
    await server?.close();
    await cleanupAll();
  });

  test('on by default; an explicit {"shipped": …} entry installs it from the engine workspace', async () => {
    const byDefault = await loadRegistry({ env: {} });
    assert.equal(byDefault.stateOf('google-drive-markdown'), 'installed');
    assert.equal(byDefault.get('google-drive-markdown').origin, 'shipped');
    assert.deepEqual(registry.problems, []);
    const plugin = registry.get('google-drive-markdown');
    assert.ok(plugin);
    assert.equal(plugin.origin, 'shipped');
    assert.equal(plugin.package, '@foliwake/google-drive-markdown');
  });

  test('connection check, sync → selected snapshot with the folder layout → built pages with images', async () => {
    const check = await checkSourceConnection(site, 'lessons', { registry, hostLedger: ledger, network: loopbackNetwork, env, minFreeBytes: 0, scratchDir: await mkdtemp(path.join(ws, 'check-')) });
    assert.equal(check.ok, true, JSON.stringify(check));
    const result = await sync();
    assert.equal(result.status, 'selected', `${result.code}: ${result.message} ${JSON.stringify(result.diagnostics)}`);
    assert.deepEqual(result.items.map((i) => i.native_id).sort(), ['lessons-home', 'signs']);
    const selection = await readSelection(site, 'lessons');
    const dir = snapshotFilesDir(site, 'lessons', selection.snapshot);
    const built = await buildSite({ cwd: dir, contentRoot: dir });
    const byPath = new Map(built.pages.map((p) => [p.path, p]));
    for (const p of ['/lessons', '/lessons/signs']) {
      const pageOf = byPath.get(p);
      assert.ok(pageOf, `${p} built`);
      assert.deepEqual(pageOf.diagnostics.filter((d) => d.severity === 'error'), [], p);
    }
    assert.equal(byPath.get('/lessons/signs').source, 'basics/signs.md');
    assert.deepEqual(byPath.get('/lessons/signs').images, ['basics/images/stop.png']);
    assert.match(byPath.get('/lessons/signs').body, /<img[^>]+alt="Stop sign"/);
    assert.ok(server.hits.every((h) => h.host.endsWith('googleapis.com')), 'only Google API hosts');
  });

  test('publish; an author edit of one file → sync → drafts shows exactly that page changed → publish', async () => {
    await publishNow();
    assert.deepEqual(await drafts(), { '/': 'unchanged', '/help': 'unchanged', '/questions': 'unchanged', '/lessons': 'unchanged', '/lessons/signs': 'unchanged' });

    // An unchanged resync downloads the Markdown again (API v1 retains nothing between syncs) and keeps the revisions.
    const before = (await sync()).items;
    tree.set('basics/signs.md', page('signs', 'Signs', 'Road signs, edited in Obsidian.\n\n![Stop sign](images/stop.png)'));
    const changed = await sync();
    assert.equal(changed.status, 'selected', JSON.stringify(changed));
    const revisionOf = (items, id) => items.find((i) => i.native_id === id)?.revision;
    assert.equal(revisionOf(changed.items, 'lessons-home'), revisionOf(before, 'lessons-home'));
    assert.notEqual(revisionOf(changed.items, 'signs'), revisionOf(before, 'signs'));
    assert.deepEqual(await drafts(), { '/': 'unchanged', '/help': 'unchanged', '/questions': 'unchanged', '/lessons': 'unchanged', '/lessons/signs': 'changed' });

    await publishNow();
    const { cr } = await live(store);
    assert.ok(cr.entries['/lessons/signs'], 'published');
    assert.equal((await drafts())['/lessons/signs'], 'unchanged');
  });

  test('a duplicate name in Drive rejects the sync with the path; the previous snapshot stays selected', async () => {
    const selected = await readSelection(site, 'lessons');
    const extra = tree.add('basics/signs.md', page('signs-copy', 'Copy'));
    try {
      const result = await sync();
      assert.notEqual(result.status, 'selected');
      assert.equal(result.code, 'SOURCE_UNSUPPORTED', result.message);
      assert.match(result.message, /basics\/signs\.md/);
      assert.deepEqual(await readSelection(site, 'lessons'), selected);
    } finally {
      tree.files[extra].trashed = true;
    }
  });
});
