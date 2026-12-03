// Google Docs documents in a google-drive-markdown folder (`docs: read`): the shared folder layer lists a
// document as the page file of its name (`lesson/ru` → `lesson/ru.md`), readPage converts it, its inserted
// images are kept by content, and a document beside a Markdown file of the same name is an error of both.
// `docs: skip` (the default) leaves everything as it was. Fake Drive and Docs answers (docs-helpers.js).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { DocBuilder, makeDocsDrive, run } from './docs-helpers.js';
import {
  DOC_MIME,
  DriveTree,
  FAST_SETTLE,
  JPEG,
  PNG,
  createPlugin,
  fakeSecretRegistry,
  makeOp,
  makeServiceAccount,
  ok,
  readPage,
  scanAll,
  settingsFor,
  validators,
} from './helpers.js';

const IMAGE_A = 'https://lh7-rt.googleusercontent.com/docsz/AD_4nXa-image-a?key=fixture-key-a';
const IMAGE_A2 = 'https://lh7-rt.googleusercontent.com/docsz/AD_4nXa-image-a-again?key=fixture-key-b';
const IMAGE_B = 'https://lh7-rt.googleusercontent.com/docsz/AD_4nXb-image-b?key=fixture-key-c';
const READ = { identity: 'file-id', docs: 'read' };
const LESSON = '4. Садовые инструменты [garden_tools]/lesson';

/** A short lesson document taken from garden_tools/ru (title, slide headings, text, an image twice). */
function toolsDoc() {
  const doc = new DocBuilder().title('Садовые инструменты');
  doc.heading(2, 'Лопата воткнута — отдыхаем {#T1-up}');
  doc.picture(IMAGE_A, 'Садовник: лопата воткнута, вид спереди');
  doc.text('Лопата воткнута в землю — ', run('копать больше не нужно ни на одной грядке', { bold: true }), '. Даже тяпкой.');
  doc.heading(2, 'Лейка упала, когда вы уже поливали', 'h.exceptions1');
  doc.picture(IMAGE_A2, 'Садовник: лопата воткнута, вид спереди');
  doc.bullets(['Остановить полив посреди грядки', 'Закончить грядку']);
  doc.picture(IMAGE_B, 'Садовник стучит по ведру.');
  return doc.json();
}

function lessonTree({ markdownToo = false } = {}) {
  const tree = new DriveTree({ [`${LESSON}/en.md`]: '---\ntitle: Tools\n---\n\n# Tools\n\nText.\n' });
  tree.add(`${LESSON}/ru`, { mimeType: DOC_MIME, version: '17', doc: toolsDoc() });
  if (markdownToo) tree.add(`${LESSON}/ru.md`, '---\ntitle: Инструменты\n---\n\n# Инструменты\n');
  tree.images = { [IMAGE_A]: PNG, [IMAGE_A2]: PNG, [IMAGE_B]: JPEG };
  return tree;
}

async function open(tree, settings = settingsFor(READ)) {
  const sa = makeServiceAccount();
  const plugin = createPlugin({ settle: FAST_SETTLE });
  const drive = makeDocsDrive(tree, sa);
  const logs = [];
  const ctx = { sourceId: 'lessons', credentials: { serviceAccountKey: sa.json }, logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) }, registerSecret: fakeSecretRegistry().registerSecret };
  const session = await plugin.create(settings, ctx);
  const { op } = makeOp(drive.fetch);
  return { session, drive, op, plugin };
}

describe('google-drive-markdown: Google Docs documents (docs: read)', () => {
  test('settings: docs is skip or read; read needs file-id identity; it is not part of the binding', async () => {
    const plugin = createPlugin();
    assert.deepEqual(plugin.validateConfig(settingsFor(READ)), { ok: true });
    assert.deepEqual(plugin.validateConfig(settingsFor({ identity: 'file-id', docs: 'skip' })), { ok: true });
    const wrong = plugin.validateConfig(settingsFor({ identity: 'file-id', docs: 'yes' }));
    assert.equal(wrong.ok, false);
    const noFileId = plugin.validateConfig(settingsFor({ docs: 'read' }));
    assert.equal(noFileId.ok, false);
    assert.match(noFileId.diagnostics[0].message, /file-id/);
    const tree = lessonTree();
    const read = await open(tree);
    const skip = await open(tree, settingsFor({ identity: 'file-id' }));
    const bindingOf = async (s) => (await s.session.beginScan({ kind: 'all' }, s.op)).binding;
    assert.equal(await bindingOf(read), await bindingOf(skip));
  });

  test('docs: skip (default): the document is skipped with a warning, the Markdown files are listed as before', async () => {
    const { session, op, drive } = await open(lessonTree(), settingsFor({ identity: 'file-id' }));
    const { items } = await scanAll(session, op);
    assert.deepEqual(items.map((i) => i.path), [`${LESSON}/en.md`]);
    assert.equal(drive.docReads().length, 0);
  });

  test('docs: read: the document is the page file of its name, its version is its revision', async () => {
    const tree = lessonTree();
    const { session, op } = await open(tree);
    const { items } = await scanAll(session, op);
    const doc = items.find((i) => i.path === `${LESSON}/ru.md`);
    assert.ok(doc, JSON.stringify(items));
    assert.equal(doc.nativeId, tree.idOf(`${LESSON}/ru`));
    assert.equal(doc.revision, 'version:17');
    assert.match(doc.fingerprint, /^gdm-doc-\d+:[0-9a-f]{64}$/);
    assert.equal(doc.title, `${LESSON}/ru`);
  });

  test('readPage converts the document; equal images are one content-named file', async () => {
    const tree = lessonTree();
    const { session, op, drive } = await open(tree);
    const { handle, items } = await scanAll(session, op);
    const doc = items.find((i) => i.path.endsWith('/ru.md'));
    const page = await readPage(session, handle, doc, op, 'garden-tools-ru');
    const markdown = new TextDecoder().decode(page.markdown);
    assert.match(markdown, /^---\ntitle: "Садовые инструменты"\nauthoring: blocks-v3\n---\n\n# Садовые инструменты\n/);
    assert.match(markdown, /\n## Лопата воткнута — отдыхаем \{#T1-up\}\n/);
    assert.match(markdown, /\n---\n\n## Лейка упала\\, когда вы уже поливали \{#leyka-upala-kogda-vy-uzhe-polivali\}\n/, 'a slide without its own ID gets the slug of its heading');
    assert.doesNotMatch(markdown, /^id:|^path:/m, 'the engine gives the page ID and the path rules the path');
    assert.match(markdown, /\*\*копать больше не нужно ни на одной грядке\*\*/);
    assert.deepEqual(drive.docReads()[0].query, { includeTabsContent: 'true', suggestionsViewMode: 'PREVIEW_WITHOUT_SUGGESTIONS' });
    assert.equal(page.media.length, 2, 'the same PNG inserted twice is one media file');
    for (const ref of page.media) assert.match(ref.name, /^doc-media\/[0-9a-f]{32}\.(png|jpg)$/);
    assert.ok(markdown.includes(`](${page.media[0].name})`));
    assert.doesNotMatch(markdown, /googleusercontent|fixture-key/);
    for (const ref of page.media) {
      const media = ok(validators.validateMediaResult(await session.readMedia({ scanId: handle.scanId, nativeId: doc.nativeId, handle: ref.handle }, op)), 'readMedia');
      assert.ok(media.bytes.byteLength > 0);
    }
    const other = await session.readMedia({ scanId: handle.scanId, nativeId: 'someone-else', handle: page.media[0].handle }, op);
    assert.equal(other.kind, 'error');
  });

  test('a document changed after it was listed is SOURCE_CHANGED (retryable), never newer text under the old version', async () => {
    const tree = lessonTree();
    const { session, op } = await open(tree);
    const { handle, items } = await scanAll(session, op);
    const doc = items.find((i) => i.path.endsWith('/ru.md'));
    tree.files[doc.nativeId].version = '18';
    const result = await session.readPage({ scanId: handle.scanId, nativeId: doc.nativeId, pageId: 'p', expectedRevision: doc.revision }, op);
    assert.equal(result.kind, 'error');
    assert.equal(result.diagnostic.code, 'SOURCE_CHANGED');
    assert.equal(result.retryable, true);
  });

  test('images of a document are downloaded a few at a time; the media keep the document order, a failure is the first image\'s', async () => {
    const uris = Array.from({ length: 8 }, (_, i) => `https://lh7-rt.googleusercontent.com/docsz/AD_4nX-many-${i}?key=k${i}`);
    const tree = new DriveTree({});
    const doc = new DocBuilder().title('Many images');
    for (const uri of uris) doc.picture(uri, 'picture');
    tree.add(`${LESSON}/ru`, { mimeType: DOC_MIME, version: '3', doc: doc.json() });
    tree.images = Object.fromEntries(uris.map((uri, i) => [uri, new Uint8Array([...PNG, i])]));
    const { session, op, drive } = await open(tree);
    let active = 0;
    let most = 0;
    const missing = new Set();
    op.fetch = async (url, init) => {
      const at = uris.indexOf(url);
      if (at < 0) return drive.fetch(url, init);
      active += 1;
      most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, (uris.length - at) * 5)); // the first image is the slowest
      active -= 1;
      return missing.has(at) ? new Response('gone', { status: 404 }) : drive.fetch(url, init);
    };
    const { handle, items } = await scanAll(session, op);
    const item = items.find((i) => i.path.endsWith('/ru.md'));
    const page = await readPage(session, handle, item, op, 'many');
    assert.ok(most > 1 && most <= 4, `at most 4 downloads at once, more than one (${most})`);
    const markdown = new TextDecoder().decode(page.markdown);
    const order = page.media.map((ref) => markdown.indexOf(`](${ref.name})`));
    assert.equal(page.media.length, uris.length);
    assert.deepEqual(order, [...order].sort((a, b) => a - b), 'media in the order the document shows them');
    missing.add(2).add(6);
    const failed = await session.readPage({ scanId: handle.scanId, nativeId: item.nativeId, pageId: 'many', expectedRevision: item.revision }, op);
    assert.equal(failed.kind, 'error');
    assert.equal(failed.diagnostic.origin?.element, 'inline object kix.img3', 'the first failing image in document order');
  });

  test('a document with two tabs is an error of its page', async () => {
    const tree = lessonTree();
    tree.files[tree.idOf(`${LESSON}/ru`)].doc = new DocBuilder().title('Инструменты').withSecondTab().json();
    const { session, op } = await open(tree);
    const { handle, items } = await scanAll(session, op);
    const doc = items.find((i) => i.path.endsWith('/ru.md'));
    const result = await session.readPage({ scanId: handle.scanId, nativeId: doc.nativeId, pageId: 'p', expectedRevision: doc.revision }, op);
    assert.equal(result.kind, 'error');
    assert.match(result.diagnostic.message, /2 tabs/);
  });

  test('a Markdown file and a document with the same name: both are CONTENT_PATH_DUPLICATE errors, no winner', async () => {
    const tree = lessonTree({ markdownToo: true });
    const { session, op } = await open(tree);
    const { handle, items } = await scanAll(session, op);
    const claimants = items.filter((i) => i.nativeId === tree.idOf(`${LESSON}/ru`) || i.nativeId === tree.idOf(`${LESSON}/ru.md`));
    assert.equal(claimants.length, 2);
    for (const item of claimants) {
      assert.equal(item.fingerprint, null);
      const result = await session.readPage({ scanId: handle.scanId, nativeId: item.nativeId, pageId: 'p', expectedRevision: item.revision }, op);
      assert.equal(result.kind, 'error');
      assert.equal(result.diagnostic.code, 'CONTENT_PATH_DUPLICATE');
      assert.match(result.diagnostic.message, /Google Docs document .*lesson\/ru .* and Markdown file .*lesson\/ru\.md/);
    }
  });

  test('a document named "ru.md" (a Markdown file opened in Docs) beside ru.md is the same collision', async () => {
    const tree = lessonTree();
    tree.add(`${LESSON}/ru.md`, { mimeType: DOC_MIME, version: '3', doc: new DocBuilder().title('Копия').json() });
    tree.add(`${LESSON}/ru.md`, '---\ntitle: Инструменты\n---\n\n# Инструменты\n');
    const { session, op } = await open(tree);
    const { handle, items } = await scanAll(session, op);
    const errors = [];
    for (const item of items.filter((i) => i.fingerprint === null)) {
      const result = await session.readPage({ scanId: handle.scanId, nativeId: item.nativeId, pageId: 'p', expectedRevision: item.revision }, op);
      if (result.kind === 'error') errors.push(result.diagnostic.code);
    }
    assert.ok(errors.filter((c) => c === 'CONTENT_PATH_DUPLICATE').length >= 2, JSON.stringify(errors));
  });
});
