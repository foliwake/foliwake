// The google-drive-markdown session against the fake Drive (synthetic Drive v3
// answers): recursive listing with pagination and nested folders, Markdown
// and image downloads, skipped and refused items, change detection by
// md5Checksum, size limits, identity and the shared Google code paths.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { imageReferences } from 'foliwake/plugin-helpers';

import { DOC_MIME, DriveTree, JPEG, PNG, SHORTCUT_MIME, makeOp, ok, openSession, page, readPage, scanAll, settingsFor, validators } from './helpers.js';

const lessons = (extra = {}) =>
  new DriveTree({
    'index.md': page('lessons-home', 'Lessons', 'Start here.\n\n![Road](images/road.jpg)', { path: '/lessons' }),
    'basics/signs.md': page('signs', 'Signs', 'Signs.\n\n![Stop sign](images/stop.png)'),
    'basics/images/stop.png': PNG,
    'basics/advanced/priority.md': page('priority', 'Priority', 'Who goes first.'),
    'images/road.jpg': JPEG,
    ...extra,
  });

describe('listing: recursive, paginated, folder layout kept', () => {
  test('nested folders and paginated listings: every Markdown file is an item with an md5 revision; documents keep their relative paths', async () => {
    const tree = lessons();
    tree.listPageSize = 1; // every folder answer is split into one-file pages
    const { session, drive } = await openSession({ tree });
    const { op, logs } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    assert.equal(handle.consistency, 'observed-current');
    assert.equal(handle.revision, null);
    assert.equal(handle.binding, `google-drive-folder:${tree.root}`);
    assert.deepEqual(items.map((i) => i.nativeId).sort(), ['lessons-home', 'priority', 'signs']);
    for (const item of items) assert.match(item.revision, /^md5:[0-9a-f]{32}$/);
    assert.ok(drive.listings() >= 8, `paginated listings of four folders (${drive.listings()})`);
    // Each Markdown file downloaded exactly once; no image yet.
    assert.equal(drive.downloads().length, 3);
    const signs = await readPage(session, handle, items.find((i) => i.nativeId === 'signs'), op);
    assert.equal(signs.kind, 'ready');
    assert.equal(signs.document, 'basics/signs.md');
    assert.deepEqual(signs.locations, { kind: 'identity', file: 'basics/signs.md' });
    assert.equal(Buffer.from(signs.markdown).toString(), page('signs', 'Signs', 'Signs.\n\n![Stop sign](images/stop.png)'), 'the exact file bytes');
    assert.deepEqual(signs.media.map((m) => [m.name, m.handle]), [['images/stop.png', 'basics/images/stop.png']]);
    assert.deepEqual(imageReferences(signs.markdown, signs.document).map((r) => r.path), ['basics/images/stop.png']);
    assert.equal(drive.downloads().length, 3, 'readPage serves the scan\'s bytes (no second download)');
    // Images are downloaded on demand, once per scan.
    const first = ok(validators.validateMediaResult(await session.readMedia({ scanId: handle.scanId, nativeId: 'signs', handle: 'basics/images/stop.png' }, op)), 'readMedia');
    assert.equal(first.kind, 'ready');
    assert.equal(first.mediaType, 'image/png');
    assert.deepEqual(Buffer.from(first.bytes), Buffer.from(PNG));
    assert.match(first.revision, /^md5:/);
    await session.readMedia({ scanId: handle.scanId, nativeId: 'signs', handle: 'basics/images/stop.png' }, op);
    assert.equal(drive.downloads().length, 4, 'one image download for two reads');
    assert.ok(logs.some((l) => /3 Markdown file\(s\), 2 image\(s\)/.test(l)), logs.join('\n'));
  });

  test('subfolder: only that subtree; documents relative to it, origins relative to the Drive folder; the binding names it', async () => {
    const tree = lessons();
    const { session, drive } = await openSession({ tree, settings: settingsFor({ subfolder: 'basics' }) });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    assert.equal(handle.binding, `google-drive-folder:${tree.root}#basics`);
    assert.deepEqual(items.map((i) => i.nativeId).sort(), ['priority', 'signs']);
    const priority = await readPage(session, handle, items.find((i) => i.nativeId === 'priority'), op);
    assert.equal(priority.document, 'advanced/priority.md');
    assert.deepEqual(priority.locations, { kind: 'identity', file: 'basics/advanced/priority.md' });

    const missing = await openSession({ tree, settings: settingsFor({ subfolder: 'basics/nope' }) });
    await assert.rejects(missing.session.beginScan({ kind: 'all' }, makeOp(missing.drive.fetch).op), { code: 'SOURCE_CONFIG_INVALID', message: /subfolder basics\/nope does not exist/ });
  });

  test('more pages than one listItems batch: cursors complete without duplicates', async () => {
    const tree = new DriveTree();
    for (let i = 0; i < 205; i += 1) tree.add(`many/p${i}.md`, page(`p${i}`, `P${i}`));
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch);
    const handle = await session.beginScan({ kind: 'all' }, op);
    const first = ok(validators.validateItemBatch(await session.listItems(handle.scanId, null, op)), 'batch 1');
    assert.equal(first.complete, false);
    const second = ok(validators.validateItemBatch(await session.listItems(handle.scanId, first.next, op)), 'batch 2');
    assert.equal(second.complete, true);
    const ids = [...first.items, ...second.items].map((i) => i.nativeId);
    assert.equal(new Set(ids).size, 205);
  });

  test('scoped scan (items) of Markdown files: the whole tree is listed, completely (no `listed: scope`)', async () => {
    const { session, drive } = await openSession({ tree: lessons() });
    const { op } = makeOp(drive.fetch);
    const all = await scanAll(session, op);
    const { handle, items } = await scanAll(session, op, { kind: 'items', nativeIds: ['priority', 'gone'] });
    assert.equal(handle.listed, undefined);
    assert.deepEqual(items.map((i) => i.nativeId), all.items.map((i) => i.nativeId));
  });

  test('the engine-assigned page id replaces only the front-matter id value', async () => {
    const { session, drive } = await openSession({ tree: lessons() });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    const result = await readPage(session, handle, items.find((i) => i.nativeId === 'signs'), op, 'signs-0a1b2c3d4e');
    assert.match(Buffer.from(result.markdown).toString(), /^---\nid: signs-0a1b2c3d4e\npath: \/lessons\/signs\n/);
  });
});

describe('skipped and refused items', () => {
  test('other types, Google Docs and shortcuts are skipped with warnings; hidden folders (.obsidian) are never listed', async () => {
    const tree = lessons({
      'notes.txt': 'not a page',
      'Lesson draft': { mimeType: DOC_MIME },
      'shortcut.md': { mimeType: SHORTCUT_MIME },
      '.obsidian/workspace.json': '{}',
      '.obsidian/plugins/x/main.js': 'x',
      'basics/.draft.md': page('hidden-draft', 'Draft'),
    });
    const { session, drive } = await openSession({ tree });
    const { op, logs } = makeOp(drive.fetch);
    const { items } = await scanAll(session, op);
    assert.deepEqual(items.map((i) => i.nativeId).sort(), ['lessons-home', 'priority', 'signs']);
    const text = logs.join('\n');
    assert.match(text, /notes\.txt is skipped: only \.md files and \.jpg, \.jpeg, \.png, \.gif, \.webp, \.avif images are read/);
    assert.match(text, /Lesson draft is a Google-native file \(document\), not a Markdown file or image; it is skipped \(Google Docs documents are read by a google-docs source\)/);
    assert.match(text, /shortcut\.md is a Drive shortcut; shortcuts are not followed/);
    assert.match(text, /3 hidden item\(s\) skipped|2 hidden item\(s\) skipped/);
    const obsidian = tree.idOf('.obsidian');
    assert.ok(!drive.requests.some((r) => r.url.includes(encodeURIComponent(`'${obsidian}' in parents`))), 'a hidden folder is not listed');
  });

  test('an image referenced through a shortcut, a missing file or a wrong case is an error tied to the page', async () => {
    const tree = lessons({
      'pics': { mimeType: SHORTCUT_MIME },
      'shot.png': { mimeType: SHORTCUT_MIME },
      '.hidden/a.png': PNG,
      'Images/Case.png': PNG,
      'odd.md': page('odd', 'Odd', '![a](pics/a.png) ![b](shot.png) ![c](.hidden/a.png) ![d](images/none.png) ![e](images/case.png)'),
    });
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    const odd = await readPage(session, handle, items.find((i) => i.nativeId === 'odd'), op);
    const results = {};
    for (const m of odd.media) {
      const r = ok(validators.validateMediaResult(await session.readMedia({ scanId: handle.scanId, nativeId: 'odd', handle: m.handle }, op)), 'readMedia');
      assert.equal(r.kind, 'error');
      assert.equal(r.diagnostic.nativeId, 'odd');
      assert.equal(r.diagnostic.origin.file, 'odd.md');
      results[m.handle] = [r.diagnostic.code, r.diagnostic.message];
    }
    assert.deepEqual(results['pics/a.png'], ['SOURCE_UNSUPPORTED', 'pics/a.png goes through the Drive shortcut pics; shortcuts are not followed']);
    assert.deepEqual(results['shot.png'], ['SOURCE_UNSUPPORTED', 'shot.png is a Drive shortcut; shortcuts are not followed']);
    assert.equal(results['.hidden/a.png'], undefined, 'a hidden reference is not offered (the engine reports it when it validates the page)');
    assert.equal(results['images/none.png'][0], 'CONTENT_IMAGE_NOT_FOUND');
    assert.equal(results['images/case.png'][0], 'CONTENT_IMAGE_NOT_FOUND');
    assert.match(results['images/case.png'][1], /names are case-sensitive/);
    assert.equal(drive.downloads().filter((id) => id === tree.idOf('Images/Case.png')).length, 0, 'nothing downloaded for refused images');
  });

  test('two items with the same name in one folder (Drive allows it) refuse the scan with the paths; duplicates among skipped files do not', async () => {
    const tree = lessons();
    tree.add('basics/signs.md', page('signs-copy', 'Copy'));
    tree.add('images', { mimeType: 'application/vnd.google-apps.folder' });
    const { session, drive } = await openSession({ tree });
    await assert.rejects(session.beginScan({ kind: 'all' }, makeOp(drive.fetch).op), (error) => {
      assert.equal(error.code, 'SOURCE_UNSUPPORTED');
      assert.match(error.message, /same name in one folder: (images \(.*\), basics\/signs\.md|basics\/signs\.md \(.*\), images) \(/);
      // Every copy with its file id and modified time, so the author can tell which one to remove.
      const copies = Object.entries(tree.files).filter(([, f]) => f.name === 'signs.md').map(([id]) => id);
      assert.equal(copies.length, 2);
      for (const id of copies) assert.match(error.message, new RegExp(`file id ${id}, modified \\d{4}-`));
      assert.match(error.fix, /Rename or delete the extra copies/);
      return true;
    });

    const ok2 = lessons({ 'notes.txt': 'a' });
    ok2.add('notes.txt', 'b');
    ok2.add('Draft', { mimeType: DOC_MIME });
    ok2.add('Draft', { mimeType: DOC_MIME });
    const second = await openSession({ tree: ok2 });
    const { items } = await scanAll(second.session, makeOp(second.drive.fetch).op);
    assert.equal(items.length, 3);
  });

  test('a file without a valid front-matter id and two files with one id are page errors (never dropped)', async () => {
    const tree = lessons({ 'noid.md': '# No front matter\n', 'basics/again.md': page('signs', 'Signs again') });
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    const noid = items.find((i) => i.nativeId === 'file:noid.md');
    assert.ok(noid);
    const r1 = await readPage(session, handle, noid, op, 'file-noid-md-0a1b2c3d4e');
    assert.equal(r1.kind, 'error');
    assert.equal(r1.diagnostic.code, 'CONTENT_ID_INVALID');
    const r2 = await readPage(session, handle, items.find((i) => i.nativeId === 'signs'), op);
    assert.equal(r2.kind, 'error');
    assert.equal(r2.diagnostic.code, 'CONTENT_ID_DUPLICATE');
    assert.match(r2.diagnostic.message, /basics\/signs\.md, basics\/again\.md|basics\/again\.md, basics\/signs\.md/);
  });
});

describe('change detection and size limits', () => {
  test('revisions are content checksums: an unchanged file keeps its revision across scans, an edited one changes', async () => {
    const tree = lessons();
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch);
    const before = new Map((await scanAll(session, op)).items.map((i) => [i.nativeId, i.revision]));
    tree.set('basics/signs.md', page('signs', 'Signs', 'Edited by the author.'));
    const after = new Map((await scanAll(session, op)).items.map((i) => [i.nativeId, i.revision]));
    assert.equal(after.get('priority'), before.get('priority'));
    assert.equal(after.get('lessons-home'), before.get('lessons-home'));
    assert.notEqual(after.get('signs'), before.get('signs'));
  });

  test('a Markdown file whose listing never matches its bytes is its page\'s retryable "still being saved" error, never newer bytes', async () => {
    const tree = lessons();
    const id = tree.idOf('basics/signs.md');
    tree.files[id].sha256 = '0'.repeat(64); // the listing's checksum never matches the bytes served (sha256 is checked when listed)
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    const signs = await readPage(session, handle, items.find((i) => i.nativeId === 'signs'), op);
    assert.equal(signs.kind, 'error');
    assert.equal(signs.diagnostic.code, 'SOURCE_CHANGED');
    assert.equal(signs.retryable, true);
    assert.match(signs.diagnostic.message, /basics\/signs\.md is still being saved to Google Drive; wait a moment, then update the preview again/);
    assert.equal((await readPage(session, handle, items.find((i) => i.nativeId === 'lessons-home'), op)).kind, 'ready', 'the other pages are read');
    // Without a listed sha256Checksum the md5Checksum is checked.
    const md5Only = lessons();
    const other = md5Only.idOf('basics/signs.md');
    Object.assign(md5Only.files[other], { sha256: null, md5: '0'.repeat(32) });
    const second = await openSession({ tree: md5Only });
    const op2 = makeOp(second.drive.fetch).op;
    const scanned = await scanAll(second.session, op2);
    const listed = scanned.items.find((i) => i.nativeId === 'signs');
    assert.equal(listed?.fingerprint, null, 'an unsettled page has no fingerprint (read again next time)');
    assert.equal((await readPage(second.session, scanned.handle, listed, op2)).diagnostic.code, 'SOURCE_CHANGED');
  });

  test('an image edited after the listing is SOURCE_CHANGED from readMedia (retryable)', async () => {
    const tree = lessons();
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    await readPage(session, handle, items.find((i) => i.nativeId === 'lessons-home'), op);
    tree.set('images/road.jpg', PNG);
    const r = await session.readMedia({ scanId: handle.scanId, nativeId: 'lessons-home', handle: 'images/road.jpg' }, op);
    assert.equal(r.kind, 'error');
    assert.equal(r.diagnostic.code, 'SOURCE_CHANGED');
    assert.equal(r.retryable, true);
  });

  test('size limits: a listed size over the limit is refused without a download; a body over the limit (no size, no Content-Length) stops while streaming', async () => {
    const big = 'x'.repeat(5000);
    const tree = lessons({ 'big.md': page('big', 'Big', big), 'huge.md': page('huge', 'Huge', big, { path: '/lessons/huge' }), 'big.png': PNG, 'with-big.md': page('with-big', 'With big', '![x](big.png)') });
    tree.files[tree.idOf('huge.md')].lieLength = true;
    tree.files[tree.idOf('huge.md')].size = null; // Drive gives no size and no Content-Length: the stream is bounded
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch, { limits: { maxItems: 1000, maxPageBytes: 4000, maxMediaBytes: 10, maxRequests: 1000 } });
    const { handle, items } = await scanAll(session, op);
    const big1 = await readPage(session, handle, items.find((i) => i.nativeId === 'file:big.md'), op, 'file-big-0a1b2c3d4e');
    assert.equal(big1.kind, 'error');
    assert.equal(big1.diagnostic.code, 'SOURCE_LIMIT_EXCEEDED');
    assert.ok(!drive.downloads().includes(tree.idOf('big.md')), 'not downloaded');
    const huge = await readPage(session, handle, items.find((i) => i.nativeId === 'file:huge.md'), op, 'file-huge-0a1b2c3d4e');
    assert.equal(huge.diagnostic.code, 'SOURCE_LIMIT_EXCEEDED');
    assert.match(huge.diagnostic.message, /huge\.md has \d+ bytes \(limit 4000\)/);
    await readPage(session, handle, items.find((i) => i.nativeId === 'with-big'), op);
    const image = await session.readMedia({ scanId: handle.scanId, nativeId: 'with-big', handle: 'big.png' }, op);
    assert.equal(image.kind, 'error');
    assert.equal(image.diagnostic.code, 'SOURCE_LIMIT_EXCEEDED');
  });

  test('a readPage for a revision other than the listed one is SOURCE_CHANGED; an unknown id is missing', async () => {
    const { session, drive } = await openSession({ tree: lessons() });
    const { op } = makeOp(drive.fetch);
    const { handle } = await scanAll(session, op);
    const changed = await session.readPage({ scanId: handle.scanId, nativeId: 'signs', pageId: 'signs', expectedRevision: 'md5:ffffffffffffffffffffffffffffffff' }, op);
    assert.equal(changed.kind, 'error');
    assert.equal(changed.diagnostic.code, 'SOURCE_CHANGED');
    const missing = await session.readPage({ scanId: handle.scanId, nativeId: 'nope', pageId: 'nope', expectedRevision: null }, op);
    assert.equal(missing.kind, 'missing');
  });
});
