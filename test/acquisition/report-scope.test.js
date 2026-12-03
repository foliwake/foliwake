// op.reportRateLimit scope and result (owner decisions C-1, C-2, C-6;
// 2026-10-21): 'host' blocks every account of the family (a conservative
// approximation), 'account' only the reporting one; the result is the
// effective remaining wait after merging every applicable block; a shorter
// repeated report never shortens a deadline; constants come from
// foliwake/plugin-api. Controlled ledger clock, no sleeps.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';

import { createApprovedFetch, reportRateLimit } from '../../dist/sources/approved-fetch.js';
import { DEFAULT_BACKOFF_MS, HostLedger, MAX_REPORTED_WAIT_MS } from '../../dist/sources/acquisition/ledger.js';
import { DEFAULT_RATE_LIMIT_BACKOFF_MS, MAX_REPORTED_RETRY_AFTER_MS } from '../../dist/sources/plugin-api.js';
import { clock } from './helpers.js';

let server;
let base;
let hits = 0;
before(async () => {
  server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":{"errors":[{"reason":"rateLimitExceeded"}]}}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

const LIMITS = { maxItems: 10, maxPageBytes: 4096, maxMediaBytes: 4096, maxRequests: 50 };
// One session of one account: its own fetch and response contexts, a shared ledger.
function account(ledger, principal) {
  const rate = { ledger, principal, contexts: new WeakMap() };
  const fetch = createApprovedFetch({ signal: new AbortController().signal, deadline: Date.now() + 10_000, limits: LIMITS, budget: { requests: 0 }, policy: { allowHosts: ['127.0.0.1'] }, secrets: [], rate });
  const get = () => fetch(`${base}/doc`, { headers: { authorization: `Bearer ${principal}-token` } });
  return { rate, get, report: (response, r) => reportRateLimit(rate, response, r) };
}

test('constants: one definition, exported by foliwake/plugin-api and used by the engine', () => {
  assert.equal(DEFAULT_RATE_LIMIT_BACKOFF_MS, 60_000);
  assert.equal(MAX_REPORTED_RETRY_AFTER_MS, 9_999_999_999 * 1000);
  assert.equal(DEFAULT_BACKOFF_MS, DEFAULT_RATE_LIMIT_BACKOFF_MS);
  assert.equal(MAX_REPORTED_WAIT_MS, MAX_REPORTED_RETRY_AFTER_MS);
});

test("scope 'host' blocks a second account; scope 'account' does not", async () => {
  const c = clock();
  const ledger = new HostLedger({ dir: null, now: c.now });
  const a = account(ledger, 'p_a');
  const b = account(ledger, 'p_b');
  const r1 = await a.get();
  assert.deepEqual(a.report(r1, { retryAfterMs: 30_000 }), { retryAfterMs: 30_000 }, "default scope 'account'");
  const before = hits;
  await assert.rejects(a.get(), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs === 30_000);
  const r2 = await b.get(); // another account is not blocked by an account report
  assert.equal(hits, before + 1);
  assert.deepEqual(b.report(r2, { retryAfterMs: 50_000, scope: 'host' }), { retryAfterMs: 50_000 });
  const third = account(ledger, 'p_c');
  await assert.rejects(third.get(), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs === 50_000, 'a host block applies to every account');
  await assert.rejects(a.get(), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs === 50_000, 'the longer host block wins for the first account');
  assert.equal(hits, before + 1, 'no blocked request reached the server');
});

test('a shorter repeated report never shortens; the result reflects an existing longer host block', async () => {
  const c = clock();
  const ledger = new HostLedger({ dir: null, now: c.now });
  const a = account(ledger, 'p_a');
  const r = await a.get();
  assert.equal(a.report(r, { retryAfterMs: 120_000 }).retryAfterMs, 120_000);
  assert.equal(a.report(r, { retryAfterMs: 5_000 }).retryAfterMs, 120_000, 'a shorter report does not shorten');
  c.advance(20_000);
  assert.equal(a.report(r, { retryAfterMs: null }).retryAfterMs, 100_000, 'null → default 60 s, still under the known 100 s');
  // A longer host-wide block recorded elsewhere (another source/process) shows in the result of an account report.
  ledger.observe(`host:127.0.0.1:${server.address().port}`, 'p_other', 429, { 'retry-after': '7200' });
  assert.equal(a.report(r, { retryAfterMs: 1_000 }).retryAfterMs, 7_200_000);
});

test('refusals: a foreign response, an invalid scope or wait', async () => {
  const ledger = new HostLedger({ dir: null });
  const a = account(ledger, 'p_a');
  const b = account(ledger, 'p_b');
  const r = await a.get();
  assert.throws(() => a.report(new Response('x')), TypeError);
  assert.throws(() => b.report(r), TypeError, "another session's response is foreign");
  assert.throws(() => a.report(r, { scope: 'project' }), TypeError);
  assert.throws(() => a.report(r, { retryAfterMs: -1 }), TypeError);
  assert.throws(() => a.report(r, { retryAfterMs: MAX_REPORTED_RETRY_AFTER_MS + 1 }), TypeError);
  assert.throws(() => a.report(r, 'host'), TypeError);
});
