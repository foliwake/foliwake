// The Cloudflare purger's rate limit, and how its failures go back to the publisher's durable queue.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import '../isolate-ledger.js';
import { PurgeRetryLater, createCloudflarePurger } from '../../dist/cdn/cloudflare.js';
import { mutableTag, pathTag } from '@foliwake/origin/response-cache';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, makeWorkspace, open, writeContent } from './helpers.js';

after(cleanupAll);

let tokenNumber = 0;
const newToken = () => `token-of-test-${tokenNumber++}`;

function clockAndApi(replies = []) {
  let time = 1_000_000;
  const calls = [];
  const slept = [];
  return {
    calls,
    slept,
    advance(ms) {
      time += ms;
    },
    now: () => time,
    async sleep(ms) {
      slept.push(ms);
      time += ms;
    },
    fetch: async (url, init) => {
      calls.push(JSON.parse(init.body));
      const reply = replies.shift() ?? { status: 200, body: { success: true } };
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: reply.headers ?? {} });
    },
  };
}

function purgerWith(api, options = {}) {
  const { now, sleep, fetch } = api;
  return createCloudflarePurger({ zoneId: 'z', token: newToken(), now, sleep, fetch, ...options });
}

const purgeOne = (purger) => purger.purge({ site: 'a', urls: ['/x'], allHtml: false, phase: 'final' });

test('free plan: 25 at once, then the next is sent back to the queue with the time to wait', async () => {
  const api = clockAndApi();
  const purger = purgerWith(api, { plan: 'free' });
  for (let i = 0; i < 25; i++) await purgeOne(purger);
  assert.equal(api.calls.length, 25);
  await assert.rejects(purgeOne(purger), (error) => {
    assert.ok(error instanceof PurgeRetryLater);
    assert.equal(error.retryAfterMs, 12000, 'five a minute');
    assert.match(error.message, /free plan/);
    return true;
  });
  assert.equal(api.calls.length, 25, 'nothing sent');
  api.advance(12000);
  await purgeOne(purger);
  assert.equal(api.calls.length, 26);
});

test('the plan is the default limit lowest; a higher plan waits a moment in place', async () => {
  const api = clockAndApi();
  const purger = purgerWith(api, { plan: 'pro' });
  for (let i = 0; i < 26; i++) await purgeOne(purger);
  assert.equal(api.calls.length, 26);
  assert.equal(api.slept.length, 1);
  assert.equal(api.slept[0], 200, 'five a second');
});

test('two purgers with one token share its limit', async () => {
  const api = clockAndApi();
  const token = newToken();
  const first = purgerWith(api, { plan: 'free', token });
  const second = purgerWith(api, { plan: 'free', token, zoneId: 'other' });
  for (let i = 0; i < 25; i++) await purgeOne(first);
  await assert.rejects(purgeOne(second), PurgeRetryLater);
});

test('a 429 with Retry-After asks the queue to wait that long; without it, a plain failure', async () => {
  const limited = clockAndApi([{ status: 429, headers: { 'Retry-After': '90' }, body: { success: false, errors: [{ code: 10000, message: 'rate limited' }] } }]);
  await assert.rejects(purgeOne(purgerWith(limited)), (error) => {
    assert.equal(error.retryAfterMs, 90000);
    assert.match(error.message, /HTTP 429 \(10000 rate limited\)/);
    return true;
  });
  const plain = clockAndApi([{ status: 429, body: { success: false } }]);
  await assert.rejects(purgeOne(purgerWith(plain)), (error) => error.retryAfterMs === undefined);
});

test('a failed large purge fails after its one request, without the token in the message', async () => {
  const token = newToken();
  const api = clockAndApi([{ status: 500, body: {} }]);
  const purger = purgerWith(api, { token, plan: 'enterprise' });
  const urls = Array.from({ length: 250 }, (_, i) => `/p${i}`);
  await assert.rejects(purger.purge({ site: 'a', urls, allHtml: false, phase: 'final' }), (error) => !error.message.includes(token));
  assert.equal(api.calls.length, 1);
});

test('very many paths become one purge of the mutable tag', async () => {
  const api = clockAndApi();
  const purger = purgerWith(api);
  const urls = Array.from({ length: 1001 }, (_, i) => `/p${i}`);
  await purger.purge({ site: 'a', urls, allHtml: false, phase: 'final' });
  assert.deepEqual(api.calls, [{ tags: [mutableTag('a')] }]);
});

const pathsOf = (count) => Array.from({ length: count }, (_, i) => `/p${i}`);

/** Purges as the queue does: every refusal goes back and is retried later, from the start. */
async function retriedUntilAcknowledged(api, purger, request, maxAttempts = 30) {
  let attempts = 0;
  for (;;) {
    attempts += 1;
    assert.ok(attempts <= maxAttempts, `no acknowledgement after ${maxAttempts} attempts: ${api.calls.length} requests sent`);
    try {
      await purger.purge(request);
      return attempts;
    } catch (error) {
      assert.ok(error instanceof PurgeRetryLater, error.message);
      api.advance(Math.max(error.retryAfterMs, 60000));
    }
  }
}

function everyPathWasCovered(api, site, urls) {
  const sentTags = new Set(api.calls.flatMap((call) => call.tags));
  return sentTags.has(mutableTag(site)) || urls.every((url) => sentTags.has(pathTag(site, url)));
}

test('a 1,000-path purge after the free burst is spent still finishes, and covers every path', async () => {
  const api = clockAndApi();
  const purger = purgerWith(api, { plan: 'free' });
  for (let i = 0; i < 25; i++) await purgeOne(purger);
  api.calls.length = 0;
  const urls = pathsOf(1000);
  await retriedUntilAcknowledged(api, purger, { site: 'a', urls, allHtml: false, phase: 'final' });
  assert.ok(everyPathWasCovered(api, 'a', urls), `${api.calls.length} requests left paths out`);
});

test('a purge of more paths than one request holds is one request, never a part of them', async () => {
  const api = clockAndApi();
  const purger = purgerWith(api, { plan: 'enterprise' });
  await purger.purge({ site: 'a', urls: pathsOf(101), allHtml: false, phase: 'final' });
  assert.deepEqual(api.calls, [{ tags: [mutableTag('a')] }]);
});

test('as many paths as one request holds are purged path by path', async () => {
  const api = clockAndApi();
  const urls = pathsOf(100);
  await purgerWith(api, { plan: 'free' }).purge({ site: 'a', urls, allHtml: false, phase: 'final' });
  assert.equal(api.calls.length, 1);
  assert.deepEqual(api.calls[0].tags, urls.map((url) => pathTag('a', url)));
});

test('a purge of nothing sends nothing', async () => {
  const api = clockAndApi();
  await purgerWith(api).purge({ site: 'a', urls: [], allHtml: false, phase: 'final' });
  assert.equal(api.calls.length, 0);
});

test('a purge whose only request is refused is not acknowledged', async () => {
  const api = clockAndApi([{ status: 200, body: { success: false, errors: [{ code: 2, message: 'nope' }] } }]);
  await assert.rejects(purgerWith(api).purge({ site: 'a', urls: pathsOf(1000), allHtml: false, phase: 'final' }), /nope/);
});

test('a failed purge stays pending with its reason, is not done, and its retry waits as asked', async (t) => {
  const ws = await makeWorkspace();
  let reply = 'ok';
  const attempts = [];
  const purger = {
    kind: 'cloudflare',
    target: 'cloudflare zone z',
    singlePurge: true,
    async purge() {
      attempts.push(reply);
      if (reply === 'limited') throw new PurgeRetryLater('Cloudflare purge failed: HTTP 429', 3600000);
    },
  };
  const publisher = await open(ws, createMemoryStore(), { purger });
  t.after(() => publisher.close());
  await publisher.init({});
  await writeContent(ws, 'p.md', '---\nid: p\npath: /p\ntitle: P\n---\n\n# P\n');
  reply = 'limited';
  const published = await publisher.publish({ pages: ['p'] });
  assert.notEqual(published.state, 'done', 'never reported as delivered');
  const status = await publisher.status();
  assert.equal(status.pendingInvalidations, 1);
  attempts.length = 0;
  const run = await publisher.runInvalidations({ wait: true, timeoutMs: 100 });
  assert.equal(attempts.length, 0, 'not retried before the hour it was asked to wait');
  assert.equal(run.pending, 1);
  assert.match(run.reason, /HTTP 429/);
});
