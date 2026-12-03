// The Cloudflare purger: tags per request, failures that keep a refresh pending, one purge per commit.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import '../isolate-ledger.js';
import { createCloudflarePurger } from '../../dist/cdn/cloudflare.js';
import { cachePurger } from '../../dist/cdn/purger.js';
import { mutableTag, pathTag } from '@foliwake/origin/response-cache';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, makeWorkspace, open, writeContent } from './helpers.js';

after(cleanupAll);

function fakeApi(replies = []) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const reply = replies.shift() ?? { status: 200, body: { success: true } };
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  };
  return { calls, fetchImpl };
}

test('paths become their tags; all HTML, all mutable and more than a request holds become the site tag', async () => {
  const { calls, fetchImpl } = fakeApi();
  const purger = createCloudflarePurger({ zoneId: 'zone1', token: 'secret-token', fetch: fetchImpl });
  await purger.purge({ site: 'a', urls: ['/x', '/x', '/y'], allHtml: false, phase: 'final' });
  assert.equal(calls[0].url, 'https://api.cloudflare.com/client/v4/zones/zone1/purge_cache');
  assert.equal(calls[0].headers.Authorization, 'Bearer secret-token');
  assert.deepEqual(calls[0].body.tags, [pathTag('a', '/x'), pathTag('a', '/y')]);
  await purger.purge({ site: 'a', urls: ['/x'], allHtml: true, phase: 'final' });
  assert.deepEqual(calls[1].body.tags, [mutableTag('a')]);
  await purger.purge({ site: 'a', urls: [], allHtml: false, allMutable: true, phase: 'final' });
  assert.deepEqual(calls[2].body.tags, [mutableTag('a')]);
  calls.length = 0;
  await purger.purge({ site: 'a', urls: Array.from({ length: 250 }, (_, i) => `/p${i}`), allHtml: false, phase: 'final' });
  assert.deepEqual(calls.map((c) => c.body.tags), [[mutableTag('a')]]);
});

test('an HTTP error or success:false throws, without the token in the message', async () => {
  for (const reply of [
    { status: 429, body: { success: false, errors: [{ code: 1, message: 'rate limited' }] } },
    { status: 500, body: {} },
    { status: 200, body: { success: false, errors: [{ code: 2, message: 'nope' }] } },
  ]) {
    const { fetchImpl } = fakeApi([reply]);
    const purger = createCloudflarePurger({ zoneId: 'z', token: 'secret-token', fetch: fetchImpl });
    await assert.rejects(purger.purge({ site: 'a', urls: ['/x'], allHtml: false, phase: 'final' }), (error) => !error.message.includes('secret-token'));
  }
});

test('a Cloudflare site without its settings gets a purger that always fails, never "no cache"', async () => {
  const purger = await cachePurger({ cache: { provider: 'cloudflare', zoneId: null, token: null, zoneIdEnv: 'Z', tokenEnv: 'T', url: 'http://x', port: 80, tokenFile: '/none' } });
  assert.equal(purger.kind, 'cloudflare');
  await assert.rejects(purger.purge({ site: 'a', urls: [], allHtml: false, phase: 'final' }), /Z and T must be set/);
});

test('a publication purges once, at once, and a failed purge stays pending until it succeeds', async (t) => {
  const ws = await makeWorkspace();
  const purges = [];
  let failing = false;
  const purger = {
    kind: 'cloudflare',
    target: 'cloudflare zone z',
    singlePurge: true,
    async purge(request) {
      purges.push(request);
      if (failing) throw new Error('down');
    },
  };
  const publisher = await open(ws, createMemoryStore(), { purger, settleDelayMs: 3600000 });
  t.after(() => publisher.close());
  await publisher.init({});
  await writeContent(ws, 'p.md', '---\nid: p\npath: /p\ntitle: P\n---\n\n# P\n');
  purges.length = 0;
  await publisher.publish({ pages: ['p'] });
  assert.equal(purges.length, 1, 'no second purge');
  assert.equal(purges[0].phase, 'final');
  assert.ok(purges[0].urls.includes('/p'));
  assert.equal((await publisher.status()).pendingInvalidations, 0);

  failing = true;
  purges.length = 0;
  await writeContent(ws, 'p.md', '---\nid: p\npath: /p\ntitle: P2\n---\n\n# P2\n');
  await publisher.publish({ pages: ['p'] });
  assert.equal(purges.length, 1);
  assert.equal((await publisher.status()).pendingInvalidations, 1, 'not reported as delivered');
  failing = false;
  await publisher.runInvalidations({ wait: true, timeoutMs: 5000 });
  assert.equal((await publisher.status()).pendingInvalidations, 0);
});

test('a refresh recorded for another kind of cache is held, not discharged by the wrong purge', async (t) => {
  const ws = await makeWorkspace();
  let failing = true;
  const varnish = { kind: 'varnish', target: 'varnish http://x', async purge() { if (failing) throw new Error('down'); } };
  const store = createMemoryStore();
  const first = await open(ws, store, { purger: varnish });
  await first.init({});
  await writeContent(ws, 'p.md', '---\nid: p\npath: /p\ntitle: P\n---\n\n# P\n');
  await first.publish({ pages: ['p'] });
  const pending = (await first.status()).pendingInvalidations;
  assert.ok(pending > 0);
  await first.close();

  const purges = [];
  const cloudflare = { kind: 'cloudflare', target: 'cloudflare zone z', singlePurge: true, async purge(r) { purges.push(r); } };
  const second = await open(ws, store, { purger: cloudflare });
  t.after(() => second.close());
  await second.runInvalidations({ wait: true, timeoutMs: 1000 });
  assert.equal(purges.length, 0);
  assert.equal((await second.status()).pendingInvalidations, pending, 'still owed to Varnish');
  failing = false;
});
