// The app hook request (contract §8.7.2): signature, body, answers, address rules and the cache sample.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';

import '../isolate-ledger.js';
import { HOOK_PAGES_LIMIT, createAppNotifier, signatureOf } from '../../dist/cdn/app-hook.js';
import { SAMPLE_SIZE, samplePaths } from '../../dist/cdn/cache-sample.js';
import { hookUrlProblem } from '../../dist/shared/hook-address.js';

const SECRET = 'notifier-secret-0123456789abcdef0123456789';
const NOW = new Date('2026-11-18T12:00:00Z');
const RELEASE = {
  generation: 418,
  siteRelease: 'sr_x',
  codeRelease: 'cd_x',
  operation: { id: 'op_1', kind: 'content_publish' },
  livePage: '/a',
};
const request = (extra = {}) => ({
  site: 'shop',
  urls: ['/a', '/lessons/query-index.json'],
  allHtml: false,
  phase: 'final',
  release: RELEASE,
  ...extra,
});

function notifierWith(answer, extra = {}) {
  const sent = [];
  const fetch = async (url, init) => {
    sent.push({ url: String(url), init });
    return typeof answer === 'function' ? answer() : new Response(answer.body ?? '', { status: answer.status });
  };
  const notifier = createAppNotifier({
    id: 'shop-app',
    url: 'https://shop.example/hook',
    secret: async () => SECRET,
    secretName: 'SHOP__APP_HOOK_SECRET',
    fetch,
    lookup: async () => [{ address: '8.8.8.8' }], // public; documentation ranges are refused
    now: () => NOW,
    ...extra,
  });
  return { notifier, sent };
}

test('a delivery is signed over `<t>.<body>`, with the documented headers and body', async () => {
  const { notifier, sent } = notifierWith({ status: 202 });
  await notifier.purge(request());
  const { init } = sent[0];
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'manual');
  assert.equal(init.headers['Foliwake-Event'], 'delivery.settled');
  assert.match(init.headers['Foliwake-Delivery'], /^[0-9a-f-]{36}$/);
  const t = Math.floor(NOW.getTime() / 1000);
  const v1 = createHmac('sha256', SECRET).update(`${t}.${init.body}`).digest('hex');
  assert.equal(init.headers['Foliwake-Signature'], `t=${t},v1=${v1}`);
  assert.equal(signatureOf(SECRET, init.body, NOW), init.headers['Foliwake-Signature']);
  assert.deepEqual(JSON.parse(init.body), {
    version: 1,
    event: 'delivery.settled',
    site: 'shop',
    generation: 418,
    release: 'sr_x',
    codeRelease: 'cd_x',
    operation: { id: 'op_1', kind: 'content_publish' },
    pages: ['/a', '/lessons/query-index.json'],
    all: false,
    verified: false,
    sentAt: NOW.toISOString(),
  });
});

test('all HTML, all mutable, or more paths than the limit: `all` and no pages', async () => {
  const many = Array.from({ length: HOOK_PAGES_LIMIT + 1 }, (_, i) => `/p${i}`);
  for (const extra of [{ allHtml: true }, { allMutable: true }, { urls: many }]) {
    const { notifier, sent } = notifierWith({ status: 200 });
    await notifier.purge(request(extra));
    const body = JSON.parse(sent[0].init.body);
    assert.equal(body.all, true);
    assert.equal('pages' in body, false);
  }
});

test('every answer but 2xx fails the row, with a reason that never holds the secret', async () => {
  const cases = [
    [401, /refused the signature \(401\): secret mismatch, check SHOP__APP_HOOK_SECRET/],
    [410, /410 Gone: remove its "app" provider/],
    [302, /redirect \(302\)/],
    [503, /answered 503/],
  ];
  for (const [status, message] of cases) {
    const { notifier } = notifierWith({ status });
    await assert.rejects(
      notifier.purge(request()),
      (error) => message.test(error.message) && !error.message.includes(SECRET),
    );
  }
});

test('a host that resolves to a private address is refused before anything is sent', async () => {
  const { notifier, sent } = notifierWith({ status: 200 }, { lookup: async () => [{ address: '192.168.1.4' }] });
  await assert.rejects(
    notifier.purge(request()),
    /shop\.example resolves to a private address; FOLIWAKE_HOOKS_ALLOW_PRIVATE=1/,
  );
  assert.equal(sent.length, 0);
  const allowed = notifierWith({ status: 200 }, { lookup: async () => [{ address: '10.0.0.2' }], allowPrivate: true });
  await allowed.notifier.purge(request());
  assert.equal(allowed.sent.length, 1);
});

test('ping is signed and revalidates nothing', async () => {
  const { notifier, sent } = notifierWith({ status: 200, body: '{"ok":true}' });
  await notifier.ping('shop');
  assert.equal(sent[0].init.headers['Foliwake-Event'], 'ping');
  assert.deepEqual(JSON.parse(sent[0].init.body), {
    version: 1,
    event: 'ping',
    site: 'shop',
    sentAt: NOW.toISOString(),
  });
});

test('the cache check: fresh sample → verified; an old generation → no POST, the reason says which', async () => {
  const fresh = notifierWith(
    { status: 200 },
    { probe: async () => ({ status: 200, generation: 418, codeRelease: 'cd_x' }) },
  );
  await fresh.notifier.purge(request());
  assert.equal(JSON.parse(fresh.sent[0].init.body).verified, true);
  const stale = notifierWith(
    { status: 200 },
    { probe: async () => ({ status: 200, generation: 417, codeRelease: 'cd_x' }) },
  );
  await assert.rejects(
    stale.notifier.purge(request()),
    /cache still serves generation 417 at \/a \(expected 418 or newer\)/,
  );
  assert.equal(stale.sent.length, 0);
  const gone = notifierWith(
    { status: 200 },
    { probe: async () => ({ status: 404, generation: 418, codeRelease: null }) },
  );
  await gone.notifier.purge(request());
  assert.equal(gone.sent.length, 1, 'an unpublished path answers 404 at the new generation: fresh');
  const oldCode = notifierWith(
    { status: 200 },
    { probe: async () => ({ status: 200, generation: 418, codeRelease: 'cd_old' }) },
  );
  await assert.rejects(oldCode.notifier.purge(request({ allHtml: true })), /cache still serves code cd_old/);
});

test('the sample: each class once, small path purges in full, never more than the limit', () => {
  assert.deepEqual(samplePaths(['/a', '/b', '/lessons/query-index.json', '/sitemap.xml'], false, '/x'), [
    '/a',
    '/b',
    '/a.plain.html',
    '/lessons/query-index.json',
  ]);
  assert.deepEqual(samplePaths(['/lessons/query-index.json'], true, '/lessons/one'), [
    '/lessons/one',
    '/lessons/one.plain.html',
    '/lessons/query-index.json',
  ]);
  const many = Array.from({ length: 50 }, (_, i) => `/p${i}`);
  const sample = samplePaths([...many, '/i.json'], false, null);
  assert.equal(sample.length, SAMPLE_SIZE);
  assert.ok(sample.includes('/p0.plain.html') && sample.includes('/i.json'));
});

test('hook URL rules', () => {
  assert.equal(hookUrlProblem('https://shop.example/hook', false), null);
  assert.match(hookUrlProblem('http://app:3000/hook', false), /https/);
  assert.equal(hookUrlProblem('http://app:3000/hook', true), null, 'the operator flag allows a compose service');
  assert.match(hookUrlProblem('http://127.0.0.1:3000/hook', false), /FOLIWAKE_HOOKS_ALLOW_PRIVATE=1/);
  assert.equal(hookUrlProblem('http://127.0.0.1:3000/hook', true), null, 'loopback only with the operator flag');
  assert.match(hookUrlProblem('https://169.254.169.254/latest', true), /link-local or metadata address/);
  for (const address of [
    '10.1.2.3',
    '172.16.0.1',
    '192.168.0.1',
    '127.0.0.1',
    '169.254.1.1',
    '::1',
    'fd12::1',
    'fe80::1',
    '::ffff:10.0.0.1',
    '203.0.113.7',
    '2001:db8::1',
  ]) {
    const host = address.includes(':') ? `[${address}]` : address;
    assert.notEqual(hookUrlProblem(`https://${host}/hook`, false), null, address);
  }
  const outsidePrivate = '172.32.0.1'; // oss-scan: allow boundary address just outside the private 172.16/12 block
  for (const address of [outsidePrivate, '8.8.8.8', '[2606:4700::1]'])
    assert.equal(hookUrlProblem(`https://${address}/hook`, false), null, address);
});
