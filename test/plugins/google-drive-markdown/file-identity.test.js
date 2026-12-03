// google-drive-markdown `identity: "file-id"` (content-source-plugins.md §5.2, M4): the native ID is the
// Drive file ID, so a file needs no front-matter `id`; renaming or moving it keeps its page (same page
// ID, new path); a file deleted and uploaded again at the same place takes the old page over (same page
// ID, address and live version: page-replace.ts); two files for one path stay an error that names both.
// Session level with the fake Drive, then through the
// real engine (sync, content root, publish) over the loopback Google hosts.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import { buildSite } from '../../../dist/content/index.js';
import { createPublisher } from '../../../dist/publish/index.js';
import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { readIdentityFile } from '../../../dist/sources/identity.js';
import { readReplacements } from '../../../dist/sources/page-replace.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { refusePublishedPathClashes, resolveContentRoot } from '../../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, live, setup } from '../../publish/helpers.js';
import { makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { DriveTree, ROOT, createPlugin, makeOp, makeServiceAccount, openSession, page, readPage, scanAll, settingsFor } from './helpers.js';

// A lesson file as authors keep it with file-ID identity: no `id`, no `path` (the rule gives it).
const lesson = (title) => `---\ntitle: ${title}\n---\n\n# ${title}\n\nText.\n`;
const BY_FILE = settingsFor({ identity: 'file-id' });

describe('the identity setting', () => {
  test('front-matter by default (binding unchanged); file-id is part of the binding; anything else is refused', () => {
    const plugin = createPlugin();
    assert.deepEqual(plugin.validateConfig(settingsFor()), { ok: true });
    assert.deepEqual(plugin.validateConfig(BY_FILE), { ok: true });
    const refused = plugin.validateConfig(settingsFor({ identity: 'frontmatter' }));
    assert.equal(refused.ok, false);
    assert.deepEqual(refused.diagnostics.map((d) => d.field), ['identity']);
    assert.deepEqual(plugin.descriptor.configSchema.properties.identity.enum, ['front-matter', 'file-id']);
  });

  test('a written id is replaced even when the ledger gave the page the native id itself', async () => {
    // A primary source can bind a Drive file id that fits the page-id grammar as it is (the fake ids do).
    const tree = new DriveTree({ 'a.md': page('other', 'A') });
    const fileId = tree.idOf('a.md');
    const { session, drive } = await openSession({ tree, settings: BY_FILE });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    const read = await readPage(session, handle, items[0], op, fileId);
    assert.match(Buffer.from(read.markdown).toString('utf8'), new RegExp(`^---\\nid: ${fileId}\\n`));
    assert.deepEqual(read.diagnostics.map((d) => d.code), ['CONTENT_ID_IGNORED']);
  });

  test('scan: native ids are Drive file ids, every file listed with its path; ids not needed', async () => {
    const tree = new DriveTree({ 'a [x]/ru.md': lesson('A'), 'b.md': page('b-page', 'B') });
    const { session, drive } = await openSession({ tree, settings: BY_FILE });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    assert.equal(handle.binding, `google-drive-files:${ROOT}`);
    const byPath = Object.fromEntries(items.map((i) => [i.path, i.nativeId]));
    assert.deepEqual(byPath, { 'a [x]/ru.md': tree.idOf('a [x]/ru.md'), 'b.md': tree.idOf('b.md') });

    // A file without `id` is returned byte for byte under any page id.
    const a = items.find((i) => i.path === 'a [x]/ru.md');
    const readA = await readPage(session, handle, a, op, 'lessons-a-ru-000000000000');
    assert.equal(Buffer.from(readA.markdown).toString('utf8'), lesson('A'));
    assert.deepEqual(readA.diagnostics, []);
    // A written `id` is replaced by the page id, with a warning (the file identifies the page, not that line).
    const b = items.find((i) => i.path === 'b.md');
    const readB = await readPage(session, handle, b, op, 'b-000000000000');
    assert.match(Buffer.from(readB.markdown).toString('utf8'), /^---\nid: b-000000000000\n/);
    assert.deepEqual(readB.diagnostics.map((d) => [d.code, d.severity]), [['CONTENT_ID_IGNORED', 'warning']]);
    assert.match(readB.diagnostics[0].message, /`id: b-page` is not used: this source identifies pages by their Drive file/);
  });

  test('a file whose name carries a credential keeps its file id as native id; no path, no title', async () => {
    const sa = makeServiceAccount();
    const tree = new DriveTree({ [`notes-${sa.key.private_key_id}.md`]: lesson('Notes') });
    const { session, drive } = await openSession({ tree, sa, settings: BY_FILE });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    assert.deepEqual(items.map((i) => [i.nativeId, i.path, i.title]), [[tree.idOf(`notes-${sa.key.private_key_id}.md`), undefined, undefined]]);
    const read = await session.readPage({ scanId: handle.scanId, nativeId: items[0].nativeId, pageId: 'notes-000000000000', expectedRevision: items[0].revision }, op);
    assert.equal(read.kind, 'error');
    assert.equal(read.diagnostic.code, 'SOURCE_INVALID_OUTPUT');
  });

  test('front-matter identity: paths listed only for an id that names one file; ids still required', async () => {
    const tree = new DriveTree({ 'a.md': page('same', 'A'), 'b.md': page('same', 'B'), 'c.md': page('c', 'C'), 'd.md': lesson('D') });
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    assert.equal(handle.binding, `google-drive-folder:${ROOT}`);
    const byId = Object.fromEntries(items.map((i) => [i.nativeId, i.path ?? null]));
    assert.deepEqual(byId, { same: null, c: 'c.md', 'file:d.md': 'd.md' });
    const d = items.find((i) => i.nativeId === 'file:d.md');
    const read = await session.readPage({ scanId: handle.scanId, nativeId: d.nativeId, pageId: 'd-000000000000', expectedRevision: d.revision }, op);
    assert.equal(read.kind, 'error');
    assert.equal(read.diagnostic.code, 'CONTENT_ID_INVALID');
  });
});

describe('file-id identity through the engine', () => {
  const SA = makeServiceAccount();
  const env = { DRIVE_SA_KEY: SA.json };
  const RULES = [{ match: '{*}[{topic}]/{lang}.md', path: '/lessons/{topic}/{lang}', metadata: { lang: '{lang}' } }];
  const ledger = new HostLedger({ dir: null });
  let ws;
  let store;
  let site;
  let registry;
  let server;
  let restore;
  let tree;
  // The store's live pages as the published history (none before the first publish).
  async function publishedPages() {
    const { ref, cr } = await live(store);
    const pages = Object.entries(cr.entries).map(([p, e]) => ({ page_id: e.page_id, path: p, channel: 'live', generation: ref.generation, current: true }));
    return { heads: { live: { channel: 'live', site_release: ref.site_release, generation: ref.generation }, preview: null }, pages };
  }
  const sync = () => syncSource(site, 'lessons', { registry, publishedPages, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env });
  const boundIds = async () => {
    const { bindings } = await readIdentityFile(site.dbPath, site.id);
    return Object.fromEntries(bindings.filter((b) => b.source === 'lessons').map((b) => [b.native_id, b.page_id]));
  };

  /** The combined content root, as preview/publish pin it. */
  const contentRoot = () => resolveContentRoot(site, { registry, persistIdentity: true, publishedPages });

  before(async () => {
    ({ ws, store } = await setup().then((ready) => {
      ready.publisher.close();
      return ready;
    }));
    tree = new DriveTree({ '1. Полив [watering]/ru.md': lesson('Полив'), '2. Инструменты [tools]/ru.md': lesson('Инструменты') });
    const drive = (await import('./helpers.js')).makeDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    const registryPath = path.join(ws, 'foliwake.plugins.json');
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
    const lessons = {
      id: 'lessons',
      plugin: 'google-drive-markdown',
      owns: ['/lessons'],
      settings: { auth: 'service-account', folderId: tree.root, identity: 'file-id' },
      credentials: { serviceAccountKey: 'DRIVE_SA_KEY' },
      mappings: RULES,
    };
    const content = { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: './content' } };
    site = { ...makeSite({ dir: ws, registry, sources: [content, lessons] }), dbPath: dbIn(ws) };
  });

  after(async () => {
    restore?.();
    await server?.close();
    await cleanupAll();
  });

  test('files without id: bound by file id, readable page ids, published with the bound ids', async () => {
    const result = await sync();
    assert.equal(result.status, 'selected', `${result.code}: ${result.message} ${JSON.stringify(result.diagnostics)}`);
    const ids = await boundIds();
    const watering = tree.idOf('1. Полив [watering]/ru.md');
    assert.match(ids[watering], /^lessons-watering-ru-[0-9a-f]{12}$/);
    assert.deepEqual(result.items.map((i) => [i.native_id, i.path]).sort(), [
      [watering, '/lessons/watering/ru'],
      [tree.idOf('2. Инструменты [tools]/ru.md'), '/lessons/tools/ru'],
    ].sort());

    const content = await contentRoot();
    try {
      const built = await buildSite({ cwd: content.root, contentRoot: content.root, mapper: content.mapper });
      assert.deepEqual(built.diagnostics.filter((d) => d.severity === 'error'), []);
      assert.equal(built.pages.find((p) => p.path === '/lessons/watering/ru').id, ids[watering]);
      const roots = { contentRoot: content.root, sourceRoots: content.sourceRoots, mapper: content.mapper };
      const publisher = await createPublisher({ store, dbPath: dbIn(ws), cwd: ws, ...roots, site: 'test', settleDelayMs: 5 });
      try {
        const published = await publisher.publish({ requestedBy: 'test', pages: built.pages.map((p) => p.id) });
        assert.ok(published.state === 'committed' || published.state === 'done', JSON.stringify(published));
      } finally {
        publisher.close();
      }
    } finally {
      await content.dispose();
    }
    const { cr } = await live(store);
    assert.equal(cr.entries['/lessons/watering/ru'].page_id, ids[watering]);
  });

  test('rename and move keep the page (same id, new path); a re-uploaded file takes the live page over', async () => {
    const before = await boundIds();
    const watering = tree.idOf('1. Полив [watering]/ru.md');
    // Move the file into another folder (another key in the folder name): the Drive file id stays.
    const moved = tree.folder('3. Свет [seeds]');
    tree.files[watering] = { ...tree.files[watering], parents: [moved], modifiedTime: new Date().toISOString() };
    const result = await sync();
    assert.equal(result.status, 'selected', `${result.code}: ${result.message} ${JSON.stringify(result.diagnostics)}`);
    assert.equal((await boundIds())[watering], before[watering]);
    assert.equal(result.items.find((i) => i.native_id === watering).path, '/lessons/seeds/ru');
    // Rename the file itself: still the same Drive file, the same page.
    tree.files[watering] = { ...tree.files[watering], name: 'ka.md', modifiedTime: new Date().toISOString() };
    const renamed = await sync();
    assert.equal(renamed.status, 'selected', `${renamed.code}: ${renamed.message}`);
    assert.equal((await boundIds())[watering], before[watering]);
    assert.equal(renamed.items.find((i) => i.native_id === watering).path, '/lessons/seeds/ka');

    // Deleted and uploaded again at the same place: a new Drive file. Its old file is gone and the page is live at
    // that path, so the new file takes the page over: same page id, same address, live unchanged until published.
    const old = Object.entries(before).find(([native]) => native !== watering);
    const liveBefore = (await live(store)).cr.entries['/lessons/tools/ru'];
    tree.trash('2. Инструменты [tools]/ru.md');
    const again = tree.add('2. Инструменты [tools]/ru.md', lesson('Инструменты, новая версия'));
    const resynced = await sync();
    assert.equal(resynced.status, 'selected', `${resynced.code}: ${resynced.message} ${JSON.stringify(resynced.diagnostics)}`);
    const now = await boundIds();
    assert.equal(now[again], old[1]);
    assert.equal(now[old[0]], undefined, 'the gone file has no binding any more');
    const notice = resynced.diagnostics.find((d) => d.code === 'SOURCE_PAGE_REPLACED');
    assert.equal(notice?.severity, 'warning');
    assert.equal(notice.nativeId, again);
    assert.match(notice.message, new RegExp(`page ${old[1]} at /lessons/tools/ru \\(live\\): its source item 2\\. Инструменты \\[tools\\]/ru\\.md \\(${old[0]}\\) is gone, so 2\\. Инструменты \\[tools\\]/ru\\.md \\(${again}\\) now feeds it`));
    const { ledger } = await readIdentityFile(site.dbPath, site.id);
    assert.equal(ledger.find((r) => r.page_id === old[1]).native_id, again);
    const db = new DatabaseSync(site.dbPath);
    try {
      assert.deepEqual(
        readReplacements(db, site.id).map((r) => [r.page_id, r.path, r.old_native_id, r.new_native_id, r.old_document, r.new_document, r.reason]),
        [[old[1], '/lessons/tools/ru', old[0], again, '2. Инструменты [tools]/ru.md', '2. Инструменты [tools]/ru.md', 'sync']],
      );
    } finally {
      db.close();
    }
    // Live is untouched; the new content is an ordinary change of the same page (no published-path clash).
    assert.deepEqual((await live(store)).cr.entries['/lessons/tools/ru'], liveBefore);
    const content = await contentRoot();
    try {
      refusePublishedPathClashes(content, [now[again]], 'live');
      const built = await buildSite({ cwd: content.root, contentRoot: content.root, mapper: content.mapper });
      const pageNow = built.pages.find((p) => p.path === '/lessons/tools/ru');
      assert.equal(pageNow.id, old[1]);
      const publisher = await createPublisher({ store, dbPath: dbIn(ws), cwd: ws, contentRoot: content.root, sourceRoots: content.sourceRoots, mapper: content.mapper, site: 'test', settleDelayMs: 5 });
      try {
        const published = await publisher.publish({ requestedBy: 'test', pages: [old[1]] });
        assert.ok(published.state === 'committed' || published.state === 'done', JSON.stringify(published));
      } finally {
        publisher.close();
      }
    } finally {
      await content.dispose();
    }
    const after = (await live(store)).cr.entries['/lessons/tools/ru'];
    assert.equal(after.page_id, old[1]);
    assert.notEqual(after.source_digest, liveBefore.source_digest, 'the new file is live now, under the same page');
  });

  test('a copied lesson folder (two files for one path) stays an error that names both files', async () => {
    const original = tree.idOf('2. Инструменты [tools]/ru.md');
    const copy = tree.add('4. Инструменты копия [tools]/ru.md', lesson('Копия'), { modifiedTime: '2026-11-15T09:30:00.000Z' });
    const result = await sync();
    assert.equal(result.status, 'rejected');
    const duplicates = result.diagnostics.filter((d) => d.code === 'CONTENT_PATH_DUPLICATE');
    assert.equal(duplicates.length, 2);
    for (const d of duplicates) {
      assert.match(d.fix, /Delete or rename the extra file/);
      assert.deepEqual(d.claimants, [
        { document: '2. Инструменты [tools]/ru.md', nativeId: original, modifiedAt: tree.files[original].modifiedTime, path: '/lessons/tools/ru' },
        { document: '4. Инструменты копия [tools]/ru.md', nativeId: copy, modifiedAt: '2026-11-15T09:30:00.000Z', path: '/lessons/tools/ru' },
      ]);
    }
    // Both files exist: nothing is replaced, nothing bound for the copy.
    assert.equal((await boundIds())[copy], undefined);
    tree.trash('4. Инструменты копия [tools]/ru.md');
  });
});
