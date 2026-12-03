// Discovery rules confirmed by the owner (2026-10-19):
// - folder mode lists only documents found in the folder; mapped documents not
//   in it are left out (warned by checkConnection), an existing empty folder is
//   a complete empty discovery, and an unavailable folder is never "empty";
// - explicit document-list mode: a missing or inaccessible configured document
//   blocks the new snapshot, with distinct reasons (missing / forbidden / temporary).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPlugin } from './installed.js';
import { DOC_FAQ, DOC_GUIDE, DOC_MIME, FOLDER, doc, googleError, guideSettings, guideState, json, listAll, makeOp, ok, openSession, para, validators as v } from './helpers.js';

const PAGE_ID = 'getting-started-guides';

async function open(t, state, settings) {
  const ctx = await openSession({ plugin: createPlugin(), state, settings });
  t.after(() => ctx.session.close());
  return { ...ctx, op: makeOp(ctx.google.fetch).op };
}
const isListing = (req) => req.url.startsWith('https://www.googleapis.com/drive/v3/files?');
const isFileGet = (id) => (req) => req.url.startsWith(`https://www.googleapis.com/drive/v3/files/${id}?`);

// ---- folder mode

test('an existing empty folder is a successful, complete, empty discovery', async (t) => {
  const state = guideState();
  delete state.files[DOC_GUIDE];
  const { session, op } = await open(t, state, guideSettings());
  const scan = ok(v.validateScanHandle(await session.beginScan({ kind: 'all' }, op)), 'scan');
  const { items, batches } = await listAll(session, scan.scanId, op);
  assert.deepEqual(items, []);
  assert.equal(batches, 1, 'complete in one batch');
  const check = ok(v.validateConnectionResult(await session.checkConnection(op)), 'check');
  assert.equal(check.ok, true, 'an empty folder is not an error');
  assert.ok(check.diagnostics.some((d) => d.code === 'SOURCE_EMPTY_DISCOVERY' && d.severity === 'warning'));
});

test('folder with some mapped documents missing: only present documents are listed; the check warns per missing page', async (t) => {
  const state = guideState();
  const settings = guideSettings({ pages: [{ documentId: DOC_GUIDE, path: '/guides/getting-started' }, { documentId: DOC_FAQ, path: '/guides/faq' }] });
  const { session, op, google } = await open(t, state, settings);
  const scan = await session.beginScan({ kind: 'all' }, op);
  const { items } = await listAll(session, scan.scanId, op);
  assert.deepEqual(items.map((i) => i.nativeId), [DOC_GUIDE], 'the absent mapped document is left out, not listed as missing');
  assert.ok(!google.requests.some(isFileGet(DOC_FAQ)), 'no per-document probe of absent mapped documents during a sync');
  const page = ok(v.validatePageResult(await session.readPage({ scanId: scan.scanId, nativeId: DOC_GUIDE, pageId: PAGE_ID, expectedRevision: '41' }, op), { nativeId: DOC_GUIDE, pageId: PAGE_ID }), 'readPage');
  assert.equal(page.kind, 'ready');
  const check = ok(v.validateConnectionResult(await session.checkConnection(op)), 'check');
  assert.equal(check.ok, true);
  const warning = check.diagnostics.find((d) => d.nativeId === DOC_FAQ);
  assert.equal(warning?.code, 'SOURCE_ITEM_MISSING');
  assert.equal(warning?.severity, 'warning');
  assert.match(warning?.message ?? '', /\/guides\/faq/);
  assert.match(warning?.message ?? '', /published page stays/);
  // An item-scoped scan of the absent page lists nothing either.
  const scoped = await session.beginScan({ kind: 'items', nativeIds: [DOC_FAQ] }, op);
  assert.deepEqual((await listAll(session, scoped.scanId, op)).items, []);
});

test('an unavailable folder is never treated as empty: precise errors at scan and at the end of listing', async (t) => {
  const cases = [
    ['missing folder', (s) => delete s.files[FOLDER], 'SOURCE_UNAVAILABLE', false],
    ['not a folder', (s) => (s.files[FOLDER].mimeType = DOC_MIME), 'SOURCE_CONFIG_INVALID', false],
    ['trashed folder', (s) => (s.files[FOLDER].trashed = true), 'SOURCE_UNAVAILABLE', false],
    ['403', (s) => (s.fail = [(req) => (isFileGet(FOLDER)(req) ? googleError(403, 'insufficientFilePermissions') : undefined)]), 'SOURCE_FORBIDDEN', false],
    ['503', (s) => (s.fail = [(req) => (isFileGet(FOLDER)(req) ? googleError(503, 'backendError') : undefined)]), 'SOURCE_UNAVAILABLE', true],
    ['network', (s) => (s.fail = [(req) => { if (isFileGet(FOLDER)(req)) throw new Error('ECONNRESET'); }]), 'SOURCE_UNAVAILABLE', true],
  ];
  for (const [name, mutate, code, retryable] of cases) {
    const state = guideState();
    mutate(state);
    const { session, op } = await open(t, state, guideSettings());
    await assert.rejects(session.beginScan({ kind: 'all' }, op), (e) => e.code === code && e.retryable === retryable, name);
    const check = ok(v.validateConnectionResult(await session.checkConnection(op)), 'check');
    assert.equal(check.ok, false, name);
    assert.equal(check.diagnostics.at(-1)?.code, code, name);
  }
  // The folder disappears after beginScan while Drive answers the listing with no files: still an error.
  const state = guideState();
  const { session, op } = await open(t, state, guideSettings());
  const scan = await session.beginScan({ kind: 'all' }, op);
  delete state.files[FOLDER];
  state.fail = [(req) => (isListing(req) ? json(200, { files: [] }) : undefined)];
  await assert.rejects(listAll(session, scan.scanId, op), (e) => e.code === 'SOURCE_UNAVAILABLE');
  // Listing errors keep their code and are never an empty, complete batch.
  for (const [status, reason, code, retryable] of [[403, 'insufficientFilePermissions', 'SOURCE_FORBIDDEN', false], [500, 'backendError', 'SOURCE_UNAVAILABLE', true], [429, 'rateLimitExceeded', 'SOURCE_RATE_LIMITED', true]]) {
    const s2 = guideState();
    const opened = await open(t, s2, guideSettings());
    const scan2 = await opened.session.beginScan({ kind: 'all' }, opened.op);
    s2.fail = [(req) => (isListing(req) ? googleError(status, reason) : undefined)];
    await assert.rejects(opened.session.listItems(scan2.scanId, null, opened.op), (e) => e.code === code && e.retryable === retryable, String(status));
  }
});

test('a document that disappears between listing and readPage returns missing', async (t) => {
  for (const settings of [guideSettings(), { auth: 'service-account', pages: [{ documentId: DOC_GUIDE, path: '/guides/getting-started' }] }]) {
    const state = guideState();
    const { session, op } = await open(t, state, settings);
    const scan = await session.beginScan({ kind: 'all' }, op);
    const { items } = await listAll(session, scan.scanId, op);
    assert.equal(items.length, 1);
    delete state.files[DOC_GUIDE];
    delete state.docs[DOC_GUIDE];
    const page = ok(v.validatePageResult(await session.readPage({ scanId: scan.scanId, nativeId: DOC_GUIDE, pageId: PAGE_ID, expectedRevision: /** @type {any} */ (items[0]).revision }, op), { nativeId: DOC_GUIDE, pageId: PAGE_ID }), 'readPage');
    assert.equal(page.kind, 'missing');
    assert.equal(page.kind === 'missing' && page.diagnostic.code, 'SOURCE_ITEM_MISSING');
  }
});

// ---- explicit document-list mode

const listSettings = { auth: 'service-account', pages: [{ documentId: DOC_GUIDE, path: '/guides/getting-started' }, { documentId: DOC_FAQ, path: '/guides/faq' }] };
function listState() {
  const state = guideState();
  state.files[DOC_FAQ] = { name: 'FAQ', mimeType: DOC_MIME, version: '7', parents: ['anywhere00000000000'] };
  state.docs[DOC_FAQ] = doc(DOC_FAQ, 'FAQ', [para(['FAQ\n'], 'TITLE')]);
  return state;
}

test('explicit list: a missing (404) or trashed document is listed and read as missing — the snapshot cannot be selected', async (t) => {
  for (const mutate of [(s) => delete s.files[DOC_FAQ], (s) => (s.files[DOC_FAQ].trashed = true)]) {
    const state = listState();
    mutate(state);
    const { session, op } = await open(t, state, listSettings);
    const scan = await session.beginScan({ kind: 'all' }, op);
    const { items } = await listAll(session, scan.scanId, op);
    assert.deepEqual(items.find((i) => i.nativeId === DOC_FAQ)?.revision, null, 'the configured document is listed, never silently dropped');
    const page = ok(v.validatePageResult(await session.readPage({ scanId: scan.scanId, nativeId: DOC_FAQ, pageId: 'faq', expectedRevision: null }, op), { nativeId: DOC_FAQ, pageId: 'faq' }), 'readPage');
    // Not `ready`: the engine selects only when every item is ready (items are all-or-nothing).
    assert.equal(page.kind, 'missing');
    assert.equal(page.kind === 'missing' && page.diagnostic.code, 'SOURCE_ITEM_MISSING');
    const check = ok(v.validateConnectionResult(await session.checkConnection(op)), 'check');
    assert.equal(check.ok, false);
    assert.equal(check.diagnostics.find((d) => d.nativeId === DOC_FAQ)?.code, 'SOURCE_ITEM_MISSING');
  }
});

test('explicit list: access denied and temporary Google errors keep distinct codes, at listing and at readPage', async (t) => {
  const cases = [
    ['403', () => googleError(403, 'insufficientFilePermissions'), 'SOURCE_FORBIDDEN', false],
    ['500', () => googleError(500, 'backendError'), 'SOURCE_UNAVAILABLE', true],
    ['503', () => googleError(503, 'backendError'), 'SOURCE_UNAVAILABLE', true],
    ['429', () => googleError(429, 'rateLimitExceeded'), 'SOURCE_RATE_LIMITED', true],
    ['network', () => { throw new Error('ECONNRESET'); }, 'SOURCE_UNAVAILABLE', true],
  ];
  for (const [name, answer, code, retryable] of cases) {
    // At listing: the job fails with that code (never a complete listing without the document).
    const state = listState();
    const { session, op } = await open(t, state, listSettings);
    const scan = await session.beginScan({ kind: 'all' }, op);
    state.fail = [(req) => (isFileGet(DOC_FAQ)(req) ? answer() : undefined)];
    await assert.rejects(listAll(session, scan.scanId, op), (e) => e.code === code && e.retryable === retryable, `listing ${name}`);
    // At readPage: an error result with that code (not ready, not missing).
    const s2 = listState();
    const opened = await open(t, s2, listSettings);
    const scan2 = await opened.session.beginScan({ kind: 'all' }, opened.op);
    const listed = await listAll(opened.session, scan2.scanId, opened.op);
    s2.fail = [(req) => (isFileGet(DOC_FAQ)(req) ? answer() : undefined)];
    const page = ok(v.validatePageResult(await opened.session.readPage({ scanId: scan2.scanId, nativeId: DOC_FAQ, pageId: 'faq', expectedRevision: /** @type {any} */ (listed.items.find((i) => i.nativeId === DOC_FAQ)).revision }, opened.op), { nativeId: DOC_FAQ, pageId: 'faq' }), 'readPage');
    assert.equal(page.kind, 'error', name);
    assert.equal(page.kind === 'error' && page.diagnostic.code, code, name);
    assert.equal(page.kind === 'error' && page.retryable, retryable, name);
  }
});
