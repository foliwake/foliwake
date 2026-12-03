// op.fetch through the shared host rate ledger (GAQ-10 … GAQ-15): every
// attempt (redirect hops, retries) passes the gate; a block in force throws
// SOURCE_RATE_LIMITED with retryAfterMs (no synthetic response); a server's
// wait is never shortened; plugin-reported throttling is tied to one real
// request; account and host scopes stay apart.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';

import { createApprovedFetch } from '../../dist/sources/approved-fetch.js';
import { HostLedger } from '../../dist/sources/acquisition/ledger.js';

let server;
let base;
const seen = [];
before(async () => {
  let flaky = 0;
  server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/ok') return res.end('ok');
    if (req.url === '/hop') return res.writeHead(302, { location: '/ok' }).end();
    if (req.url === '/limited') return res.writeHead(429, { 'retry-after': '120' }).end('slow down');
    if (req.url === '/quota') return res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":{"errors":[{"reason":"rateLimitExceeded"}]}}');
    if (req.url === '/flaky') {
      flaky += 1;
      return flaky === 1 ? res.writeHead(503, { 'retry-after': '0' }).end() : res.end('recovered');
    }
    return res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

const LIMITS = { maxItems: 10, maxPageBytes: 4096, maxMediaBytes: 4096, maxRequests: 50 };
function make(ledger, { principal = 'p_source', secrets = [] } = {}) {
  const rate = { ledger, principal, contexts: new WeakMap() };
  const budget = { requests: 0 };
  const fetch = createApprovedFetch({ signal: new AbortController().signal, deadline: Date.now() + 10_000, limits: LIMITS, budget, policy: { allowHosts: ['127.0.0.1'] }, secrets, rate });
  return { fetch, rate, budget };
}

test('every attempt passes the ledger: redirect hops and retries are counted', async () => {
  const ledger = new HostLedger({ dir: null });
  const { fetch, budget } = make(ledger);
  assert.equal(await (await fetch(`${base}/hop`)).text(), 'ok');
  assert.equal(await (await fetch(`${base}/flaky`)).text(), 'recovered', 'a 0 s Retry-After block passes the gate, then the request is retried');
  const family = `host:127.0.0.1:${server.address().port}`;
  assert.equal(ledger.attempts.get(family), 4);
  assert.equal(budget.requests, 4);
});

test('a long Retry-After is never shortened: the real 429 is returned, then every later fetch of the family throws SOURCE_RATE_LIMITED', async () => {
  const ledger = new HostLedger({ dir: null });
  const a = make(ledger);
  const before = seen.length;
  const response = await a.fetch(`${base}/limited`);
  assert.equal(response.status, 429, 'a real response, not retried within a shortened wait');
  assert.equal(seen.length - before, 1);
  // The same job, another source's job (other principal), anonymous: all bound (host-wide block).
  for (const job of [a, make(ledger, { principal: 'p_other' })]) {
    await assert.rejects(job.fetch(`${base}/ok`), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs > 110_000 && e.retryAfterMs <= 120_000 && !('status' in e));
  }
  assert.equal(seen.length - before, 1, 'no further request reached the host');
});

test('plugin-reported throttling is tied to its own request, account-scoped, and survives an access-token change', async () => {
  const ledger = new HostLedger({ dir: null });
  const a = make(ledger, { secrets: ['access-token-1'] });
  const response = await a.fetch(`${base}/quota`, { headers: { authorization: 'Bearer access-token-1' } });
  assert.equal(response.status, 403);
  const context = a.rate.contexts.get(response);
  assert.deepEqual([context.principal, context.serverMs], ['p_source', null], 'credentialed: the source principal');
  ledger.report(context.family, context.principal, 30_000, context.serverMs);
  // A rotated access token of the SAME source (same configured credentials → same principal) is still blocked.
  const rotated = make(ledger, { secrets: ['access-token-2'] });
  await assert.rejects(rotated.fetch(`${base}/ok`, { headers: { authorization: 'Bearer access-token-2' } }), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs > 29_000);
  // Anonymous requests and other accounts are not blocked by an account-scoped report.
  assert.equal(await (await rotated.fetch(`${base}/ok`)).text(), 'ok');
  assert.equal(await (await make(ledger, { principal: 'p_other' }).fetch(`${base}/ok`, { headers: { authorization: 'Bearer zzz' } })).text(), 'ok');
});

test('the shared file stores no credential value and no response body', async () => {
  const { mkdtemp, readdir, readFile, rm } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-acq-ledgerfile-'));
  try {
    const ledger = new HostLedger({ dir });
    const job = make(ledger, { principal: ledger.principal(['configured-secret-value']), secrets: ['access-token-xyz1'] });
    const response = await job.fetch(`${base}/quota`, { headers: { authorization: 'Bearer access-token-xyz1' } });
    const context = job.rate.contexts.get(response);
    ledger.report(context.family, context.principal, 10_000, context.serverMs);
    await job.fetch(`${base}/limited`).catch(() => {});
    ledger.close();
    for (const name of await readdir(dir)) {
      const bytes = await readFile(path.join(dir, name));
      for (const forbidden of ['configured-secret-value', 'access-token-xyz1', 'rateLimitExceeded', 'slow down']) assert.ok(!bytes.includes(forbidden), `${name} contains ${forbidden}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
