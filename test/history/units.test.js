// Unit tests of the website history building blocks: link policy (parse5),
// host labels, grants/sessions and banner time formatting.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HistoryAccess, historyCookie, validTimeZone } from '../../dist/history/access.js';
import { bannerText, formatTime, wrapDocument } from '../../dist/history/banner.js';
import { historyHostName, parseHistoryHost, historySiteProblem } from '../../dist/history/hosts.js';
import { rewriteBody, sameSitePath } from '../../dist/history/rewrite.js';

const HOSTS = ['ultra.example.test', 'www.ultra.example.test'];

test('rewrite: same-site absolute URLs become root-relative; everything else is byte-identical', () => {
  const body = `<p>Go <a href="https://ultra.example.test/articles?x=1#top" class=k>there</a>, <a href='/local'>here</a>, <a href="../rel">rel</a>, <a href="#f">frag</a>.</p>\n<p><img src="//www.ultra.example.test/media/a.jpg" srcset="https://ultra.example.test/media/a.jpg 480w, /media/b.jpg 960w" alt="x &amp; y"></p>`;
  const out = rewriteBody(body, HOSTS);
  assert.equal(out.rewritten, 3);
  assert.equal(out.external, 0);
  assert.equal(
    out.html,
    `<p>Go <a href="/articles?x=1#top" class=k data-foliwake-history-rewritten="href">there</a>, <a href='/local'>here</a>, <a href="../rel">rel</a>, <a href="#f">frag</a>.</p>\n<p><img src="/media/a.jpg" srcset="/media/a.jpg 480w, /media/b.jpg 960w" alt="x &amp; y" data-foliwake-history-rewritten="src srcset"></p>`,
  );
});

test('rewrite: external links are kept and marked; other hosts and schemes never rewritten', () => {
  const body = '<p><a href="https://example.org/x">ext</a> <a href="mailto:a@b.c">mail</a> <a href="https://ultra.example.test.evil.org/">look-alike</a> <img src="https://cdn.example.org/i.png"></p>';
  const out = rewriteBody(body, HOSTS);
  assert.equal(out.rewritten, 0);
  assert.equal(out.external, 3);
  assert.match(out.html, /<a href="https:\/\/example.org\/x" data-foliwake-history-external>ext<\/a>/);
  assert.match(out.html, /<a href="https:\/\/ultra.example.test.evil.org\/" data-foliwake-history-external>/);
  assert.match(out.html, /<img src="https:\/\/cdn.example.org\/i.png">/, 'subresources are left for the CSP to block');
});

test('rewrite: an own-host URL whose path starts with // stays absolute and is marked external', () => {
  const own = new Set(HOSTS);
  const variants = [
    'https://ultra.example.test//evil.example/x',
    '//ultra.example.test//evil.example/x',
    'https://ultra.example.test/\\evil.example/x',
    'https://ultra.example.test/\\/evil.example/x',
  ];
  for (const href of variants) {
    assert.equal(sameSitePath(href, own), null, href);
    const body = `<a href="${href}">x</a>`;
    const out = rewriteBody(body, HOSTS);
    assert.equal(out.rewritten, 0, href);
    assert.equal(out.external, 1, href);
    assert.equal(out.html, `<a href="${href}" data-foliwake-history-external>x</a>`);
  }
  const srcset = '<img srcset="https://ultra.example.test//evil.example/a.jpg 1x">';
  assert.equal(rewriteBody(srcset, HOSTS).html, srcset, 'srcset candidates are not turned protocol-relative');
});

test('rewrite: unchanged bodies are returned as the same string; no regex over arbitrary HTML', () => {
  const body = '<pre>href="https://ultra.example.test/x"</pre><!-- <a href="https://ultra.example.test/c"> --><p title="https://ultra.example.test/t">t</p>';
  const out = rewriteBody(body, HOSTS);
  assert.equal(out.html, body, 'text, comments and non-URL attributes are untouched');
  assert.equal(sameSitePath('javascript:alert(1)', new Set(HOSTS)), null);
  assert.equal(sameSitePath('HTTPS://ULTRA.EXAMPLE.TEST/A', new Set(HOSTS)), '/A');
});

test('hosts: r-<32 hex>--<site>.<domain>; at most 48-character label; refusals', () => {
  const sr = `sr_${'ab'.repeat(16)}`;
  const host = historyHostName('ultra', sr, 'history.localhost');
  assert.equal(host, `r-${'ab'.repeat(16)}--ultra.history.localhost`);
  assert.deepEqual(parseHistoryHost(host, 'history.localhost'), { site: 'ultra', release: sr });
  assert.ok(historyHostName('twelve-chars', sr, 'h.test').split('.')[0].length <= 48);
  assert.equal(historyHostName('thirteen-char', sr, 'h.test'), null, 'site ids over 12 chars have no history host');
  assert.match(historySiteProblem('thirteen-char'), /history hosts/);
  for (const bad of [`r-${'ab'.repeat(15)}--ultra.history.localhost`, `r-${'AB'.repeat(16)}--ultra.history.localhost`, `x.r-${'ab'.repeat(16)}--ultra.history.localhost`, `r-${'ab'.repeat(16)}--ultra.other.localhost`, 'history.localhost']) {
    assert.equal(parseHistoryHost(bad.toLowerCase() === bad ? bad : bad, 'history.localhost'), null, bad);
  }
});

test('access: grants are single-use, short-lived, bound to site+release and the admin session, checked at each use', async () => {
  let now = 1_000_000;
  const alive = new Set(['admin-1']);
  const access = new HistoryAccess({ adminAlive: (id) => alive.has(id), now: () => now });
  const sr = `sr_${'1'.repeat(32)}`;
  const other = `sr_${'2'.repeat(32)}`;
  const reqWith = (id) => ({ headers: { cookie: `a=b; foliwake_history=${id}` } });

  const g1 = access.issue({ site: 's', release: sr, adminSession: 'admin-1', timeZone: 'Europe/Berlin', path: '/about' });
  assert.equal(await access.redeem(g1, 's', other), null, 'other release');
  assert.equal(await access.redeem(g1, 's', sr), null, 'consumed by the failed attempt');

  const g2 = access.issue({ site: 's', release: sr, adminSession: 'admin-1', path: '//evil.example/' });
  const session = await access.redeem(g2, 's', sr);
  assert.equal(session.path, '/', 'protocol-relative path refused');
  assert.equal(await access.redeem(g2, 's', sr), null, 'single use');
  assert.ok(await access.check(reqWith(session.id), 's', sr));
  assert.equal(await access.check(reqWith(session.id), 's', other), null, 'cookie of one release is useless on another');
  assert.equal(await access.check(reqWith(session.id), 't', sr), null, 'or another site');
  assert.equal(await access.check({ headers: {} }, 's', sr), null);

  const g3 = access.issue({ site: 's', release: sr, adminSession: 'admin-1' });
  now += 61_000;
  assert.equal(await access.redeem(g3, 's', sr), null, 'expired after 60 s');

  // The admin session is asked at each request and each redemption, and may answer asynchronously.
  const asked = [];
  const live = new HistoryAccess({ adminAlive: async (id) => (asked.push(id), alive.has(id)), now: () => now });
  const g4 = live.issue({ site: 's', release: sr, adminSession: 'admin-1' });
  const s4 = await live.redeem(g4, 's', sr);
  assert.ok(await live.check(reqWith(s4.id), 's', sr));
  assert.deepEqual(asked, ['admin-1', 'admin-1']);
  alive.delete('admin-1');
  assert.equal(await access.check(reqWith(session.id), 's', sr), null, 'admin logout revokes history');
  assert.equal(await live.check(reqWith(s4.id), 's', sr), null, 'a revoked admin session ends the history session at its next request');
  const g5 = live.issue({ site: 's', release: sr, adminSession: 'admin-1' });
  assert.equal(await live.redeem(g5, 's', sr), null, 'and its unexpired links');
  assert.match(historyCookie('x'), /^foliwake_history=x; HttpOnly; SameSite=Lax; Path=\/$/);
  assert.doesNotMatch(historyCookie('x'), /Domain=/i);
  assert.equal(validTimeZone('Not/AZone'), 'UTC');
  assert.equal(validTimeZone('Europe/Berlin'), 'Europe/Berlin');
});

test('access: a same-name cookie from a sibling host hides nothing; on https only the __Host- cookie counts', async () => {
  const sr = `sr_${'1'.repeat(32)}`;
  const junk = 'A'.repeat(43);
  const access = new HistoryAccess({ adminAlive: () => true });
  const session = await access.redeem(access.issue({ site: 's', release: sr, adminSession: 'admin-1' }), 's', sr);
  for (const cookie of [`foliwake_history=${junk}; foliwake_history=${session.id}`, `foliwake_history=${session.id}; foliwake_history=${junk}`]) {
    assert.ok(await access.check({ headers: { cookie } }, 's', sr), cookie);
  }

  const secure = new HistoryAccess({ adminAlive: () => true, secure: true });
  const s2 = await secure.redeem(secure.issue({ site: 's', release: sr, adminSession: 'admin-1' }), 's', sr);
  assert.equal(await secure.check({ headers: { cookie: `foliwake_history=${s2.id}` } }, 's', sr), null, 'a sibling can set the plain name');
  assert.ok(await secure.check({ headers: { cookie: `foliwake_history=${junk}; __Host-foliwake_history=${s2.id}` } }, 's', sr));
  assert.match(historyCookie('x', { secure: true }), /^__Host-foliwake_history=x; HttpOnly; SameSite=Lax; Path=\/; Secure$/);
});

test('banner: explicit time zone and offset; wrapper outside <main>', () => {
  assert.equal(formatTime('2026-10-23T16:05:00.000Z', 'Europe/Berlin'), '23 Oct 2026, 18:05 (Europe/Berlin, UTC+02:00)');
  assert.equal(formatTime('2026-10-23T16:05:00.000Z', 'UTC'), '23 Oct 2026, 16:05 (UTC, UTC+00:00)');
  assert.equal(bannerText({ liveFrom: '2026-10-23T16:05:00.000Z', approximate: true, timeZone: 'UTC' }), 'Viewing published version from approximately 23 Oct 2026, 16:05 (UTC, UTC+00:00) — read-only');
  const doc = wrapDocument('<!doctype html>\n<html><head>\n</head>\n<body>\n<main>\nX\n</main>\n</body>\n</html>\n', '<b>BANNER</b>');
  assert.ok(doc.indexOf('<b>BANNER</b>') < doc.indexOf('<main>'));
  assert.ok(doc.indexOf('page.css') < doc.indexOf('</head>'));
});
