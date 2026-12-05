// The forms and writes of the public origin in a REAL browser (system Chrome via playwright-core),
// against `foliwake server` on one port, as https://admin.<domain> is served: the sign-in form,
// the CLI's device approval (`foliwake login`) and a dashboard write through the SPA's fetch.
//
// Regression: with `Referrer-Policy: no-referrer` a browser posts a same-origin <form> with
// `Origin: null`, and the Origin checks (ours, and a gateway's) refuse it with 403. The other
// tests send Origin themselves, so only a browser shows what it really sends.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { launchBrowser } from '../helpers/browser.js';
import { signInWithLink, waitReady } from './one-port-flow.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(REPO, 'src/cli/foliwake.js');
const OWNER = 'owner@example.com';

const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

/** The browser's own record of one non-GET request: the Origin it sent and the answer. */
async function posted(page, matcher, act) {
  const [response] = await Promise.all([page.waitForResponse((r) => r.request().method() === 'POST' && matcher(new URL(r.url()))), act()]);
  return { origin: (await response.request().allHeaders()).origin, status: response.status() };
}

describe('public origin in a browser: forms and writes carry the real Origin', () => {
  let dir;
  let data;
  let port;
  let origin;
  let child = null;
  let output = '';
  let browser;
  let session;

  const env = () => {
    const out = { ...process.env, NODE_NO_WARNINGS: '1', FOLIWAKE_DATA_DIR: data, FOLIWAKE_PORT: String(port), FOLIWAKE_OWNER_EMAIL: OWNER };
    for (const name of ['FOLIWAKE_CONFIG', 'FOLIWAKE_PUBLIC_ORIGIN', 'FOLIWAKE_PREVIEW_TOKEN', 'FOLIWAKE_PREVIEW_SECRET', 'FOLIWAKE_STORAGE_ENDPOINT', 'FOLIWAKE_AUTH_SECRET']) delete out[name];
    return out;
  };

  before(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-origin-browser-'));
    data = path.join(dir, 'data');
    port = await freePort();
    origin = `http://localhost:${port}`;
    child = spawn(process.execPath, [CLI, 'server'], { env: env() });
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const startLog = await waitReady({ logs: async () => output });
    session = await signInWithLink({ origin, port }, startLog);
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    if (child) {
      const exited = new Promise((resolve) => child.on('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  /** A browser context of this origin; with the owner's session cookie when `signedIn`. */
  async function openPage(signedIn, colorScheme = 'light') {
    const context = await browser.newContext({ colorScheme });
    if (signedIn) {
      const at = session.indexOf('=');
      await context.addCookies([{ name: session.slice(0, at), value: session.slice(at + 1), url: origin, httpOnly: true, sameSite: 'Lax' }]);
    }
    return { context, page: await context.newPage() };
  }

  test('the sign-in form posts with the real Origin and answers "Check your mail"', async () => {
    const { context, page } = await openPage(false);
    try {
      const shown = await page.goto(`${origin}/auth/sign-in`);
      assert.equal(shown.status(), 200);
      await page.fill('#email', OWNER);
      const sent = await posted(page, (u) => u.pathname === '/auth/sign-in', () => page.click('button[type="submit"]'));
      assert.equal(sent.origin, origin, 'a same-origin form post names this origin (not "null")');
      assert.equal(sent.status, 200, await page.content());
      assert.equal(await page.locator('h1').innerText(), 'Check your mail');
      assert.equal(shown.headers()['referrer-policy'], 'same-origin');
    } finally {
      await context.close();
    }
  });

  /** What a plain page looks like as loaded: its faces, its paper, and what the browser said about it. */
  async function plainPageLook(page, url) {
    const messages = [];
    page.on('console', (message) => messages.push(message.text()));
    const fonts = [];
    page.on('response', (response) => {
      if (new URL(response.url()).pathname.startsWith('/auth/fonts/')) fonts.push(response.status());
    });
    assert.equal((await page.goto(url)).status(), 200);
    await page.evaluate(() => document.fonts.ready);
    const look = await page.evaluate(() => ({
      paper: getComputedStyle(document.body).backgroundColor,
      loaded: [...document.fonts].filter((face) => face.status === 'loaded').map((face) => face.family),
      mark: document.querySelector('.brand img').currentSrc.startsWith('data:image/svg+xml'),
    }));
    return { ...look, fonts, violations: messages.filter((text) => /Content Security Policy/i.test(text)) };
  }

  test('the sign-in and code pages load their two faces under their policy, light and dark', async () => {
    const papers = {};
    for (const scheme of ['light', 'dark']) {
      const { context, page } = await openPage(true, scheme);
      try {
        for (const url of [`${origin}/auth/sign-in`, `${origin}/device`]) {
          const look = await plainPageLook(page, url);
          assert.deepEqual(look.violations, [], `${url} (${scheme})`);
          assert.deepEqual(look.loaded.sort(), ['Newsreader', 'Schibsted Grotesk'], `${url} (${scheme})`);
          assert.ok(look.mark, `${url}: the inline mark`);
          assert.ok(look.fonts.every((status) => status === 200), `${url}: ${look.fonts.join(' ')}`);
          papers[scheme] = look.paper;
        }
      } finally {
        await context.close();
      }
    }
    assert.deepEqual(papers, { light: 'rgb(242, 243, 239)', dark: 'rgb(16, 19, 18)' });
  });

  test('foliwake login: the approval form posts with the real Origin; then the dashboard signs that computer out through its fetch', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'foliwake-origin-cli-'));
    const cliEnv = { ...process.env, FOLIWAKE_CONFIG_DIR: path.join(home, '.config'), NODE_NO_WARNINGS: '1' };
    for (const name of ['FOLIWAKE_CONFIG', 'FOLIWAKE_SERVER', 'FOLIWAKE_TOKEN']) delete cliEnv[name];
    const login = spawn(process.execPath, [CLI, 'login', origin, '--no-browser', '--insecure-storage'], { cwd: home, env: cliEnv });
    const exited = new Promise((resolve) => login.on('exit', resolve));
    const { context, page } = await openPage(true);
    try {
      let stderr = '';
      const code = await new Promise((resolve, reject) => {
        login.stderr.on('data', (d) => {
          stderr += d;
          const match = /Your one-time code: (\S+)/.exec(stderr);
          if (match) resolve(match[1]);
        });
        exited.then(() => reject(new Error(`login ended early:\n${stderr}`)));
      });

      // The code page, as the browser opens it from the terminal's link; the person types the terminal's code.
      const shown = await page.goto(`${origin}/device`);
      assert.equal(shown.status(), 200, await page.content());
      await page.getByLabel('Code').fill(code);
      const typeCode = () => page.getByRole('button', { name: 'Continue' }).click();
      const typed = await posted(page, (u) => u.pathname === '/device', typeCode);
      assert.equal(typed.origin, origin, 'the code form names this origin (not "null")');
      assert.equal(typed.status, 200, await page.content());
      const approved = await posted(page, (u) => u.pathname === '/device/approve', () => page.getByRole('button', { name: 'Approve' }).click());
      assert.equal(approved.origin, origin, 'the approval form names this origin (not "null")');
      assert.equal(approved.status, 200, await page.content());
      assert.equal(shown.headers()['referrer-policy'], 'same-origin');
      assert.match(await page.locator('h1').innerText(), /^\S+ is signed in$/);
      assert.equal(await exited, 0, stderr);

      // The dashboard (served with its own referrer policy) writes through the SPA's fetch.
      const dashboard = await page.goto(`${origin}/#/account/computers`);
      assert.equal(dashboard.headers()['referrer-policy'], 'same-origin');
      assert.equal(await page.locator('meta[name="referrer"]').getAttribute('content'), 'same-origin');
      await page.getByTestId('computers').locator('[data-testid="revoke-key"]').first().waitFor();
      const revoked = await posted(page, (u) => u.pathname.startsWith('/api/'), () => page.getByTestId('revoke-key').first().click());
      assert.equal(revoked.origin, origin);
      assert.equal(revoked.status, 200);
      await page.getByTestId('computers-notice').waitFor();
      await page.getByTestId('no-computers').waitFor();
    } finally {
      await context.close();
      if (login.exitCode === null) login.kill('SIGTERM');
      rmSync(home, { recursive: true, force: true });
    }
  });
});
