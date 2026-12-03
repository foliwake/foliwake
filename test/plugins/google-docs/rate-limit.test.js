// Rate limits at the plugin boundary (GAQ-11, GAQ-14), with a fake op.fetch
// and a recording op.reportRateLimit: which Google answers are throttling
// (bounded parse of the documented reason fields), that a report is tied to
// exactly the response op.fetch returned, that every other 403 stays an
// access error, that the server's wait is passed on unchanged (never capped),
// and that an engine block (op.fetch throwing SOURCE_RATE_LIMITED with
// retryAfterMs) passes through unchanged. The same paths through the real
// engine and ledger are in ledger.test.js.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPlugin, http } from './installed.js';
import { DEFAULT_RATE_LIMIT_BACKOFF_MS as DEFAULT_RETRY_AFTER_MS } from 'foliwake/plugin-api';
import { DOC_GUIDE, URL_HERO, googleError, guideSettings, guideState, json, listAll, makeOp, ok, openSession, validators as v } from './helpers.js';

const { MAX_ERROR_BODY_BYTES, scopeOf, throttlingOf } = http;

const PAGE_ID = 'getting-started-guides';
const DOCS = 'https://docs.googleapis.com/';

/**
 * A session whose op.fetch records every Response it returns, and whose
 * op.reportRateLimit records its calls (and refuses foreign responses like the engine).
 */
async function harness(t, { state = guideState(), settings = guideSettings(), report = 'record', effective = (ms) => ms ?? DEFAULT_RETRY_AFTER_MS } = {}) {
  const ctx = await openSession({ plugin: createPlugin(), state, settings });
  t.after(() => ctx.session.close());
  const returned = new Set();
  const reports = [];
  const fetch = async (url, init) => {
    const response = await ctx.google.fetch(url, init);
    returned.add(response);
    return response;
  };
  const reportRateLimit = (response, options) => {
    if (!returned.has(response)) throw new TypeError('reportRateLimit: the response was not returned by op.fetch of this session');
    reports.push({ response, retryAfterMs: options?.retryAfterMs ?? null, scope: options?.scope ?? 'account', status: response.status, url: response.url });
    return { retryAfterMs: effective(options?.retryAfterMs ?? null) };
  };
  const overrides = report === 'record' ? { reportRateLimit } : report === 'absent' ? {} : { reportRateLimit: report };
  const { op, controller, logs } = makeOp(fetch, overrides);
  const scan = await ctx.session.beginScan({ kind: 'all' }, op);
  await listAll(ctx.session, scan.scanId, op);
  const read = async () => ok(v.validatePageResult(await ctx.session.readPage({ scanId: scan.scanId, nativeId: DOC_GUIDE, pageId: PAGE_ID, expectedRevision: '41' }, op), { nativeId: DOC_GUIDE, pageId: PAGE_ID }), 'readPage');
  return { ...ctx, op, controller, logs, scan, reports, returned, read, state };
}
const errorOf = (page) => (page.kind === 'error' ? page : assert.fail(`error expected, got ${page.kind}`));
const rpcError = (status, rpcStatus, reason, headers = {}) =>
  json(status, { error: { code: status, status: rpcStatus, message: 'SECRET-PROVIDER-MESSAGE', details: reason ? [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'googleapis.com' }] : [] } }, headers);

test('documented throttling answers are reported once, tied to the very response op.fetch returned, with the server wait (or null) and the scope of the reason', async (t) => {
  // reported: the server's wait, or null (the engine default); scope per reason (C-1).
  const cases = [
    { name: '403 rateLimitExceeded', answer: () => googleError(403, 'rateLimitExceeded'), reported: null, scope: 'host', retryable: true },
    { name: '403 userRateLimitExceeded + Retry-After 12', answer: () => googleError(403, 'userRateLimitExceeded', { 'retry-after': '12' }), reported: 12_000, scope: 'account', retryable: true },
    { name: '403 dailyLimitExceeded', answer: () => googleError(403, 'dailyLimitExceeded'), reported: null, scope: 'host', retryable: false },
    { name: '403 google.rpc RESOURCE_EXHAUSTED', answer: () => rpcError(403, 'RESOURCE_EXHAUSTED', null), reported: null, scope: 'host', retryable: true },
    { name: '403 ErrorInfo RATE_LIMIT_EXCEEDED', answer: () => rpcError(403, 'PERMISSION_DENIED', 'RATE_LIMIT_EXCEEDED'), reported: null, scope: 'host', retryable: true },
    { name: '429 RESOURCE_EXHAUSTED + Retry-After 7', answer: () => rpcError(429, 'RESOURCE_EXHAUSTED', 'RATE_LIMIT_EXCEEDED', { 'retry-after': '7' }), reported: 7000, scope: 'host', retryable: true },
    { name: '429 userRateLimitExceeded', answer: () => googleError(429, 'userRateLimitExceeded'), reported: null, scope: 'account', retryable: true },
    { name: '429 without a body', answer: () => new Response(null, { status: 429 }), reported: null, scope: 'host', retryable: true },
  ];
  for (const c of cases) {
    const h = await harness(t);
    h.state.fail = [(req) => (req.url.startsWith(DOCS) ? c.answer() : undefined)];
    const page = errorOf(await h.read());
    assert.equal(page.diagnostic.code, 'SOURCE_RATE_LIMITED', c.name);
    assert.equal(page.retryable, c.retryable, c.name);
    assert.equal(page.retryAfterMs, c.reported ?? DEFAULT_RETRY_AFTER_MS, `${c.name}: the effective wait passed on`);
    assert.equal(h.reports.length, 1, `${c.name}: one report`);
    assert.ok(h.returned.has(h.reports[0].response), `${c.name}: the report names the returned response`);
    assert.equal(h.reports[0].retryAfterMs, c.reported, `${c.name}: the reported wait`);
    assert.equal(h.reports[0].scope, c.scope, `${c.name}: the scope`);
    assert.ok(!page.diagnostic.message.includes('SECRET-PROVIDER-MESSAGE') && !page.diagnostic.message.includes('https://'), c.name);
  }
});

test('not every 403 is throttling: access errors are never reported and stay SOURCE_FORBIDDEN (also when a reason hides in text or in an oversized body)', async (t) => {
  const huge = JSON.stringify({ error: { code: 403, errors: [{ reason: 'rateLimitExceeded' }], padding: 'x'.repeat(MAX_ERROR_BODY_BYTES) } });
  const cases = [
    ['forbidden', () => googleError(403, 'forbidden')],
    ['insufficientFilePermissions', () => googleError(403, 'insufficientFilePermissions')],
    ['domainPolicy', () => googleError(403, 'domainPolicy')],
    ['PERMISSION_DENIED', () => rpcError(403, 'PERMISSION_DENIED', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT')],
    ['reason only in the human message', () => json(403, { error: { code: 403, message: 'rateLimitExceeded userRateLimitExceeded' } })],
    ['not JSON', () => new Response('rateLimitExceeded', { status: 403 })],
    ['oversized body (> 64 KiB) is not parsed', () => new Response(huge, { status: 403, headers: { 'content-type': 'application/json' } })],
    ['a throttling reason in a 400', () => googleError(400, 'rateLimitExceeded')],
  ];
  for (const [name, answer] of cases) {
    const h = await harness(t);
    h.state.fail = [(req) => (req.url.startsWith(DOCS) ? answer() : undefined)];
    const page = errorOf(await h.read());
    assert.notEqual(page.diagnostic.code, 'SOURCE_RATE_LIMITED', name);
    if (name !== 'a throttling reason in a 400') assert.equal(page.diagnostic.code, 'SOURCE_FORBIDDEN', name);
    assert.equal(h.reports.length, 0, `${name}: never reported`);
  }
  assert.deepEqual(throttlingOf(403, ['forbidden']), null);
  assert.deepEqual(throttlingOf(500, ['rateLimitExceeded']), null);
  assert.deepEqual(throttlingOf(429, []), { daily: false });
});

test("the server's wait is passed on unchanged — never capped (2 h in seconds, 48 h as an HTTP date); a malformed Retry-After gets the default", async (t) => {
  const twoHours = await harness(t);
  twoHours.state.fail = [(req) => (req.url.startsWith(DOCS) ? googleError(429, 'rateLimitExceeded', { 'retry-after': '7200' }) : undefined)];
  const p1 = errorOf(await twoHours.read());
  assert.equal(p1.retryAfterMs, 7_200_000);
  assert.equal(twoHours.reports[0].retryAfterMs, 7_200_000);

  const twoDays = await harness(t);
  const when = new Date(Date.now() + 48 * 3600_000).toUTCString();
  twoDays.state.fail = [(req) => (req.url.startsWith(DOCS) ? googleError(403, 'userRateLimitExceeded', { 'retry-after': when }) : undefined)];
  const p2 = errorOf(await twoDays.read());
  assert.ok(p2.retryAfterMs > 47.9 * 3600_000 && p2.retryAfterMs <= 48 * 3600_000, String(p2.retryAfterMs));

  for (const bad of ['-5', '1.5', '12345678901', 'soon']) {
    const h = await harness(t);
    h.state.fail = [(req) => (req.url.startsWith(DOCS) ? googleError(429, 'rateLimitExceeded', { 'retry-after': bad }) : undefined)];
    const p = errorOf(await h.read());
    assert.equal(p.retryAfterMs, DEFAULT_RETRY_AFTER_MS, `Retry-After ${bad}`);
  }
});

test('an engine block (op.fetch throws SOURCE_RATE_LIMITED + retryAfterMs) passes through unchanged from readPage, listItems and beginScan; nothing is reported', async (t) => {
  const h = await harness(t);
  const block = () => Object.assign(new Error("the host's rate limit is in force (google-api); retry later"), { code: 'SOURCE_RATE_LIMITED', retryAfterMs: 123_456 });
  const blockedOp = makeOp(async () => {
    throw block();
  }, { reportRateLimit: () => assert.fail('nothing to report') }).op;
  const page = errorOf(ok(v.validatePageResult(await h.session.readPage({ scanId: h.scan.scanId, nativeId: DOC_GUIDE, pageId: PAGE_ID, expectedRevision: '41' }, blockedOp), { nativeId: DOC_GUIDE, pageId: PAGE_ID }), 'readPage'));
  assert.equal(page.diagnostic.code, 'SOURCE_RATE_LIMITED');
  assert.equal(page.retryAfterMs, 123_456);
  assert.equal(page.retryable, true);
  const scan2 = await h.session.beginScan({ kind: 'all' }, h.op);
  await assert.rejects(h.session.listItems(scan2.scanId, null, blockedOp), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs === 123_456 && e.retryable === true);
  // A fresh session: beginScan needs a token first (the token endpoint is blocked too).
  const other = await openSession({ plugin: createPlugin(), state: guideState(), settings: guideSettings() });
  t.after(() => other.session.close());
  await assert.rejects(other.session.beginScan({ kind: 'all' }, blockedOp), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs === 123_456);
  const check = ok(v.validateConnectionResult(await other.session.checkConnection(blockedOp)), 'checkConnection');
  assert.equal(check.ok, false);
  assert.equal(check.diagnostics.at(-1)?.code, 'SOURCE_RATE_LIMITED');
});

test('the token endpoint (429) and an image download (429) are reported for their own responses', async (t) => {
  // A new session: its first request is the token POST.
  const s2 = await openSession({ plugin: createPlugin(), state: guideState(), settings: guideSettings() });
  t.after(() => s2.session.close());
  const returned = new Set();
  const reports = [];
  const { op } = makeOp(
    async (url, init) => {
      const r = url === 'https://oauth2.googleapis.com/token' ? json(429, { error: 'rate_limit_exceeded' }, { 'retry-after': '30' }) : await s2.google.fetch(url, init);
      returned.add(r);
      return r;
    },
    {
      reportRateLimit: (response, o) => {
        reports.push({ response, wait: o?.retryAfterMs, scope: o?.scope, url: response.url });
        return { retryAfterMs: o?.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS };
      },
    },
  );
  await assert.rejects(s2.session.beginScan({ kind: 'all' }, op), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs === 30_000);
  assert.equal(reports.length, 1);
  assert.ok(returned.has(reports[0].response));
  assert.equal(reports[0].wait, 30_000);
  assert.equal(reports[0].scope, 'host', 'a token-endpoint 429 names no per-user limit');

  const image = await harness(t);
  image.state.images[URL_HERO] = { status: 429, bytes: new Uint8Array(0), headers: { 'retry-after': '4' } };
  const page = errorOf(await image.read());
  assert.equal(page.diagnostic.code, 'SOURCE_RATE_LIMITED');
  assert.equal(page.retryAfterMs, 4000);
  assert.equal(image.reports.length, 1);
  assert.equal(image.reports[0].status, 429);
  assert.equal(image.reports[0].scope, 'host');
  assert.ok(image.returned.has(image.reports[0].response));
  assert.ok(!JSON.stringify(page).includes('googleusercontent'), 'no image URL in the result');
});

test('the EFFECTIVE wait returned by reportRateLimit is passed on, not the plugin\'s own number (a longer block recorded elsewhere wins)', async (t) => {
  const h = await harness(t, { effective: () => 999_000 });
  h.state.fail = [(req) => (req.url.startsWith(DOCS) ? googleError(429, 'rateLimitExceeded', { 'retry-after': '9' }) : undefined)];
  const page = errorOf(await h.read());
  assert.equal(h.reports[0].retryAfterMs, 9000, 'the server wait is what is reported');
  assert.equal(page.retryAfterMs, 999_000, 'the effective wait is what is passed on');
});

test('scopeOf: only per-user reasons are account-scoped', () => {
  assert.equal(scopeOf(['userRateLimitExceeded']), 'account');
  assert.equal(scopeOf(['userRateLimitExceeded', 'rateLimitExceeded']), 'host', 'a project-level reason widens the scope');
  for (const r of [['rateLimitExceeded'], ['dailyLimitExceeded'], ['RESOURCE_EXHAUSTED'], ['RATE_LIMIT_EXCEEDED'], []]) assert.equal(scopeOf(r), 'host', JSON.stringify(r));
});

test('without op.reportRateLimit (an engine without the ledger) throttling is still SOURCE_RATE_LIMITED with the server wait or the default; a refused report is a programming error and is not hidden', async (t) => {
  const absent = await harness(t, { report: 'absent' });
  absent.state.fail = [(req) => (req.url.startsWith(DOCS) ? googleError(403, 'rateLimitExceeded') : undefined)];
  const p1 = errorOf(await absent.read());
  assert.equal(p1.diagnostic.code, 'SOURCE_RATE_LIMITED');
  assert.equal(p1.retryAfterMs, DEFAULT_RETRY_AFTER_MS);
  absent.state.fail = [(req) => (req.url.startsWith(DOCS) ? googleError(429, 'rateLimitExceeded', { 'retry-after': '9' }) : undefined)];
  assert.equal(errorOf(await absent.read()).retryAfterMs, 9000);

  const refused = await harness(t, {
    report: () => {
      throw new TypeError('reportRateLimit: the response was not returned by op.fetch of this session');
    },
  });
  refused.state.fail = [(req) => (req.url.startsWith(DOCS) ? googleError(429, 'rateLimitExceeded') : undefined)];
  await assert.rejects(refused.read(), TypeError);
});
