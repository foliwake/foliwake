// The engine's own pages (sign-in, /device) on the API listener: their exact policy, the route that serves
// their two faces, and what each page shows.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { OWNER, openApproval, postForm, signInAs, startSignIn, startTestApi } from './helpers.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FONTS_SOURCE = path.join(REPO, 'admin-ui/src/assets/fonts');

const PAGE_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'self'; form-action 'self'; " +
  "frame-ancestors 'none'";
const LISTENER_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'";

/** The face URLs a page's stylesheet names, in order. */
const fontUrls = (page) => [...page.matchAll(/url\('([^']+)'\) format\('woff2'\)/g)].map((m) => m[1]);

/** A raw request, so a path reaches the listener exactly as written (fetch would normalise `..`). */
function rawGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: rawPath }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('plain pages: policy and faces', () => {
  let t;
  let signInPage;
  before(async () => {
    t = await startTestApi();
    signInPage = await fetch(`${t.base}/auth/sign-in?returnTo=%2Fdevice`);
  });
  after(() => t.close());

  test('the sign-in page and every /device page send exactly the plain-page policy', async () => {
    assert.equal(signInPage.headers.get('content-security-policy'), PAGE_POLICY);
    const session = await signInAs(t);
    const entry = await fetch(`${t.base}/device`, { headers: { cookie: session } });
    assert.equal(entry.status, 200);
    assert.equal(entry.headers.get('content-security-policy'), PAGE_POLICY);
    const started = await startSignIn(t.base);
    const review = await openApproval(t.base, session, started.user_code);
    const posted = await postForm(
      t.base,
      '/device',
      { csrf: review.csrf, code: started.user_code },
      { cookie: review.cookie },
    );
    assert.equal(posted.headers.get('content-security-policy'), PAGE_POLICY);
    const sent = await postForm(t.base, '/auth/sign-in?returnTo=%2Fdevice', { email: OWNER });
    assert.equal(sent.headers.get('content-security-policy'), PAGE_POLICY);
  });

  test('other answers of the listener keep its own policy, without font-src', async () => {
    const version = await fetch(`${t.base}/api/version`);
    assert.equal(version.headers.get('content-security-policy'), LISTENER_POLICY);
  });

  test('a page names two faces under /auth/fonts/, each with a digest; the route serves them for a year', async () => {
    const urls = fontUrls(await signInPage.text());
    assert.equal(urls.length, 2, urls.join(', '));
    assert.match(urls[0], /^\/auth\/fonts\/newsreader-[0-9a-f]{16}\.woff2$/);
    assert.match(urls[1], /^\/auth\/fonts\/schibsted-grotesk-[0-9a-f]{16}\.woff2$/);
    const sources = ['newsreader-latin-opsz-normal.woff2', 'schibsted-grotesk-latin-wght-normal.woff2'];
    for (const [i, url] of urls.entries()) {
      const response = await fetch(`${t.base}${url}`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'font/woff2');
      assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.ok(bytes.equals(await readFile(path.join(FONTS_SOURCE, sources[i]))), `${url} is the dashboard's file`);
    }
  });

  test('HEAD answers without a body; other methods are refused', async () => {
    const [url] = fontUrls(await (await fetch(`${t.base}/auth/sign-in`)).text());
    const head = await fetch(`${t.base}${url}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    assert.equal((await fetch(`${t.base}${url}`, { method: 'POST', headers: { origin: t.base } })).status, 405);
  });

  test('only the two faces: other names, old digests, the licences and paths that climb out are 404', async () => {
    const [url] = fontUrls(await (await fetch(`${t.base}/auth/sign-in`)).text());
    const others = [
      '/auth/fonts/',
      '/auth/fonts/newsreader.woff2',
      '/auth/fonts/newsreader-latin-opsz-normal.woff2',
      url.replace(/-[0-9a-f]{16}\./, '-0000000000000000.'),
      `${url}x`,
      '/auth/fonts/newsreader.LICENSE.txt',
      '/auth/fonts/foliwake-mark-on-light.svg',
      '/auth/fonts/..%2f..%2fpackage.json',
      '/auth/fonts/%2e%2e/%2e%2e/page-assets/newsreader-latin-opsz-normal.woff2',
    ];
    for (const other of others) assert.equal((await fetch(`${t.base}${other}`)).status, 404, other);
    for (const climb of [
      '/auth/fonts/../../package.json',
      '/auth/fonts/../../../dist/page-assets/newsreader.LICENSE.txt',
    ]) {
      assert.equal(await rawGet(t.api.port, climb), 404, climb);
    }
  });
});

describe('plain pages: what they show', () => {
  let t;
  before(async () => (t = await startTestApi()));
  after(() => t.close());

  test('sign-in: one email field, one primary, the command-line fallback folded; light and dark', async () => {
    const page = await (await fetch(`${t.base}/auth/sign-in?returnTo=%2Fdevice`)).text();
    assert.match(page, /<title>Sign in · Foliwake<\/title>/);
    assert.match(page, /<h1>Sign in<\/h1>/);
    assert.match(page, /<label for="email">Email<\/label>/);
    assert.equal(page.match(/<button/g).length, 1);
    assert.match(page, /<button type="submit">Email me a sign-in link<\/button>/);
    assert.match(page, /<details><summary>No email on this server\?<\/summary>.*foliwake account link/s);
    assert.match(page, /@media \(prefers-color-scheme:dark\)\{:root\{--paper:#101312/);
    assert.match(page, /<source srcset="data:image\/svg\+xml,[^"]+" media="\(prefers-color-scheme: dark\)">/);
    assert.doesNotMatch(page, /<script|<link rel="stylesheet"|https?:\/\/(?!www\.w3\.org\/2000\/svg)/);
  });

  test('mail sent: the same answer, how long the link works, another address', async () => {
    const response = await postForm(t.base, '/auth/sign-in?returnTo=%2Fdevice', { email: OWNER });
    const page = await response.text();
    assert.match(page, /<h1>Check your mail<\/h1>/);
    assert.match(page, /It works once, for 15 minutes\./);
    assert.match(page, /<a href="\/auth\/sign-in\?returnTo=%2Fdevice">Use another address<\/a>/);
    assert.doesNotMatch(page, new RegExp(OWNER), 'the address is not repeated');
  });

  test('code entry, then the approval: the code, the facts, one caution, Approve and Deny', async () => {
    const session = await signInAs(t);
    const entry = await openApproval(t.base, session);
    assert.match(entry.page, /<h1>Enter the code from your terminal<\/h1>/);
    const form = entry.page.slice(entry.page.indexOf('<form'));
    assert.doesNotMatch(form, /foliwake [a-z]/, 'it names no command: the person may have run another one');
    assert.match(entry.page, /<input class="code" id="code" name="code"/);
    assert.match(entry.page, /<button type="submit">Continue<\/button>/);

    const started = await startSignIn(t.base, 'foliwake-cli/1.2.3');
    const { page } = await openApproval(t.base, session, started.user_code);
    assert.match(page, new RegExp(`<p class="codebox"><span>Code</span><strong>${started.user_code}</strong>`));
    assert.match(page, /Check that your terminal shows the same\./);
    assert.match(
      page,
      /<dt>Computer<\/dt><dd>test-host, foliwake-cli\/1\.2\.3 <span class="rep">· reported by the device/,
    );
    assert.match(page, /<dt>Started<\/dt><dd>\d{4}-\d\d-\d\d \d\d:\d\d UTC \(less than a minute ago\)/);
    assert.match(page, /<dt>From<\/dt><dd>[^<]+ <span class="rep">· this browser: /);
    assert.match(page, new RegExp(`<dt>Acts as</dt><dd><strong>${OWNER}</strong>`));
    assert.match(page, /<dt>May do<\/dt><dd>[^<]+ <span class="rep">· now, and later/);
    assert.equal(page.match(/class="caution"/g).length, 1);
    assert.match(
      page,
      /<form method="post" action="\/device\/approve">.*<button type="submit">Approve<\/button><\/form>/s,
    );
    assert.match(
      page,
      /<form method="post" action="\/device\/deny">.*<button type="submit" class="secondary">Deny<\/button>/s,
    );
  });

  test('approved: the computer by its reported name; denied: not signed in', async () => {
    const session = await signInAs(t);
    for (const approve of [true, false]) {
      const started = await startSignIn(t.base);
      const { csrf, cookie } = await openApproval(t.base, session, started.user_code);
      const route = approve ? '/device/approve' : '/device/deny';
      const page = await (await postForm(t.base, route, { csrf, code: started.user_code }, { cookie })).text();
      if (approve) assert.match(page, /<h1>test-host is signed in<\/h1>.*Signed-in computers/s);
      else assert.match(page, /<h1>Sign-in denied<\/h1>/);
    }
  });

  test('a name the device reports is escaped where the page shows it', async () => {
    const session = await signInAs(t);
    const response = await fetch(`${t.base}/api/auth/device/code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client: '<b>x</b>', host: '<img src=x>' }),
    });
    const started = await response.json();
    const { csrf, cookie, page } = await openApproval(t.base, session, started.user_code);
    assert.doesNotMatch(page, /<img src=x>|<b>x<\/b>/);
    const done = await (
      await postForm(t.base, '/device/approve', { csrf, code: started.user_code }, { cookie })
    ).text();
    assert.match(done, /<h1>&#60;img src=x&#62; is signed in<\/h1>/);
  });
});
