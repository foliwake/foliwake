// Website history in a real browser (task acceptance 10): a REAL
// `foliwake admin` process over the R1–R4 + rollback fixture in a fresh
// foliwake-test-* SeaweedFS bucket; system Chrome via playwright-core.
// Covers: History screen (list, time selection in an explicit zone, Browse),
// navigation staying on one release host, banner, version-specific assets,
// the script/form/network policy, unauthenticated refusal.
//
// FOLIWAKE_HISTORY_SCREENS=<dir>: also writes screenshots there.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { request, signIn as apiSignIn, startAdmin, waitFor, signInBrowser } from '../admin/helpers.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';
import { cleanupAll } from '../publish/helpers.js';
import { LIVE_HOST, SITE, buildHistoryFixture } from '../history/fixture.js';

const storeEnv = await s3Environment();
const SCREENS = process.env.FOLIWAKE_HISTORY_SCREENS || null;

let bucket;
let fx;
let admin;
let historyPort;
let browser;

async function shot(page, name) {
  if (!SCREENS) return;
  await mkdir(SCREENS, { recursive: true });
  await page.screenshot({ path: path.join(SCREENS, `${name}.png`), fullPage: true });
}

before(async () => {
  if (storeEnv.skip) return;
  bucket = await createTestBucket(storeEnv);
  fx = await buildHistoryFixture(bucket.makeStore());
  fx.publisher.close();
  const file = path.join(fx.ws, 'foliwake.config.json');
  await writeFile(
    file,
    `${JSON.stringify(
      {
        version: 1,
        listeners: { livePort: 18180, previewPort: 18181 },
        sites: [
          {
            id: SITE,
            code: { root: '.', repository: null },
            sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
            storage: { endpoint: bucket.config.endpoint, bucket: bucket.bucket },
            stateDir: './.foliwake',
            liveHosts: [LIVE_HOST],
            liveUrl: `https://${LIVE_HOST}`,
            previewBaseHost: `preview.${SITE}.localhost`,
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  admin = await startAdmin(file, { args: ['--history-port', '0'] });
  await waitFor(() => /Website history .*127\.0\.0\.1:(\d+)/.test(admin.stdout), 'history listener line');
  historyPort = Number(/Website history .*127\.0\.0\.1:(\d+)/.exec(admin.stdout)[1]);
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await admin?.stop();
  if (bucket && process.env.FOLIWAKE_KEEP_HISTORY_BUCKET !== '1') await bucket.cleanup();
  await cleanupAll();
});

const hostOf = (release) => `r-${release.slice(3)}--${SITE}.history.localhost:${historyPort}`;

async function newPage() {
  const context = await browser.newContext({ viewport: { width: 1200, height: 860 }, timezoneId: 'Europe/Berlin', locale: 'en-GB' });
  const page = await context.newPage();
  const record = { csp: [], errors: [], requests: [] };
  await context.addInitScript(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  page.on('pageerror', (e) => record.errors.push(e.message));
  page.on('request', (r) => record.requests.push(r.url()));
  page.record = record;
  return { page, context };
}

async function signIn(page) {
  await signInBrowser(page, admin);
  await page.getByRole('heading', { level: 1, name: 'Pages', exact: true }).waitFor();
  await page.getByTestId('site-name').filter({ hasText: new RegExp(`^${SITE}$`) }).waitFor();
}

async function openHistory(page) {
  await page.evaluate(() => (window.location.hash = `#/sites/hist/history`));
  await page.getByRole('list', { name: 'Published versions' }).waitFor();
  await page.locator('li[data-release]').first().waitFor();
}

/** Selects a version in the list; its panel holds Browse, availability and technical details. */
async function selectVersion(page, release) {
  await page.locator(`li[data-release="${release}"]`).getByRole('button').click();
  const panel = page.locator(`[data-testid="version-panel"][data-release="${release}"]`);
  await panel.waitFor();
  return panel;
}

async function browse(page, release) {
  const panel = await selectVersion(page, release);
  await panel.getByTestId('browse-version').click();
  await page.waitForURL((url) => url.host === hostOf(release) && url.pathname === '/');
  await page.locator('foliwake-history-banner').waitFor();
}

describe('website history in the browser', { skip: storeEnv.skip }, () => {
  test('History screen: versions, time selection with an explicit zone, availability', async () => {
    const { page, context } = await newPage();
    await signIn(page);
    await openHistory(page);
    const rows = page.locator('li[data-release]');
    assert.equal(await rows.count(), 7);
    assert.equal(await rows.first().getAttribute('data-release'), fx.releases.RB);
    assert.match(await rows.first().innerText(), /24 Oct( 2026)? 09:30/);
    assert.match(await rows.first().innerText(), /Made (version \d+|an earlier version) live again/);
    // The zone is said once, in the header; the exact time with its zone is the time's title.
    assert.match(await page.getByTestId('history-zone').innerText(), /^Times in Europe\/Berlin \(UTC\+\d\)$/);
    const newest = await selectVersion(page, fx.releases.RB);
    assert.match(await newest.getByTestId('version-event').getAttribute('title'), /24 Oct 2026, 09:30 \(Europe\/Berlin, UTC\+02:00\)/);
    assert.match(await page.locator(`li[data-release="${fx.releases.R3}"]`).innerText(), /Released code\s+Page content unchanged/);
    const r1 = await selectVersion(page, fx.releases.R1);
    await r1.getByTestId('version-technical').locator('summary').first().click();
    await r1.getByRole('button', { name: /Check that every file/ }).click();
    await r1.getByText('Available').waitFor();
    await shot(page, '01-history-list');
    // 18:30 in Berlin = 16:30Z: after the code-only publication R3 (16:05Z), before R4a (16:05Z+2h).
    await page.getByTestId('find-at').locator('summary').click();
    await page.getByLabel(/Date and time/).fill('2026-10-23T18:30');
    await page.getByRole('button', { name: 'Find version' }).click();
    const result = page.getByTestId('history-at-result');
    await result.waitFor();
    await result.and(page.locator(`[data-release="${fx.releases.R3}"]`)).waitFor();
    assert.match(await result.innerText(), /Code released \(content unchanged\)/);
    // 20:05 Berlin = 18:05Z: exactly R4a's go-live (inclusive boundary).
    await page.getByLabel(/Date and time/).fill('2026-10-23T20:05');
    await page.getByRole('button', { name: 'Find version' }).click();
    await result.and(page.locator(`[data-release="${fx.releases.R4a}"]`)).waitFor();
    await shot(page, '02-history-time-selection');
    await context.close();
  });

  test('Browse R1: banner, navigation stays on the release, old image, frontend X runs', async () => {
    const { page, context } = await newPage();
    await signIn(page);
    await openHistory(page);
    await browse(page, fx.releases.R1);
    const banner = page.locator('foliwake-history-banner');
    assert.match(await banner.locator('.title').innerText(), /^Viewing published version from 21 Oct 2026, 11:00 \(Europe\/Berlin, UTC\+02:00\) — read-only$/);
    assert.equal(await banner.getByRole('link', { name: 'Back to history' }).getAttribute('href'), `${admin.origin}/#/sites/${SITE}/history`);
    assert.equal(await banner.getByRole('link', { name: 'Open current website' }).getAttribute('href'), `https://${LIVE_HOST}`);
    assert.equal(await banner.getByRole('button', { name: /restore/i }).count(), 0, 'no Restore control');
    assert.equal(await page.evaluate(() => document.querySelector('main').contains(document.querySelector('foliwake-history-banner'))), false, 'banner is outside the article');
    assert.equal(await page.locator('main h1').innerText(), 'Home, first edition');
    await page.waitForFunction(() => document.documentElement.dataset.historyFrontend === 'X');
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).borderTopColor), 'rgb(10, 120, 10)');
    const img = page.locator('main img');
    await page.waitForFunction(() => document.querySelector('main img')?.complete && document.querySelector('main img').naturalWidth > 0);
    assert.match(await img.evaluate((i) => i.currentSrc), new RegExp(`^http://${hostOf(fx.releases.R1).replace(/[.]/g, '\\.')}/media/`));
    await shot(page, '03-r1-home');
    // Root-relative link.
    await page.getByRole('link', { name: 'about us' }).click();
    await page.waitForURL(`http://${hostOf(fx.releases.R1)}/about`);
    assert.match(await page.locator('main').innerText(), /We started in 2020\./);
    await page.locator('foliwake-history-banner').waitFor();
    // Absolute same-site link (rewritten) back home, then the absolute about link.
    await page.getByRole('link', { name: 'home' }).click();
    await page.waitForURL(`http://${hostOf(fx.releases.R1)}/`);
    await page.getByRole('link', { name: 'absolute about link' }).click();
    await page.waitForURL(`http://${hostOf(fx.releases.R1)}/about?from=home#team`);
    // External link is visibly marked.
    await page.goBack();
    await page.waitForURL(`http://${hostOf(fx.releases.R1)}/`);
    const marker = await page.getByRole('link', { name: 'external page' }).evaluate((a) => getComputedStyle(a, '::after').content);
    assert.match(marker, /↗/);
    // Everything requested stayed on this release host (no live, no admin, no external).
    const elsewhere = page.record.requests.filter((u) => !u.startsWith(`http://${hostOf(fx.releases.R1)}/`) && !u.startsWith(admin.origin));
    assert.deepEqual(elsewhere, []);
    assert.deepEqual(page.record.errors, []);
    await context.close();
  });

  test('script/form policy: mutations 405, external and admin requests blocked, forms and workers disabled', async () => {
    const { page, context } = await newPage();
    await signIn(page);
    await openHistory(page);
    await browse(page, fx.releases.R1);
    const outcome = await page.evaluate(async (adminOrigin) => {
      const out = {};
      out.post = (await fetch('/about', { method: 'POST', body: 'x' })).status;
      out.get = (await fetch('/about')).status;
      for (const [name, url] of [['external', 'https://example.org/'], ['admin', `${adminOrigin}/api/project`], ['live', 'https://hist.example.test/']]) {
        try {
          await fetch(url);
          out[name] = 'reached';
        } catch {
          out[name] = 'blocked';
        }
      }
      try {
        await navigator.serviceWorker.register('/code/x/sw.js');
        out.worker = 'registered';
      } catch {
        out.worker = 'refused';
      }
      return out;
    }, admin.origin);
    assert.deepEqual(outcome, { post: 405, get: 200, external: 'blocked', admin: 'blocked', live: 'blocked', worker: 'refused' });
    // A form submission (e.g. one a historical script would build) is blocked by form-action 'none'.
    const before = page.url();
    await page.evaluate(() => {
      const form = document.createElement('form');
      form.method = 'post';
      form.action = '/about';
      document.body.append(form);
      form.submit();
    });
    await page.waitForTimeout(300);
    assert.equal(page.url(), before, 'the form did not navigate');
    const csp = await page.evaluate(() => window.__csp);
    assert.ok(csp.some((v) => v.startsWith('form-action')), csp.join('\n'));
    assert.ok(csp.some((v) => v.startsWith('connect-src')), csp.join('\n'));
    await context.close();
  });

  test('R3 frontend Y, R4b removed page, rollback version; unauthenticated refusal', async () => {
    const { page, context } = await newPage();
    await signIn(page);
    await openHistory(page);
    await browse(page, fx.releases.R3);
    await page.waitForFunction(() => document.documentElement.dataset.historyFrontend === 'Y');
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).borderTopColor), 'rgb(200, 20, 20)');
    assert.equal(await page.locator('main h1').innerText(), 'Home, first edition', 'content unchanged by the code-only publication');
    await shot(page, '04-r3-frontend-y');

    await page.locator('foliwake-history-banner').getByRole('link', { name: 'Back to history' }).click();
    await page.getByRole('list', { name: 'Published versions' }).waitFor();
    await page.locator('li[data-release]').first().waitFor();
    await browse(page, fx.releases.R4b);
    const response = await page.goto(`http://${hostOf(fx.releases.R4b)}/about`);
    assert.equal(response.status(), 404);
    assert.match(await page.locator('main').innerText(), /did not exist in this published version/);
    await page.locator('foliwake-history-banner').waitFor();
    await shot(page, '05-r4b-removed-page');

    await page.goto(`${admin.origin}/#/sites/${SITE}/history`);
    await page.locator('li[data-release]').first().waitFor();
    await browse(page, fx.releases.RB);
    await page.waitForFunction(() => document.documentElement.dataset.historyFrontend === 'X');
    await page.getByRole('link', { name: 'about us' }).click();
    await page.waitForURL(`http://${hostOf(fx.releases.RB)}/about`);
    assert.match(await page.locator('main').innerText(), /moved in 2024/);
    await shot(page, '06-rollback-version');
    await context.close();

    const anonymous = await newPage();
    const denied = await anonymous.page.goto(`http://${hostOf(fx.releases.R1)}/`);
    assert.equal(denied.status(), 401);
    assert.match(await anonymous.page.locator('body').innerText(), /Sign-in required/);
    const asset = await anonymous.page.goto(`http://${hostOf(fx.releases.R1)}/code/${fx.codeX}/styles/styles.css`);
    assert.equal(asset.status(), 401);
    await shot(anonymous.page, '07-unauthenticated');
    await anonymous.context.close();
  });

  test('admin history API: session, CSRF and Origin required; malformed input refused', async () => {
    const r = fx.releases;
    assert.equal((await request(admin, { path: `/api/sites/${SITE}/history` })).status, 401);
    const client = await apiSignIn(admin);
    const list = await client.get(`/api/sites/${SITE}/history?limit=2`);
    assert.equal(list.status, 200);
    assert.equal(list.json.entries.length, 2);
    assert.equal(list.json.availability, 'not_checked');
    const noCsrf = await request(admin, { method: 'POST', path: `/api/sites/${SITE}/history/${r.R1}/open`, body: {}, headers: { Cookie: client.cookie, Origin: admin.origin } });
    assert.equal(noCsrf.status, 403);
    const crossOrigin = await client.post(`/api/sites/${SITE}/history/${r.R1}/open`, {}, { Origin: `http://${hostOf(r.R1)}` });
    assert.equal(crossOrigin.status, 403, 'a history page cannot mint grants');
    assert.equal((await client.post(`/api/sites/${SITE}/history/not-an-id/open`, {})).status, 400);
    assert.equal((await client.post(`/api/sites/${SITE}/history/sr_${'0'.repeat(32)}/open`, {})).json.error.code, 'HISTORY_NOT_PUBLISHED');
    assert.equal((await client.get(`/api/sites/${SITE}/history/at?time=2026-10-23T18:05`)).json.error.code, 'BAD_TIME', 'a time without zone is ambiguous');
    const at = await client.get(`/api/sites/${SITE}/history/at?time=${encodeURIComponent('2026-10-23T20:05:00+02:00')}`);
    assert.equal(at.json.entry.release, r.R4a);
    const opened = await client.post(`/api/sites/${SITE}/history/${r.R1}/open`, { timeZone: 'UTC' });
    assert.equal(opened.status, 200);
    assert.match(opened.json.url, new RegExp(`^http://${hostOf(r.R1).replace(/[.]/g, '\\.')}/_foliwake-history/enter\\?grant=[A-Za-z0-9_-]{43}$`));
    assert.equal((await client.get(`/api/sites/nosuch/history`)).status, 404);
  });
});
