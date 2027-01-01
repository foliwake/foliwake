// A Markdown lesson replaced by a Google Docs document through the REAL engine (`docs: read`, file-ID identity,
// loopback Google): the document and the file side by side are a rejected sync (the selection is kept); with the
// file moved out of the folder, the document takes the live page over (SOURCE_PAGE_REPLACED: same page ID and
// address), its inserted image is in the snapshot once, and the page builds and publishes.
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { buildSite } from '../../../dist/content/index.js';
import { createPublisher } from '../../../dist/publish/index.js';
import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { readIdentityFile } from '../../../dist/sources/identity.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { readSelection, resolveContentRoot, snapshotFilesDir } from '../../../dist/sources/snapshots.js';
import { parsePack } from '../../../dist/content/pack.js';
import { fixtureText } from '../google-docs/helpers.js';
import { cleanupAll, dbIn, live, setup } from '../../publish/helpers.js';
import { makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { DocBuilder, bulletParagraph, makeDocsDrive, run } from './docs-helpers.js';
import { DOC_MIME, DriveTree, PNG, makeServiceAccount } from './helpers.js';

const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };
const RULES = [{ match: '{*}[{topic}]/lesson/{lang}.md', path: '/lessons/{topic}/{lang}', metadata: { lang: '{lang}' } }];
const FOLDER = '4. Садовые инструменты [garden_tools]/lesson';
const IMAGE = 'https://lh7-rt.googleusercontent.com/docsz/AD_4nX-gesture?key=fixture-key';
const markdownLesson = '---\ntitle: Садовые инструменты\n---\n\n# Садовые инструменты\n\nЛопата воткнута в землю — **копать больше не нужно**.\n';

function toolsDoc() {
  const doc = new DocBuilder().title('Садовые инструменты');
  doc.text('Лопата воткнута в землю — ', run('копать больше не нужно', { bold: true }), '.');
  doc.picture(IMAGE, 'Садовник: лопата воткнута');
  doc.picture(IMAGE, 'Тот же инструмент');
  return doc.json();
}

describe('google-drive-markdown: a lesson moves from Markdown to a Google Docs document (engine)', () => {
  const ledger = new HostLedger({ dir: null });
  let ws;
  let store;
  let site;
  let registry;
  let server;
  let restore;
  let tree;
  async function publishedPages() {
    const { ref, cr } = await live(store);
    const pages = Object.entries(cr.entries).map(([p, e]) => ({ page_id: e.page_id, path: p, channel: 'live', generation: ref.generation, current: true }));
    return { heads: { live: { channel: 'live', site_release: ref.site_release, generation: ref.generation }, preview: null }, pages };
  }
  const { pack } = parsePack(fixtureText('lesson-blocks.json'));
  // The live code the sync checks pages against: the lessons site's block definitions, blocks-v3 by default.
  const siteBlocks = async () => ({ pack, authoringDefault: 'blocks-v3' });
  const sync = () => syncSource(site, 'lessons', { registry, publishedPages, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env, siteBlocks });
  const boundIds = async () => {
    const { bindings } = await readIdentityFile(site.dbPath, site.id);
    return Object.fromEntries(bindings.filter((b) => b.source === 'lessons').map((b) => [b.native_id, b.page_id]));
  };
  async function publishAll() {
    const content = await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages });
    try {
      const built = await buildSite({ cwd: content.root, contentRoot: content.root, mapper: content.mapper });
      assert.deepEqual(built.diagnostics.filter((d) => d.severity === 'error'), []);
      const roots = { contentRoot: content.root, sourceRoots: content.sourceRoots, mapper: content.mapper };
      const publisher = await createPublisher({ store, dbPath: dbIn(ws), cwd: ws, ...roots, site: 'test', settleDelayMs: 5 });
      try {
        const published = await publisher.publish({ requestedBy: 'test', pages: built.pages.map((p) => p.id) });
        assert.ok(published.state === 'committed' || published.state === 'done', JSON.stringify(published));
      } finally {
        publisher.close();
      }
      return { built, root: content.root };
    } finally {
      await content.dispose();
    }
  }

  before(async () => {
    ({ ws, store } = await setup().then((ready) => (ready.publisher.close(), ready)));
    tree = new DriveTree({ [`${FOLDER}/ru.md`]: markdownLesson });
    tree.images = { [IMAGE]: PNG };
    const drive = makeDocsDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    const registryPath = path.join(ws, 'foliwake.plugins.json');
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
    const settings = { auth: 'service-account', folderId: tree.root, identity: 'file-id', docs: 'read' };
    const lessons = { id: 'lessons', plugin: 'google-drive-markdown', owns: ['/lessons'], settings, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' }, mappings: RULES };
    site = { ...makeSite({ dir: ws, registry, sources: [lessons] }), dbPath: dbIn(ws) };
  });

  after(async () => {
    restore?.();
    await server?.close();
    await cleanupAll();
  });

  test('the Markdown lesson syncs and publishes with docs: read (no documents yet: nothing changes)', async () => {
    const result = await sync();
    assert.equal(result.status, 'selected', `${result.code}: ${result.message} ${JSON.stringify(result.diagnostics)}`);
    await publishAll();
    assert.ok((await live(store)).cr.entries['/lessons/garden_tools/ru']);
  });

  test('the document beside the Markdown file: the sync is rejected with CONTENT_PATH_DUPLICATE, the selection kept', async () => {
    const selected = await readSelection(site, 'lessons');
    tree.add(`${FOLDER}/ru`, { mimeType: DOC_MIME, version: '5', doc: toolsDoc() });
    const result = await sync();
    assert.equal(result.status, 'rejected', JSON.stringify(result));
    assert.ok(result.diagnostics.some((d) => d.code === 'CONTENT_PATH_DUPLICATE'), JSON.stringify(result.diagnostics.map((d) => d.code)));
    assert.deepEqual(await readSelection(site, 'lessons'), selected);
  });

  test('the Markdown file archived: the document takes the live page over, its image is in the snapshot once', async () => {
    const before = await boundIds();
    const oldId = tree.idOf(`${FOLDER}/ru.md`);
    const docId = tree.idOf(`${FOLDER}/ru`);
    // The archive folder is outside the source's folder (Lessons/archive beside the `Georgia` subfolder).
    tree.files.archiveFolder000001 = { name: 'archive', mimeType: 'application/vnd.google-apps.folder', parents: [] };
    tree.files[oldId] = { ...tree.files[oldId], parents: ['archiveFolder000001'] };
    const result = await sync();
    assert.equal(result.status, 'selected', `${result.code}: ${result.message} ${JSON.stringify(result.diagnostics)}`);
    const replaced = result.diagnostics.find((d) => d.code === 'SOURCE_PAGE_REPLACED');
    assert.equal(replaced?.nativeId, docId, JSON.stringify(result.diagnostics));
    assert.equal((await boundIds())[docId], before[oldId], 'the same page ID');
    const { built, root } = await publishAll();
    const page = built.pages.find((p) => p.path === '/lessons/garden_tools/ru');
    assert.equal(page.id, before[oldId]);
    assert.match(page.body, /<strong>копать больше не нужно<\/strong>/);
    const lessonDir = path.join(root, ...FOLDER.split('/'));
    const media = await readdir(path.join(lessonDir, 'doc-media'));
    assert.equal(media.length, 1, 'the image inserted twice is one file');
    assert.match(media[0], /^[0-9a-f]{32}\.png$/);
    const markdown = await readFile(path.join(lessonDir, 'ru.md'), 'utf8');
    assert.match(markdown, /^---\ntitle: "Садовые инструменты"\n/);
    assert.equal((await live(store)).cr.entries['/lessons/garden_tools/ru'].page_id, before[oldId]);
  });

  test('a block table: the engine sends the live block definitions, the snapshot holds the :::block', async () => {
    const docId = tree.idOf(`${FOLDER}/ru`);
    const doc = new DocBuilder().title('Садовые инструменты');
    doc.heading(2, 'Лопата воткнута {#T1-up}');
    doc.table([['block', 'question'], ['Варианты ответа', [bulletParagraph(['[ ] Да {#a1}']), bulletParagraph(['[x] Нет {#a2}'])]], ['Вопрос', 'Можно копать?'], ['Почему так', 'Нельзя.']]);
    tree.files[docId] = { ...tree.files[docId], version: '6', doc: doc.json() };
    const result = await sync();
    assert.equal(result.status, 'selected', `${result.code}: ${result.message} ${JSON.stringify(result.diagnostics)}`);
    const selection = await readSelection(site, 'lessons');
    const markdown = await readFile(path.join(snapshotFilesDir(site, 'lessons', selection.snapshot), ...FOLDER.split('/'), 'ru.md'), 'utf8');
    assert.match(markdown, /\n:::question\n\n## Можно копать\\\?\n\n- \[ \] Да \{#a1\}\n- \[x\] Нет \{#a2\}\n\n> Нельзя\\\.\n\n:::\n/);
    assert.doesNotMatch(markdown, /^authoring:/m, 'the site default is blocks-v3');
  });

  test("the engine sends the site's hosts: a link to the site is a root path; a page table gives the page's fields", async () => {
    const docId = tree.idOf(`${FOLDER}/ru`);
    const doc = new DocBuilder().title('Садовые инструменты');
    doc.text('Повторите ', run('сцены', { link: 'https://lessons.example.test/lessons/garden_scenes/ru' }), '.');
    doc.table([['page', ''], ['exam', [bulletParagraph(['garden_tools']), bulletParagraph(['garden_scenes'])]]]);
    tree.files[docId] = { ...tree.files[docId], version: '7', doc: doc.json() };
    const options = { registry, publishedPages, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env, siteBlocks };
    const result = await syncSource(site, 'lessons', { ...options, siteHosts: ['lessons.example.test'] });
    assert.equal(result.status, 'selected', `${result.code}: ${result.message} ${JSON.stringify(result.diagnostics)}`);
    const selection = await readSelection(site, 'lessons');
    const markdown = await readFile(path.join(snapshotFilesDir(site, 'lessons', selection.snapshot), ...FOLDER.split('/'), 'ru.md'), 'utf8');
    assert.match(markdown, /\[сцены\]\(<\/lessons\/garden_scenes\/ru>\)/);
    assert.match(markdown, /^exam:\n {2}- "garden_tools"\n {2}- "garden_scenes"$/m);
    const { built } = await publishAll();
    const page = built.pages.find((p) => p.path === '/lessons/garden_tools/ru');
    assert.deepEqual(page.fields.exam, ['garden_tools', 'garden_scenes']);
    assert.match(page.body, /href="\/lessons\/garden_scenes\/ru"/);
  });

  test('a mark typed in a document is refused by a sync, and by a build of a snapshot with newer code', async () => {
    const docId = tree.idOf(`${FOLDER}/ru`);
    const doc = new DocBuilder().title('Садовые инструменты').text('Answer {acces=club.read}: dig.');
    tree.files[docId] = { ...tree.files[docId], version: '8', doc: doc.json() };
    const readers = { right: 'club.read' };
    const options = { registry, publishedPages, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env };
    const withReaders = async () => ({ ...(await siteBlocks()), readers });
    const refused = await syncSource(site, 'lessons', { ...options, siteBlocks: withReaders });
    assert.equal(refused.status, 'rejected');
    const { code, origin } = refused.diagnostics.find(({ severity }) => severity === 'error');
    assert.deepEqual([code, origin.kind], ['ACCESS_UNSUPPORTED', 'element']);

    // Without the setting the same words are text. The snapshot remembers that the page comes from a document.
    assert.equal((await sync()).status, 'selected');
    const content = await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages });
    try {
      const { root, mapper } = content;
      const compile = { siteBlocks: { pack }, authoringDefault: 'blocks-v3', readers };
      const { pages } = await buildSite({ cwd: root, contentRoot: root, mapper, ...compile });
      const page = pages.find((p) => p.path === '/lessons/garden_tools/ru');
      assert.equal(page.body, null);
      assert.ok(page.diagnostics.some((d) => d.code === 'ACCESS_UNSUPPORTED'));
    } finally {
      await content.dispose();
    }
  });
});
