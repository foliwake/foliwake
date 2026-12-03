// The acquisition HTTPS client (design §2.1 client.ts, §2.8; §6 "Client"):
// no redirect is followed, pinned and checked addresses, https + allowed
// ports only, idle timeout, deadline, cancellation mid-body, exact request
// and byte counting, host-only error texts, and the shared ledger (inline
// retry once, then SOURCE_RATE_LIMITED with zero further requests to the
// whole host family).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { request, readAll, drain } from '../../dist/sources/acquisition/client.js';
import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { SecretSet } from '../../dist/sources/secrets.js';
import { startHttps } from './helpers.js';

let server;
const hits = [];
let closedMidBody = 0;
before(async () => {
  server = await startHttps(async (req, res, host) => {
    const url = new URL(req.url, `https://${host}`);
    hits.push(`${host}${url.pathname}`);
    if (url.pathname === '/ok') return res.end('hello world');
    if (url.pathname === '/redirect') return res.writeHead(302, { location: 'https://evil.example.test/stolen' }).end();
    if (url.pathname === '/stall') {
      res.writeHead(200, { 'content-length': '100' });
      res.write('partial');
      return; // never ends
    }
    if (url.pathname === '/silent') return; // no headers at all
    if (url.pathname === '/slow') {
      res.writeHead(200);
      res.write(Buffer.alloc(1024, 1));
      req.socket.on('close', () => {
        closedMidBody += 1;
      });
      return;
    }
    if (url.pathname === '/big') return res.end(Buffer.alloc(10_000, 7));
    if (url.pathname === '/limited-short') {
      const n = hits.filter((h) => h.endsWith('/limited-short')).length;
      return n === 1 ? res.writeHead(429, { 'retry-after': '0' }).end() : res.end('second');
    }
    if (url.pathname === '/limited-long') return res.writeHead(429, { 'retry-after': '60' }).end();
    if (url.pathname === '/forbidden') return res.writeHead(403).end('{"message":"forbidden"}');
    return res.writeHead(404).end();
  });
});
after(() => server?.close());

function context({ ledger = new HostLedger({ dir: null }), deadlineMs = 10_000, signal = new AbortController().signal, maxRequests = 100, maxDownloadBytes, idleMs = 5000, seam = server.seam, httpsPorts = [] } = {}) {
  return {
    signal,
    deadline: Date.now() + deadlineMs,
    budget: { requests: 0, downloaded: 0, ...(maxDownloadBytes !== undefined ? { maxDownloadBytes } : {}) },
    maxRequests,
    policy: { allowHosts: [] },
    httpsPorts,
    secrets: new SecretSet([]),
    ledger,
    idleMs,
    maxInlineRetryAfterMs: 10_000,
    seam: { ...seam, idleMs },
    log: [],
  };
}
const req = (url, extra = {}) => ({ url, principal: 'anon', concurrency: 8, ...extra });

test('a body is streamed; requests and wire bytes are counted exactly', async () => {
  const ctx = context();
  const r = await request(ctx, req('https://api.github.com/ok'));
  assert.equal(r.status, 200);
  assert.equal((await readAll(r, 1000)).toString(), 'hello world');
  assert.equal(ctx.budget.requests, 1);
  assert.equal(ctx.budget.downloaded, 11);
});

test('a redirect is never followed: the 3xx comes back and its target is never contacted', async () => {
  const before = hits.length;
  const r = await request(context(), req('https://api.github.com/redirect'));
  drain(r);
  assert.equal(r.status, 302);
  assert.deepEqual(hits.slice(before), ['api.github.com/redirect']);
});

test('only https, port 443 or an operator httpsPort, no credentials in the URL', async () => {
  await assert.rejects(request(context(), req('http://api.github.com/ok')), (e) => e.code === 'SOURCE_UNSUPPORTED' && /not https/.test(e.message));
  await assert.rejects(request(context(), req('https://api.github.com:8443/ok')), (e) => e.code === 'SOURCE_UNSUPPORTED' && /httpsPorts/.test(e.message));
  await assert.rejects(request(context(), req('https://user:pw@api.github.com/ok')), (e) => e.code === 'SOURCE_UNSUPPORTED');
});

test('without the test seam the address policy applies: a provider name resolving to loopback is refused', async () => {
  const ctx = { ...context(), seam: undefined, policy: { allowHosts: [], resolve: async () => [{ address: '127.0.0.1', family: 4 }] } };
  await assert.rejects(request(ctx, req('https://github.com/ok')), (e) => e.code === 'SOURCE_UNAVAILABLE' && /non-public address/.test(e.message) && !/\/ok/.test(e.message));
});

test('idle timeouts (no answer, a stalled body) are SOURCE_UNAVAILABLE retryable and name the host only', async () => {
  await assert.rejects(request(context({ idleMs: 150 }), req('https://api.github.com/silent?token=SECRETQUERY')), (e) => e.code === 'SOURCE_UNAVAILABLE' && e.retryable && /api\.github\.com/.test(e.message) && !/SECRETQUERY|silent/.test(e.message));
  const r = await request(context({ idleMs: 150 }), req('https://api.github.com/stall'));
  await assert.rejects(readAll(r, 1000), (e) => e.code === 'SOURCE_UNAVAILABLE' && /idle timeout/.test(e.message));
});

test('the deadline and cancellation stop a request; cancellation mid-body closes the socket', async () => {
  await assert.rejects(request(context({ deadlineMs: -1 }), req('https://api.github.com/ok')), (e) => e.code === 'SOURCE_LIMIT_EXCEEDED');
  const controller = new AbortController();
  const r = await request(context({ signal: controller.signal }), req('https://api.github.com/slow'));
  const reading = readAll(r, 1_000_000);
  controller.abort();
  await assert.rejects(reading, (e) => e.code === 'SOURCE_CANCELLED' || e.code === 'SOURCE_UNAVAILABLE');
  await new Promise((resolve) => {
    const wait = () => (closedMidBody > 0 ? resolve() : setImmediate(wait));
    wait();
  });
  assert.equal(closedMidBody, 1, 'the emulator observed the socket close');
});

test('the job download budget and the request budget are enforced during the transfer', async () => {
  const ctx = context({ maxDownloadBytes: 4096 });
  const r = await request(ctx, req('https://raw.githubusercontent.com/big'));
  await assert.rejects(readAll(r, 1_000_000), (e) => e.code === 'SOURCE_LIMIT_EXCEEDED' && /download limit/.test(e.message));
  const one = context({ maxRequests: 1 });
  drain(await request(one, req('https://api.github.com/ok')));
  await assert.rejects(request(one, req('https://api.github.com/ok')), (e) => e.code === 'SOURCE_LIMIT_EXCEEDED');
});

test('a short Retry-After is waited out and the SAME request repeated once (both attempts counted)', async () => {
  const ctx = context();
  const r = await request(ctx, req('https://raw.githubusercontent.com/limited-short'));
  assert.equal((await readAll(r, 100)).toString(), 'second');
  assert.equal(ctx.budget.requests, 2);
});

test('a long Retry-After fails SOURCE_RATE_LIMITED; no host of the family is contacted again, by this job or a new one', async () => {
  const ledger = new HostLedger({ dir: null });
  const ctx = context({ ledger });
  await assert.rejects(request(ctx, req('https://raw.githubusercontent.com/limited-long')), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs > 59_000 && e.retryAfterMs <= 60_000 && e.retryable);
  const before = hits.length;
  for (const url of ['https://api.github.com/ok', 'https://codeload.github.com/ok', 'https://github.com/ok', 'https://raw.githubusercontent.com/ok']) {
    await assert.rejects(request(ctx, req(url)), (e) => e.code === 'SOURCE_RATE_LIMITED');
    await assert.rejects(request(context({ ledger }), req(url, { principal: 'p_other' })), (e) => e.code === 'SOURCE_RATE_LIMITED', 'a second job (another principal) is bound as well');
  }
  assert.equal(hits.length, before, 'zero further requests to any host of the family');
  // Another family is unaffected.
  drain(await request(ctx, req('https://gitlab.com/ok')));
});

test('a plain 403 is returned to the adapter (not every 403 is throttling)', async () => {
  const r = await request(context(), req('https://api.github.com/forbidden'));
  assert.equal(r.status, 403);
  drain(r);
});
