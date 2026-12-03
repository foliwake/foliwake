// Discovery, pagination, pages and media of the git-markdown connector over
// createTestRepository (the engine's own request checker and RepositoryAccess
// semantics on an in-memory tree with real Git ids). Every result passes the
// engine's validators; generated pages pass validateGeneratedPage.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { frontMatterId, validateGeneratedPage } from '../../../dist/sources/plugin-helpers.js';
import { BINARY, PNG, engineValidate, makeOp, ok, open, page, readMedia, readPage, scanAll } from './helpers.js';

const GH = { repository: 'https://github.com/acme/content', branch: 'main' };

test('full flow: check → scan → list → readPage → readMedia; revisions = the pinned commit; op.fetch never used', async () => {
  const { session, repo } = await open({
    'index.md': page('home', 'Home', '![Road](images/road.png)'),
    'help/intro.md': page('intro', 'Intro', 'See ![bin](../images/data.png) and ![again](../images/road.png).'),
    'images/road.png': PNG,
    'images/data.png': BINARY,
    'README.txt': 'not a page',
  }, GH);
  const op = makeOp();
  const check = ok(engineValidate.validateConnectionResult(await session.checkConnection(op)), 'checkConnection');
  assert.equal(check.ok, true);
  assert.match(check.revision, /^[0-9a-f]{40}$/);
  assert.equal(check.binding, 'https://github.com/acme/content');
  const scanOp = makeOp();
  const { handle, items } = await scanAll(session, { op: scanOp });
  assert.equal(handle.consistency, 'immutable-revision');
  assert.equal(handle.revision, check.revision, 'the scan pins the commit the check resolved (one commit per session)');
  assert.equal(handle.binding, check.binding);
  assert.deepEqual(items.map((i) => i.nativeId).sort(), ['home', 'intro']);
  for (const item of items) assert.equal(item.revision, handle.revision);

  const intro = await readPage(session, handle, items.find((i) => i.nativeId === 'intro'));
  assert.equal(intro.kind, 'ready');
  assert.equal(intro.revision, handle.revision);
  assert.equal(intro.document, 'help/intro.md');
  assert.deepEqual(intro.locations, { kind: 'identity', file: 'help/intro.md' });
  assert.equal(Buffer.from(intro.markdown).toString('utf8'), page('intro', 'Intro', 'See ![bin](../images/data.png) and ![again](../images/road.png).'), 'bytes preserved');
  assert.deepEqual(intro.media.map((m) => [m.name, m.handle]), [['../images/data.png', 'images/data.png'], ['../images/road.png', 'images/road.png']]);
  assert.deepEqual(intro.media[0].origin, { kind: 'file', file: 'help/intro.md', line: 9, column: 1 });
  const data = await readMedia(session, handle, 'intro', 'images/data.png');
  assert.equal(data.kind, 'ready');
  assert.equal(data.mediaType, 'image/png');
  assert.equal(data.revision, handle.revision);
  assert.ok(Buffer.from(data.bytes).equals(BINARY), 'binary media bytes are exact');

  for (const item of items) {
    const ready = await readPage(session, handle, item);
    const media = {};
    for (const ref of ready.media) {
      const m = await readMedia(session, handle, item.nativeId, ref.handle);
      if (m.kind === 'ready') media[ref.handle] = m.bytes;
    }
    const diagnostics = await validateGeneratedPage(ready.markdown, ready.document, { media });
    assert.deepEqual(diagnostics.filter((d) => d.severity === 'error'), [], `${item.nativeId}: ${JSON.stringify(diagnostics)}`);
  }
  assert.deepEqual([op, scanOp].flatMap((o) => o.fetchCalls), []);
  assert.equal(repo.request().provider, 'github');
});

test('pagination: 401 pages in batches of 200, complete, ordered, no duplicates; cursors validated', async () => {
  const tree = {};
  for (let i = 0; i < 401; i += 1) tree[`p/${String(i).padStart(3, '0')}.md`] = page(`page-${i}`, `Page ${i}`);
  const { session } = await open(tree, GH);
  const { handle, items, batches } = await scanAll(session);
  assert.deepEqual(batches.map((b) => b.items.length), [200, 200, 1]);
  assert.deepEqual(batches.map((b) => b.complete), [false, false, true]);
  assert.equal(new Set(items.map((i) => i.nativeId)).size, 401);
  assert.deepEqual(items.map((i) => i.nativeId), Array.from({ length: 401 }, (_, i) => `page-${i}`), 'Git tree order');
  const again = ok(engineValidate.validateItemBatch(await session.listItems(handle.scanId, batches[0].next, makeOp())), 'listItems');
  assert.deepEqual(again, batches[1]);
  await assert.rejects(session.listItems(handle.scanId, 'abc', makeOp()), { code: 'SOURCE_INVALID_OUTPUT' });
  await assert.rejects(session.listItems(handle.scanId, '999', makeOp()), { code: 'SOURCE_INVALID_OUTPUT' });
  await assert.rejects(session.listItems('gm_unknown', null, makeOp()), { code: 'SOURCE_INVALID_OUTPUT' });
});

test('scope items, page-ID substitution, duplicates, invalid ids; hidden Markdown is never a page', async () => {
  const { session } = await open({
    'a.md': page('alpha', 'Alpha'),
    'b.md': page('beta', 'Beta'),
    'dup1.md': page('twin', 'Twin 1'),
    'dup2.md': page('twin', 'Twin 2'),
    'noid.md': '---\ntitle: No id\n---\n\nbody\n',
    '.github/hidden.md': page('hidden', 'Hidden'),
    'docs/.drafts/secret.md': page('secret', 'Secret'),
    'sub/.hidden.md': page('hidden2', 'Hidden 2'),
    'UPPER.MD': page('upper', 'Not a .md suffix (case-sensitive like local-markdown)'),
  }, GH);
  const { handle, items } = await scanAll(session);
  assert.deepEqual(items.map((i) => i.nativeId).sort(), ['alpha', 'beta', 'file:noid.md', 'twin']);
  const qualified = await readPage(session, handle, items.find((i) => i.nativeId === 'beta'), 'beta-help');
  assert.equal(qualified.kind, 'ready');
  assert.equal(frontMatterId(qualified.markdown), 'beta-help');
  assert.equal(Buffer.from(qualified.markdown).toString('utf8'), page('beta', 'Beta').replace('id: beta', 'id: beta-help'));
  const twin = await readPage(session, handle, items.find((i) => i.nativeId === 'twin'));
  assert.equal(twin.kind, 'error');
  assert.equal(twin.diagnostic.code, 'CONTENT_ID_DUPLICATE');
  assert.match(twin.diagnostic.message, /dup1\.md, dup2\.md/);
  const noid = await readPage(session, handle, items.find((i) => i.nativeId === 'file:noid.md'), 'noid');
  assert.equal(noid.kind, 'error');
  assert.equal(noid.diagnostic.code, 'CONTENT_ID_INVALID');
  assert.deepEqual(noid.diagnostic.origin, { kind: 'file', file: 'noid.md', line: 1, column: 1 });

  const scoped = await scanAll(session, { scope: { kind: 'items', nativeIds: ['alpha', 'gone'] } });
  assert.deepEqual(scoped.items.map((i) => i.nativeId), ['alpha']);
  assert.equal(scoped.handle.revision, handle.revision, 'a second scan of the session uses the same pinned commit');
  const gone = await readPage(session, scoped.handle, { nativeId: 'gone', revision: scoped.handle.revision }, 'gone');
  assert.equal(gone.kind, 'missing');
  assert.equal(gone.diagnostic.code, 'SOURCE_ITEM_MISSING');
});

test('subfolder: only its pages; document folder-relative, origins repository-relative; binding includes it; a hidden folder may be configured', async () => {
  const tree = {
    'site/help/index.md': page('help', 'Help', '![x](img/x.png)'),
    'site/help/img/x.png': PNG,
    'site/other.md': page('other', 'Other'),
    'root.md': page('root', 'Root'),
    'site/helpful/a.md': page('helpful', 'Not in help'),
    '.content/a.md': page('dot', 'Dot folder'),
  };
  const { session, requests } = await open(tree, { ...GH, subfolder: 'site/help/' });
  assert.equal(requests[0].subfolder, 'site/help', 'one trailing slash is normalized');
  const { handle, items } = await scanAll(session);
  assert.equal(handle.binding, 'https://github.com/acme/content#site/help');
  assert.deepEqual(items.map((i) => i.nativeId), ['help']);
  const help = await readPage(session, handle, items[0]);
  assert.equal(help.document, 'index.md');
  assert.deepEqual(help.locations, { kind: 'identity', file: 'site/help/index.md' });
  assert.deepEqual(help.media.map((m) => m.handle), ['img/x.png']);
  assert.deepEqual(help.media[0].origin, { kind: 'file', file: 'site/help/index.md', line: 9, column: 1 });
  const media = await readMedia(session, handle, 'help', 'img/x.png');
  assert.ok(media.kind === 'ready' && Buffer.from(media.bytes).equals(PNG));
  // The configured folder itself is not tested by the hidden rule (Git acquisition contract).
  const dot = await open(tree, { ...GH, subfolder: '.content' });
  assert.deepEqual((await scanAll(dot.session)).items.map((i) => i.nativeId), ['dot']);
});

test('subfolder: missing or a file → SOURCE_CONFIG_INVALID from the engine (never an empty snapshot); an existing folder without pages → valid empty discovery', async () => {
  const tree = { help: 'a file', 'x.md': page('x', 'X'), 'empty/.gitkeep': '', 'images-only/a.png': PNG };
  const asFile = await open(tree, { ...GH, subfolder: 'help' });
  await assert.rejects(asFile.session.beginScan({ kind: 'all' }, makeOp()), (error) => error.code === 'SOURCE_CONFIG_INVALID' && /not a folder/.test(error.message));
  const missing = await open(tree, { ...GH, subfolder: 'nothing/here' });
  await assert.rejects(missing.session.beginScan({ kind: 'all' }, makeOp()), (error) => error.code === 'SOURCE_CONFIG_INVALID' && error.retryable === false && /does not exist/.test(error.message));
  for (const subfolder of ['empty', 'images-only']) {
    const existing = await open(tree, { ...GH, subfolder });
    const { items, batches } = await scanAll(existing.session);
    assert.equal(items.length, 0, subfolder);
    assert.equal(batches.at(-1).complete, true, subfolder);
  }
});

test('media: missing image (with a case hint), non-image reference, unknown handle, case mismatch, per-operation limit', async () => {
  const { session } = await open({
    'p.md': page('p', 'P', '![a](missing.png) ![b](doc.pdf) ![c](Big.PNG) ![d](big.png) ![e](small.png)'),
    'big.png': Buffer.concat([PNG, Buffer.alloc(4096)]),
    'small.png': PNG,
    'doc.pdf': '%PDF-1.4',
  }, GH);
  const { handle, items } = await scanAll(session);
  const p = await readPage(session, handle, items[0]);
  assert.equal(p.kind, 'ready');
  assert.deepEqual(p.media.map((m) => m.handle).sort(), ['Big.PNG', 'big.png', 'missing.png', 'small.png'], 'non-image references are not offered as media (the engine reports them)');
  const result = async (h, op) => {
    const r = await readMedia(session, handle, 'p', h, op);
    return r.kind === 'error' ? r : { kind: 'ready' };
  };
  const missing = await result('missing.png');
  assert.equal(missing.diagnostic.code, 'CONTENT_IMAGE_NOT_FOUND');
  assert.equal(missing.diagnostic.nativeId, 'p');
  assert.deepEqual(missing.diagnostic.origin, { kind: 'file', file: 'p.md', line: 9, column: 1 }, 'the error points at the referencing line of the page');
  assert.equal((await result('doc.pdf')).diagnostic.code, 'SOURCE_INVALID_OUTPUT', 'a handle this scan did not issue is refused');
  const upper = await result('Big.PNG');
  assert.equal(upper.diagnostic.code, 'CONTENT_IMAGE_NOT_FOUND', 'names are case-sensitive');
  assert.match(upper.diagnostic.fix, /Did you mean big\.png\?/);
  assert.equal((await result('never-issued.png')).diagnostic.code, 'SOURCE_INVALID_OUTPUT');
  const limited = await result('big.png', makeOp({ limits: { maxItems: 10, maxPageBytes: 1 << 20, maxMediaBytes: 1000, maxRequests: 10 } }));
  assert.equal(limited.diagnostic.code, 'SOURCE_LIMIT_EXCEEDED');
  assert.equal((await result('small.png')).kind, 'ready');
});

test('limits: an oversize page is an error item; the item budget is exceeded visibly, never silently truncated', async () => {
  const tree = { 'big.md': page('big', 'Big', 'x'.repeat(5000)) };
  for (let i = 0; i < 5; i += 1) tree[`p${i}.md`] = page(`p${i}`, `P${i}`);
  const small = { maxItems: 1000, maxPageBytes: 1000, maxMediaBytes: 1 << 20, maxRequests: 10 };
  const a = await open(tree, GH);
  const scan = await scanAll(a.session, { op: makeOp({ limits: small }) });
  const big = scan.items.find((i) => i.nativeId === 'file:big.md');
  assert.ok(big, 'an oversize page is listed, not dropped');
  const result = await readPage(a.session, scan.handle, big, 'big');
  assert.equal(result.kind, 'error');
  assert.equal(result.diagnostic.code, 'SOURCE_LIMIT_EXCEEDED');
  const b = await open(tree, GH);
  const budget = await scanAll(b.session, { op: makeOp({ limits: { ...small, maxPageBytes: 1 << 20, maxItems: 3 } }) });
  assert.equal(budget.items.length, 4, 'one more than maxItems is listed so the engine sees the budget exceeded');
  // The engine's own per-blob cap: the blob is listed but not stored; the connector reports the engine's code.
  const c = await open({ 'huge.md': page('huge', 'Huge', 'y'.repeat(3000)), 'ok.md': page('ok', 'Ok') }, GH, { maxBlobBytes: 2000 });
  const capped = await scanAll(c.session);
  const huge = await readPage(c.session, capped.handle, capped.items.find((i) => i.nativeId === 'file:huge.md'), 'huge');
  assert.equal(huge.kind, 'error');
  assert.equal(huge.diagnostic.code, 'SOURCE_LIMIT_EXCEEDED');
});

test('close is idempotent and refuses further use', async () => {
  const { session } = await open({ 'a.md': page('a1', 'A') }, GH);
  await scanAll(session);
  await session.close();
  await session.close();
  await assert.rejects(session.beginScan({ kind: 'all' }, makeOp()), /closed/);
});

test('cancellation (never retryable, aligned with the engine) and deadline (retryable): beginScan/listItems throw, readPage/readMedia return errors', async () => {
  const { session } = await open({ 'a.md': page('a1', 'A', '![i](i.png)'), 'i.png': PNG }, GH);
  const controller = new AbortController();
  controller.abort();
  const aborted = makeOp({ signal: controller.signal });
  await assert.rejects(session.beginScan({ kind: 'all' }, aborted), { code: 'SOURCE_CANCELLED', retryable: false });
  const { handle, items } = await scanAll(session);
  await readPage(session, handle, items[0]);
  await assert.rejects(session.listItems(handle.scanId, null, aborted), { code: 'SOURCE_CANCELLED', retryable: false });
  const page1 = ok(engineValidate.validatePageResult(await session.readPage({ scanId: handle.scanId, nativeId: 'a1', pageId: 'a1', expectedRevision: handle.revision }, aborted), { nativeId: 'a1', pageId: 'a1' }), 'readPage');
  assert.ok(page1.kind === 'error' && page1.diagnostic.code === 'SOURCE_CANCELLED' && page1.retryable === false && page1.diagnostic.retryable === false);
  const media = await readMedia(session, handle, 'a1', 'i.png', aborted);
  assert.ok(media.kind === 'error' && media.diagnostic.code === 'SOURCE_CANCELLED' && media.retryable === false);
  const check = await session.checkConnection(aborted);
  assert.deepEqual([check.ok, check.diagnostics[0].code, check.diagnostics[0].retryable], [false, 'SOURCE_CANCELLED', false]);
  const late = makeOp({ deadline: Date.now() - 1 });
  await assert.rejects(session.beginScan({ kind: 'all' }, late), { code: 'SOURCE_LIMIT_EXCEEDED' });
  const page2 = ok(engineValidate.validatePageResult(await session.readPage({ scanId: handle.scanId, nativeId: 'a1', pageId: 'a1', expectedRevision: handle.revision }, late), { nativeId: 'a1', pageId: 'a1' }), 'readPage');
  assert.ok(page2.kind === 'error' && page2.diagnostic.code === 'SOURCE_LIMIT_EXCEEDED' && page2.retryable === true);
});

test('a scoped scan past the item budget finds a page beyond the cutoff — never a false "missing" with a complete listing', async () => {
  const tree = {};
  for (let i = 0; i < 6; i += 1) tree[`p${i}.md`] = page(`page-${i}`, `Page ${i}`);
  const limits = { maxItems: 3, maxPageBytes: 1 << 20, maxMediaBytes: 1 << 20, maxRequests: 10 };
  // The reviewer's case: a fresh session, scope = the page after the cutoff.
  const a = await open(tree, GH);
  const scoped = await scanAll(a.session, { scope: { kind: 'items', nativeIds: ['page-5'] }, op: makeOp({ limits }) });
  assert.deepEqual(scoped.items.map((i) => i.nativeId), ['page-5']);
  assert.equal(scoped.batches.at(-1).complete, true);
  const found = await readPage(a.session, scoped.handle, scoped.items[0], 'page-5', makeOp({ limits }));
  assert.equal(found.kind, 'ready');
  assert.equal(found.document, 'p5.md');
  // The same session after an unscoped scan hit the budget (the index is shared): still found.
  const b = await open(tree, GH);
  const all = await scanAll(b.session, { op: makeOp({ limits }) });
  assert.equal(all.items.length, 4, 'unscoped: one more than maxItems, so the engine sees the budget exceeded');
  const later = await scanAll(b.session, { scope: { kind: 'items', nativeIds: ['page-5', 'page-4', 'gone'] }, op: makeOp({ limits }) });
  assert.deepEqual(later.items.map((i) => i.nativeId).sort(), ['page-4', 'page-5']);
  assert.equal((await readPage(b.session, later.handle, later.items.find((i) => i.nativeId === 'page-5'), 'page-5', makeOp({ limits }))).kind, 'ready');
  assert.equal((await readPage(b.session, later.handle, { nativeId: 'gone', revision: later.handle.revision }, 'gone')).kind, 'missing', 'only a page that really does not exist is missing');
});
