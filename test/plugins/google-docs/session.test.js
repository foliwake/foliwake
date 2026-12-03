// End-to-end through the plugin API against the fake Google: check → scan →
// list → readPage → readMedia, every result through the engine validators,
// the golden Markdown, media bytes, paths, pagination, scoping and identity.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { frontMatterId, imageReferences, isValidPageId } from 'foliwake/plugin-helpers';

import { createPlugin } from './installed.js';
import {
  DOC_FAQ, DOC_GUIDE, DOC_MIME, FOLDER, JPEG, PNG, URL_HERO, URL_PHOTO, engineValidate,
  doc, fixture, fixtureText, guideSettings, guideState, listAll, makeOp, ok, openSession, para, validators as v,
} from './helpers.js';

const PAGE_ID = 'getting-started-guides';

async function readGuide(t, { state = guideState(), settings = guideSettings() } = {}) {
  const plugin = createPlugin();
  const ctx = await openSession({ plugin, state, settings });
  t.after(() => ctx.session.close());
  const { op, logs } = makeOp(ctx.google.fetch);
  const scan = ok(v.validateScanHandle(await ctx.session.beginScan({ kind: 'all' }, op)), 'beginScan');
  const { items } = await listAll(ctx.session, scan.scanId, op);
  const item = items.find((i) => i.nativeId === DOC_GUIDE);
  assert.ok(item);
  const raw = await ctx.session.readPage({ scanId: scan.scanId, nativeId: item.nativeId, pageId: PAGE_ID, expectedRevision: item.revision }, op);
  const page = ok(v.validatePageResult(raw, { nativeId: item.nativeId, pageId: PAGE_ID }), 'readPage');
  return { ...ctx, op, logs, scan, items, page, state };
}

test('golden: the guide document converts to the expected Foliwake Markdown and location map', async (t) => {
  const { page, scan } = await readGuide(t);
  assert.equal(page.kind, 'ready');
  if (page.kind !== 'ready') return;
  assert.equal(new TextDecoder().decode(page.markdown), fixtureText('guide.expected.md'));
  assert.deepEqual(page.locations, fixture('guide.expected-locations.json'));
  assert.equal(scan.consistency, 'observed-current');
  assert.equal(scan.revision, null);
  assert.equal(scan.binding, `google-drive-folder:${FOLDER}`);
  assert.equal(page.revision, '41');
  assert.equal(page.normalizationVersion, 'google-docs/1');
  assert.equal(page.document, `${DOC_GUIDE}.md`);
  assert.deepEqual(page.diagnostics, []);
  // The engine's own helpers read the result as the engine will.
  assert.equal(frontMatterId(page.markdown), PAGE_ID);
  assert.ok(isValidPageId(frontMatterId(page.markdown)));
  const refs = imageReferences(page.markdown, page.document).map((r) => r.reference).sort();
  assert.deepEqual(refs, page.media.map((m) => m.name).sort(), 'every image reference is supplied as media and nothing else');
});

test('golden: the real engine page validator (validateGeneratedPage) accepts the page with its decoded images', async (t) => {
  const { page, session, scan } = await readGuide(t);
  if (page.kind !== 'ready') return assert.fail('ready expected');
  assert.deepEqual(await engineValidate(session, scan.scanId, DOC_GUIDE, page), []);
});

test('every line of the document maps to a native element; ranges are ordered and in bounds', async (t) => {
  const { page } = await readGuide(t);
  if (page.kind !== 'ready' || page.locations.kind !== 'ranges') return assert.fail('ranges expected');
  const lines = new TextDecoder().decode(page.markdown).split('\n').slice(0, -1);
  const covered = new Set();
  let previous = 0;
  for (const range of page.locations.ranges) {
    assert.ok(range.fromLine > previous && range.toLine <= lines.length);
    previous = range.toLine;
    for (let l = range.fromLine; l <= range.toLine; l += 1) covered.add(l);
    assert.equal(range.origin.kind, 'element');
    assert.equal(range.origin.kind === 'element' && range.origin.document, DOC_GUIDE);
  }
  lines.forEach((line, i) => {
    if (line !== '') assert.ok(covered.has(i + 1), `line ${i + 1} (${line}) has an origin`);
  });
});

test('media: exact acquired bytes, sniffed media types, page revision; no private URL anywhere', async (t) => {
  const { page, session, scan, op, google, logs, sessionLogs } = await readGuide(t);
  if (page.kind !== 'ready') return assert.fail('ready expected');
  assert.equal(page.media.length, 2);
  const before = google.requests.length;
  const results = [];
  for (const ref of page.media) {
    assert.ok(!ref.name.includes('..') && !ref.name.startsWith('/') && ref.name.split('/').slice(1).every((s) => !s.startsWith('.')), `safe name ${ref.name}`);
    const media = ok(v.validateMediaResult(await session.readMedia({ scanId: scan.scanId, nativeId: DOC_GUIDE, handle: ref.handle }, op)), 'readMedia');
    results.push([ref.name, media]);
  }
  assert.equal(google.requests.length, before, 'readMedia serves retained bytes: no second download');
  const jpg = results.find(([name]) => name.endsWith('.jpg'))?.[1];
  const png = results.find(([name]) => name.endsWith('.png'))?.[1];
  assert.ok(jpg?.kind === 'ready' && png?.kind === 'ready');
  assert.deepEqual(jpg.bytes, JPEG);
  assert.equal(jpg.mediaType, 'image/jpeg');
  assert.deepEqual(png.bytes, PNG);
  assert.equal(png.mediaType, 'image/png');
  assert.equal(jpg.revision, '41');
  // The capability URLs never leave the plugin.
  const everything = JSON.stringify({ page: { ...page, markdown: new TextDecoder().decode(page.markdown) }, logs, sessionLogs });
  for (const secret of ['googleusercontent', 'PRIVATEKEY', 'capability-PRIVATE', 'ya29.']) assert.ok(!everything.includes(secret), secret);
  // A handle of another page or an unknown handle is refused.
  const foreign = ok(v.validateMediaResult(await session.readMedia({ scanId: scan.scanId, nativeId: 'other', handle: /** @type {any} */ (page.media[0]).handle }, op)), 'readMedia');
  assert.equal(foreign.kind, 'error');
  const unknown = ok(v.validateMediaResult(await session.readMedia({ scanId: scan.scanId, nativeId: DOC_GUIDE, handle: '../../etc/passwd' }, op)), 'readMedia');
  assert.equal(unknown.kind === 'error' && unknown.diagnostic.code, 'SOURCE_INVALID_OUTPUT');
});

test('readMedia applies the operation media limit', async (t) => {
  const { page, session, scan } = await readGuide(t);
  if (page.kind !== 'ready') return assert.fail();
  const { op } = makeOp(async () => assert.fail('no fetch'), { limits: { maxItems: 10, maxPageBytes: 1 << 20, maxMediaBytes: 10, maxRequests: 10 } });
  const media = ok(v.validateMediaResult(await session.readMedia({ scanId: scan.scanId, nativeId: DOC_GUIDE, handle: /** @type {any} */ (page.media[0]).handle }, op)), 'readMedia');
  assert.equal(media.kind === 'error' && media.diagnostic.code, 'SOURCE_LIMIT_EXCEEDED');
});

test('checkConnection: read-only check, binding, target, warnings for unmapped documents', async (t) => {
  const state = guideState();
  state.files[DOC_FAQ] = { name: 'FAQ', mimeType: DOC_MIME, version: '7', parents: [FOLDER] };
  const { session, google } = await openSession({ plugin: createPlugin(), state, settings: guideSettings() });
  t.after(() => session.close());
  const { op } = makeOp(google.fetch);
  const result = ok(v.validateConnectionResult(await session.checkConnection(op)), 'checkConnection');
  assert.equal(result.ok, true);
  assert.equal(result.binding, `google-drive-folder:${FOLDER}`);
  assert.equal(result.target, `Google Drive folder ${FOLDER}`);
  assert.equal(result.revision, null);
  assert.ok(result.diagnostics.some((d) => d.severity === 'warning' && /1 document/.test(d.message)));
  assert.ok(google.requests.every((r) => r.method === 'GET' || r.url === 'https://oauth2.googleapis.com/token'), 'only GETs plus the token POST');
});

test('pagination: every folder page is listed once, with opaque cursors and stable native IDs', async (t) => {
  const state = guideState({ listPageSize: 2 });
  const pages = [{ documentId: DOC_GUIDE, path: '/guides/getting-started' }];
  for (let i = 0; i < 7; i += 1) {
    const id = `1PagedDoc${String(i).padStart(2, '0')}XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX`;
    state.files[id] = { name: `Doc ${i}`, mimeType: DOC_MIME, version: String(100 + i), parents: [FOLDER] };
    state.docs[id] = doc(id, `Doc ${i}`, [para([`Doc ${i}\n`], 'TITLE')]);
    pages.push({ documentId: id, path: `/guides/doc-${i}` });
  }
  const settings = guideSettings({ pages });
  const { session, google } = await openSession({ plugin: createPlugin(), state, settings });
  t.after(() => session.close());
  const { op } = makeOp(google.fetch);
  const scan = await session.beginScan({ kind: 'all' }, op);
  const { items, batches } = await listAll(session, scan.scanId, op);
  assert.ok(batches >= 4, `paginated (${batches} batches)`);
  assert.equal(items.length, 8);
  assert.equal(new Set(items.map((i) => i.nativeId)).size, 8, 'no duplicates');
  assert.deepEqual(new Set(items.map((i) => i.nativeId)), new Set(pages.map((p) => p.documentId)));
  // Replaying a cursor returns the same batch (an engine retry is safe).
  const first = await session.listItems(scan.scanId, null, op);
  assert.ok(first.next);
  const again = await session.listItems(scan.scanId, first.next, op);
  const replay = await session.listItems(scan.scanId, first.next, op);
  assert.deepEqual(replay, again);
  assert.ok(!JSON.stringify(first).includes('tok-'), 'Drive page tokens stay inside the plugin');
  await assert.rejects(session.listItems(scan.scanId, 'forged-cursor', op), /invalid cursor/);
  // A fresh scan yields the same identities (restart stability).
  const scan2 = await session.beginScan({ kind: 'all' }, op);
  const second = await listAll(session, scan2.scanId, op);
  assert.deepEqual(second.items.map((i) => i.nativeId).sort(), items.map((i) => i.nativeId).sort());
});

test('a document listed twice with different versions during pagination is SOURCE_CHANGED, never a duplicate', async (t) => {
  const state = guideState({ listPageSize: 1 });
  state.files[DOC_FAQ] = { name: 'FAQ', mimeType: DOC_MIME, version: '7', parents: [FOLDER] };
  const settings = guideSettings({ pages: [{ documentId: DOC_GUIDE, path: '/a' }, { documentId: DOC_FAQ, path: '/b' }] });
  const { session, google } = await openSession({ plugin: createPlugin(), state, settings });
  t.after(() => session.close());
  // The second page repeats the first document with a new version (Drive results shift when files change).
  state.fail = [(req) => {
    if (!req.url.includes('pageToken=tok-1')) return undefined;
    return new Response(JSON.stringify({ files: [{ id: DOC_GUIDE, name: 'x', mimeType: DOC_MIME, version: '42', parents: [FOLDER] }] }), { status: 200 });
  }];
  const { op } = makeOp(google.fetch);
  const scan = await session.beginScan({ kind: 'all' }, op);
  const first = await session.listItems(scan.scanId, null, op);
  await assert.rejects(session.listItems(scan.scanId, first.next, op), (e) => e.code === 'SOURCE_CHANGED' && e.retryable === true);
});

test('item-scoped scan reads only the requested documents', async (t) => {
  const state = guideState();
  state.files[DOC_FAQ] = { name: 'FAQ', mimeType: DOC_MIME, version: '7', parents: [FOLDER] };
  const settings = guideSettings({ pages: [{ documentId: DOC_GUIDE, path: '/a' }, { documentId: DOC_FAQ, path: '/b' }] });
  const { session, google } = await openSession({ plugin: createPlugin(), state, settings });
  t.after(() => session.close());
  const { op } = makeOp(google.fetch);
  const scan = await session.beginScan({ kind: 'items', nativeIds: [DOC_FAQ] }, op);
  const { items } = await listAll(session, scan.scanId, op);
  assert.deepEqual(items, [{ nativeId: DOC_FAQ, revision: '7', title: 'FAQ' }]);
  assert.ok(!google.requests.some((r) => r.url.includes('drive/v3/files?')), 'no folder listing for a scoped scan');
});

test('documents-only mode: explicit document set, binding from the set, missing documents reported', async (t) => {
  const state = guideState();
  const missingId = '1GoneDocZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ';
  const settings = { auth: 'service-account', pages: [{ documentId: DOC_GUIDE, path: '/a' }, { documentId: missingId, path: '/b' }] };
  const { session, google, sa } = await openSession({ plugin: createPlugin(), state, settings });
  t.after(() => session.close());
  const { op } = makeOp(google.fetch);
  const check = ok(v.validateConnectionResult(await session.checkConnection(op)), 'checkConnection');
  assert.equal(check.ok, false);
  assert.ok(check.diagnostics.some((d) => d.nativeId === missingId && d.code === 'SOURCE_ITEM_MISSING'));
  const scan = ok(v.validateScanHandle(await session.beginScan({ kind: 'all' }, op)), 'scan');
  assert.match(String(scan.binding), /^google-docs-set:[0-9a-f]{32}$/);
  // The binding is independent of order and of tab/path mapping, but changes with the set.
  const { session: s2 } = await openSession({ plugin: createPlugin(), state, sa, settings: { ...settings, pages: [...settings.pages].reverse().map((p) => ({ ...p, path: `${p.path}x` })) } });
  const scan2 = await s2.beginScan({ kind: 'all' }, op);
  assert.equal(scan2.binding, scan.binding);
  const { items } = await listAll(session, scan.scanId, op);
  assert.deepEqual(items.map((i) => [i.nativeId, i.revision]), [[DOC_GUIDE, '41'], [missingId, null]]);
  const gone = ok(v.validatePageResult(await session.readPage({ scanId: scan.scanId, nativeId: missingId, pageId: 'b', expectedRevision: null }, op), { nativeId: missingId, pageId: 'b' }), 'readPage');
  assert.equal(gone.kind, 'missing');
  assert.equal(gone.kind === 'missing' && gone.diagnostic.code, 'SOURCE_ITEM_MISSING');
});

test('unmapped documents in the folder: error (default) or ignore', async (t) => {
  const state = guideState();
  state.files[DOC_FAQ] = { name: 'FAQ', mimeType: DOC_MIME, version: '7', parents: [FOLDER] };
  for (const policy of ['error', 'ignore']) {
    const settings = guideSettings(policy === 'ignore' ? { unmappedDocuments: 'ignore' } : {});
    const { session, google } = await openSession({ plugin: createPlugin(), state, settings });
    t.after(() => session.close());
    const { op } = makeOp(google.fetch);
    const scan = await session.beginScan({ kind: 'all' }, op);
    const { items } = await listAll(session, scan.scanId, op);
    if (policy === 'ignore') {
      assert.deepEqual(items.map((i) => i.nativeId), [DOC_GUIDE]);
      continue;
    }
    assert.deepEqual(items.map((i) => i.nativeId).sort(), [DOC_FAQ, DOC_GUIDE].sort());
    const page = ok(v.validatePageResult(await session.readPage({ scanId: scan.scanId, nativeId: DOC_FAQ, pageId: 'faq', expectedRevision: '7' }, op), { nativeId: DOC_FAQ, pageId: 'faq' }), 'readPage');
    assert.equal(page.kind === 'error' && page.diagnostic.code, 'SOURCE_CONFIG_INVALID');
    assert.equal(page.kind === 'error' && page.retryable, false);
  }
});

test('a mapped document moved out of the folder or trashed after listing is an explicit missing result', async (t) => {
  const state = guideState();
  const plugin = createPlugin();
  const { session, google } = await openSession({ plugin, state, settings: guideSettings() });
  t.after(() => session.close());
  const { op } = makeOp(google.fetch);
  const scan = await session.beginScan({ kind: 'all' }, op);
  const { items } = await listAll(session, scan.scanId, op);
  state.files[DOC_GUIDE] = { ...state.files[DOC_GUIDE], parents: ['elsewhere0000000000'] };
  const moved = await session.readPage({ scanId: scan.scanId, nativeId: DOC_GUIDE, pageId: PAGE_ID, expectedRevision: /** @type {any} */ (items[0]).revision }, op);
  assert.equal(ok(v.validatePageResult(moved, { nativeId: DOC_GUIDE, pageId: PAGE_ID }), 'readPage').kind, 'missing');
  state.files[DOC_GUIDE] = { ...state.files[DOC_GUIDE], parents: [FOLDER], trashed: true };
  const trashed = await session.readPage({ scanId: scan.scanId, nativeId: DOC_GUIDE, pageId: PAGE_ID, expectedRevision: '41' }, op);
  assert.equal(ok(v.validatePageResult(trashed, { nativeId: DOC_GUIDE, pageId: PAGE_ID }), 'readPage').kind, 'missing');
  // A new listing no longer finds it in the folder: it is left out (not listed as missing).
  const scan2 = await session.beginScan({ kind: 'all' }, op);
  const again = await listAll(session, scan2.scanId, op);
  assert.deepEqual(again.items, []);
});

test('identity: the native ID is the document ID (plus #tab when mapped), independent of title, path and order', async (t) => {
  const state = guideState();
  const { session, google, sa } = await openSession({ plugin: createPlugin(), state, settings: guideSettings() });
  t.after(() => session.close());
  const { op } = makeOp(google.fetch);
  const scan = await session.beginScan({ kind: 'all' }, op);
  const before = (await listAll(session, scan.scanId, op)).items.map((i) => i.nativeId);
  state.files[DOC_GUIDE] = { ...state.files[DOC_GUIDE], name: 'Renamed document', version: '50' };
  const { session: renamed } = await openSession({ plugin: createPlugin(), state, sa, settings: guideSettings({ pages: [{ documentId: DOC_GUIDE, path: '/guides/new-path', title: 'New title' }] }) });
  const scan2 = await renamed.beginScan({ kind: 'all' }, op);
  const after = (await listAll(renamed, scan2.scanId, op)).items.map((i) => i.nativeId);
  assert.deepEqual(after, before);
  assert.deepEqual(before, [DOC_GUIDE]);
});

test('logger and every result carry no credential, token or private URL (service account)', async (t) => {
  const { page, session, scan, op, logs, sessionLogs, sa, google, registered } = await readGuide(t);
  assert.ok(registered.has(String(google.token())), 'the access token was registered with the engine');
  assert.equal(registered.size, 2, 'the signed assertion and the access token');
  const check = await session.checkConnection(op);
  const media = page.kind === 'ready' ? await Promise.all(page.media.map((m) => session.readMedia({ scanId: scan.scanId, nativeId: DOC_GUIDE, handle: m.handle }, op))) : [];
  const dump = JSON.stringify({ page: page.kind === 'ready' ? { ...page, markdown: new TextDecoder().decode(page.markdown) } : page, check, scan, media: media.map((m) => ({ ...m, bytes: undefined })), logs, sessionLogs });
  const secrets = [sa.json, sa.key.private_key, sa.key.private_key_id, ...sa.key.private_key.split('\n').filter((l) => l.length > 40), String(google.token()), 'PRIVATEKEY'];
  for (const secret of secrets) assert.ok(!dump.includes(secret), 'no secret in results or logs');
  // The key's own token_uri is never contacted.
  assert.ok(!google.requests.some((r) => r.url.includes('attacker.invalid')));
});

test('scope: files outside the selection (other types, subfolders, unselected tabs) never interfere', async (t) => {
  const state = guideState();
  const SUB = 'subfolder000000000000AA';
  const NESTED = '1NestedDocNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNN';
  state.files['1PdfFilePPPPPPPPPPPPPPPPPPPPPPPPPPPP'] = { name: 'manual.pdf', mimeType: 'application/pdf', version: '1', parents: [FOLDER] };
  state.files['1ShortcutSSSSSSSSSSSSSSSSSSSSSSSSSSS'] = { name: 'link', mimeType: 'application/vnd.google-apps.shortcut', version: '1', parents: [FOLDER] };
  state.files[SUB] = { name: 'Sub', mimeType: 'application/vnd.google-apps.folder', version: '1', parents: [FOLDER] };
  state.files[NESTED] = { name: 'Nested', mimeType: DOC_MIME, version: '1', parents: [SUB] };
  state.docs[NESTED] = doc(NESTED, 'Nested', [para(['E', { equation: {} }, '\n'])]);
  // An unselected tab of the mapped document holds unsupported content.
  const guide = state.docs[DOC_GUIDE];
  guide.tabs.push({ tabProperties: { tabId: 't.other', title: 'Scratch', index: 1 }, documentTab: { body: { content: [para(['x', { equation: {} }, '\n'])] } } });
  const settings = guideSettings({ pages: [{ documentId: DOC_GUIDE, tabId: 't.0', path: '/guides/getting-started' }] });
  const { session, google } = await openSession({ plugin: createPlugin(), state, settings });
  t.after(() => session.close());
  const { op } = makeOp(google.fetch);
  const scan = await session.beginScan({ kind: 'all' }, op);
  const { items } = await listAll(session, scan.scanId, op);
  assert.deepEqual(items.map((i) => i.nativeId), [`${DOC_GUIDE}#t.0`]);
  const page = ok(v.validatePageResult(await session.readPage({ scanId: scan.scanId, nativeId: `${DOC_GUIDE}#t.0`, pageId: PAGE_ID, expectedRevision: '41' }, op), { nativeId: `${DOC_GUIDE}#t.0`, pageId: PAGE_ID }), 'readPage');
  assert.equal(page.kind, 'ready');
  assert.ok(!google.requests.some((r) => r.url.includes(NESTED)), 'nothing outside the folder is read');
});
