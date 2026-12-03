// Named versions in History (overnight task 2026-10-25 §D) against a REAL
// `foliwake admin` process: the R1–R4 + rollback fixture (test/history/fixture.js)
// plus one more publication without a start page "/", in a fresh
// foliwake-test-* SeaweedFS bucket; a second, empty site in its own fresh
// bucket for cross-site checks; system Chrome via playwright-core.
//
// Covers: session/CSRF/Origin on the new mutations; name two versions, rename,
// remove; reload; admin restart; open each named version and follow a link to
// a second page (navigation stays on that version's host); the version without
// "/" (starts at an existing page); a concurrent rename conflict in the UI;
// cross-site refusal; a name with markup rendered as text; an unavailable
// historical version (its record deleted from the bucket); and refs/live.json
// + refs/preview.json byte- and ETag-identical before/after everything.
//
// FOLIWAKE_NAMED_SCREENS=<dir>: also writes desktop (1440) and mobile (390) screenshots there.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { AwsClient } from 'aws4fetch';

import { launchBrowser } from '../helpers/browser.js';
import { request, signIn as apiSignIn, startAdmin, waitFor, signInBrowser } from '../admin/helpers.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';
import { cleanupAll } from '../publish/helpers.js';
import { LIVE_HOST, SITE, buildHistoryFixture } from './fixture.js';

const storeEnv = await s3Environment();
const SCREENS = process.env.FOLIWAKE_NAMED_SCREENS || null;
const OTHER = 'other';
const NO_ROOT_TIME = '2026-10-24T09:00:00.000Z';
const XSS = '<img src=x onerror=alert(1)>';

let bucket;
let otherBucket;
let fx;
let file;
let admin;
let historyPort;
let browser;
let noRoot;
let refsBefore;
const dialogs = [];

async function shot(page, name) {
  if (!SCREENS) return;
  await mkdir(SCREENS, { recursive: true });
  await page.screenshot({ path: path.join(SCREENS, `${name}.png`), fullPage: true });
}

async function refs() {
  const store = bucket.makeStore();
  const out = {};
  for (const key of ['refs/live.json', 'refs/preview.json']) {
    const got = await store.get(key);
    out[key] = got.status === 'ok' ? { token: got.token, body: got.body.toString('base64') } : 'missing';
  }
  return out;
}

/** Deletes one object of the test bucket (only foliwake-test-*): an unavailable version. */
async function deleteObject(key) {
  const { endpoint, bucket: name, region, accessKeyId, secretAccessKey } = bucket.config;
  assert.ok(name.startsWith('foliwake-test-'));
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region, retries: 0 });
  const res = await fetch(await client.sign(`${endpoint.replace(/\/+$/, '')}/${name}/${key}`, { method: 'DELETE' }));
  await res.arrayBuffer();
  assert.ok(res.status === 204 || res.status === 200, `delete ${key}: ${res.status}`);
}

async function startTheAdmin() {
  admin = await startAdmin(file, { args: ['--history-port', '0'] });
  await waitFor(() => /Website history .*127\.0\.0\.1:(\d+)/.test(admin.stdout), 'history listener line');
  historyPort = Number(/Website history .*127\.0\.0\.1:(\d+)/.exec(admin.stdout)[1]);
}

before(async () => {
  if (storeEnv.skip) return;
  bucket = await createTestBucket(storeEnv);
  otherBucket = await createTestBucket(storeEnv);
  fx = await buildHistoryFixture(bucket.makeStore());
  // One more publication: "/" removed, only /about remains (a version without a start page).
  await rm(path.join(fx.ws, 'content/home.md'));
  fx.clock.set(NO_ROOT_TIME);
  const result = await fx.publisher.unpublish({ pages: ['home'], requestedBy: 'fixture' });
  assert.ok(result.state === 'committed' || result.state === 'done', JSON.stringify(result));
  noRoot = result.siteRelease;
  fx.publisher.close();
  await mkdir(path.join(fx.ws, 'content-other'), { recursive: true });
  file = path.join(fx.ws, 'foliwake.config.json');
  const site = (id, storage, extra) => ({ id, code: { root: '.', repository: null }, storage, ...extra });
  await writeFile(
    file,
    `${JSON.stringify(
      {
        version: 1,
        listeners: { livePort: 18380, previewPort: 18381 },
        sites: [
          site(SITE, { endpoint: bucket.config.endpoint, bucket: bucket.bucket }, { sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }], stateDir: './.foliwake', liveHosts: [LIVE_HOST], liveUrl: `https://${LIVE_HOST}`, previewBaseHost: `preview.${SITE}.localhost` }),
          site(OTHER, { endpoint: otherBucket.config.endpoint, bucket: otherBucket.bucket }, { sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content-other' } }], stateDir: './.foliwake-other', liveHosts: ['other.example.test'], previewBaseHost: `preview.${OTHER}.localhost` }),
        ],
      },
      null,
      2,
    )}\n`,
  );
  refsBefore = await refs();
  await startTheAdmin();
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await admin?.stop();
  if (process.env.FOLIWAKE_KEEP_HISTORY_BUCKET !== '1') {
    await bucket?.cleanup();
    await otherBucket?.cleanup();
  }
  await cleanupAll();
});

const hostOf = (release) => `r-${release.slice(3)}--${SITE}.history.localhost:${historyPort}`;

async function newPage(viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport, timezoneId: 'Europe/Berlin', locale: 'en-GB' });
  const page = await context.newPage();
  const record = { errors: [], csp: [] };
  await context.addInitScript(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  page.on('pageerror', (e) => record.errors.push(e.message));
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  page.record = record;
  return { page, context };
}

async function signIn(page) {
  await signInBrowser(page, admin);
  await page.getByRole('heading', { level: 1, name: 'Overview', exact: true }).waitFor();
}

async function openHistory(page) {
  await page.goto(`${admin.origin}/#/sites/${SITE}/history`);
  await page.getByRole('heading', { level: 1, name: 'History' }).waitFor();
  await page.locator('li[data-release]').first().waitFor();
}

async function nameVersion(page, release, name) {
  const panel = page.locator(`[data-testid="version-panel"][data-release="${release}"]`);
  await panel.waitFor();
  await panel.getByTestId('name-version').click();
  const dialog = page.getByTestId('name-dialog');
  await dialog.locator('#version-name').fill(name);
  await dialog.getByRole('button', { name: 'Save name' }).click();
  await page.getByTestId('names-notice').waitFor();
  await dialog.waitFor({ state: 'detached' });
}

async function selectInAll(page, release) {
  if ((await page.getByTestId('view-all').getAttribute('aria-pressed')) !== 'true') await page.getByTestId('view-all').click();
  await page.locator(`[data-testid="all-list"] li[data-release="${release}"] button`).click();
}

describe('named versions with a real admin', { skip: storeEnv.skip }, () => {
  test('API: session, CSRF and Origin required for the new mutations; no mutation on GET; cross-site refused', async () => {
    const r = fx.releases;
    const body = { name: 'x', expectedRevision: null };
    assert.equal((await request(admin, { path: `/api/sites/${SITE}/history/names` })).status, 401);
    assert.equal((await request(admin, { method: 'PUT', path: `/api/sites/${SITE}/history/${r.R2}/name`, body })).status, 401);
    const client = await apiSignIn(admin);
    const noCsrf = await request(admin, { method: 'PUT', path: `/api/sites/${SITE}/history/${r.R2}/name`, body, headers: { Cookie: client.cookie, Origin: admin.origin } });
    assert.deepEqual([noCsrf.status, noCsrf.json.error.code], [403, 'CSRF']);
    const crossOrigin = await client.put(`/api/sites/${SITE}/history/${r.R2}/name`, body, { Origin: `http://${hostOf(r.R2)}` });
    assert.deepEqual([crossOrigin.status, crossOrigin.json.error.code], [403, 'ORIGIN_REJECTED'], 'a history page cannot rename');
    const removeNoCsrf = await request(admin, { method: 'POST', path: `/api/sites/${SITE}/history/${r.R2}/name/remove`, body: { expectedRevision: null }, headers: { Cookie: client.cookie, Origin: admin.origin } });
    assert.equal(removeNoCsrf.status, 403);
    assert.equal((await client.get(`/api/sites/${SITE}/history/${r.R2}/name`)).status, 404, 'no mutation route answers GET');
    const empty = await client.get(`/api/sites/${SITE}/history/names`);
    assert.deepEqual([empty.status, empty.json.total], [200, 0]);
    assert.equal((await bucket.makeStore().get('history/named-versions.json')).status, 'missing', 'no GET created anything');
    // Cross-site: a release of "hist" through site "other" (its own bucket).
    const stolen = await client.put(`/api/sites/${OTHER}/history/${r.R2}/name`, body);
    assert.deepEqual([stolen.status, stolen.json.error.code], [404, 'HISTORY_NOT_PUBLISHED']);
    assert.equal((await client.get(`/api/sites/${OTHER}/history/${r.R2}`)).status, 404);
    assert.equal((await client.put(`/api/sites/nosuch/history/${r.R2}/name`, body)).status, 404);
    assert.equal((await otherBucket.makeStore().get('history/named-versions.json')).status, 'missing');
    assert.equal((await client.put(`/api/sites/${SITE}/history/${r.R2}/name`, { name: 'a‮b', expectedRevision: null })).json.error.code, 'NAME_INVALID');
  });

  test('browser: name two versions, rename, remove, markup as text, reload, conflict, restart, open each version, unavailable version', async () => {
    const r = fx.releases;
    let { page, context } = await newPage();
    await signIn(page);
    await openHistory(page);
    // No names yet: All publications is shown, with how to name a version.
    assert.equal(await page.getByTestId('view-all').getAttribute('aria-pressed'), 'true');
    await page.getByTestId('named-hint').waitFor();
    assert.equal((await page.getByTestId('view-named').textContent()).replace(/\s+/g, ' ').trim(), 'Named versions 0');
    await shot(page, '01-all-publications-no-names-1440');

    // Name two different versions.
    await selectInAll(page, r.R2);
    await nameVersion(page, r.R2, 'Before the redesign');
    assert.equal(await page.getByTestId('view-named').getAttribute('aria-pressed'), 'true', 'switches to Named versions after naming');
    await selectInAll(page, noRoot);
    await nameVersion(page, noRoot, `  ${XSS}  `);
    await selectInAll(page, r.R4a);
    await nameVersion(page, r.R4a, 'Client demo');
    await selectInAll(page, r.R1);
    await nameVersion(page, r.R1, 'Launch');
    // Rename one; remove one.
    await page.locator(`[data-testid="named-list"] li[data-release="${r.R4a}"] button`).click();
    const panel4a = page.locator(`[data-testid="version-panel"][data-release="${r.R4a}"]`);
    await panel4a.getByTestId('name-version').click();
    await page.locator('#version-name').fill('Client demo, final');
    await page.getByTestId('name-dialog').getByRole('button', { name: 'Save name' }).click();
    await page.locator(`[data-testid="named-list"] li[data-release="${r.R4a}"]`).filter({ hasText: 'Client demo, final' }).waitFor();
    await panel4a.getByTestId('remove-name').click();
    await shot(page, '04-remove-name-dialog-1440');
    await page.getByTestId('remove-name-dialog').getByRole('button', { name: 'Remove name' }).click();
    await page.getByTestId('names-notice').filter({ hasText: 'Removed the name' }).waitFor();
    await page.locator(`[data-testid="named-list"] li[data-release="${r.R4a}"]`).waitFor({ state: 'detached' });

    // Reload: the named view is the default and lists the three remaining names, newest publication first.
    await page.reload();
    await page.getByTestId('named-list').waitFor();
    assert.equal(await page.getByTestId('view-named').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await page.locator('[data-testid="named-list"] li').evaluateAll((li) => li.map((l) => l.dataset.release)), [noRoot, r.R2, r.R1]);
    // Markup in a name is text: no element was created and nothing ran.
    await page.locator(`[data-testid="named-list"] li[data-release="${noRoot}"] button`).click();
    assert.equal(await page.getByTestId('version-name').innerText(), XSS);
    assert.equal(await page.locator('main img').count(), 0, 'no <img> from a name');
    assert.equal(await page.locator(`[data-testid="named-list"] li[data-release="${noRoot}"] [data-slot="version-name"]`).innerText(), XSS);
    await page.getByTestId('browse-start').filter({ hasText: 'Starts at /about' }).waitFor();
    assert.equal(await page.getByTestId('browse-version').isEnabled(), true);
    await shot(page, '02-named-versions-1440');
    // The all-publications list shows the names as chips; the removed one is an ordinary publication again.
    await page.getByTestId('view-all').click();
    await page.locator(`[data-testid="all-list"] li[data-release="${r.R2}"] [data-slot="named-chip"]`).filter({ hasText: 'Before the redesign' }).waitFor();
    assert.equal(await page.locator(`[data-testid="all-list"] li[data-release="${r.R4a}"] [data-slot="named-chip"]`).count(), 0);
    assert.equal(await page.locator('[data-testid="all-list"] li').count(), 8, 'removing a name deleted no history');
    await shot(page, '03-all-publications-with-names-1440');

    // Concurrent rename: the dialog is open while another session renames the same version.
    await page.getByTestId('view-named').click();
    await page.locator(`[data-testid="named-list"] li[data-release="${r.R2}"] button`).click();
    await page.locator(`[data-testid="version-panel"][data-release="${r.R2}"]`).getByTestId('name-version').click();
    await page.locator('#version-name').fill('My rename');
    const other = await apiSignIn(admin);
    const current = (await other.get(`/api/sites/${SITE}/history/names`)).json.versions.find((v) => v.release === r.R2);
    const theirs = await other.put(`/api/sites/${SITE}/history/${r.R2}/name`, { name: 'Their rename', expectedRevision: current.revision });
    assert.equal(theirs.status, 200);
    const stale = await other.put(`/api/sites/${SITE}/history/${r.R2}/name`, { name: 'Stale', expectedRevision: current.revision });
    assert.deepEqual([stale.status, stale.json.error.code, stale.json.error.currentRevision, stale.json.error.current.name], [409, 'NAME_CONFLICT', theirs.json.version.revision, 'Their rename']);
    await page.getByTestId('name-dialog').getByRole('button', { name: 'Save name' }).click();
    await page.getByTestId('name-conflict').filter({ hasText: '“Their rename”' }).waitFor();
    await shot(page, '05-rename-conflict-1440');
    assert.equal((await other.get(`/api/sites/${SITE}/history/names`)).json.versions.find((v) => v.release === r.R2).name, 'Their rename', 'nothing was overwritten silently');
    await page.getByTestId('name-dialog').getByRole('button', { name: 'Save name' }).click(); // an explicit second decision
    await page.getByTestId('names-notice').filter({ hasText: 'My rename' }).waitFor();

    // A conflict whose current state is unavailable (no payload, names reload fails) claims nothing;
    // the 409 payload alone suffices when only the reload fails.
    const namesGet = (route) => (route.request().method() === 'GET' ? route.abort() : route.fallback());
    await page.route(`**/api/sites/${SITE}/history/names*`, namesGet);
    const bare = (route) => (route.request().method() === 'PUT' ? route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'NAME_CONFLICT', message: 'Changed meanwhile.' } }) }) : route.fallback());
    await page.route(`**/api/sites/${SITE}/history/${r.R2}/name`, bare);
    await page.locator(`[data-testid="version-panel"][data-release="${r.R2}"]`).getByTestId('name-version').click();
    await page.getByTestId('name-dialog').getByRole('button', { name: 'Save name' }).click();
    const unknown = await page.getByTestId('name-conflict').filter({ hasText: 'could not be loaded' }).innerText();
    assert.doesNotMatch(unknown, /removed/, 'no claim that the name was removed');
    await page.unroute(`**/api/sites/${SITE}/history/${r.R2}/name`, bare);
    const mine = (await other.get(`/api/sites/${SITE}/history/names`)).json.versions.find((v) => v.release === r.R2);
    assert.equal((await other.put(`/api/sites/${SITE}/history/${r.R2}/name`, { name: 'Their second rename', expectedRevision: mine.revision })).status, 200);
    await page.getByTestId('name-dialog').getByRole('button', { name: 'Save name' }).click();
    await page.getByTestId('name-conflict').filter({ hasText: '“Their second rename”' }).waitFor();
    await page.unroute(`**/api/sites/${SITE}/history/names*`, namesGet);
    await page.getByTestId('name-dialog').getByRole('button', { name: 'Save name' }).click(); // the payload's revision was taken
    await page.getByTestId('name-dialog').waitFor({ state: 'detached' });
    assert.equal((await other.get(`/api/sites/${SITE}/history/names`)).json.versions.find((v) => v.release === r.R2).name, 'My rename');

    // Restart the admin: names survive (they are in the bucket).
    await context.close();
    await admin.stop();
    await startTheAdmin();
    ({ page, context } = await newPage());
    await signIn(page);
    await openHistory(page);
    assert.deepEqual(await page.locator('[data-testid="named-list"] li [data-slot="version-name"]').allInnerTexts(), [XSS, 'My rename', 'Launch']);

    // Open each named version and browse to a second page; navigation stays in that version.
    await page.locator(`[data-testid="named-list"] li[data-release="${r.R2}"] button`).click();
    await page.getByTestId('browse-start').filter({ hasText: 'Starts at /.' }).waitFor();
    await page.locator(`[data-testid="version-panel"][data-release="${r.R2}"]`).getByTestId('browse-version').click();
    await page.waitForURL((url) => url.host === hostOf(r.R2) && url.pathname === '/');
    await page.locator('foliwake-history-banner').waitFor();
    await page.getByRole('link', { name: 'about us' }).click();
    await page.waitForURL(`http://${hostOf(r.R2)}/about`);
    assert.match(await page.locator('main').innerText(), /moved in 2024/);
    await shot(page, '06-open-named-second-page-1440');

    await openHistory(page);
    await page.locator(`[data-testid="named-list"] li[data-release="${noRoot}"] button`).click();
    await page.getByTestId('browse-start').filter({ hasText: 'Starts at /about (this version has no start page /)' }).waitFor();
    await page.locator(`[data-testid="version-panel"][data-release="${noRoot}"]`).getByTestId('browse-version').click();
    await page.waitForURL((url) => url.host === hostOf(noRoot) && url.pathname === '/about');
    await page.locator('foliwake-history-banner').waitFor();
    await page.getByRole('link', { name: 'home', exact: true }).click();
    await page.waitForURL((url) => url.host === hostOf(noRoot) && url.pathname === '/');
    assert.match(await page.locator('main').innerText(), /did not exist in this published version/, 'the missing start page is shown as missing, never as live content');
    await shot(page, '07-open-no-root-version-1440');

    await openHistory(page);
    await page.locator(`[data-testid="named-list"] li[data-release="${r.R1}"] button`).click();
    await page.locator(`[data-testid="version-panel"][data-release="${r.R1}"]`).getByTestId('browse-version').click();
    await page.waitForURL((url) => url.host === hostOf(r.R1) && url.pathname === '/');
    await page.getByRole('link', { name: 'about us' }).click();
    await page.waitForURL(`http://${hostOf(r.R1)}/about`);
    assert.match(await page.locator('main').innerText(), /We started in 2020\./);

    // Mobile (390 px): named view and the naming dialog, no sideways scrolling.
    const mobile = await newPage({ width: 390, height: 844 });
    await signIn(mobile.page);
    await openHistory(mobile.page);
    assert.equal(await mobile.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'no horizontal scroll at 390 px');
    await mobile.page.getByTestId('browse-start').filter({ hasText: 'Starts at' }).waitFor();
    await shot(mobile.page, '10-named-versions-390');
    await mobile.page.locator(`[data-testid="named-list"] li[data-release="${r.R2}"] button`).click();
    await mobile.page.locator(`[data-testid="version-panel"][data-release="${r.R2}"]`).getByTestId('name-version').click();
    await mobile.page.getByTestId('name-dialog').waitFor();
    await shot(mobile.page, '11-rename-dialog-390');
    await mobile.page.keyboard.press('Escape');
    await mobile.page.getByTestId('view-all').click();
    await shot(mobile.page, '12-all-publications-390');
    await mobile.context.close();

    // An unavailable historical version: R1's release record is deleted from the bucket.
    await context.close();
    await deleteObject(`site-releases/${r.R1}.json`);
    await admin.stop();
    await startTheAdmin();
    ({ page, context } = await newPage());
    await signIn(page);
    await openHistory(page);
    await page.locator(`[data-testid="named-list"] li[data-release="${r.R1}"] button`).click();
    const unavailable = page.getByTestId('version-unavailable');
    await unavailable.waitFor();
    assert.match(await unavailable.innerText(), /cannot be opened right now/);
    assert.match(await unavailable.innerText(), /Launch/);
    await shot(page, '08-unavailable-named-version-1440');
    await page.getByTestId('view-all').click();
    await page.getByTestId('history-incomplete').waitFor();
    await shot(page, '09-all-publications-incomplete-1440');
    // Its name can still be removed; the remaining names are unaffected.
    await page.getByTestId('view-named').click();
    await page.locator(`[data-testid="named-list"] li[data-release="${r.R1}"] button`).click();
    await unavailable.getByRole('button', { name: 'Remove name' }).click();
    await page.getByTestId('remove-name-dialog').getByRole('button', { name: 'Remove name' }).click();
    await page.locator(`[data-testid="named-list"] li[data-release="${r.R1}"]`).waitFor({ state: 'detached' });
    assert.deepEqual(await page.locator('[data-testid="named-list"] li [data-slot="version-name"]').allInnerTexts(), [XSS, 'My rename']);

    assert.deepEqual(page.record.errors, [], 'no page errors');
    assert.deepEqual(await page.evaluate(() => window.__csp), [], 'no CSP violations');
    await context.close();
    assert.deepEqual(dialogs, [], 'no alert() ever ran');
    assert.deepEqual(await refs(), refsBefore, 'refs/live.json and refs/preview.json: identical bytes and ETag after every naming operation');
  });
});
