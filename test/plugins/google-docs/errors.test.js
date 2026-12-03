// Observed-current change detection, access errors, rate limits, cancellation,
// budgets and credential redaction.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPlugin } from './installed.js';
import { DOC_GUIDE, FOLDER, SCOPES, URL_HERO, googleError, guideSettings, guideState, json, listAll, makeOp, ok, openSession, validators as v } from './helpers.js';

const PAGE_ID = 'getting-started-guides';

async function listed(t, { state = guideState(), settings = guideSettings(), credentials } = {}) {
  const ctx = await openSession({ plugin: createPlugin(), state, settings, ...(credentials ? { credentials } : {}) });
  t.after(() => ctx.session.close());
  const { op, controller } = makeOp(ctx.google.fetch);
  const scan = await ctx.session.beginScan({ kind: 'all' }, op);
  const { items } = await listAll(ctx.session, scan.scanId, op);
  return { ...ctx, op, controller, scan, items, state };
}
const read = async (ctx, op = ctx.op, expectedRevision = '41') =>
  ok(v.validatePageResult(await ctx.session.readPage({ scanId: ctx.scan.scanId, nativeId: DOC_GUIDE, pageId: PAGE_ID, expectedRevision }, op), { nativeId: DOC_GUIDE, pageId: PAGE_ID }), 'readPage');
const errorOf = (page) => (page.kind === 'error' ? page : assert.fail(`error expected, got ${page.kind}`));

test('observed-current: a document edited after listing is SOURCE_CHANGED (never relabelled)', async (t) => {
  const ctx = await listed(t);
  ctx.state.files[DOC_GUIDE].version = '42';
  const page = errorOf(await read(ctx));
  assert.equal(page.diagnostic.code, 'SOURCE_CHANGED');
  assert.equal(page.retryable, true);
});

test('observed-current: an edit while the document and its images are read is SOURCE_CHANGED; nothing is retained', async (t) => {
  const ctx = await listed(t);
  // The author edits the document while an image downloads.
  ctx.state.onRequest = (req) => {
    if (req.url === URL_HERO) ctx.state.files[DOC_GUIDE].version = '43';
  };
  const page = errorOf(await read(ctx));
  assert.equal(page.diagnostic.code, 'SOURCE_CHANGED');
  assert.match(page.diagnostic.message, /changed while it was read/);
  // No media handle of the failed read is served.
  const media = ok(v.validateMediaResult(await ctx.session.readMedia({ scanId: ctx.scan.scanId, nativeId: DOC_GUIDE, handle: 'img_anything' }, ctx.op)), 'readMedia');
  assert.equal(media.kind, 'error');
  // After the edit settles, a new scan reads the new version consistently.
  ctx.state.onRequest = undefined;
  const scan2 = await ctx.session.beginScan({ kind: 'all' }, ctx.op);
  const { items } = await listAll(ctx.session, scan2.scanId, ctx.op);
  assert.equal(items[0]?.revision, '43');
  const again = ok(v.validatePageResult(await ctx.session.readPage({ scanId: scan2.scanId, nativeId: DOC_GUIDE, pageId: PAGE_ID, expectedRevision: '43' }, ctx.op), { nativeId: DOC_GUIDE, pageId: PAGE_ID }), 'readPage');
  assert.equal(again.kind === 'ready' && again.revision, '43');
});

test('every page and media revision equals the listed revision', async (t) => {
  const ctx = await listed(t);
  const page = await read(ctx);
  assert.ok(page.kind === 'ready');
  if (page.kind !== 'ready') return;
  assert.equal(page.revision, ctx.items[0]?.revision);
  for (const ref of page.media) {
    const m = await ctx.session.readMedia({ scanId: ctx.scan.scanId, nativeId: DOC_GUIDE, handle: ref.handle }, ctx.op);
    assert.equal(m.kind === 'ready' && m.revision, ctx.items[0]?.revision);
  }
});

test('access errors map to contract codes; provider messages are never forwarded', async (t) => {
  const cases = [
    [401, 'authError', 'SOURCE_UNAUTHORIZED', false],
    [403, 'insufficientFilePermissions', 'SOURCE_FORBIDDEN', false],
    [403, 'rateLimitExceeded', 'SOURCE_RATE_LIMITED', true],
    [403, 'userRateLimitExceeded', 'SOURCE_RATE_LIMITED', true],
    [403, 'dailyLimitExceeded', 'SOURCE_RATE_LIMITED', false],
    [429, 'rateLimitExceeded', 'SOURCE_RATE_LIMITED', true],
    [500, 'backendError', 'SOURCE_UNAVAILABLE', true],
    [503, 'backendError', 'SOURCE_UNAVAILABLE', true],
  ];
  for (const [status, reason, code, retryable] of cases) {
    const ctx = await listed(t);
    ctx.state.fail = [(req) => (req.url.startsWith('https://docs.googleapis.com/') ? googleError(status, reason, status === 429 ? { 'retry-after': '7' } : {}) : undefined)];
    const page = errorOf(await read(ctx));
    assert.equal(page.diagnostic.code, code, `${status} ${reason}`);
    assert.equal(page.retryable, retryable, `${status} ${reason} retryable`);
    assert.ok(!page.diagnostic.message.includes('SECRET-PROVIDER-MESSAGE') && !page.diagnostic.message.includes('provider detail'));
    assert.ok(!page.diagnostic.message.includes('https://'), 'no URL in messages');
    if (status === 429) assert.equal(page.retryAfterMs, 7000);
    else if (code === 'SOURCE_RATE_LIMITED' && retryable) assert.ok(Number(page.retryAfterMs) > 0, 'a default retry-after hint');
  }
});

test('Retry-After as an HTTP date is honoured (never capped)', async (t) => {
  const ctx = await listed(t);
  const when = new Date(Date.now() + 120_000).toUTCString();
  ctx.state.fail = [(req) => (req.url.startsWith('https://docs.googleapis.com/') ? googleError(429, 'rateLimitExceeded', { 'retry-after': when }) : undefined)];
  const page = errorOf(await read(ctx));
  assert.ok(Number(page.retryAfterMs) > 100_000 && Number(page.retryAfterMs) <= 121_000);
});

test('a 401 refreshes the access token once, then succeeds; a second 401 is SOURCE_UNAUTHORIZED', async (t) => {
  const ctx = await listed(t);
  let rejections = 1;
  ctx.state.fail = [(req) => (req.url.startsWith('https://docs.googleapis.com/') && rejections-- > 0 ? googleError(401, 'authError') : undefined)];
  const before = ctx.google.tokenCount();
  assert.equal((await read(ctx)).kind, 'ready');
  assert.equal(ctx.google.tokenCount(), before + 1, 'one new token');
  ctx.state.fail = [(req) => (req.url.startsWith('https://docs.googleapis.com/') ? googleError(401, 'authError') : undefined)];
  const page = errorOf(await read(ctx));
  assert.equal(page.diagnostic.code, 'SOURCE_UNAUTHORIZED');
});

test('beginScan fails visibly (never an empty scan) for a missing, foreign or unauthorized folder', async (t) => {
  for (const [mutate, code] of [
    [(s) => delete s.files[FOLDER], 'SOURCE_UNAVAILABLE'],
    [(s) => (s.files[FOLDER].mimeType = 'application/vnd.google-apps.document'), 'SOURCE_CONFIG_INVALID'],
    [(s) => (s.fail = [(req) => (req.url.includes('/drive/v3/files/') ? googleError(403, 'forbidden') : undefined)]), 'SOURCE_FORBIDDEN'],
  ]) {
    const state = guideState();
    mutate(state);
    const { session, google } = await openSession({ plugin: createPlugin(), state, settings: guideSettings() });
    t.after(() => session.close());
    const { op } = makeOp(google.fetch);
    await assert.rejects(session.beginScan({ kind: 'all' }, op), (e) => e.code === code && !String(e.message).includes('https://'));
    const check = ok(v.validateConnectionResult(await session.checkConnection(op)), 'checkConnection');
    assert.equal(check.ok, false);
    assert.equal(check.diagnostics.at(-1)?.code, code);
  }
});

test('listing: rate limits and incomplete Drive searches throw explicit errors, never complete with fewer items', async (t) => {
  const state = guideState();
  const { session, google } = await openSession({ plugin: createPlugin(), state, settings: guideSettings() });
  t.after(() => session.close());
  const { op } = makeOp(google.fetch);
  const scan = await session.beginScan({ kind: 'all' }, op);
  state.fail = [(req) => (req.url.includes('drive/v3/files?') ? googleError(429, 'rateLimitExceeded', { 'retry-after': '3' }) : undefined)];
  await assert.rejects(session.listItems(scan.scanId, null, op), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryable === true && e.retryAfterMs === 3000);
  state.fail = [(req) => (req.url.includes('drive/v3/files?') ? json(200, { files: [], incompleteSearch: true }) : undefined)];
  await assert.rejects(session.listItems(scan.scanId, null, op), (e) => e.code === 'SOURCE_UNAVAILABLE');
});

test('cancellation: an aborted operation stops before the next request and during a pending one', async (t) => {
  const ctx = await listed(t);
  ctx.controller.abort();
  const page = errorOf(await read(ctx));
  assert.equal(page.diagnostic.code, 'SOURCE_CANCELLED');
  // Abort while a request hangs: the read returns promptly with SOURCE_CANCELLED.
  const hanging = makeOp(async (url, init) => (url.startsWith('https://docs.googleapis.com/') ? new Promise(() => {}) : ctx.google.fetch(url, init)));
  setTimeout(() => hanging.controller.abort(), 20);
  const started = Date.now();
  const cancelled = errorOf(await read(ctx, hanging.op));
  assert.equal(cancelled.diagnostic.code, 'SOURCE_CANCELLED');
  assert.ok(Date.now() - started < 5000);
  // listItems and beginScan stop too.
  const aborted = makeOp(ctx.google.fetch);
  aborted.controller.abort();
  await assert.rejects(ctx.session.beginScan({ kind: 'all' }, aborted.op), (e) => e.code === 'SOURCE_CANCELLED');
});

test('deadline: a passed or reached deadline ends the operation with SOURCE_LIMIT_EXCEEDED', async (t) => {
  const ctx = await listed(t);
  const past = makeOp(ctx.google.fetch, { deadline: Date.now() - 1 });
  assert.equal(errorOf(await read(ctx, past.op)).diagnostic.code, 'SOURCE_LIMIT_EXCEEDED');
  const slow = makeOp(async (url, init) => (url.startsWith('https://docs.googleapis.com/') ? new Promise(() => {}) : ctx.google.fetch(url, init)), { deadline: Date.now() + 50 });
  const page = errorOf(await read(ctx, slow.op));
  assert.equal(page.diagnostic.code, 'SOURCE_LIMIT_EXCEEDED');
  assert.equal(page.retryable, true);
});

test('budgets: maxRequests and maxItems are enforced by the plugin', async (t) => {
  const ctx = await listed(t);
  const few = makeOp(ctx.google.fetch, { limits: { maxItems: 100, maxPageBytes: 1 << 20, maxMediaBytes: 1 << 20, maxRequests: 3 } });
  const page = errorOf(await read(ctx, few.op));
  assert.equal(page.diagnostic.code, 'SOURCE_LIMIT_EXCEEDED');
  assert.ok(ctx.google.requests.length > 0);
  const state = guideState();
  const pages = [{ documentId: DOC_GUIDE, path: '/a' }];
  for (let i = 0; i < 3; i += 1) {
    const id = `1MoreDoc${i}YYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYY`;
    state.files[id] = { name: `d${i}`, mimeType: 'application/vnd.google-apps.document', version: '1', parents: [FOLDER] };
    pages.push({ documentId: id, path: `/d${i}` });
  }
  const { session, google } = await openSession({ plugin: createPlugin(), state, settings: guideSettings({ pages }) });
  t.after(() => session.close());
  const { op } = makeOp(google.fetch, { limits: { maxItems: 2, maxPageBytes: 1 << 20, maxMediaBytes: 1 << 20, maxRequests: 100 } });
  const scan = await session.beginScan({ kind: 'all' }, op);
  await assert.rejects(listAll(session, scan.scanId, op), (e) => e.code === 'SOURCE_LIMIT_EXCEEDED');
});

test('service account: missing or malformed key is a configuration error, not a crash', async (t) => {
  for (const credentials of [{}, { serviceAccountKey: 'not json' }, { serviceAccountKey: JSON.stringify({ client_email: 'a@b', private_key: 'garbage' }) }]) {
    const { session, google } = await openSession({ plugin: createPlugin(), state: guideState(), settings: guideSettings(), credentials });
    t.after(() => session.close());
    const { op } = makeOp(google.fetch);
    const check = ok(v.validateConnectionResult(await session.checkConnection(op)), 'checkConnection');
    assert.equal(check.ok, false);
    assert.equal(check.diagnostics[0]?.code, 'SOURCE_CONFIG_INVALID');
    assert.equal(google.requests.length, 0, 'no request without usable credentials');
  }
});

test('service account: a refused assertion is SOURCE_UNAUTHORIZED without the provider description', async (t) => {
  const state = guideState({ fail: [(req) => (req.url === 'https://oauth2.googleapis.com/token' ? json(400, { error: 'invalid_grant', error_description: 'SECRET-DETAIL Invalid JWT Signature.' }) : undefined)] });
  const { session, google } = await openSession({ plugin: createPlugin(), state, settings: guideSettings() });
  t.after(() => session.close());
  const { op } = makeOp(google.fetch);
  const check = ok(v.validateConnectionResult(await session.checkConnection(op)), 'checkConnection');
  assert.equal(check.diagnostics[0]?.code, 'SOURCE_UNAUTHORIZED');
  assert.match(check.diagnostics[0]?.message ?? '', /invalid_grant/);
  assert.ok(!JSON.stringify(check).includes('SECRET-DETAIL'));
  const tokenRequests = google.requests.filter((r) => r.url === 'https://oauth2.googleapis.com/token');
  assert.equal(tokenRequests.length, 1, 'POST is not retried');
});

const OAUTH = { oauthClientId: 'fixture-client.apps.googleusercontent.com', oauthClientSecret: 'GOCSPX-fixture-client-secret-0001', oauthRefreshToken: '1//fixture-refresh-token-0000000000000001' };

test('OAuth refresh token: read-only grant works; credentials never appear in results or logs', async (t) => {
  const state = guideState({ refreshToken: OAUTH.oauthRefreshToken, clientId: OAUTH.oauthClientId });
  const settings = guideSettings({ auth: 'oauth-refresh-token' });
  const ctx = await listed(t, { state, settings, credentials: OAUTH });
  const page = await read(ctx);
  assert.equal(page.kind, 'ready');
  const form = new URLSearchParams(ctx.google.requests.find((r) => r.url === 'https://oauth2.googleapis.com/token')?.body ?? '');
  assert.equal(form.get('grant_type'), 'refresh_token');
  const dump = JSON.stringify({ page: page.kind === 'ready' ? { ...page, markdown: new TextDecoder().decode(page.markdown) } : page, logs: ctx.sessionLogs, items: ctx.items, scan: ctx.scan });
  for (const secret of [...Object.values(OAUTH), String(ctx.google.token())]) assert.ok(!dump.includes(secret));
});

test('OAuth refresh token: a write-capable grant, an unstated scope set or a revoked token is refused', async (t) => {
  for (const [grantedScope, code] of [
    [`${SCOPES} https://www.googleapis.com/auth/drive`, 'SOURCE_FORBIDDEN'],
    ['https://www.googleapis.com/auth/documents', 'SOURCE_FORBIDDEN'],
    ['https://www.googleapis.com/auth/drive.metadata.readonly', 'SOURCE_FORBIDDEN'],
  ]) {
    const state = guideState({ refreshToken: OAUTH.oauthRefreshToken, clientId: OAUTH.oauthClientId, grantedScope });
    const { session, google } = await openSession({ plugin: createPlugin(), state, settings: guideSettings({ auth: 'oauth-refresh-token' }), credentials: OAUTH });
    t.after(() => session.close());
    const { op } = makeOp(google.fetch);
    const check = ok(v.validateConnectionResult(await session.checkConnection(op)), 'checkConnection');
    assert.equal(check.ok, false);
    assert.equal(check.diagnostics[0]?.code, code, grantedScope);
    assert.ok(!google.requests.some((r) => r.url.includes('drive/v3') || r.url.includes('docs.googleapis')), 'no API call with a refused token');
  }
  const revoked = guideState({ refreshToken: 'another', clientId: OAUTH.oauthClientId });
  const { session, google } = await openSession({ plugin: createPlugin(), state: revoked, settings: guideSettings({ auth: 'oauth-refresh-token' }), credentials: OAUTH });
  t.after(() => session.close());
  const { op } = makeOp(google.fetch);
  await assert.rejects(session.beginScan({ kind: 'all' }, op), (e) => e.code === 'SOURCE_UNAUTHORIZED' && !String(e.message).includes('SECRET-DETAIL'));
  const missing = await openSession({ plugin: createPlugin(), state: revoked, settings: guideSettings({ auth: 'oauth-refresh-token' }), credentials: { oauthClientId: 'x' } });
  t.after(() => missing.session.close());
  await assert.rejects(missing.session.beginScan({ kind: 'all' }, makeOp(missing.google.fetch).op), (e) => e.code === 'SOURCE_CONFIG_INVALID' && /oauthRefreshToken/.test(e.message));
});

test('a credential value that appears in a document is SOURCE_INVALID_OUTPUT, never output', async (t) => {
  const state = guideState({ refreshToken: OAUTH.oauthRefreshToken, clientId: OAUTH.oauthClientId });
  const tab = state.docs[DOC_GUIDE].tabs[0].documentTab;
  tab.body.content.push({ paragraph: { elements: [{ textRun: { content: `oops ${OAUTH.oauthRefreshToken}\n` } }], paragraphStyle: { namedStyleType: 'NORMAL_TEXT' } } });
  const ctx = await listed(t, { state, settings: guideSettings({ auth: 'oauth-refresh-token' }), credentials: OAUTH });
  const page = errorOf(await read(ctx));
  assert.equal(page.diagnostic.code, 'SOURCE_INVALID_OUTPUT');
  assert.ok(!JSON.stringify(page).includes(OAUTH.oauthRefreshToken));
});

test('every request uses an approved method; API calls carry the bearer token, image calls do not', async (t) => {
  const ctx = await listed(t);
  await read(ctx);
  for (const r of ctx.google.requests) {
    if (r.url === 'https://oauth2.googleapis.com/token') assert.equal(r.method, 'POST');
    else assert.equal(r.method, 'GET');
    if (r.url.includes('googleusercontent.com')) assert.equal(r.headers.authorization, undefined);
    else if (r.url.startsWith('https://www.googleapis.com/') || r.url.startsWith('https://docs.googleapis.com/')) assert.match(r.headers.authorization, /^Bearer /);
    assert.ok(!/\b(PATCH|PUT|DELETE)\b/.test(r.method));
    assert.ok(!r.url.includes(':batchUpdate'), 'never edits documents');
  }
});
