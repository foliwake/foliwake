// Browser tests of the dashboard UI (admin-ui/) against the FIXTURE
// API (admin-ui/dev/fixture-api.js). The UI is built with Vite into a
// temporary directory and served with the production headers (CSP
// `default-src 'self'; img-src 'self' blob:; frame-src blob:; frame-ancestors 'self'`). Uses the system Chrome via
// playwright-core, like the other browser tests.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { fixturePages, withFolders } from '../../admin-ui/dev/fixture-pages.js';
import { fixtureStorageSummary } from '../../admin-ui/dev/fixture-storage.js';
import { launchBrowser } from '../helpers/browser.js';
import { RELEASE, routeHistory } from './history-routes.js';
import { routeActivity } from './sources-routes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Simulated server environment: these values must never reach the browser.
const SENTINEL = 'SENTINEL-SECRET-VALUE-7f3c9a';
const ENV = Object.fromEntries(
  ['LEARN_R2_ACCESS_KEY_ID', 'LEARN_R2_SECRET_ACCESS_KEY', 'LEARN_PREVIEW_TOKEN', 'LEARN_PURGE_TOKEN', 'EXAMPLE_CMS_TOKEN', 'HELLO_S3_SECRET_ACCESS_KEY'].map((n) => [n, `${SENTINEL}-${n}`]),
);

let outDir;
let server;
let browser;
/** Every opened page's observations, checked by the final test. */
const observed = [];

before(async () => {
  outDir = await mkdtemp(path.join(tmpdir(), 'foliwake-admin-ui-'));
  const { build } = await import('vite');
  await build({ configFile: path.join(ROOT, 'admin-ui/vite.config.ts'), logLevel: 'warn', build: { outDir, emptyOutDir: true } });
  const { startFixtureServer } = await import('../../admin-ui/dev/serve-built.js');
  server = await startFixtureServer({ dir: outDir, env: ENV, delayMs: 30 });
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.close();
  if (outDir) await rm(outDir, { recursive: true, force: true });
});

async function openPage({ viewport = { width: 1280, height: 900 }, context: shared } = {}) {
  const context = shared ?? (await browser.newContext({ viewport }));
  const page = await context.newPage();
  const record = { console: [], external: [], csp: [], api: [], bodies: [] };
  observed.push(record);
  await page.addInitScript(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith(server.origin)) return route.continue();
    record.external.push(url);
    return route.abort();
  });
  page.on('console', (m) => {
    if (m.type() !== 'error' && m.type() !== 'warning') return;
    // Chrome logs every non-2xx response; expected API refusals (401 bad token,
    // 404 unknown site, 409 conflict, 422 validation) are part of the flows under test.
    if (/status of (401|404|409|422|501)/.test(m.text()) && m.location().url.includes("/api/")) return;
    // The refused sign-in link of the sign-in test.
    if (/status of 401/.test(m.text()) && m.location().url.includes('/auth/sign-in?token=not-the-token')) return;
    record.console.push(`${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => record.console.push(`pageerror: ${e.message}`));
  page.on('request', (r) => {
    if (r.url().includes('/api/')) record.api.push(`${r.method()} ${new URL(r.url()).pathname}`);
  });
  page.on('response', async (r) => {
    if (r.url().includes('/api/')) {
      try {
        record.bodies.push(await r.text());
      } catch {
        /* no body */
      }
    }
  });
  page.record = record;
  page.collectCsp = async () => record.csp.push(...(await page.evaluate(() => window.__csp ?? [])));
  return { page, context };
}

/** Signs in: the workspace opens on the first site's Pages. */
async function signIn(opts) {
  const opened = await openPage(opts);
  await opened.page.goto(server.loginUrl);
  await waitForSite(opened.page, 'learn');
  return opened;
}

const go = (page, hash) => page.evaluate((h) => (window.location.hash = h), hash);
/** The workspace opens on Pages with the site named in the site switcher. */
async function waitForSite(page, id, heading = 'Pages') {
  await page.getByRole('heading', { level: 1, name: heading }).waitFor();
  await page.getByTestId('site-name').filter({ hasText: new RegExp(`^${id}$`) }).waitFor();
}
/** Opens a <details> disclosure by test ID (closed by default in the redesign). */
async function openDetails(page, testId) {
  const details = page.getByTestId(testId);
  await details.waitFor({ state: 'attached' });
  if (!(await details.evaluate((d) => d.open))) await details.locator('summary').first().click();
  await page.locator(`[data-testid="${testId}"][open]`).waitFor({ state: 'attached' });
}
/** A source opens in a drawer (by its name, or on Edit settings from its ⋯); any other open drawer is closed first. */
async function openSource(page, id, via = 'name') {
  const drawer = page.locator(`[data-testid="source-drawer"][data-source="${id}"]`);
  if ((await drawer.count()) > 0) return drawer;
  if ((await page.getByTestId('source-drawer').count()) > 0) {
    await page.keyboard.press('Escape');
    await page.getByTestId('source-drawer').waitFor({ state: 'detached' });
  }
  const row = page.locator(`li[data-source="${id}"]`);
  if (via === 'configure') {
    await row.getByTestId('source-menu-button').click();
    await row.getByTestId('source-menu').getByRole('button', { name: 'Edit settings' }).click();
  } else await row.locator(`[data-open-source="${id}"]`).click();
  await drawer.waitFor();
  return drawer;
}
/** The source's closed Details, inside its drawer's status view. */
async function openSourceDetails(page, id) {
  const drawer = await openSource(page, id);
  if ((await drawer.getAttribute('data-mode')) === 'settings') {
    await drawer.getByRole('button', { name: 'Back to status' }).click();
    await page.locator(`[data-testid="source-drawer"][data-source="${id}"][data-mode="source"]`).waitFor();
  }
  await openDetails(page, `details-${id}`);
  return drawer;
}
/** Signs out through the account menu. */
async function signOut(page) {
  await page.getByTestId('account-button').click();
  await page.locator('#account-menu').getByRole('button', { name: 'Sign out', exact: true }).click();
}
async function switchSite(page, id) {
  await page.getByTestId('site-switcher').click();
  await page.locator(`#site-menu a[data-site="${id}"]`).click();
}

/** Pages: untick everything (the selection starts as every page to publish), then tick `ids`. */
async function selectOnly(page, ids) {
  await page.getByRole('button', { name: 'Select none' }).click();
  for (const id of ids) await page.locator(`tr[data-page="${id}"]`).getByRole('checkbox').check();
}
/** The proof strip's register line: each segment's state, sources → preview, preview → live. */
const segments = (page) => page.getByTestId('path-strip').locator('[data-segment]').evaluateAll((els) => els.map((el) => el.dataset.segment));
/** Routes the release view through `change`, and the Pages API over the changed pages (fixture-pages.js). */
async function withRelease(page, change) {
  let view = null;
  await page.route('**/api/sites/learn/release', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const before = body.preview?.release;
    change(body);
    body.pages = withFolders(body.pages);
    // Pages change only with a new preview: a routed view is another one, so the Pages API is read again.
    if (body.preview && body.preview.release === before) body.preview.release = body.expect.preview = 'sr_fixture_preview_0099';
    view = body;
    await route.fulfill({ response, json: body });
  });
  await page.route('**/api/rpc/{pages.tree,pages.list,pages.search,channels.changes}*', async (route) => {
    const url = new URL(route.request().url());
    const procedure = url.pathname.split('/').pop();
    const input = JSON.parse(url.searchParams.get('input') ?? '{}');
    if (!view) return route.continue();
    const api = fixturePages({ pages: view.pages, preview: view.preview?.release ?? null, live: view.live?.release ?? null });
    const method = { 'pages.tree': 'tree', 'pages.list': 'list', 'pages.search': 'search', 'channels.changes': 'changes' }[procedure];
    await route.fulfill({ json: { result: { data: api[method](input) } } });
  });
}

/** The steps of a code deploy with these states, in order. */
const deploySteps = (states) => ['fetch', 'build', 'prepare', 'rebuild', 'verify'].map((name, i) => ({ name, state: states[i] }));
/** A `code.deploy` operation as operations.list reports it: running, at step 4 of 5. */
function runningDeploy(at) {
  return {
    id: 'op_fixture_deploy',
    kind: 'code.deploy',
    site: 'learn',
    state: 'running',
    stage: 'rebuild: 120 of 900 pages',
    steps: deploySteps(['succeeded', 'succeeded', 'succeeded', 'running', 'pending']),
    cancellable: false,
    cancelRequested: false,
    startedAt: at,
  };
}

/** A code rollout view (GET /api/sites/learn/code-rollout) with live code and nothing waiting or running. */
function rolloutView(at) {
  return {
    available: true,
    live: {
      siteRelease: 'sr_fixture_live_0001',
      codeRelease: 'cd_fixture_live',
      sourceRevision: 'git:1111111aaaaaaa',
      committedAt: at,
      kind: 'site_migration',
    },
    rollbackTarget: null,
    previewOnOtherCode: false,
    rollbackTo: null,
    liveIsRollback: false,
    mode: 'auto',
    pages: null,
    run: null,
  };
}

describe('admin dashboard (fixture API)', () => {
  test('sign-in: signed out, the screen sends to the e-mail sign-in; a followed link gives the cookie session; a bad link is refused', async () => {
    const { page, context } = await openPage();
    await page.goto(`${server.origin}/`);
    await page.getByRole('heading', { name: 'Sign in to the admin' }).waitFor();
    assert.equal(await page.getByRole('link', { name: 'Sign in by e-mail' }).getAttribute('href'), '/auth/sign-in?returnTo=%2F');
    // Docker: the command that finds the instance's container itself, never a container name that may not exist.
    const hint = await page.getByTestId('sign-in-hint').innerText();
    assert.match(hint, /foliwake docker link <instance>/);
    assert.doesNotMatch(hint, /docker exec foliwake/);
    const bad = await page.goto(`${server.origin}/auth/sign-in?token=not-the-token`);
    assert.equal(bad?.status(), 401);

    await page.goto(server.loginUrl);
    await waitForSite(page, 'learn');
    assert.ok(!page.url().includes(server.api.token), `the link leaves the address bar: ${page.url()}`);
    const cookies = await context.cookies();
    const session = cookies.find((c) => c.name === 'foliwake_admin');
    assert.ok(session?.httpOnly && session.sameSite === 'Strict', 'HttpOnly SameSite=Strict session cookie');

    await page.getByTestId('site-switcher').click();
    const options = await page.locator('#site-menu a[data-site]').allTextContents();
    assert.deepEqual(options, ['learn', 'hello-world (problem)']);
    await page.keyboard.press('Escape');
    await page.locator('#site-menu').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'site-switcher', 'Escape returns focus to the switcher');
    // Reload keeps the session; logout ends it.
    await page.reload();
    await waitForSite(page, 'learn');
    await signOut(page);
    await page.getByRole('heading', { name: 'Sign in to the admin' }).waitFor();
    await page.collectCsp();
    await context.close();
  });

  test('a site whose resolution failed shows its problem; the healthy site stays usable', async () => {
    const { page, context } = await signIn();
    await switchSite(page, 'hello-world');
    await page.getByTestId('site-problem').waitFor();
    assert.match(await page.getByTestId('site-problem').innerText(), /SITE_RESOLUTION_FAILED/);
    await go(page, '#/sites/hello-world/sources');
    await page.getByRole('heading', { level: 1, name: 'Sources' }).waitFor();
    // Read-only connection checks live under "Plugins and troubleshooting" (the approved mock).
    await openDetails(page, 'sources-more');
    assert.equal(await page.getByRole('button', { name: 'Check connections' }).isDisabled(), true);
    await switchSite(page, 'learn');
    await waitForSite(page, 'learn', 'Sources');
    // Unknown site IDs never fall back to another site.
    await go(page, '#/sites/nope/pages');
    await page.getByRole('heading', { name: 'Site not available' }).waitFor();
    assert.match(page.url(), /#\/sites\/nope\/pages$/);
    await page.collectCsp();
    await context.close();
  });

  test('source form is rendered from the plugin configSchema, with client and server field errors', async () => {
    const { page, context } = await signIn();
    await go(page, '#/sites/learn/sources');
    const drawer = await openSource(page, 'help', 'configure');
    const form = drawer.locator('form');
    const schema = form.locator('[data-plugin="example-headless-cms"]');
    await schema.waitFor();
    // Every schema type has an engine-owned control.
    assert.equal(await schema.getByLabel('API base URL').getAttribute('type'), 'url');
    assert.equal(await schema.getByLabel('Environment').evaluate((el) => el.tagName), 'SELECT');
    assert.deepEqual(await schema.getByLabel('Environment').locator('option').allTextContents(), ['— Not set —', 'master', 'staging'], 'optional enum offers “not set”');
    assert.equal(await schema.getByLabel('Page size').getAttribute('type'), 'number');
    assert.equal(await schema.getByLabel('Page size').getAttribute('max'), '100');
    assert.equal(await schema.getByLabel('Include drafts in sync').getAttribute('type'), 'checkbox');
    assert.equal(await schema.getByLabel('Content type 1').inputValue(), 'article');
    assert.equal(await schema.locator('fieldset legend', { hasText: 'Field mapping' }).count(), 1);
    assert.equal(await schema.getByLabel('Title field').inputValue(), 'title');
    // Credential fields: names only.
    assert.equal(await form.getByLabel('Delivery token variable').inputValue(), 'EXAMPLE_CMS_TOKEN');

    // Client-side validation: nothing is sent.
    const before = page.record.api.length;
    await schema.getByLabel('Space').fill('X');
    await schema.getByLabel('Page size').fill('500');
    await schema.getByLabel('Content type 2').fill('');
    await form.getByLabel('Delivery token variable').fill('not a name');
    await form.getByRole('button', { name: 'Save source settings' }).click();
    await form.getByText('Page size must be at most 100.').waitFor();
    await form.getByText('Space needs at least 2 characters.').waitFor();
    await form.getByText('Item 2 is empty.').waitFor();
    await form.getByText(/environment-variable name/).first().waitFor();
    assert.equal(await schema.getByLabel('Page size').getAttribute('aria-invalid'), 'true');
    assert.deepEqual(page.record.api.slice(before).filter((r) => !r.startsWith('GET')), [], 'no write or validate request');

    // Server-only semantic error (plugin validateConfig) is shown inline on its field.
    await schema.getByLabel('Space').fill('learn-help');
    await schema.getByLabel('Page size').fill('25');
    await schema.getByRole('button', { name: /Remove.*Content types item 2/ }).click();
    await form.getByLabel('Delivery token variable').fill('EXAMPLE_CMS_TOKEN');
    await schema.getByLabel('API base URL').fill('http://cms.example.com');
    await form.getByRole('button', { name: 'Save source settings' }).click();
    await form.getByText('The CMS delivery API must use https.').waitFor();
    assert.equal(await schema.getByLabel('API base URL').getAttribute('aria-invalid'), 'true');
    assert.ok(page.record.api.includes('POST /api/config/validate'));
    assert.ok(!page.record.api.includes('PUT /api/sites/learn'), 'invalid candidate is not saved');

    // Valid → saved; the earlier check result of this source becomes stale (already stale in the fixture),
    // and the saved notice lists what is required next.
    await schema.getByLabel('API base URL').fill('https://cms2.example.com');
    await form.getByRole('button', { name: 'Save source settings' }).click();
    await page.getByTestId('saved-notice').waitFor();
    assert.match(await page.getByTestId('saved-notice').innerText(), /Next CLI command/);
    // A saved source closes its drawer; focus returns to the source's name.
    await page.getByTestId('source-drawer').waitFor({ state: 'detached' });
    assert.match(page.url(), /#\/sites\/learn\/sources$/);
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-open-source') === 'help');
    await openSourceDetails(page, 'help');
    assert.match(await page.getByTestId('states-help').innerText(), /Stale/);
    await page.collectCsp();
    await context.close();
  });

  test('check results are labelled with the revision they tested and become stale after a change', async () => {
    const { page, context } = await signIn();
    await go(page, '#/sites/learn/sources');
    const drawer = await openSourceDetails(page, 'lessons');
    await drawer.getByRole('button', { name: /Check connection/ }).click();
    await page.getByTestId('check-lessons').filter({ hasText: 'Passed' }).waitFor();
    assert.doesNotMatch(await page.getByTestId('states-lessons').innerText(), /Stale/);
    assert.match(await page.getByTestId('check-lessons').innerText(), /configuration revision sha256:/);
    // The settings form is in the same drawer, on demand.
    await drawer.getByRole('button', { name: 'Edit settings' }).click();
    await drawer.getByLabel('Content folder').fill('/workspace/learn-content-2');
    await drawer.getByRole('button', { name: 'Save source settings' }).click();
    await page.getByTestId('saved-notice').waitFor();
    await page.getByTestId('source-drawer').waitFor({ state: 'detached' });
    await openSourceDetails(page, 'lessons');
    await page.getByTestId('states-lessons').filter({ hasText: 'Stale' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByTestId('source-drawer').waitFor({ state: 'detached' });
    // No filled button on Sources: updating every source is on Pages, one quiet link says so.
    assert.equal(await page.locator('main .bg-primary').count(), 0, 'no filled primary');
    assert.equal(await page.getByRole('button', { name: /sync|publish|preview/i }).count(), 0);
    assert.equal(await page.getByTestId('update-all-note').getByRole('link', { name: 'Pages' }).getAttribute('href'), '#/sites/learn/pages');
    // A snapshot source has Update under its ⋯; a Markdown folder, read with each preview, has none.
    const menuOf = async (id) => {
      const row = page.locator(`li[data-source="${id}"]`);
      await row.getByTestId('source-menu-button').click();
      const labels = await row.getByTestId('source-menu').getByRole('button').allInnerTexts();
      await page.keyboard.press('Escape');
      return labels;
    };
    assert.deepEqual(await menuOf('lessons'), ['Edit settings'], 'a Markdown folder is not paused');
    assert.deepEqual(await menuOf('help'), ['Update', 'Edit settings', 'Pause…']);
    await page.collectCsp();
    await context.close();
  });

  test('credential status shows variable names and set/missing, never values', async () => {
    const { page, context } = await signIn();
    for (const screen of ['sources', 'storage', 'addresses', 'cdn', 'pages', 'code', 'history', 'history/activity', 'settings']) {
      await go(page, `#/sites/learn/${screen}`);
      await page.waitForTimeout(150);
    }
    await go(page, '#/sites/learn/sources');
    await openSourceDetails(page, 'help');
    const creds = page.getByTestId('credentials-help');
    await creds.waitFor();
    const text = await creds.innerText();
    assert.match(text, /EXAMPLE_CMS_TOKEN\s+Variable set/);
    assert.match(text, /EXAMPLE_CMS_PREVIEW_KEY\s+Variable missing/);
    await go(page, '#/sites/hello-world/settings/storage');
    await page.locator('[data-credential="storage.accessKeyEnv"] [data-credential-status="missing"]').waitFor();
    await page.locator('[data-credential="storage.secretKeyEnv"] [data-credential-status="set"]').waitFor();
    const html = await page.content();
    const storage = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
    for (const haystack of [html, storage, ...page.record.bodies]) assert.ok(!haystack.includes(SENTINEL), 'a credential value reached the browser');
    await page.collectCsp();
    await context.close();
  });

  test('bound storage fields are not offered for editing, the summary shows them, and the server refuses them too', async () => {
    const { page, context } = await signIn();
    await go(page, '#/sites/learn/settings/storage');
    await page.getByLabel('Signing region').waitFor();
    for (const label of ['Endpoint', 'Bucket', 'State folder']) {
      assert.equal(await page.getByRole('textbox', { name: label }).count(), 0, `${label} is not an input once bound`);
    }
    assert.equal(await page.getByLabel('Signing region').getAttribute('readonly'), null);
    const details = page.getByTestId('storage-details');
    await details.locator('summary').click();
    const shown = await details.innerText();
    assert.match(shown, /Endpoint\s+https:\/\/example-account\.r2\.cloudflarestorage\.com/);
    assert.match(shown, /Bucket\s+learn-site/);
    assert.match(shown, /State folder\s+\S*state\/learn/);
    const status = await page.evaluate(async () => {
      const s = await (await fetch('/api/session')).json();
      const p = await (await fetch('/api/project')).json();
      const site = (await (await fetch('/api/sites/learn')).json()).raw;
      const r = await fetch('/api/sites/learn', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Foliwake-CSRF': s.csrf },
        body: JSON.stringify({ revision: p.revision, site: { ...site, storage: { ...site.storage, bucket: 'other-bucket' } } }),
      });
      return [r.status, (await r.json()).error.code];
    });
    assert.deepEqual(status, [422, 'FIELD_BOUND']);
    await page.collectCsp();
    await context.close();
  });

  /**
   * Shows `learn` with another storage entry, as the server would send it (read again on a reload): its
   * view and core's summary of it (the fixture's answer for that entry).
   */
  async function learnStoredAt(page, storage) {
    await page.route('**/api/sites/learn', async (route) => {
      const response = await route.fetch();
      const view = await response.json();
      view.raw.storage = storage;
      await route.fulfill({ response, json: view });
    });
    await page.route(/\/api\/rpc\/sites\.storageSummary\?/, (route) =>
      route.fulfill({ json: { result: { data: fixtureStorageSummary({ id: 'learn', storage }, ENV) } } }),
    );
    await page.reload();
    await waitForSite(page, 'learn');
  }

  const summaryOf = async (page, site) => {
    await go(page, `#/sites/${site}/settings/storage`);
    const summary = page.getByTestId('storage-summary');
    await summary.waitFor();
    return summary;
  };

  test('storage summary: one sentence per kind and only the facts of that kind, never a key value', async () => {
    const { page, context } = await signIn();
    const r2 = await summaryOf(page, 'learn');
    assert.equal(await r2.getAttribute('data-kind'), 'r2');
    assert.match(await r2.innerText(), /learn’s releases are in Cloudflare R2 bucket learn-site\./);
    const facts = await page.getByTestId('storage-facts').innerText();
    assert.match(facts, /Keys\s+LEARN_R2_ACCESS_KEY_ID\s+LEARN_R2_SECRET_ACCESS_KEY\s+Both set on the server/);
    assert.match(facts, /Stored\s+3,912 files, 2\.4 GB/);
    assert.equal(await page.getByTestId('storage-details').getAttribute('open'), null, 'Details starts closed');

    const other = await summaryOf(page, 'hello-world');
    assert.equal(await other.getAttribute('data-kind'), 'other');
    assert.match(
      await other.innerText(),
      /on an S3-compatible service at http:\/\/127\.0\.0\.1:8333, bucket hello-world-site\./,
    );
    assert.match(await page.getByTestId('storage-facts').innerText(), /Region\s+us-east-1/);
    const keys = await page.getByTestId('storage-facts').innerText();
    assert.match(keys, /HELLO_S3_ACCESS_KEY_ID[\s\S]*is not set on the server/);

    for (const haystack of [await page.content(), ...page.record.bodies]) {
      assert.ok(!haystack.includes(SENTINEL), 'a key value reached the page');
    }
    await page.collectCsp();
    await context.close();
  });

  test('storage summary on this server’s disk: no region, no key variables, no fields for them', async () => {
    const { page, context } = await signIn();
    await learnStoredAt(page, { endpoint: 'file:///data/storage', bucket: 'foliwake-default-learn' });
    const summary = await summaryOf(page, 'learn');
    assert.equal(await summary.getAttribute('data-kind'), 'local');
    const text = await summary.innerText();
    assert.match(text, /learn’s releases are on this server’s disk\./);
    assert.doesNotMatch(text, /Any S3-compatible service|Keys|Region/i);
    assert.match(await page.getByTestId('storage-facts').innerText(), /Free space\s+38 GB left/);
    assert.equal(await page.getByLabel('Signing region').count(), 0, 'no region field for local disk');
    assert.equal(await page.getByLabel('Access key variable').count(), 0, 'no key fields for local disk');
    await page.getByTestId('storage-details').locator('summary').click();
    assert.match(
      await page.getByTestId('storage-details').innerText(),
      /Folder\s+\/data\/storage\/foliwake-default-learn/,
    );
    await page.collectCsp();
    await context.close();
  });

  test('storage summary on AWS S3: the bucket and its region', async () => {
    const { page, context } = await signIn();
    await learnStoredAt(page, {
      endpoint: 'https://s3.eu-west-1.amazonaws.com',
      bucket: 'learn-site',
      accessKeyEnv: 'LEARN_R2_ACCESS_KEY_ID',
      secretKeyEnv: 'LEARN_R2_SECRET_ACCESS_KEY',
    });
    const summary = await summaryOf(page, 'learn');
    assert.equal(await summary.getAttribute('data-kind'), 's3');
    assert.match(await summary.innerText(), /learn’s releases are in AWS S3 bucket learn-site in eu-west-1\./);
    assert.match(await page.getByTestId('storage-facts').innerText(), /Keys\s+LEARN_R2_ACCESS_KEY_ID/);
    await page.getByLabel('Signing region').waitFor();
    await page.collectCsp();
    await context.close();
  });

  test('Move storage… opens the move drawer; closing it sends nothing and gives focus back', async () => {
    const { page, context } = await signIn();
    await summaryOf(page, 'learn');
    assert.doesNotMatch(
      await page.locator('main').innerText(),
      /needs a migration|CLI adoption|Any S3-compatible service|not available yet/,
    );
    const move = page.getByRole('button', { name: 'Move storage…' });
    const before = page.record.api.length;
    await move.click();
    const drawer = page.getByRole('dialog', { name: 'Move learn’s storage' });
    await drawer.waitFor();
    assert.match(await drawer.innerText(), /Where should learn’s releases live\?/);
    assert.match(await drawer.innerText(), /Cloudflare R2\s*Now/);
    assert.equal(await drawer.getByTestId('move-continue').getAttribute('aria-disabled'), 'true');
    assert.ok(!(await page.content()).includes(SENTINEL));
    await page.keyboard.press('Escape');
    await drawer.waitFor({ state: 'detached' });
    assert.equal(await move.evaluate((el) => el === document.activeElement), true, 'focus returns to Move storage…');
    // The tab reads the site's storage move every few seconds; that read is not something the drawer sent.
    const sent = page.record.api.slice(before).filter((call) => !call.endsWith('/sites.storageMove'));
    assert.deepEqual(sent, [], 'opening and closing the drawer sends nothing');
    await page.collectCsp();
    await context.close();
  });

  test('409 CONFIG_CONFLICT keeps the edits and offers a reload', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const a = (await signIn({ context })).page;
    const b = (await openPage({ context })).page;
    await b.goto(`${server.origin}/#/sites/learn/settings/storage`);
    await go(a, '#/sites/learn/settings/storage');
    await a.getByLabel('Signing region').waitFor();
    await b.getByLabel('Signing region').waitFor();
    await b.getByLabel('Signing region').fill('eu-west-1');
    await b.getByRole('button', { name: 'Save storage' }).click();
    await b.getByTestId('saved-notice').waitFor();
    await a.getByLabel('Signing region').fill('us-west-2');
    await a.getByRole('button', { name: 'Save storage' }).click();
    await a.getByTestId('conflict').waitFor();
    assert.equal(await a.getByLabel('Signing region').inputValue(), 'us-west-2', 'edit kept after the conflict');
    await a.getByRole('button', { name: 'Reload configuration' }).click();
    await a.getByTestId('conflict').waitFor({ state: 'detached' });
    assert.equal(await a.getByLabel('Signing region').inputValue(), 'eu-west-1', 'reload shows the current file');
    await a.collectCsp();
    await b.collectCsp();
    await context.close();
  });

  test('planned/incompatible/disabled plugins and cloud CDNs are unavailable and cannot be selected', async () => {
    const { page, context } = await signIn();
    await go(page, '#/sites/learn/sources');
    await page.getByRole('button', { name: 'Add source' }).click();
    const picker = page.getByTestId('plugin-picker');
    await picker.waitFor();
    for (const id of ['legacy-wiki', 'google-docs', 'git-markdown', 'drupal']) {
      assert.equal(await picker.locator(`input[value="${id}"]`).isDisabled(), true, `${id} disabled`);
    }
    // Planned providers are not offered at all (they stay listed in the catalogue as "Not available yet").
    for (const id of ['aem', 'custom-api']) assert.equal(await picker.locator(`input[value="${id}"]`).count(), 0, `${id} not offered`);
    assert.equal(await picker.locator('input[value="local-markdown"]').isDisabled(), false);
    assert.equal(await picker.locator('input[value="example-headless-cms"]').isDisabled(), false);
    for (const id of ['google-docs', 'drupal']) assert.match(await picker.locator('label', { has: page.locator(`input[value="${id}"]`) }).innerText(), /Disabled by configuration/, id);
    assert.match(await picker.locator('label', { has: page.locator('input[value="git-markdown"]') }).innerText(), /Unavailable \(shipped with the engine\) — The connector shipped with the engine \(@foliwake\/git-markdown\) could not be loaded\./);
    assert.match((await picker.getByTestId('plugin-details-git-markdown').textContent()) ?? '', /cannot be loaded/, 'the loader error is under Details');
    await page.getByTestId('source-drawer').getByRole('button', { name: 'Cancel' }).click();
    await page.getByTestId('source-drawer').waitFor({ state: 'detached' });
    // The Google Docs source (connector disabled by configuration) cannot be edited or enabled: Edit settings
    // opens to show why, with no settings form, no save and no enable control.
    const docs = await openSource(page, 'docs', 'configure');
    assert.equal(await docs.locator('form').count(), 0, 'no settings form');
    assert.equal(await docs.getByRole('button', { name: /Save/ }).count(), 0, 'nothing to save');
    assert.equal(await docs.getByRole('checkbox', { name: /Include this source/ }).count(), 0, 'cannot be enabled');
    assert.match(await docs.getByTestId('not-editable-docs').innerText(), /disabled by configuration.*plugin registry/s);
    await docs.getByRole('button', { name: 'Back to status' }).click();
    await openDetails(page, 'details-docs');
    assert.equal(await docs.getByRole('button', { name: /Check connection/ }).isDisabled(), true);
    assert.match(await page.getByTestId('states-docs').innerText(), /Disabled by configuration/);
    await page.keyboard.press('Escape');
    await docs.waitFor({ state: 'detached' });
    await openDetails(page, 'sources-more');
    const catalog = await page.getByTestId('plugin-catalog').innerText();
    assert.match(catalog, /Google Docs\s*Disabled by configuration/);
    assert.match(catalog, /Git repository \(Markdown\)\s*Unavailable\s*Shipped with the engine\..*cannot be loaded.*Reinstall/s);
    assert.match(catalog, /Notion\s*Not available yet/);

    await go(page, '#/sites/learn/settings/delivery');
    const list = page.getByTestId('cdn-providers');
    await list.waitFor();
    // Providers without an adapter: one collapsed line, no card and no control.
    for (const id of ['fastly', 'akamai']) {
      assert.equal(await list.locator(`[data-provider="${id}"]`).count(), 0, `${id} has no card`);
    }
    const planned = await page.getByTestId('cdn-planned').innerText();
    assert.equal(planned, 'Planned providers: Fastly, Akamai. No adapter yet.');
    // Cloudflare is a real provider; this site does not configure it, so there is nothing to check.
    const cloudflare = list.locator('[data-provider="cloudflare"]');
    assert.match(await cloudflare.innerText(), /Not configured/);
    await cloudflare.getByTestId('cloudflare-not-configured').waitFor();
    assert.equal(await cloudflare.locator('input, button, select, a').count(), 0, 'no check without a configuration');
    await page.collectCsp();
    await context.close();
  });

  const purgerSetTitle =
    'Delivery & cache: a site purging Varnish and Cloudflare shows both, ' +
    'Cloudflare variable names with set/missing, and a read-only Check with the result inline';
  test(purgerSetTitle, async () => {
    const { page, context } = await signIn();
    // Through the API, as the Settings screens would: learn purges Local Varnish and Cloudflare (a purger set).
    const api = (method, url, body) =>
      page.evaluate(
        async ([m, u, b]) => {
          const { csrf } = await (await fetch('/api/session')).json();
          const headers = { 'Content-Type': 'application/json', 'x-foliwake-csrf': csrf };
          const res = await fetch(u, { method: m, headers, ...(b ? { body: JSON.stringify(b) } : {}) });
          return res.json();
        },
        [method, url, body],
      );
    const saveSite = async (site) => {
      const { revision } = await api('GET', '/api/project');
      return api('PUT', '/api/sites/learn', { revision, site });
    };
    const original = (await api('GET', '/api/sites/learn')).raw;
    const providers = [
      { provider: 'varnish', purgeTokenEnv: 'LEARN_PURGE_TOKEN' },
      { provider: 'cloudflare', zoneIdEnv: 'LEARN_CF_ZONE_ID', purgeTokenEnv: 'LEARN_PURGE_TOKEN', plan: 'pro' },
    ];
    const withCloudflare = { ...original, cache: { providers } };
    assert.ok((await saveSite(withCloudflare)).revision);
    try {
      await page.reload();
      await waitForSite(page, 'learn');
      await go(page, '#/sites/learn/settings/delivery');
      const card = page.getByTestId('cdn-providers').locator('[data-provider="cloudflare"]');
      await card.getByTestId('cloudflare-settings').waitFor();
      const current = await page.getByTestId('cdn-current').innerText();
      assert.equal(current, 'Local Varnish + Cloudflare — configured, not verified');
      assert.match(await card.innerText(), /Current \(one of several\)/);
      assert.match(await card.getByTestId('cloudflare-state').innerText(), /Configured, not verified/);
      assert.equal(await card.getByTestId('cloudflare-zone').innerText(), 'LEARN_CF_ZONE_ID Variable missing');
      assert.equal(await card.getByTestId('cloudflare-token').innerText(), 'LEARN_PURGE_TOKEN Variable set');
      assert.equal(await card.getByTestId('cloudflare-plan').innerText(), 'Pro');
      assert.ok(!(await card.innerText()).includes(SENTINEL), 'no variable value');
      await card.getByRole('button', { name: 'Check' }).click();
      const result = card.getByTestId('check-cdn-cloudflare');
      await result.filter({ hasText: 'Passed' }).waitFor();
      assert.match(await result.innerText(), /Nothing was purged/);
    } finally {
      await saveSite(original);
    }
    await page.collectCsp();
    await context.close();
  });

  test('Check now warns that it writes and deletes under _probe/ before running', async () => {
    const { page, context } = await signIn();
    await summaryOf(page, 'learn');
    await page.getByTestId('storage-check-now').click();
    const warning = page.getByTestId('storage-check-confirm');
    await warning.waitFor();
    assert.match(await warning.innerText(), /writes to the bucket/i);
    assert.match(await warning.innerText(), /temporary files under _probe\/ in learn-site/);
    assert.match(await warning.innerText(), /deletes exactly those files/);
    await page.getByRole('button', { name: 'Cancel' }).click();
    assert.ok(!page.record.api.includes('POST /api/rpc/sites.checkStorage'), 'cancel sends nothing');
    await page.getByTestId('storage-check-now').click();
    await page.getByRole('button', { name: 'Write and delete test files' }).click();
    await page.getByTestId('storage-check-result').filter({ hasText: 'Checked just now' }).waitFor();
    assert.ok(page.record.api.includes('POST /api/rpc/sites.checkStorage'));
    assert.match(await page.getByTestId('storage-last-check').innerText(), /^Today \d\d:\d\d, readable and writable$/);
    await page.collectCsp();
    await context.close();
  });

  test('reset storage: the plan first, then the site id typed exactly; cancel sends nothing', async () => {
    const { page, context } = await signIn();
    await go(page, '#/sites/learn/settings/storage');
    await page.getByRole('button', { name: 'Reset storage…' }).click();
    const plan = page.getByTestId('reset-storage-plan');
    await plan.waitFor();
    assert.match(await plan.innerText(), /1234 object\(s\).*deleted/);
    assert.match(await plan.innerText(), /archived in the state folder, not deleted/);
    assert.match(await plan.innerText(), /Nothing is previewed or published/);
    assert.match(await plan.innerText(), /Live will be EMPTY \(no pages\) until you publish again/);
    assert.match(await plan.innerText(), /needs permission to delete objects/);
    const submit = page.getByRole('button', { name: 'Delete storage and reset' });
    assert.equal(await submit.isDisabled(), true, 'disabled until the site id is typed');
    await page.getByLabel(/Type the site id/).fill('gaiar');
    assert.equal(await submit.isDisabled(), true, 'a near miss stays disabled');
    await page.getByLabel(/Type the site id/).fill('learn');
    assert.equal(await submit.isDisabled(), false);
    await page.getByRole('button', { name: 'Cancel' }).click();
    assert.ok(page.record.api.includes('GET /api/rpc/sites.resetStoragePlan'));
    assert.ok(!page.record.api.includes('POST /api/rpc/sites.resetStorage'), 'cancel sends nothing');
    await page.getByRole('button', { name: 'Reset storage…' }).click();
    await page.getByLabel(/Type the site id/).fill('learn');
    await page.getByRole('button', { name: 'Delete storage and reset' }).click();
    await page.getByTestId('reset-storage').filter({ hasText: 'needs a real' }).waitFor();
    assert.ok(page.record.api.includes('POST /api/rpc/sites.resetStorage'));
    await page.collectCsp();
    await context.close();
  });

  test('saving addresses shows restart requirements; shared settings name every affected site', async () => {
    const { page, context } = await signIn();
    await go(page, '#/sites/learn/settings/addresses');
    await page.getByLabel('Preview base host').fill('review.example.com');
    await page.getByRole('button', { name: 'Save addresses' }).click();
    const notice = page.getByTestId('saved-notice').first();
    await notice.waitFor();
    assert.match(await notice.innerText(), /Restart serve/);
    // Shared settings are on Installation › Sites.
    await go(page, '#/installation/sites');
    await page.getByRole('button', { name: 'Edit shared settings' }).click();
    assert.match(await page.getByTestId('shared-affects').innerText(), /learn, hello-world/);
    await page.getByLabel('Live origin port').fill('8082');
    await page.getByRole('button', { name: 'Save shared settings' }).click();
    await page.getByText('Affects every site using these shared settings').waitFor();
    await page.collectCsp();
    await context.close();
  });

  test('add site: one sheet — server ID rules, field validation, explicit checks, save and resume, two tabs, create', async () => {
    const { page, context } = await signIn();
    const drafts = () => page.evaluate(async () => (await (await fetch('/api/drafts')).json()).drafts);
    const create = () => setup.getByRole('button', { name: 'Create site and prepare preview' }).click();
    // Cancelling a setup that was never saved creates nothing.
    await page.getByTestId('site-switcher').click();
    await page.getByRole('button', { name: 'Add site' }).click();
    const setup = page.getByTestId('setup-page');
    await setup.getByRole('heading', { level: 1, name: 'New site' }).waitFor();
    assert.ok(page.url().endsWith('#/setup'), page.url());
    // One sheet: Name, Pages, Code and Storage, no steps to walk through.
    assert.deepEqual(await setup.locator('section[aria-labelledby^="setup-group-"] > h2').allInnerTexts(), ['Name', 'Pages', 'Code', 'Storage']);
    await setup.getByLabel('Site name').fill('Throwaway');
    await setup.getByRole('button', { name: 'Cancel setup' }).click();
    await page.getByTestId('site-name').filter({ hasText: /^learn$/ }).waitFor();
    assert.deepEqual(await drafts(), []);
    await go(page, '#/setup');
    await setup.getByRole('heading', { level: 1, name: 'New site' }).waitFor();
    await page.waitForFunction(() => window.location.hash === '#/setup');

    // Name: the ID follows the name; the served rules are shown; the server reports a duplicate at the field.
    await setup.getByLabel('Site name').fill('My website');
    assert.equal(await setup.getByLabel('Site ID').inputValue(), 'my-website');
    assert.match(await setup.getByTestId('site-id-rules').innerText(), /1 to 40 characters/);
    await setup.getByLabel('Site ID').fill('Bad ID');
    await setup.locator('[data-slot="field-error"]').filter({ hasText: /lowercase/ }).first().waitFor();
    await setup.getByLabel('Site ID').fill('learn');
    await setup.getByLabel(/^Live hosts/).fill('www.my-website.example');
    await setup.getByLabel(/^Preview host/).fill('preview.my-website.example');
    await create();
    await setup.locator('[data-slot="field-error"]').filter({ hasText: /already exists/ }).first().waitFor();
    await page.waitForFunction(() => /^#\/setup\/dr_[0-9a-f]{32}$/.test(window.location.hash));
    assert.equal(await setup.getByTestId('setup-finalized').count(), 0, 'nothing was added');
    await setup.getByLabel('Site ID').fill('my-website');

    // Pages: provider-specific fields from the plugin schema; an explicit check; an edit invalidates it.
    await setup.getByLabel('Content folder').fill('/workspace/my-website-content');
    const sourceCheck = setup.getByTestId('setup-check-source');
    assert.match(await sourceCheck.innerText(), /Not checked/);
    await sourceCheck.getByRole('button', { name: 'Check connection' }).click();
    await sourceCheck.getByText('Check passed', { exact: true }).waitFor();
    await setup.getByLabel('Content folder').fill('/workspace/my-website-pages');
    await sourceCheck.getByText('Settings changed: check again').waitFor();
    // Code and Storage on the same sheet.
    await setup.getByLabel('Local folder only').check();
    await setup.getByLabel('Code folder on the server').fill('../my-website-code');
    await setup.getByLabel('Bucket name').fill('my-website-site');
    await setup.getByLabel('Storage service endpoint').fill('http://127.0.0.1:8333');

    // Save and finish later: back to the previous site; the draft is listed; a reload resumes it.
    await setup.getByRole('button', { name: 'Save and finish later' }).click();
    await page.getByTestId('site-name').filter({ hasText: /^learn$/ }).waitFor();
    await page.getByTestId('draft-links').getByRole('link', { name: /My website/ }).waitFor();
    await page.reload();
    await page.getByTestId('draft-links').getByRole('link', { name: /My website/ }).click();
    await setup.getByRole('heading', { level: 1, name: 'Continue setting up My website' }).waitFor();
    assert.equal(await setup.getByLabel('Bucket name').inputValue(), 'my-website-site');
    assert.equal(await setup.getByLabel('Content folder').inputValue(), '/workspace/my-website-pages');
    assert.equal(await setup.getByLabel('Code folder on the server').inputValue(), '../my-website-code');
    const draftHash = await page.evaluate(() => window.location.hash);

    // Two tabs: the second tab's stale save is refused, nothing is overwritten.
    const other = await context.newPage();
    await other.goto(`${server.origin}/${draftHash}`);
    const otherSetup = other.getByTestId('setup-page');
    await otherSetup.getByLabel('Bucket name').waitFor();
    await otherSetup.getByLabel('Bucket name').fill('other-tab-bucket');
    await otherSetup.getByRole('button', { name: 'Save and finish later' }).click();
    await other.getByTestId('site-name').filter({ hasText: /^learn$/ }).waitFor();
    await setup.getByLabel('Bucket name').fill('this-tab-bucket');
    await create();
    await setup.getByTestId('setup-banner').filter({ hasText: /changed in another tab/ }).waitFor();
    await setup.getByRole('button', { name: 'Load the saved version' }).click();
    await page.waitForFunction(() => document.querySelector('input[name="storage.bucket"]')?.value === 'other-tab-bucket');
    await other.close();

    // Escape closes the discard confirmation and returns focus.
    await setup.getByRole('button', { name: 'Discard setup' }).click();
    const dialog = page.getByRole('dialog', { name: 'Discard this setup?' });
    await dialog.waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Discard setup');

    // Create: the server validates the whole configuration, then the site exists. The fixture has no
    // storage, so the next step stops with its reason; the restart limitation names the exact command.
    await create();
    await setup.getByTestId('setup-finalized').waitFor();
    assert.match(await setup.getByTestId('setup-finalized').innerText(), /my-website/);
    const limitation = setup.getByTestId('serve-limitation');
    assert.match(await limitation.innerText(), /Restart them now to serve this website/);
    assert.equal(await limitation.getByTestId('serve-command').first().innerText(), 'pnpm foliwake serve all --config /workspace/config/foliwake.config.json');
    await setup.getByRole('button', { name: 'Try again' }).waitFor();
    // The site exists now: it is in the site picker; its settings are not edited on this page any more.
    await page.getByTestId('site-switcher').click();
    const options = (await page.locator('#site-menu a[data-site]').allTextContents()).map((t) => t.trim());
    assert.ok(options.includes('my-website'), options.join(','));
    await page.keyboard.press('Escape');
    assert.equal(await setup.getByLabel('Site ID').count(), 0, 'the sheet became the progress list');
    await page.collectCsp();
    await context.close();
  });

  test('setup page at 390px: one stacked sheet, no horizontal scrolling, primary actions visible', async () => {
    const { page, context } = await signIn({ viewport: { width: 390, height: 844 } });
    await go(page, '#/setup');
    const setup = page.getByTestId('setup-page');
    await setup.getByRole('heading', { level: 1, name: 'New site' }).waitFor();
    await setup.getByLabel('Site name').fill('My website');
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(width <= 390, `the sheet is ${width}px wide`);
    assert.ok(await setup.getByRole('button', { name: 'Save and finish later' }).isVisible());
    assert.ok(await setup.getByRole('button', { name: 'Create site and prepare preview' }).isEnabled());
    await page.collectCsp();
    await context.close();
  });

  test('setup checks at 390px: the check button and its status stack inside the card', async () => {
    const { page, context } = await signIn({ viewport: { width: 390, height: 844 } });
    await go(page, '#/setup');
    const setup = page.getByTestId('setup-page');
    await setup.getByLabel('Site name').fill('My website');
    await setup.getByLabel('Content folder').fill('/workspace/my-website-content');
    const sourceCheck = setup.getByTestId('setup-check-source');
    await sourceCheck.getByRole('button', { name: 'Check connection' }).click();
    await sourceCheck.getByText('Check passed', { exact: true }).waitFor();
    await setup.getByLabel('Content folder').fill('/workspace/my-website-pages');
    await sourceCheck.getByText('Settings changed: check again').waitFor();
    const card = await sourceCheck.boundingBox();
    assert.ok(card && card.x >= 0 && card.x + card.width <= 390, `the check card fits the screen: ${JSON.stringify(card)}`);
    const parts = [sourceCheck.getByRole('button', { name: 'Check connection' }), sourceCheck.getByText('Settings changed: check again')];
    for (const part of parts) {
      const box = await part.boundingBox();
      assert.ok(box && box.x >= card.x && box.x + box.width <= card.x + card.width, `inside the card ${JSON.stringify(card)}: ${JSON.stringify(box)}`);
    }
    assert.equal(await sourceCheck.evaluate((row) => row.scrollWidth <= row.clientWidth), true, 'the check card does not overflow');
    await page.collectCsp();
    await context.close();
  });

  test('mobile viewport: every screen fits 390px without horizontal scrolling', async () => {
    const { page, context } = await signIn({ viewport: { width: 390, height: 844 } });
    for (const site of ['learn', 'hello-world']) {
      for (const screen of ['pages', 'media', 'sources', 'code', 'history', 'history/activity', 'settings', 'settings/addresses', 'settings/storage', 'settings/delivery', 'settings/images']) {
        await go(page, `#/sites/${site}/${screen}`);
        await page.waitForTimeout(120);
        const width = await page.evaluate(() => document.documentElement.scrollWidth);
        assert.ok(width <= 390, `${site}/${screen} is ${width}px wide`);
      }
    }
    await page.collectCsp();
    await context.close();
  });

  // ---- Workspace redesign (fixture release of "learn", admin-ui/dev/fixture-api.js fixtureRelease).
  // Path strip (design 2026-11-13): source → preview → live instead of the header buttons; the screen reads its state itself.
  test('Pages: the strip — Sources, Preview, Live with the register line, pending edits as plain text, the proof marks with their meaning, the publish warning, no Reload', async () => {
    const { page, context } = await signIn();
    assert.equal(await page.getByRole('button', { name: 'Reload', exact: true }).count(), 0, 'no Reload: the screen refreshes itself');
    const strip = page.getByTestId('path-strip');
    assert.equal(await strip.evaluate((el) => el.tagName), 'SECTION');
    assert.ok(await strip.getAttribute('aria-labelledby'));
    assert.equal(await strip.locator('ol > li').count(), 3, 'an ordered list of the three stations');
    const source = page.getByTestId('step-source');
    await source.getByTestId('pending-count').filter({ hasText: '3 pages waiting: 2 changed · 1 new' }).waitFor();
    assert.equal(await source.getByTestId('pending-count').getAttribute('aria-live'), 'polite');
    assert.match(await source.getByTestId('pending-files').innerText(), /roundabouts[\s\S]*Anna/);
    // One source in the strip (Learn today): no per-source rows, no source labels on the files.
    assert.equal(await source.getByTestId('source-rows').count(), 0);
    assert.equal(await source.getByTestId('pending-file-source').count(), 0);
    // One action: Publish leads (the preview differs from live); «Update preview (3)» stays in the Sources station.
    await page.getByTestId('publish-button').filter({ hasText: 'Publish 4 pages…' }).waitFor();
    assert.equal(await source.getByTestId('take-into-preview').innerText(), 'Update preview (3)');
    assert.match(await page.getByTestId('strip-action').innerText(), /^Publish 4 pages…\s+Live changes only when you publish\.$/);
    await page.getByTestId('step-preview').filter({ hasText: /Prepared today at .+/ }).waitFor();
    assert.equal(await page.getByTestId('preview-diff').innerText(), '4 differ from live');
    assert.match(await page.getByTestId('step-live').innerText(), /^Live\s+2\s+Version · .+/);
    assert.equal(await page.getByTestId('live-delivery').count(), 0);
    assert.deepEqual(await segments(page), ['waiting', 'waiting'], 'edits wait in the source; pages wait to be published');
    // The proof mark: one status per page, with its meaning in plain words (the row is described by it).
    const row = page.locator('tr[data-page="roundabouts"]');
    assert.equal(await row.getByTestId('page-mark').getAttribute('data-mark'), 'changed');
    const tip = row.locator('[role="tooltip"]');
    assert.equal(await tip.textContent(), 'Changed: the preview of this page differs from the live site. Publishing replaces the live page.');
    assert.equal(await row.getAttribute('aria-describedby'), await tip.getAttribute('id'));
    assert.equal(await tip.isVisible(), false);
    await row.getByTestId('page-mark').hover();
    assert.equal(await tip.isVisible(), true, 'shown on hover');
    assert.equal(await page.locator('tr[data-page="night-driving"]').getByTestId('page-mark').innerText(), 'New');
    assert.match(await page.locator('tr[data-page="night-driving"] [role="tooltip"]').textContent(), /^New: this page is in the preview but not on the live site yet/);
    assert.equal(await page.locator('tr[data-page="parking"]').getByTestId('page-mark').count(), 0, 'unchanged pages show nothing');
    // «Check now» asks the sources again (force) and re-reads the release view.
    const asked = (pathname) => page.waitForRequest((r) => r.method() === 'GET' && new URL(r.url()).pathname === pathname);
    const reads = Promise.all([asked('/api/sites/learn/pending'), asked('/api/sites/learn/release')]);
    await page.getByTestId('check-now').click();
    await reads;
    await row.locator('[data-open-page]').click();
    const drawer = page.getByTestId('drawer-pending');
    await drawer.waitFor();
    assert.match(await drawer.innerText(), /has a version newer than the preview: lessons\/roundabouts/);
    await page.keyboard.press('Escape');
    // Newer edits only warn in the confirmation; publishing stays allowed.
    await selectOnly(page, ['roundabouts']);
    await page.getByRole('button', { name: 'Publish 1 page…', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Publish 1 page?' });
    assert.match(await dialog.getByTestId('confirm-pending-edits').innerText(), /has 3 pages newer than this preview; they do not go live with this publication\./);
    assert.equal(await dialog.getByRole('button', { name: 'Publish 1 page', exact: true }).isEnabled(), true);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    // No edit waits any more: the line from the sources is done; the preview still differs from live.
    await page.route('**/api/sites/learn/pending*', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      for (const answer of body.sources) if (answer.status === 'ok') Object.assign(answer, { counts: { changed: 0, new: 0, removed: 0, unknown: 0 }, changes: [] });
      return route.fulfill({ response, json: body });
    });
    await page.getByTestId('check-now').click();
    await page.getByTestId('pending-count').filter({ hasText: /^No new edits in / }).waitFor();
    assert.deepEqual(await segments(page), ['done', 'waiting']);
    await page.collectCsp();
    await context.close();
  });
  // Several sources: card 1 has one row per source; the waiting files name their source.
  /** Learn with two snapshot sources, Drive (three edits) and Git (unreachable); the local folder stays. */
  async function twoSources(page) {
    const drive = { id: 'drive', plugin: 'google-drive-markdown', displayName: 'Drive lessons', mode: 'snapshot' };
    const git = { id: 'site-git', plugin: 'git-markdown', displayName: 'Site repo', mode: 'snapshot' };
    await page.route('**/api/sites/learn', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      const lessons = body.sources.find((s) => s.id === 'lessons');
      body.sources = [lessons, { ...lessons, ...drive, owns: ['/lessons'] }, { ...lessons, ...git, owns: ['/help'] }];
      await route.fulfill({ response, json: body });
    });
    await page.route('**/api/sites/learn/pending*', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      const edits = body.sources.find((a) => a.status === 'ok' && a.changes.length);
      const folder = body.sources.find((a) => a.source === 'lessons');
      const none = { counts: { changed: 0, new: 0, removed: 0, unknown: 0 }, changes: [] };
      const unreachable = { status: 'unavailable', code: 'SOURCE_UNAVAILABLE', reason: 'the host did not answer' };
      body.sources = [folder, { ...edits, source: 'drive' }, { ...edits, ...none, ...unreachable, source: 'site-git' }];
      await route.fulfill({ response, json: body });
    });
  }

  test('Pages: two sources — a row per source (Git unreachable as its alert), files name their source', async () => {
    const shots = process.env.FOLIWAKE_SCREENSHOT_DIR;
    for (const [width, height] of [[1280, 900], [375, 812]]) {
      for (const colorScheme of ['light', 'dark']) {
        const shared = await browser.newContext({ viewport: { width, height }, colorScheme });
        const { page, context } = await openPage({ context: shared });
        await twoSources(page);
        await page.goto(server.loginUrl);
        await waitForSite(page, 'learn');
        const source = page.getByTestId('step-source');
        await source.getByTestId('source-rows').waitFor();
        assert.equal(await source.locator('h3').innerText(), 'Sources');
        const count = source.getByTestId('pending-count');
        await count.filter({ hasText: '3 pages waiting: 2 changed · 1 new' }).waitFor();
        const rows = source.getByTestId('source-row');
        const states = await rows.evaluateAll((els) => els.map((el) => [el.dataset.source, el.dataset.state]));
        assert.deepEqual(states, [['drive', 'pending'], ['site-git', 'unreachable']]);
        const drive = source.locator('[data-source="drive"]');
        assert.equal(await drive.getByTestId('source-row-state').innerText(), '2 changed · 1 new');
        assert.equal(await drive.getByRole('link').getAttribute('href'), '#/sites/learn/sources/drive');
        assert.equal(await drive.locator('svg').count(), 1, 'the source icon');
        const git = source.locator('[data-source="site-git"]');
        assert.equal(await git.getByRole('alert').innerText(), 'unreachable: the host did not answer');
        const gitLink = git.getByRole('link', { name: 'Site repo' });
        assert.equal(await gitLink.getAttribute('href'), '#/sites/learn/sources/site-git');
        const unreachableLines = source.getByTestId('pending-unreachable');
        assert.equal(await unreachableLines.count(), 0, 'said once: in the row, not a second alert line');
        assert.equal(await source.getByRole('alert').count(), 1);
        const folderLine = await source.getByTestId('pending-unsupported').innerText();
        assert.equal(folderLine, 'Lessons: Local folder: read when the preview is prepared', 'no row: its own line');
        assert.equal(await page.getByTestId('take-into-preview').innerText(), 'Update preview (3)');
        assert.equal(await page.getByTestId('check-now').count(), 1);
        const files = width > 700 ? source.getByTestId('pending-files') : source.getByTestId('pending-files-mobile');
        if (width <= 700) await files.locator('summary').click();
        const labels = await files.getByTestId('pending-file-source').allInnerTexts();
        assert.deepEqual(labels, ['Drive lessons', 'Drive lessons', 'Drive lessons']);
        const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
        assert.ok(pageWidth <= width, 'no horizontal scrolling');
        const shot = `strip-two-sources-${width}-${colorScheme}.png`;
        if (shots) await page.getByTestId('path-strip').screenshot({ path: path.join(shots, shot) });
        await page.collectCsp();
        await context.close();
      }
    }
  });

  test('Pages: «Update preview» shows its progress in step 1 and its exact result as one banner that takes focus; deferred files can be fetched again', async () => {
    const { page, context } = await signIn();
    const startedAt = new Date(Date.now() - 12_000).toISOString();
    const running = { id: 'job_fixture_take', site: 'learn', kind: 'preview', sources: ['help'], pages: null, state: 'running', stage: 'sync help', cancellable: true, startedAt, finishedAt: null, code: null, message: 'Syncing…', steps: [{ kind: 'sync', source: 'help', state: 'running', code: null, message: 'Syncing help: 2 of 3 files read…', progress: { done: 2, total: 3 } }], progress: [{ id: 'fetching', state: 'running' }], result: null, delivery: null };
    const changes = { changed: ['roundabouts', 'opening-hours'], added: [], removed: [], deferred: [{ pageId: 'roundabouts', file: 'lessons/roundabouts.md', message: 'still being saved' }], affected: [] };
    const asText = 'lessons/signs.md:8: `:::note` is shown as text: this page has no `authoring`.';
    const done = (id) => ({ id, state: 'done' });
    const made = {
      state: 'committed',
      siteRelease: 'sr_fixture_preview_0007',
      generation: 7,
      inputs: null,
      warnings: [asText],
      changes,
    };
    const ended = {
      ...running,
      state: 'succeeded',
      stage: null,
      cancellable: false,
      finishedAt: new Date().toISOString(),
      message: 'Preview updated.',
      steps: [
        { ...running.steps[0], state: 'succeeded', progress: undefined },
        { kind: 'preview', state: 'succeeded', code: null, message: 'Preview updated.' },
      ],
      progress: ['fetching', 'checking', 'preparing', 'ready'].map(done),
      result: made,
    };
    let list = [];
    await page.route('**/api/sites/learn/preview', (route) => ((list = [running]), route.fulfill({ status: 202, json: { job: running } })));
    await page.route('**/api/sites/learn/operations', (route) => route.fulfill({ json: { operations: list } }));
    await page.getByTestId('take-into-preview').click();
    const source = page.getByTestId('step-source');
    await page.locator('[data-testid="step-source"][data-state="running"]').waitFor();
    await source.getByTestId('preview-progress').locator('li[data-step="fetching"]').filter({ hasText: 'Fetching from Help centre: 2 of 3' }).waitFor();
    assert.equal(await page.getByTestId('take-into-preview').isDisabled(), true);
    assert.match(await page.getByTestId('take-into-preview').innerText(), /^Updating… \d+ s$/);
    assert.equal(await source.getByTestId('preview-progress').getAttribute('role'), null, 'the elapsed time is outside any live region');
    assert.equal(await page.getByTestId('publish-button').count(), 0, 'one action: the running update');
    assert.deepEqual(await segments(page), ['running', 'waiting']);
    list = [ended];
    const result = page.getByTestId('take-result');
    await result.waitFor();
    assert.equal(await result.getByTestId('take-result-title').innerText(), 'Preview updated in 12 s: 2 changed · 0 added · 0 removed · 1 deferred');
    assert.equal(await result.getAttribute('role'), 'status');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'take-result', 'focus moves to the result of this tab’s fetch');
    assert.match(await result.getByTestId('take-result-deferred').innerText(), /^Deferred: lessons\/roundabouts\.md is still being saved to Google Drive/);
    assert.equal(await result.getByTestId('take-result-warning').innerText(), asText);
    assert.match(await result.innerText(), /Live is unchanged\./);
    await result.getByRole('button', { name: 'Dismiss' }).click();
    assert.equal(await page.getByTestId('take-result').count(), 0);
    await page.collectCsp();
    await context.close();
  });

  test('Pages: a finished preview that could not be compared still shows what it warns of', async () => {
    const { page, context } = await signIn();
    const asText = 'lessons/signs.md:8: `:::note` is shown as text: this page has no `authoring`.';
    const startedAt = new Date(Date.now() - 12_000).toISOString();
    const result = { state: 'committed', siteRelease: 'sr_fixture_preview_0007', generation: 7, inputs: null };
    const job = {
      id: 'job_fixture_not_compared',
      site: 'learn',
      kind: 'preview',
      sources: [],
      pages: null,
      state: 'succeeded',
      stage: null,
      cancellable: false,
      startedAt,
      finishedAt: new Date().toISOString(),
      code: null,
      message: 'Preview updated.',
      steps: [],
      progress: [{ id: 'ready', state: 'done' }],
      result: { ...result, warnings: [asText], changes: null },
      delivery: null,
    };
    const running = { ...job, state: 'running', finishedAt: null, result: null };
    let list = [];
    await page.route('**/api/sites/learn/preview', (route) => {
      list = [job];
      return route.fulfill({ status: 202, json: { job: running } });
    });
    await page.route('**/api/sites/learn/operations', (route) => route.fulfill({ json: { operations: list } }));
    await page.getByTestId('take-into-preview').click();
    const warning = page.getByTestId('take-result-warning');
    await warning.waitFor();
    assert.equal(await warning.innerText(), asText);
    assert.equal(await page.getByTestId('take-result').count(), 0);
    await page.collectCsp();
    await context.close();
  });

  const navPage = (body) => {
    const shownOn = 'https://preview.example.com/lessons/roundabouts';
    const nav = { ...body.pages[0], pageId: 'nav', title: 'Navigation', path: '/nav', previewPath: '/nav', livePath: '/nav', state: 'changed', selectable: true, source: 'lessons' };
    body.pages.push({ ...nav, links: { preview: shownOn, live: 'https://learn.example.com/lessons/roundabouts' }, shared: { slot: 'header', pages: 6, shownOn: '/lessons/roundabouts' } });
  };

  test('Pages: the header page is a shared part — marked, its links open a page that shows it, the dialog says every page changes', async () => {
    const { page, context } = await signIn();
    await withRelease(page, navPage);
    await page.getByTestId('check-now').click();
    const row = page.locator('tr[data-page="nav"]');
    assert.equal(await row.getByTestId('row-shared').innerText(), 'on every page');
    const preview = row.locator('a[data-link="preview"]').first();
    assert.match(await preview.innerText(), /^Preview\s+with Navigation$/);
    assert.equal(await preview.getAttribute('href'), 'https://preview.example.com/lessons/roundabouts', 'no dead link to /nav');
    assert.equal(await row.locator('a[data-link="live"]').first().getAttribute('href'), 'https://learn.example.com/lessons/roundabouts');
    assert.equal(await page.locator('tr[data-page="roundabouts"]').getByTestId('row-shared').count(), 0, 'ordinary pages are not marked');
    // The drawer says what it is and what publishing it changes.
    await row.locator('[data-open-page="nav"]').click();
    const drawer = page.getByTestId('page-drawer');
    assert.equal(await drawer.getByTestId('drawer-shared').innerText(), 'Header — on every page: it has no address of its own. This changes the header of all 6 pages.');
    assert.equal(await drawer.locator('[data-link="drawer-preview"]').innerText(), 'How it looks on a page');
    await drawer.getByRole('button', { name: 'Close page details' }).click();
    // Selected with an ordinary page: the dialog no longer says «Other pages stay unchanged».
    await selectOnly(page, ['nav', 'roundabouts']);
    await page.getByRole('button', { name: 'Publish 2 pages…', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Publish 2 pages?' });
    assert.equal(await dialog.getByTestId('confirm-shared').innerText(), 'Navigation is the header of every page. This changes the header of all 6 pages.');
    const text = await dialog.getByTestId('confirm-publish').innerText();
    assert.match(text, /The content of other pages stays unchanged\./);
    assert.doesNotMatch(text, /Other pages stay unchanged/);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    // An ordinary page alone: the dialog says what it always said.
    await row.getByRole('checkbox').uncheck();
    await page.getByRole('button', { name: 'Publish 1 page…', exact: true }).click();
    const single = page.getByRole('dialog', { name: 'Publish 1 page?' });
    assert.equal(await single.getByTestId('confirm-shared').count(), 0);
    assert.match(await single.getByTestId('confirm-publish').innerText(), /Other pages stay unchanged\./);
    await single.getByRole('button', { name: 'Cancel' }).click();
    await page.collectCsp();
    await context.close();
  });

  test('Pages: pages fetched but not in the preview are «waiting» — step 1 counts them, the preview no longer just «matches live»', async () => {
    const { page, context } = await signIn();
    await withRelease(page, (body) => {
      for (const p of body.pages) Object.assign(p, { state: p.state === 'live-only' ? p.state : 'same', selectable: false });
      body.waiting = { pages: 4, sources: ['lessons'] };
    });
    await page.route('**/api/sites/learn/pending*', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      for (const answer of body.sources) if (answer.status === 'ok') Object.assign(answer, { counts: { changed: 0, new: 0, removed: 0, unknown: 0 }, changes: [] });
      return route.fulfill({ response, json: body });
    });
    await page.getByTestId('check-now').click();
    await page.getByTestId('pending-count').filter({ hasText: '4 pages waiting: 4 fetched, not in the preview yet' }).waitFor();
    // The one action is «Update preview (4)»; nothing is offered for publishing.
    assert.equal(await page.getByTestId('strip-action').getByTestId('take-into-preview').innerText(), 'Update preview (4)');
    assert.equal(await page.getByTestId('preview-diff').innerText(), 'Same as live');
    assert.deepEqual(await segments(page), ['waiting', 'done']);
    assert.equal(await page.getByTestId('publish-button').count(), 0);
    assert.equal(await page.getByTestId('selection-summary').count(), 0, 'no selection while nothing can be published');
    assert.equal(await page.locator('tr[data-page] input[type="checkbox"]').count(), 0);
    assert.equal(await page.getByTestId('blocked-reasons').locator('li').count(), 0);
    await page.collectCsp();
    await context.close();
  });

  test('Pages: one result slot — a publication replaces the preview update’s result; the result counts pages against the previous preview', async () => {
    const { page, context } = await signIn();
    const now = Date.now();
    const iso = (ms) => new Date(now + ms).toISOString();
    const changes = { changed: ['roundabouts'], added: ['night-driving', 'nav', 'blocks'], removed: [], deferred: [], affected: [], against: 'preview' };
    const take = { id: 'job_fixture_take2', site: 'learn', kind: 'preview', sources: ['lessons'], pages: null, state: 'running', stage: 'preview', cancellable: false, startedAt: iso(-20_000), finishedAt: null, code: null, message: 'Previewing…', steps: [], progress: [{ id: 'checking', state: 'running' }], result: null, delivery: null };
    const took = { ...take, state: 'succeeded', stage: null, finishedAt: iso(-10_000), message: 'Preview updated.', progress: [{ id: 'checking', state: 'done' }, { id: 'ready', state: 'done' }], result: { state: 'committed', siteRelease: 'sr_fixture_preview_0007', generation: 7, inputs: null, warnings: [], changes } };
    const delivery = { state: 'not_required', committedAt: iso(-1_000), siteRelease: 'sr_fixture_live_0003', generation: 3, finalAfter: iso(-1_000), completedAt: null, reason: null };
    const published = { id: 'job_fixture_pub2', site: 'learn', kind: 'publish', sources: [], pages: ['roundabouts'], state: 'succeeded', stage: null, cancellable: false, startedAt: iso(-5_000), finishedAt: iso(-1_000), code: null, message: 'Published.', steps: [], progress: [], result: { state: 'committed', siteRelease: 'sr_fixture_live_0003', generation: 3, inputs: null, warnings: [], refresh: null }, delivery };
    let list = [];
    await page.route('**/api/sites/learn/preview', (route) => ((list = [take]), route.fulfill({ status: 202, json: { job: take } })));
    await page.route('**/api/sites/learn/publish', (route) => ((list = [published, took]), route.fulfill({ status: 202, json: { job: published } })));
    await page.route('**/api/sites/learn/operations', (route) => route.fulfill({ json: { operations: list } }));
    await page.getByTestId('take-into-preview').click();
    list = [took];
    const result = page.getByTestId('take-result');
    await result.waitFor();
    // The «already up to date» of a preview that added pages is gone: the pages are counted against the previous preview.
    assert.equal(await result.getByTestId('take-result-title').innerText(), 'Preview updated in 10 s: 1 changed · 3 added · 0 removed');
    assert.equal(await result.getByTestId('take-result-basis').innerText(), 'Compared with the previous preview.');
    assert.equal(await result.getAttribute('data-noop'), 'false');
    await selectOnly(page, ['roundabouts']);
    await page.getByRole('button', { name: 'Publish 1 page…', exact: true }).click();
    await page.getByRole('dialog', { name: 'Publish 1 page?' }).getByRole('button', { name: 'Publish 1 page', exact: true }).click();
    await page.locator('[data-testid="publish-result"][data-phase="delivered"]').waitFor();
    assert.equal(await page.getByTestId('take-result').count(), 0, 'the older result is replaced, not stacked');
    assert.equal(await page.getByTestId('selection-cleared').count(), 0);
    await page.collectCsp();
    await context.close();
  });

  test('page drawer: the lines live and the preview do not share are marked in the change ink, with words for screen readers', async () => {
    const { page, context } = await signIn();
    await page.locator('tr[data-page="opening-hours"] [data-open-page="opening-hours"]').click();
    const drawer = page.getByTestId('page-drawer');
    await drawer.getByTestId('compare-diff-summary').waitFor();
    assert.equal(await drawer.getByTestId('compare-diff-summary').innerText(), '2 lines added · 1 removed, marked below.');
    const live = drawer.getByTestId('compare-live');
    const preview = drawer.getByTestId('compare-preview');
    assert.deepEqual(await live.locator('[data-mark]').allTextContents(), ['Removed: −Monday to Friday, 08:00–17:00.']);
    assert.deepEqual(await preview.locator('[data-mark="added"]').allTextContents(), ['Added: +Monday to Friday, 08:00–18:00.', 'Added: +Saturday, 09:00–13:00.']);
    // The vermilion «change» ink of DESIGN.md, and a sign besides the colour.
    const ink = await preview.locator('[data-mark="added"]').first().evaluate((el) => [getComputedStyle(el).color, getComputedStyle(document.documentElement).getPropertyValue('--mark').trim()]);
    assert.equal(ink[1], '#b23a1d');
    assert.equal(ink[0], 'rgb(178, 58, 29)');
    await page.collectCsp();
    await context.close();
  });

  // Tree view: pages grouped by path segments, an ARIA treegrid.
  test('Pages › Tree: List | Tree remembered per site; the branches that need attention open, partly read («3 of 5 · show all»); a folder tick; keyboard; search on the server', async () => {
    const { page, context } = await signIn();
    const toggle = page.getByTestId('view-toggle');
    assert.equal(await toggle.getByRole('button', { name: 'List' }).getAttribute('aria-pressed'), 'true', 'a site of 60 pages or fewer opens as a list');
    const reads = (procedure) => page.record.api.filter((r) => r.includes(`/api/rpc/${procedure}`)).length;
    // The list's own read is counted only once its rows are shown (under load it can still be on its way).
    await page.locator('tr[data-page]').first().waitFor();
    const trees = reads('pages.tree');
    const lists = reads('pages.list');
    await toggle.getByRole('button', { name: 'Tree' }).click();
    const grid = page.getByRole('treegrid', { name: 'Pages by folder' });
    await grid.waitFor();
    assert.deepEqual(await page.locator('tr[data-folder]').evaluateAll((rows) => rows.map((r) => r.dataset.folder)), ['/help', '/lessons']);
    const lessons = grid.locator('tr[data-folder="/lessons"]');
    assert.equal(await lessons.getAttribute('aria-level'), '1');
    assert.equal(await lessons.getAttribute('aria-expanded'), 'true', 'a branch that needs attention is open on arrival');
    assert.equal(await lessons.getByTestId('folder-counts').innerText(), '3 of 5 · show all', 'only the pages that need attention are read');
    assert.equal(await lessons.getByTestId('folder-mark').innerText(), '3 to publish');
    assert.equal(await grid.locator('tr[data-page="parking"]').count(), 0);
    await lessons.getByTestId('show-all').click();
    await grid.locator('tr[data-page="parking"]').waitFor();
    assert.equal(await lessons.getByTestId('folder-counts').innerText(), '5 pages');
    assert.ok(reads('pages.tree') > trees, 'one folder per request');
    assert.equal(reads('pages.list'), lists, 'never the whole tree');
    const leaf = grid.locator('tr[data-page="roundabouts"]');
    assert.equal(await leaf.getAttribute('aria-level'), '2');
    assert.equal(await leaf.locator('[data-open-page]').innerText(), 'Roundabouts', 'the title, then the last segment');
    assert.match(await leaf.innerText(), /Roundabouts\s+roundabouts/);
    // Tri-state: everything to publish starts ticked; one page off makes its folder mixed; the folder ticks all.
    const box = lessons.getByRole('checkbox');
    assert.equal(await box.getAttribute('aria-checked'), 'true');
    await leaf.getByRole('checkbox').uncheck();
    assert.equal(await box.getAttribute('aria-checked'), 'mixed');
    assert.equal(await page.getByTestId('selection-summary').innerText(), '3 selected');
    await box.check();
    assert.equal(await page.getByTestId('selection-summary').innerText(), '4 selected');
    await box.uncheck();
    assert.equal(await page.getByTestId('selection-summary').innerText(), '1 selected');
    // Keyboard: one tab stop; ← closes the folder, → opens it, ↓ moves to the next row, Space ticks.
    await lessons.focus();
    await page.keyboard.press('ArrowLeft');
    assert.equal(await lessons.getAttribute('aria-expanded'), 'false');
    assert.equal(await grid.locator('tr[data-page="roundabouts"]').count(), 0, 'rows of a closed folder are not rendered');
    await page.keyboard.press('ArrowRight');
    assert.equal(await lessons.getAttribute('aria-expanded'), 'true');
    await page.keyboard.press('Space');
    assert.equal(await page.getByTestId('selection-summary').innerText(), '4 selected', 'Space ticks the folder');
    await page.keyboard.press('ArrowDown');
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-tree-key')?.startsWith('page:'));
    assert.equal(await grid.locator('tr[tabindex="0"]').count(), 1, 'the table is one tab stop');
    // Search on the server: the matches and the folders above them.
    await page.getByRole('searchbox', { name: 'Search pages' }).fill('night');
    await grid.locator('tr[data-page="night-driving"]').waitFor();
    assert.equal(await grid.locator('tr[data-page="opening-hours"]').count(), 0);
    assert.equal(await grid.locator('tr[data-page="night-driving"] [data-testid="search-hit"]').first().innerText(), 'night');
    assert.match(await page.getByTestId('count-line').innerText(), /^1 of 7 pages/);
    await page.getByRole('searchbox', { name: 'Search pages' }).fill('zzzz');
    await page.getByTestId('no-pages').filter({ hasText: 'No pages match “zzzz”.' }).waitFor();
    await page.getByRole('button', { name: 'Clear search' }).click();
    // Remembered per site.
    await page.reload();
    await page.getByRole('treegrid', { name: 'Pages by folder' }).waitFor();
    await page.collectCsp();
    await context.close();
  });
  test('Pages: «Update this page» is in the page drawer; it previews that page alone', async () => {
    const { page, context } = await signIn();
    const running = { id: 'job_fixture_one_page', site: 'learn', kind: 'preview', sources: [], pages: ['roundabouts'], state: 'running', stage: 'preview', cancellable: true, startedAt: new Date().toISOString(), finishedAt: null, code: null, message: 'Preparing…', steps: [], progress: [], result: null, delivery: null };
    const bodies = [];
    await page.route('**/api/sites/learn/preview', (route) => (bodies.push(route.request().postDataJSON()), route.fulfill({ status: 202, json: { job: running } })));
    await page.locator('[data-open-page="roundabouts"]').click();
    const drawer = page.getByTestId('page-drawer');
    await drawer.getByTestId('compare-preview').filter({ hasText: 'mini-roundabouts' }).waitFor();
    await drawer.locator('[data-action="drawer-preview-page"]').click();
    await page.waitForFunction(() => document.querySelector('[data-action="drawer-preview-page"]')?.hasAttribute('disabled'));
    assert.equal(bodies.length, 1, 'the drawer sent a preview; it is disabled while one runs');
    await page.keyboard.press('Escape');
    await drawer.waitFor({ state: 'detached' });
    assert.equal(await page.locator('tr[data-page] [data-action="preview-page"]').count(), 0, 'rows keep four controls');
    for (const body of bodies) {
      assert.deepEqual(body.pages, ['roundabouts'], 'that page alone');
      assert.equal(body.syncPages === true, body.syncFirst.length > 0, 'a synced source reads only this page');
    }
    await page.collectCsp();
    await context.close();
  });

  test('Pages › Tree: a large site opens as a tree; Expand all is one request up to 500 pages; over that, folders open one at a time', async () => {
    const { page, context } = await signIn();
    let size = 400;
    await withRelease(page, (body) => {
      const template = body.pages[0];
      if (size > 500) body.preview.release = body.expect.preview = 'sr_fixture_preview_0008';
      body.pages = [];
      for (let t = 0; t < size / 20; t += 1) for (let l = 0; l < 10; l += 1) for (const lang of ['en', 'ka']) {
        const path = `/lessons/ge/topic-${t}/lesson-${l}/${lang}`;
        body.pages.push({ ...template, pageId: `p-${t}-${l}-${lang}`, title: `Lesson ${l} (${lang})`, path, previewPath: path, livePath: path, state: l % 3 ? 'same' : 'changed', selectable: l % 3 === 0, links: { preview: null, live: null } });
      }
    });
    await page.evaluate(() => window.localStorage.removeItem('foliwake:pages-view:learn'));
    await page.getByTestId('check-now').click();
    const grid = page.getByRole('treegrid', { name: 'Pages by folder' });
    await grid.locator('tr[data-folder="/lessons/ge"]').waitFor();
    assert.equal(await page.getByTestId('view-toggle').getByRole('button', { name: 'Tree' }).getAttribute('aria-pressed'), 'true', 'more than 60 pages: Tree by default');
    // /lessons holds only ge/: a single-child chain, folded into one row.
    const ge = grid.locator('tr[data-folder="/lessons/ge"]');
    assert.equal(await ge.getByTestId('folder-toggle').innerText(), 'lessons/ge/');
    assert.match(await ge.getByTestId('folder-counts').innerText(), /^160 of 400 · show all/, 'the changed pages are known, the rest is not read');
    const lists = page.record.api.filter((r) => r.includes('/api/rpc/pages.list')).length;
    const started = Date.now();
    await page.getByRole('button', { name: 'Expand all' }).click();
    await grid.locator('tr[data-page="p-19-8-ka"]').waitFor();
    const ms = Date.now() - started;
    assert.equal(await grid.locator('tr[data-page]').count(), 400);
    assert.ok(ms < 3000, `expanding 400 pages took ${ms} ms`);
    assert.equal(page.record.api.filter((r) => r.includes('/api/rpc/pages.list')).length, lists + 1, 'one request');
    assert.equal(await ge.getByTestId('folder-counts').innerText(), '400 pages');
    await page.getByRole('button', { name: 'Collapse all' }).click();
    assert.equal(await grid.locator('tr[data-page]').count(), 0);
    // Over the cap: no Expand all, a quiet note instead.
    size = 1000;
    await page.getByTestId('check-now').click();
    await page.getByText('Too many pages to expand all').waitFor();
    assert.equal(await page.getByTestId('tree-expand-all').count(), 0);
    await page.collectCsp();
    await context.close();
  });
  test('Pages: All | To publish, source and search narrow the rows, never the selection; the confirmation names every page the server resolved and the exact preview; Cancel publishes nothing', async () => {
    const { page, context } = await signIn();
    await go(page, '#/sites/learn/pages');
    await page.locator('tr[data-page]').first().waitFor();
    const paths = () => page.locator('tr[data-page]').evaluateAll((rows) => rows.map((r) => r.dataset.path));
    const summary = () => page.getByTestId('selection-summary').innerText();
    const show = page.getByRole('group', { name: 'Show' });
    assert.equal(await show.getByRole('button', { name: /^All/ }).getAttribute('aria-pressed'), 'true', 'every page by default');
    assert.equal(await paths().then((p) => p.length), 7);
    await show.getByRole('button', { name: /^To publish/ }).click();
    await page.locator('tr[data-page="parking"]').waitFor({ state: 'detached' });
    assert.deepEqual(await paths(), ['/help/opening-hours', '/lessons/night-driving', '/lessons/roundabouts', '/lessons/signals']);
    // Title first, path secondary, the proof mark and the source.
    assert.match(await page.locator('tr[data-page="roundabouts"]').innerText(), /Changed[\s\S]*Roundabouts[\s\S]*\/lessons\/roundabouts[\s\S]*Lessons/);
    assert.equal(await summary(), '4 selected', 'everything to publish is selected');
    await page.locator('tr[data-page="night-driving"]').getByRole('checkbox').uncheck();
    await page.getByLabel('Source', { exact: true }).selectOption('lessons');
    await page.locator('tr[data-page="opening-hours"]').waitFor({ state: 'detached' });
    await page.getByLabel('Search pages').fill('round');
    await page.locator('tr[data-page="roundabouts"]').waitFor();
    await page.locator('tr[data-page="signals"]').waitFor({ state: 'detached' });
    assert.deepEqual(await paths(), ['/lessons/roundabouts']);
    assert.equal(await summary(), '3 selected', 'rows hidden by the filters stay selected');
    const changes = page.waitForRequest((r) => r.url().includes('/api/rpc/channels.changes'));
    await page.getByRole('button', { name: 'Publish 3 pages…', exact: true }).click();
    const input = JSON.parse(new URL((await changes).url()).searchParams.get('input'));
    assert.deepEqual(input, { site: 'learn', preview: 'sr_fixture_preview_0007', select: { folders: ['/'], exclude: ['night-driving'] } });
    const dialog = page.getByRole('dialog', { name: 'Publish 3 pages?' });
    await dialog.getByTestId('confirm-publish').locator('li').first().waitFor();
    assert.deepEqual(await dialog.getByTestId('confirm-publish').locator('li').allInnerTexts(), ['Opening hours /help/opening-hours', 'Roundabouts /lessons/roundabouts', 'Traffic signals /lessons/signals (address changes from /lessons/lights to /lessons/signals)'], 'the pages the server resolved, hidden ones too');
    assert.equal(await dialog.getByTestId('confirm-others').innerText(), '1 other changed page stays unpublished.');
    assert.match(await dialog.getByTestId('confirm-stale-note').innerText(), /related pages you did not select are not included/);
    assert.equal(await dialog.getByTestId('confirm-technical').evaluate((d) => d.open), false, 'technical details closed by default');
    assert.match(await dialog.getByTestId('confirm-technical').textContent(), /sr_fixture_preview_0007/);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(page.record.api.filter((r) => r.endsWith('/publish')).length, 0, 'Cancel published nothing');
    // Pages that cannot be published have no checkbox.
    await page.getByLabel('Search pages').fill('');
    await page.getByLabel('Source', { exact: true }).selectOption('');
    await show.getByRole('button', { name: /^All/ }).click();
    await page.locator('tr[data-page="old-quiz"]').waitFor();
    for (const id of ['parking', 'contact', 'old-quiz']) assert.equal(await page.locator(`tr[data-page="${id}"]`).getByRole('checkbox').count(), 0, id);
    await page.collectCsp();
    await context.close();
  });
  test('Pages › Tree: with one source shown, a folder’s tick covers the rows that are shown', async () => {
    const { page, context } = await signIn();
    await withRelease(page, (body) => {
      const hours = body.pages.find((p) => p.pageId === 'opening-hours');
      const at = '/lessons/from-help';
      body.pages.push({ ...hours, pageId: 'from-help', title: 'From help', path: at, previewPath: at, livePath: at });
    });
    await page.getByTestId('check-now').click();
    await page.locator('tr[data-page="from-help"]').waitFor();
    await page.getByTestId('view-toggle').getByRole('button', { name: 'Tree' }).click();
    await page.getByLabel('Source', { exact: true }).selectOption('lessons');
    await page.locator('tr[data-page="from-help"]').waitFor({ state: 'detached' });
    await page.locator('tr[data-folder="/lessons"]').getByRole('checkbox').uncheck();
    await page.getByLabel('Source', { exact: true }).selectOption('');
    await page.locator('tr[data-page="from-help"]').getByRole('checkbox').and(page.locator(':checked')).waitFor();
    for (const id of ['roundabouts', 'signals', 'night-driving']) {
      const box = page.locator(`tr[data-page="${id}"]`).getByRole('checkbox');
      assert.equal(await box.isChecked(), false, id);
    }
    await context.close();
  });

  test('Code: the step back is called by what it does, and an open question keeps its request or closes', async () => {
    const { page, context } = await signIn();
    const at = new Date(Date.now() - 60_000).toISOString();
    const old = { siteRelease: 'sr_back', codeRelease: 'cd_back', sourceRevision: 'git:2222222bbbbbbb' };
    const back = { ...old, createdAt: at, kind: 'init', pages: 0 };
    const pending = (n) => ({
      codeRelease: `cd_${n}`,
      sourceRevision: `git:${String(n).repeat(7)}`,
      previewRelease: `sr_preview_${n}`,
      preparedAt: at,
      liveCodeRelease: 'cd_fixture_live',
    });
    const base = rolloutView(at);
    const live = { ...base.live, generation: 2, pages: 3 };
    const unchanged = { changedSinceLive: [], newOnSite: [], leaving: [], withProblems: [] };
    const releases = (n) => ({ previewRelease: `sr_preview_${n}`, liveRelease: live.siteRelease });
    const summary = (n) => ({ ...releases(n), total: 3, ...unchanged });
    let view = { ...base, live, rollbackTarget: back };
    await page.route('**/api/sites/learn/code-rollout', (route) => route.fulfill({ json: view }));
    const show = async (next) => {
      view = { ...view, ...next };
      await go(page, '#/sites/learn/pages');
      await page.getByTestId('path-strip').waitFor();
      await go(page, '#/sites/learn/code');
      await page.getByTestId('live-card').getByTestId('live-since').waitFor();
    };
    const button = page.getByTestId('rollback');
    await show({});
    assert.equal(await button.innerText(), 'Take the site offline…');
    await show({ rollbackTarget: { ...back, pages: 2 } });
    assert.equal(await button.innerText(), 'Make previous code live…');
    await show({ live: { ...live, pages: 0 }, rollbackTarget: null });
    assert.equal(await button.count(), 0, 'no other code to go back to');
    await page.getByTestId('live-count').filter({ hasText: 'Nothing is live now' }).waitFor();
    await show({ live: { ...live, pages: null } });
    await page.getByTestId('live-count').filter({ hasText: 'is not known' }).waitFor();

    await show({ live, preview: 'sr_preview_7', pending: pending(7), pages: summary(7) });
    await page.getByTestId('release').click();
    await page.getByTestId('release-dialog').filter({ hasText: 'Release 7777777?' }).waitFor();
    view = { ...view, preview: 'sr_preview_8', pending: pending(8), pages: summary(8) };
    const refs = { preview: 'sr_preview_8', live: live.siteRelease };
    await page.route('**/api/sites/learn/refs', (route) => route.fulfill({ json: { refs, selected: {} } }));
    await page.getByTestId('live-moved').waitFor({ timeout: 15_000 });
    assert.equal(await page.getByTestId('release-dialog').count(), 0);
    await context.close();
  });

  test('page drawer: equal text with another structure is shown as changed, with the sections of each side', async () => {
    const { page, context } = await signIn();
    const side = (sections) => ({ release: 'sr_x', path: '/opening-hours', title: 'Opening hours', description: null, text: 'Same text', truncated: false, bytes: 10, sections });
    await page.route('**/pages/opening-hours/compare*', (route) =>
      route.fulfill({ json: { pageId: 'opening-hours', same: false, live: side(['Section 1']), preview: side(['Section 1', 'Section 2: style dark']) } }),
    );
    await page.locator('[data-open-page="opening-hours"]').click();
    const drawer = page.getByTestId('page-drawer');
    await drawer.getByTestId('compare-structure-note').waitFor();
    assert.match(await drawer.getByTestId('compare-preview').innerText(), /Section 2: style dark/);
    assert.doesNotMatch(await drawer.getByTestId('compare-live').innerText(), /Section 2/);
    await page.collectCsp();
    await context.close();
  });

  test('page drawer: stored live and prepared text side by side as plain text, the original source only when supported, Escape closes and returns focus; opening a page selects nothing', async () => {
    const { page, context } = await signIn();
    await page.locator('[data-open-page="opening-hours"]').click();
    const drawer = page.getByTestId('page-drawer');
    await drawer.waitFor();
    assert.match(page.url(), /#\/sites\/learn\/pages\/opening-hours$/);
    await drawer.getByTestId('compare-live').filter({ hasText: '08:00–17:00' }).waitFor();
    assert.match(await drawer.getByTestId('compare-preview').innerText(), /08:00–18:00[\s\S]*Saturday/);
    assert.ok((await drawer.locator('[data-slot="compare-text"]').count()) > 0, 'the stored texts are shown');
    // Rendered as text, never as HTML: the only elements are the line wrappers of the diff marks and their marks.
    const foreign = await drawer.locator('[data-slot="compare-text"] *').evaluateAll((els) => els.filter((el) => !el.hasAttribute('data-line') && !el.parentElement?.hasAttribute('data-line')).length);
    assert.equal(foreign, 0, 'rendered as text, never as HTML');
    const source = drawer.locator('a[data-link="source"]');
    await source.waitFor();
    assert.equal(await source.getAttribute('href'), 'https://cms.example.com/entries/opening-hours');
    assert.equal(await source.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await source.getAttribute('target'), '_blank');
    assert.match(await source.innerText(), /^Open in /);
    assert.equal(await drawer.getByTestId('drawer-technical').evaluate((d) => d.open), false, 'technical details closed');
    // The comparison says what it compares: the stored prepared and live versions, not the latest source; with both times.
    assert.match(await drawer.getByTestId('compare-scope').innerText(), /^This compares the stored versions: the one prepared for the preview \(today at .+\) and the one on live\. It does not read the latest source from Help centre; edits saved there since appear only after you update the preview\.$/);
    assert.match(await drawer.getByTestId('compare-facts').innerText(), /Preview prepared\s+today at .+\s+Live published\s+Current live version published (yesterday at|on) .+/);
    assert.equal(await page.getByTestId('selection-summary').innerText(), '4 selected', 'opening a page changes no selection');
    await page.keyboard.press('Escape');
    await drawer.waitFor({ state: 'detached' });
    assert.match(page.url(), /#\/sites\/learn\/pages$/);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-open-page')), 'opening-hours', 'focus returns to the row');
    // A source without a supported link shows none; a new page says it is not on live yet.
    await page.locator('[data-open-page="night-driving"]').click();
    await drawer.getByTestId('compare-live').filter({ hasText: 'Not on live yet.' }).waitFor();
    assert.equal(await drawer.getByTestId('live-published').innerText(), 'Not on live yet');
    await page.waitForFunction(() => document.querySelector('[data-testid="drawer-technical"]')?.textContent?.includes('Original source link'));
    assert.equal(await drawer.locator('a[data-link="source"]').count(), 0, 'no guessed link');
    await drawer.getByRole('button', { name: 'Close page details' }).click();
    await drawer.waitFor({ state: 'detached' });
    // Deep link opens the drawer.
    await go(page, '#/sites/learn/pages/roundabouts');
    await drawer.getByTestId('compare-preview').filter({ hasText: 'mini-roundabouts' }).waitFor();
    await page.keyboard.press('Escape');
    await page.collectCsp();
    await context.close();
  });

  test('Pages: Select none and Select all; everything except a page; the publish request is the explicit list the server resolved, with the reviewed version', async () => {
    const { page, context } = await signIn();
    await page.locator('tr[data-page]').first().waitFor();
    const summary = () => page.getByTestId('selection-summary').innerText();
    assert.equal(await summary(), '4 selected');
    await page.getByRole('button', { name: 'Select none' }).click();
    assert.equal(await summary(), '0 selected');
    assert.equal(await page.getByTestId('publish-button').isDisabled(), true, 'nothing ticked: nothing to publish');
    await page.getByRole('button', { name: 'Select all' }).click();
    assert.equal(await summary(), '4 selected');
    // Keyboard: Space on a focused row ticks it.
    await page.locator('tr[data-page="roundabouts"]').focus();
    await page.keyboard.press('Space');
    assert.equal(await summary(), '3 selected');
    assert.equal(await page.locator('tr[data-page="roundabouts"]').getByRole('checkbox').isChecked(), false);
    await page.getByRole('button', { name: 'Publish 3 pages…', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Publish 3 pages?' });
    const request = page.waitForRequest((r) => r.url().endsWith('/publish') && r.method() === 'POST');
    await dialog.getByRole('button', { name: 'Publish 3 pages', exact: true }).click();
    const body = (await request).postDataJSON();
    assert.deepEqual(body.pages, ['night-driving', 'opening-hours', 'signals']);
    assert.equal(body.expect.preview, 'sr_fixture_preview_0007');
    // The fixture API has no engine: it refuses the publication (a real admin runs it; real-server.test.js).
    await page.getByTestId('operation-error').waitFor();
    await page.collectCsp();
    await context.close();
  });

  test('Sources: one status per source on its leg; the failure is said once, plainly; the separate facts stay under Details', async () => {
    const { page, context } = await signIn();
    await go(page, '#/sites/learn/sources');
    // One leg and one status per source (approved mock): the failed update of Help, inked crimson.
    const help = page.locator('li[data-source="help"]');
    await help.locator('[data-leg="failed"]').waitFor();
    assert.match(await help.getByTestId('source-leg').innerText(), /^Update failed/);
    assert.doesNotMatch(await help.innerText(), /Content available|\bConnected\b/, 'a failed update is never shown as content');
    // What needs the reader is said once, under its row, in plain words: the machine code stays in Details.
    const band = help.getByTestId('source-attention');
    assert.equal(await band.getAttribute('data-tone'), 'failed');
    assert.doesNotMatch(await band.innerText(), /SOURCE_UNAUTHORIZED/);
    assert.equal(await page.getByTestId('source-attention').count(), 1, 'said once on the screen');
    // Names, not types: the subtitle names the plugin, the paths and the pages of the current preview.
    assert.match(await page.locator('[data-source="lessons"] [data-slot="source-meta"]').innerText(), /^Markdown folder · \/lessons · \d+ pages?$/);
    // The drawer is a status view: the leg, the band, Pages and Last change; the four facts are under Details.
    const drawer = await openSource(page, 'help');
    assert.match(await drawer.getByTestId('drawer-status-help').innerText(), /^Update failed/);
    assert.equal(await drawer.getByTestId('source-attention').count(), 1);
    const facts = await drawer.getByTestId('drawer-facts-help').innerText();
    assert.match(facts, /Pages\s+\/help/);
    assert.match(facts, /Last change\s+Latest attempt/);
    assert.equal(await page.getByTestId('details-help').evaluate((d) => d.open), false);
    await openDetails(page, 'details-help');
    const text = await page.getByTestId('facts-help').innerText();
    assert.match(text, /Configured\s+Enabled/);
    assert.match(text, /Connection\s+Passed/);
    assert.match(text, /Content\s+Last update failed/);
    assert.match(text, /Preview\s+/);
    assert.match(await page.getByTestId('errors-help').innerText(), /SOURCE_UNAUTHORIZED/);
    // Update, Edit settings and Pause… at the foot; no source preview control for a Markdown folder.
    assert.deepEqual(await drawer.locator('[data-slot="drawer-footer"] button').allInnerTexts(), ['Update', 'Edit settings', 'Pause…']);
    const lessons = await openSource(page, 'lessons');
    assert.deepEqual(await lessons.locator('[data-slot="drawer-footer"] button').allInnerTexts(), ['Edit settings']);
    assert.equal(await page.getByRole('button', { name: 'Check connections' }).count(), 0, 'connection checks are under Plugins and troubleshooting');
    await page.collectCsp();
    await context.close();
  });

  test('Sources: a source opens in a drawer by its name, by ⋯ › Edit settings and by its address; Escape and the backdrop close it and focus returns; opening writes nothing', async () => {
    const { page, context } = await signIn();
    await go(page, '#/sites/learn/sources');
    const name = page.locator('[data-open-source="help"]');
    await name.waitFor();
    const before = page.record.api.length;
    // By its name: a modal drawer, focus on its close button, the address names the source.
    await name.click();
    const help = page.locator('[data-testid="source-drawer"][data-source="help"]');
    await help.waitFor();
    assert.match(page.url(), /#\/sites\/learn\/sources\/help$/);
    assert.equal(await help.evaluate((d) => d.open && d.matches(':modal')), true);
    assert.equal(await help.getByRole('heading', { level: 2 }).first().innerText(), 'Help centre');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Close source details');
    // The status first (the leg), then the closed Details; the settings are on demand, not in the status view.
    assert.equal(await help.locator('form').count(), 0, 'no form in the status view');
    const order = await help.evaluate((d) => [...d.querySelectorAll('[data-leg], details > summary')].map((e) => e.dataset.leg ?? e.textContent?.trim()));
    assert.deepEqual(order.slice(0, 2), ['failed', 'Details'], order.join(' | '));
    assert.equal(await help.getByTestId('details-help').evaluate((d) => d.open), false);
    // Tab stays inside the drawer (focus trap).
    await page.keyboard.press('Shift+Tab');
    assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="source-drawer"]'))), true);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="source-drawer"]'))), true);
    // A click inside the drawer does not close it; Escape does, and focus returns to the name.
    await help.getByRole('heading', { level: 2 }).first().click();
    assert.equal(await help.count(), 1);
    await page.keyboard.press('Escape');
    await help.waitFor({ state: 'detached' });
    assert.match(page.url(), /#\/sites\/learn\/sources$/);
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-open-source') === 'help');
    // By ⋯ › Edit settings: the form, with Back to the status; the backdrop closes it and focus returns to ⋯.
    const row = page.locator('li[data-source="lessons"]');
    await row.getByTestId('source-menu-button').click();
    await row.getByTestId('source-menu').getByRole('button', { name: 'Edit settings' }).click();
    const lessons = page.locator('[data-testid="source-drawer"][data-source="lessons"]');
    await lessons.waitFor();
    assert.equal(await lessons.getAttribute('data-mode'), 'settings');
    assert.match(page.url(), /#\/sites\/learn\/sources\/lessons$/);
    await lessons.getByRole('button', { name: 'Back to status' }).click();
    await page.locator('[data-testid="source-drawer"][data-source="lessons"][data-mode="source"]').waitFor();
    await page.mouse.click(30, 450);
    await lessons.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.closest('li')?.getAttribute('data-source') === 'lessons' && document.activeElement?.dataset.testid === 'source-menu-button');
    // By its address, also on load; an unknown source returns to the list without a drawer.
    await go(page, '#/sites/learn/sources/docs');
    await page.locator('[data-testid="source-drawer"][data-source="docs"]').waitFor();
    await page.reload();
    await page.locator('[data-testid="source-drawer"][data-source="docs"]').waitFor();
    await page.keyboard.press('Escape');
    await page.getByTestId('source-drawer').waitFor({ state: 'detached' });
    await go(page, '#/sites/learn/sources/nope');
    await page.waitForFunction(() => window.location.hash === '#/sites/learn/sources');
    assert.equal(await page.getByTestId('source-drawer').count(), 0);
    await page.getByRole('heading', { level: 1, name: 'Sources' }).waitFor();
    // Add a source: the drawer holds only the new-source form; Cancel closes it and creates nothing.
    await page.getByRole('button', { name: 'Add source' }).click();
    const add = page.locator('[data-testid="source-drawer"][data-mode="new"]');
    await add.waitFor();
    assert.equal(await add.getByRole('form', { name: 'New content source' }).count(), 1);
    assert.equal(await add.locator('details[data-testid^="details-"]').count(), 0, 'no troubleshooting for a source that does not exist');
    assert.equal(await add.getByTestId('plugin-picker').count(), 1);
    await add.getByLabel('Source ID').fill('throwaway');
    await add.getByRole('button', { name: 'Cancel' }).click();
    await add.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.textContent === 'Add source');
    assert.equal(await page.locator('li[data-source="throwaway"]').count(), 0);
    assert.match(page.url(), /#\/sites\/learn\/sources$/);
    // Opening and closing drawers sent no write: only reads.
    assert.deepEqual(page.record.api.slice(before).filter((r) => !r.startsWith('GET')), [], 'no write, check, sync or preview request');
    await page.collectCsp();
    await context.close();
  });

  test('Sources at 390px: the drawer is full width, nothing scrolls sideways, its actions are reachable', async () => {
    const { page, context } = await signIn({ viewport: { width: 390, height: 844 } });
    await go(page, '#/sites/learn/sources');
    await page.getByRole('heading', { level: 1, name: 'Sources' }).waitFor();
    const noOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.equal(await noOverflow(), true, 'list: no horizontal scroll');
    const drawer = await openSource(page, 'help');
    const box = await drawer.boundingBox();
    assert.ok(box && box.x <= 1 && box.width >= 389, `full width: ${JSON.stringify(box)}`);
    assert.equal(await noOverflow(), true, 'drawer open: no horizontal scroll');
    assert.equal(await drawer.evaluate((d) => d.scrollWidth <= d.clientWidth), true, 'the drawer itself does not scroll sideways');
    await openDetails(page, 'details-help');
    for (const name of ['Edit settings', 'Pause…', /Check connection/]) {
      const button = drawer.getByRole('button', { name });
      await button.scrollIntoViewIfNeeded();
      const b = await button.boundingBox();
      assert.ok(b && b.x >= 0 && b.x + b.width <= 390, `${name} reachable: ${JSON.stringify(b)}`);
    }
    assert.equal(await drawer.evaluate((d) => d.scrollWidth <= d.clientWidth), true);
    await page.collectCsp();
    await context.close();
  });

  for (const width of [1440, 390]) {
    test(`Sources drawer focus trap at ${width}px: Tab from the last action at the foot wraps to the close button; Shift+Tab wraps back; open details too`, async () => {
      const { page, context } = await signIn({ viewport: { width, height: 900 } });
      await go(page, '#/sites/learn/sources');
      for (const id of ['help', 'lessons']) {
        const drawer = await openSource(page, id);
        const inDrawer = () => page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="source-drawer"]')));
        const active = () => page.evaluate(() => (document.activeElement?.tagName === 'SUMMARY' ? `summary:${document.activeElement.textContent}` : (document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent)));
        // The last action at the foot is the last tabbable element: Tab wraps to the first one (Close).
        const lastAction = drawer.locator('[data-slot="drawer-footer"] button:not([disabled])').last();
        const lastLabel = await lastAction.innerText();
        await lastAction.focus();
        await page.keyboard.press('Tab');
        assert.equal(await active(), 'Close source details', `${id}: Tab from the foot wraps to Close`);
        await page.keyboard.press('Shift+Tab');
        assert.equal(await active(), lastLabel, `${id}: Shift+Tab from Close wraps to the foot`);
        // Every Tab through the whole drawer stays inside it.
        for (let i = 0; i < 40; i += 1) {
          await page.keyboard.press('Tab');
          assert.equal(await inDrawer(), true, `${id}: Tab ${i + 1} stays in the drawer`);
        }
        // With the details open, the last element inside them wraps to Close as well.
        await openDetails(page, `details-${id}`);
        const last = await drawer.evaluate((d) => {
          const all = [...d.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary')].filter((e) => e.checkVisibility());
          all.at(-1)?.setAttribute('data-last', '');
          return all.length;
        });
        assert.ok(last > 1);
        await drawer.locator('[data-last]').focus();
        await page.keyboard.press('Tab');
        assert.equal(await active(), 'Close source details', `${id}: open details wrap too`);
        await page.keyboard.press('Escape');
        await drawer.waitFor({ state: 'detached' });
      }
      await page.collectCsp();
      await context.close();
    });
  }

  test('source picker: a plugin that cannot be chosen shows a short state and remedy; the loader error is only under Details; planned providers are only in the catalogue', async () => {
    const { page, context } = await signIn();
    await go(page, '#/sites/learn/sources');
    await page.getByRole('button', { name: 'Add source' }).click();
    const picker = page.getByTestId('plugin-picker');
    await picker.waitFor();
    assert.equal(await picker.locator('legend').innerText(), 'Source type');
    const git = picker.locator('label', { has: page.locator('input[value="git-markdown"]') });
    // The remedy names the package and the concrete action (acceptance 2026-10-25, finding 3); the loader error stays under Details.
    assert.match(await git.getByTestId('plugin-state-git-markdown').innerText(), /^Unavailable \(shipped with the engine\) — The connector shipped with the engine \(@foliwake\/git-markdown\) could not be loaded\. Ask the operator to reinstall the engine’s dependencies or rebuild the image \(see Details\), then restart Foliwake\. It is never replaced by another connector\.$/);
    const details = picker.getByTestId('plugin-details-git-markdown');
    assert.equal(await details.evaluate((d) => d.open), false, 'the loader error is closed under Details');
    assert.match((await details.textContent()) ?? '', /cannot be loaded/);
    assert.doesNotMatch(await git.getByTestId('plugin-state-git-markdown').innerText(), /cannot be loaded|pnpm|node_modules/);
    for (const id of ['aem', 'custom-api']) assert.equal(await picker.locator(`input[value="${id}"]`).count(), 0, `${id} (planned) is not offered`);
    await page.getByTestId('source-drawer').getByRole('button', { name: 'Cancel' }).click();
    await page.collectCsp();
    await context.close();
  });

  test('source picker: a broken registry entry (invalid "limits") names the entry, the registry file and the action; the exact error stays under Details', async () => {
    const { page, context } = await signIn();
    await page.route('**/api/plugins', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      const git = body.plugins.find((p) => p.id === 'git-markdown');
      Object.assign(git, {
        code: 'SOURCE_PLUGIN_UNAVAILABLE',
        fault: 'registry-entry',
        registryFile: '/etc/foliwake/foliwake.plugins.json',
        reason: 'plugins[1] (@foliwake/git-markdown): "limits" must be {"maxDownloadBytes"?: bytes, "maxDiskBytes"?: bytes} with positive whole numbers',
      });
      await route.fulfill({ response, json: body });
    });
    await page.reload();
    await waitForSite(page, 'learn');
    await go(page, '#/sites/learn/sources');
    await page.getByRole('button', { name: 'Add source' }).click();
    const picker = page.getByTestId('plugin-picker');
    await picker.waitFor();
    const state = picker.getByTestId('plugin-state-git-markdown');
    assert.match(
      await state.innerText(),
      /^Unavailable \(shipped with the engine\) — Its entry for @foliwake\/git-markdown in the plugin registry file \(\/etc\/foliwake\/foliwake\.plugins\.json\) is invalid\. Ask the operator to correct that entry \(the exact problem is under Details\), then restart Foliwake\./,
    );
    assert.doesNotMatch(await state.innerText(), /maxDownloadBytes|install or repair/);
    const details = picker.getByTestId('plugin-details-git-markdown');
    assert.equal(await details.evaluate((d) => d.open), false);
    assert.match((await details.textContent()) ?? '', /"limits" must be/);
    await page.getByTestId('source-drawer').getByRole('button', { name: 'Cancel' }).click();
    await page.collectCsp();
    await context.close();
  });

  test('cache purge token: Add site asks for it only when the installation has a cache; Pages and Delivery & cache warn for a site without one', async () => {
    const { page, context } = await signIn();
    const setup = page.getByTestId('setup-page');
    const purgeField = setup.locator('[data-credential="cache.purgeTokenEnv"]');
    const openHosting = async () => {
      await go(page, '#/setup');
      await setup.getByRole('heading', { level: 1, name: 'New site' }).waitFor();
      await setup.getByRole('heading', { level: 2, name: 'Storage' }).waitFor();
    };
    // No cache in this installation: no field, no warning.
    await page.route('**/api/cdn-providers', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), current: 'none' } });
    });
    await page.reload();
    await waitForSite(page, 'learn');
    await openHosting();
    assert.equal(await purgeField.count(), 0, 'not asked without a cache');
    await setup.getByRole('button', { name: 'Cancel setup' }).click();
    await go(page, '#/sites/hello-world/pages');
    await waitForSite(page, 'hello-world');
    assert.equal(await page.getByTestId('cache-not-refreshed').count(), 0, 'no warning without a cache');
    await page.unroute('**/api/cdn-providers');
    await page.reload();
    await waitForSite(page, 'hello-world');

    // With a cache: a site without a purge token is warned about, visibly (not under details), on Pages and in Delivery & cache.
    const warning = page.getByTestId('cache-not-refreshed');
    await warning.waitFor();
    assert.match(await warning.innerText(), /^This website’s cache is not refreshed after publishing\./);
    assert.equal(await warning.evaluate((el) => Boolean(el.closest('details'))), false, 'not hidden in details');
    assert.equal(await warning.getByRole('link', { name: /Settings › Addresses & access › Cache purge/ }).getAttribute('href'), '#/sites/hello-world/settings/addresses');
    await go(page, '#/sites/hello-world/settings/delivery');
    await page.getByTestId('cdn-providers').waitFor();
    await page.getByTestId('cache-not-refreshed').waitFor();
    // A site with a purge token variable gets no warning.
    await go(page, '#/sites/learn/settings/delivery');
    await page.getByTestId('cdn-providers').waitFor();
    assert.equal(await page.getByTestId('cache-not-refreshed').count(), 0);
    await go(page, '#/sites/learn/pages');
    await waitForSite(page, 'learn');
    assert.equal(await page.getByTestId('cache-not-refreshed').count(), 0);

    // Add site: the Storage group asks for the purge token variable (a name only); it is saved in the draft and written on Create.
    await openHosting();
    await purgeField.waitFor();
    assert.match(await purgeField.innerText(), /without a purge token, the cache is not refreshed after publishing/i);
    await setup.getByLabel('Site name').fill('Cached site');
    await setup.getByLabel(/^Live hosts/).fill('www.cached-site.example');
    await setup.getByLabel(/^Preview host/).fill('preview.cached-site.example');
    await setup.getByLabel('Content folder').fill('/workspace/cached-site-content');
    await setup.getByLabel('Local folder only').check();
    await setup.getByLabel('Code folder on the server').fill('../cached-site-code');
    await setup.getByLabel('Bucket name').fill('cached-site-bucket');
    await setup.getByLabel('Storage service endpoint').fill('http://127.0.0.1:8333');
    // A value instead of a name is refused at the field and never saved.
    await setup.getByLabel('Cache purge token variable').fill('s3cr3t-token-value');
    await setup.getByRole('button', { name: 'Create site and prepare preview' }).click();
    await purgeField.locator('[data-slot="field-error"]').waitFor();
    assert.equal(await setup.getByTestId('setup-finalized').count(), 0, 'nothing was added');
    await setup.getByLabel('Cache purge token variable').fill('CACHED_SITE_PURGE_TOKEN');
    await setup.getByRole('button', { name: 'Create site and prepare preview' }).click();
    await setup.getByTestId('setup-finalized').waitFor();
    const drafts = await page.evaluate(async () => (await (await fetch('/api/drafts')).json()).drafts);
    const saved = await page.evaluate(async (id) => (await (await fetch(`/api/drafts/${id}`)).json()).site, drafts.find((d) => d.name === 'Cached site').id);
    assert.deepEqual(saved.cache, { purgeTokenEnv: 'CACHED_SITE_PURGE_TOKEN' });
    assert.ok(!JSON.stringify(saved).includes('s3cr3t-token-value'));
    const site = await page.evaluate(async () => (await (await fetch('/api/sites/cached-site')).json()));
    assert.deepEqual(site.raw.cache, { purgeTokenEnv: 'CACHED_SITE_PURGE_TOKEN' });
    assert.equal(site.cachePurgeToken, 'variable');
    await page.collectCsp();
    await context.close();
  });

  for (const width of [1440, 390]) {
    test(`Pages at ${width}px: a pending cache refresh is shown first (above the page list) with the visible recovery action; the raw error stays in the closed Troubleshooting; complete is one plain line`, async () => {
      const { page, context } = await signIn({ viewport: { width, height: 900 } });
      const deliver = async (delivery) => {
        await page.unroute('**/api/sites/learn/release');
        await page.route('**/api/sites/learn/release', async (route) => {
          const response = await route.fetch();
          const body = await response.json();
          if (body.available && body.live) body.live.delivery = delivery;
          await route.fulfill({ response, json: body });
        });
        await page.getByTestId('check-now').click();
      };
      await deliver({ operation: 'op_fixture', state: 'pending', pending: 1, pendingAll: 1, lastError: 'ECONNREFUSED 127.0.0.1:6081', finalDueAt: null });
      const note = page.locator('[data-testid="live-delivery"][data-delivery="pending"]');
      await note.waitFor();
      assert.match(await note.innerText(), /^Live version 2 is published — cache update pending\.\s+Some visitors may briefly see the previous version until it is complete\. The last update attempt failed \(see Troubleshooting\)\./);
      const action = await note.getByTestId('live-delivery-action').innerText();
      assert.match(action, /^No publication of this server is finishing it: .* It stays recorded\.$/);
      const isOffered = await note.getByRole('button', { name: 'Finish it' }).isVisible();
      assert.equal(isOffered, true, 'the recovery action is visible, not only in Troubleshooting');
      assert.equal(await note.getByTestId('delivery-troubleshooting').evaluate((d) => d.open), false);
      assert.doesNotMatch(await note.innerText(), /ECONNREFUSED/, 'the raw error is not in the main view');
      assert.match((await note.getByTestId('live-delivery-error').textContent()) ?? '', /ECONNREFUSED/);
      // Placement (approved mock): the delivery banner comes right under the heading, before the page list.
      const order = await page.evaluate(() => {
        const at = (sel) => document.querySelector(sel)?.getBoundingClientRect().top ?? -1;
        return { note: at('[data-testid="live-delivery"]'), list: at('[data-testid="pages-panel"]') };
      });
      assert.ok(order.note >= 0 && order.note < order.list, JSON.stringify(order));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'no horizontal scroll');
      await deliver({ operation: 'op_fixture', state: 'complete', pending: 0, pendingAll: 0, lastError: null, finalDueAt: null });
      // Complete: one plain line in step 3 of the path strip, no separate note.
      await page.locator('[data-testid="live-cache"][data-cache="complete"]').waitFor();
      assert.equal(await page.getByTestId('live-cache').innerText(), 'Cache updated');
      assert.equal(await page.getByTestId('live-delivery').count(), 0);
      await page.collectCsp();
      await context.close();
    });
  }

  test('Pages: a pending refresh without a cache purge token points to its setting and offers no button', async () => {
    const { page, context } = await openPage();
    await page.route('**/api/sites/learn', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), cachePurgeToken: 'none' } });
    });
    await page.route('**/api/sites/learn/release', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      if (body.available && body.live) body.live.delivery = { operation: 'op_fixture', state: 'pending', pending: 1, pendingAll: 1, lastError: null, finalDueAt: null };
      await route.fulfill({ response, json: body });
    });
    await page.goto(server.loginUrl);
    await waitForSite(page, 'learn');
    const action = page.locator('[data-testid="live-delivery"][data-delivery="pending"]').getByTestId('live-delivery-action');
    await action.waitFor();
    const why = await action.innerText();
    assert.match(why, /^This website has no cache purge token, so the update cannot be sent\. /);
    assert.match(why, /\. Set a purge token variable in /);
    assert.match(why, /Settings › Addresses & access › Cache purge; then you can finish the update here\.$/);
    assert.equal(await page.getByTestId('recover-button').count(), 0, 'finishing would not send it');
    assert.equal(await action.getByRole('link', { name: 'Settings › Addresses & access › Cache purge' }).getAttribute('href'), '#/sites/learn/settings/addresses');
    await page.collectCsp();
    await context.close();
  });

  // Chrome walkthrough fix 1 (2026-10-26): the job card and Recent activity of a publication that ended with its
  // refresh unconfirmed follow the durable state once it reports the same commit complete (after recover --wait).
  test('Pages: a publication that ended with its cache refresh unconfirmed shows complete once the durable state confirms the same release; the recover instruction goes away', async () => {
    const { page, context } = await signIn();
    let durable = { operation: 'op_fixture', state: 'pending', pending: 1, pendingAll: 1, lastError: null, finalDueAt: null };
    await page.route('**/api/sites/learn/release', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      if (body.available && body.live) body.live.delivery = durable;
      await route.fulfill({ response, json: body });
    });
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const running = { id: 'job_fixture_publish', site: 'learn', kind: 'publish', sources: [], pages: ['roundabouts'], state: 'running', stage: 'validating', cancellable: false, startedAt, finishedAt: null, code: null, message: 'Publishing…', steps: [], progress: [], result: null, delivery: null };
    const ended = {
      ...running,
      state: 'succeeded',
      stage: null,
      finishedAt: new Date(Date.now() - 20_000).toISOString(),
      message: 'Published → release 2 (sr_fixture_live_0002); cache refresh pending.',
      steps: [{ kind: 'publish', state: 'succeeded', code: null, message: 'Published.', siteRelease: 'sr_fixture_live_0002' }],
      result: { state: 'published', siteRelease: 'sr_fixture_live_0002', generation: 2, inputs: null, warnings: [], refresh: 'pending' },
      delivery: { state: 'pending', committedAt: startedAt, siteRelease: 'sr_fixture_live_0002', generation: 2, finalAfter: startedAt, completedAt: null, reason: 'the cache did not answer' },
    };
    let posted = false;
    await page.route('**/api/sites/learn/publish', async (route) => {
      posted = true;
      await route.fulfill({ status: 202, json: { job: running } });
    });
    await page.route('**/api/sites/learn/operations', (route) => route.fulfill({ json: { operations: posted ? [ended] : [] } }));
    await page.getByTestId('check-now').click();
    await selectOnly(page, ['roundabouts']);
    await page.getByRole('button', { name: 'Publish 1 page…', exact: true }).click();
    await page.getByRole('dialog', { name: 'Publish 1 page?' }).getByRole('button', { name: 'Publish 1 page', exact: true }).click();
    // The job ended unconfirmed and the durable state is pending too: the recovery instruction is shown.
    const card = page.locator('[data-testid="publish-result"][data-phase="unconfirmed"]');
    await card.waitFor();
    await card.getByRole('button', { name: 'Finish it' }).waitFor();
    await openDetails(page, 'recent-activity');
    const activity = page.getByTestId('job-publish').getByTestId('job-summary');
    assert.match(await activity.innerText(), /Cache update not confirmed yet/);
    // `foliwake operation recover --wait` finished it; Refresh reads the durable state of the same commit (release 2).
    durable = { operation: 'op_fixture', state: 'complete', pending: 0, pendingAll: 0, lastError: null, finalDueAt: null };
    await page.getByTestId('check-now').click();
    const done = page.locator('[data-testid="publish-result"][data-phase="delivered"][data-delivery="complete"]');
    await done.waitFor();
    assert.match(await done.innerText(), /1 page published\. Cache update complete\./);
    const liveHref = new URL(await done.locator('[data-link="publish-live"]').getAttribute('href'));
    const liveText = `${liveHref.host}${liveHref.pathname.replace(/^\/$/, '')}`;
    assert.equal(await done.getByTestId('publish-live-address').innerText(), liveText);
    const complete = await done.getByTestId('refresh-complete').innerText();
    assert.match(complete, /^Live is version 2\. It finished after this operation ended; confirmed at .+\.$/);
    const offered = await page.getByTestId('recover-action').count();
    assert.equal(offered, 0, 'nothing to finish once the durable state is complete');
    assert.doesNotMatch(await done.innerText(), /not confirmed|recover --wait/);
    assert.match(await activity.innerText(), /^1 page published\. Cache update complete\. It finished after this operation ended/);
    assert.equal(await page.getByTestId('job-publish').locator('[data-slot="badge"]').first().innerText(), 'Published · cache update complete');
    // Never the other way round: a pending durable state again (e.g. a re-read before recovery) shows the job unconfirmed again.
    durable = { operation: 'op_fixture', state: 'pending', pending: 1, pendingAll: 1, lastError: null, finalDueAt: null };
    await page.getByTestId('check-now').click();
    await card.waitFor();
    assert.match(await activity.innerText(), /Cache update not confirmed yet/);
    await page.collectCsp();
    await context.close();
  });

  // Chrome walkthrough fix 3 (2026-10-26): "waiting for another operation" only when one is known to run.
  test('Pages: a preview that has reported no step says "Starting…"; "waiting for another operation" only behind a running one; "still starting" after a while', async () => {
    const { page, context } = await signIn();
    const now = Date.now();
    const preview = (startedAt) => ({ id: 'job_fixture_preview', site: 'learn', kind: 'preview', sources: [], pages: null, state: 'running', stage: null, cancellable: false, startedAt, finishedAt: null, code: null, message: 'Started.', steps: [], progress: [], result: null, delivery: null });
    const publish = { id: 'job_fixture_publish_running', site: 'learn', kind: 'publish', sources: [], pages: ['roundabouts'], state: 'running', stage: 'uploading', cancellable: false, startedAt: new Date(now - 5_000).toISOString(), finishedAt: null, code: null, message: 'Publishing…', steps: [], progress: [], result: null, delivery: null };
    // No job until this tab asks for the preview: the screen polls the jobs every second, and a listed running
    // preview disables «Update preview» before the click can reach it (the flake of 2026-11, 30 s click timeout).
    let list = [];
    const started = preview(new Date(now).toISOString());
    await page.route('**/api/sites/learn/preview', (route) => ((list = [started]), route.fulfill({ status: 202, json: { job: started } })));
    await page.route('**/api/sites/learn/operations', (route) => route.fulfill({ json: { operations: list } }));
    await page.getByTestId('take-into-preview').click();
    const first = page.getByTestId('preview-progress').locator('li[data-state="waiting"]');
    await first.waitFor();
    assert.equal(await first.getAttribute('data-starting'), 'starting');
    assert.equal(await first.innerText(), 'Starting…');
    assert.doesNotMatch(await page.getByTestId('preview-progress').innerText(), /another operation/);
    // Behind a publication of this site that is still running: the queue is real.
    list = [list[0], publish];
    await page.locator('li[data-starting="queued"]').waitFor();
    assert.equal(await first.innerText(), 'Waiting for another operation of this site to finish…');
    await openDetails(page, 'recent-activity');
    assert.equal(await page.getByTestId('job-preview').getByTestId('job-summary').innerText(), 'Waiting for another operation of this site to finish…');
    // Alone but not started after a while: said honestly, as a possibility.
    list = [preview(new Date(now - 15_000).toISOString())];
    await page.locator('li[data-starting="slow"]').waitFor();
    assert.equal(await first.innerText(), 'Still starting — another operation of this site may be running.');
    await page.collectCsp();
    await context.close();
  });

  // Refactoring R2, behaviour change B-1: a running operation past its deadline (OPERATION_DEADLINE) says so first.
  test('Pages: a publication past its deadline says so first — not committed: names foliwake operation recover; committed: in place and finishing; the line goes away when it ends', async () => {
    const { page, context } = await signIn();
    const startedAt = new Date(Date.now() - 120_000).toISOString();
    const base = { id: 'job_fixture_overdue', site: 'learn', kind: 'publish', sources: [], pages: ['roundabouts'], state: 'running', stage: 'uploading', cancellable: false, startedAt, finishedAt: null, code: null, message: 'Publishing…', steps: [], progress: [], result: null, delivery: null };
    const overdue = { ...base, code: 'OPERATION_DEADLINE', message: 'Still running after 60 s. It cannot be stopped safely; it will commit or fail on its own (this entry is updated then). Check Preview and Live; `foliwake operation recover` resolves an unfinished operation.' };
    const delivery = { state: 'pending', committedAt: startedAt, siteRelease: 'sr_fixture_live_0002', generation: 2, finalAfter: startedAt, completedAt: null, reason: null };
    const committed = { ...overdue, stage: 'purging', message: 'Committed; still finishing after 60 s (this entry is updated when it ends). The change is in place; check Preview and Live.', delivery };
    const ended = { ...base, state: 'succeeded', stage: null, code: null, finishedAt: new Date().toISOString(), message: 'Published.', steps: [{ kind: 'publish', state: 'succeeded', code: null, message: 'Published.', siteRelease: 'sr_fixture_live_0002' }], result: { state: 'committed', siteRelease: 'sr_fixture_live_0002', generation: 2, inputs: null, warnings: [], refresh: 'done' }, delivery: { ...delivery, state: 'complete', completedAt: new Date().toISOString() } };
    // No job until this tab publishes: the screen reads the jobs on every check, so a listed running publication would block it.
    let current = null;
    await page.route('**/api/sites/learn/publish', (route) => ((current = base), route.fulfill({ status: 202, json: { job: base } })));
    await page.route('**/api/sites/learn/operations', (route) => route.fulfill({ json: { operations: current ? [current] : [] } }));
    await page.getByTestId('check-now').click();
    await selectOnly(page, ['roundabouts']);
    await page.getByRole('button', { name: 'Publish 1 page…', exact: true }).click();
    await page.getByRole('dialog', { name: 'Publish 1 page?' }).getByRole('button', { name: 'Publish 1 page', exact: true }).click();
    const card = page.getByTestId('publish-result');
    await page.locator('[data-testid="publish-result"][data-phase="preparing"]').waitFor();
    assert.equal(await card.getByTestId('overdue').count(), 0, 'no deadline code: unchanged');
    assert.match(await card.innerText(), /^Publishing 1 page…/);
    // Past its deadline, not committed: the first line says so and names the recovery.
    current = overdue;
    const first = card.locator('[data-testid="overdue"][data-committed="false"]');
    await first.waitFor();
    assert.equal(await card.locator('p').first().getAttribute('data-testid'), 'overdue', 'it is the first line');
    const overdueText =
      'This publication is past its deadline and still running. It cannot be stopped safely; it will commit or ' +
      'fail on its own. If it does not end, it cannot be finished from here, because this server still works on it: whoever ' +
      'runs the server restarts it, then runs foliwake operation recover --wait there.';
    assert.equal(await first.innerText(), overdueText);
    await openDetails(page, 'recent-activity');
    const activity = page.getByTestId('job-publish').getByTestId('job-summary');
    assert.equal(await activity.innerText(), await first.innerText());
    // Committed meanwhile: in place and finishing; no recovery instruction.
    current = committed;
    const done = page.locator('[data-testid="publish-result"][data-phase="committed"] [data-testid="overdue"][data-committed="true"]');
    await done.waitFor();
    assert.equal(await done.innerText(), 'This publication is past its deadline but already committed: the change is in place and still finishing. This entry is updated when it ends.');
    assert.doesNotMatch(await page.getByTestId('publish-result').innerText(), /recover/);
    assert.equal(await activity.innerText(), await done.innerText());
    // Still running and overdue after its own refresh was acknowledged, or with no cache (the delivered card):
    // the deadline line stays first until the job ends.
    for (const state of ['complete', 'not_required']) {
      current = { ...committed, stage: 'done', delivery: { ...delivery, state, completedAt: state === 'complete' ? new Date().toISOString() : null } };
      const delivered = page.locator(`[data-testid="publish-result"][data-phase="delivered"][data-delivery="${state}"]`);
      await delivered.waitFor();
      const line = delivered.locator('[data-testid="overdue"][data-committed="true"]');
      assert.equal(await line.count(), 1, state);
      assert.equal(await delivered.locator('p').first().getAttribute('data-testid'), 'overdue', `${state}: it is the first line`);
      assert.equal(await line.innerText(), 'This publication is past its deadline but already committed: the change is in place and still finishing. This entry is updated when it ends.');
      assert.doesNotMatch(await delivered.innerText(), /recover/);
    }
    // It ends: the normal result, no deadline line.
    current = ended;
    await page.locator('[data-testid="publish-result"][data-phase="delivered"][data-state="succeeded"]').waitFor();
    assert.equal(await page.getByTestId('overdue').count(), 0);
    assert.match(await activity.innerText(), /^1 page published\. Cache update complete\./);
    await page.collectCsp();
    await context.close();
  });

  test('Pages: a preview update past its deadline says so as its first progress line; one dropped before it started stays a plain failure', async () => {
    const { page, context } = await signIn();
    const startedAt = new Date(Date.now() - 120_000).toISOString();
    const running = { id: 'job_fixture_preview_overdue', site: 'learn', kind: 'preview', sources: [], pages: null, state: 'running', stage: 'uploading', cancellable: false, startedAt, finishedAt: null, code: 'OPERATION_DEADLINE', message: 'Still running after 60 s.', steps: [], progress: [{ id: 'checking', state: 'done' }, { id: 'preparing', state: 'running' }], result: null, delivery: null };
    // No job until this tab asks for the preview (a listed running preview disables the button, see above).
    let list = [];
    await page.route('**/api/sites/learn/preview', (route) => ((list = [running]), route.fulfill({ status: 202, json: { job: running } })));
    await page.route('**/api/sites/learn/operations', (route) => route.fulfill({ json: { operations: list } }));
    await page.getByTestId('take-into-preview').click();
    const progress = page.getByTestId('preview-progress');
    const first = progress.locator('li').first();
    await progress.locator('[data-testid="overdue"][data-committed="false"]').waitFor();
    assert.equal(await first.getAttribute('data-testid'), 'overdue');
    const text = await first.innerText();
    assert.match(text, /^This preview update is past its deadline and still running\. /);
    assert.match(text, /whoever runs the server restarts it, then runs foliwake operation recover --wait there\.$/);
    assert.equal(await progress.locator('li[data-step]').count(), 2, 'the reported steps stay listed');
    // Committed (the engine reported a stage after its commit): in place, no recovery instruction.
    list = [{ ...running, stage: 'committed' }];
    await progress.locator('[data-testid="overdue"][data-committed="true"]').waitFor();
    assert.doesNotMatch(await first.innerText(), /recover/);
    // Dropped before it started (failed, not running): no deadline line, the server's message stays the failure.
    list = [{ ...running, state: 'failed', stage: null, finishedAt: new Date().toISOString(), message: 'Not started within 60 s: other operations of this site took too long. Nothing was changed by this request; try again.', progress: [] }];
    await openDetails(page, 'recent-activity');
    const summary = page.getByTestId('job-preview').getByTestId('job-summary');
    await page.waitForFunction(() => document.querySelector('[data-testid="job-preview"] [data-testid="job-summary"]')?.textContent?.startsWith('The preview update failed'));
    const failed = 'The preview update failed: other operations of this site took too long. Try again';
    assert.equal(await summary.innerText(), `${failed}; the previous preview is kept.`);
    assert.equal(await page.getByTestId('overdue').count(), 0);
    await page.collectCsp();
    await context.close();
  });

  // Chrome walkthrough fix 2 (2026-10-26): in the top-bar layout the side bar was a scroll container that clipped the open menu.
  for (const width of [375, 390, 800, 1440]) {
    test(`site switcher at ${width}px: every item of the open menu is visible and hit-testable, and Add site opens the setup`, async () => {
      const { page, context } = await signIn({ viewport: { width, height: 800 } });
      await page.getByTestId('site-switcher').click();
      await page.locator('#site-menu').waitFor();
      const hits = await page.evaluate(() =>
        [...document.querySelectorAll('#site-menu a[data-site], #site-menu button')].map((el) => {
          // Earlier tests add sites: the list itself may scroll (max-height); bring each item into view within it.
          el.scrollIntoView({ block: 'nearest' });
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return { item: el.textContent?.trim(), hit: Boolean(hit && el.contains(hit)), inView: r.bottom <= window.innerHeight && r.right <= window.innerWidth && r.left >= 0 };
        }),
      );
      assert.ok(hits.length >= 3 && hits.at(-1).item === 'Add site', JSON.stringify(hits));
      for (const h of hits) assert.ok(h.hit && h.inView, `${h.item} is hit-testable at ${width}px: ${JSON.stringify(hits)}`);
      await page.locator('#site-menu button').click();
      await page.waitForFunction(() => window.location.hash.startsWith('#/setup'));
      await page.collectCsp();
      await context.close();
    });
  }

  test('History: newest version first; a version without "/" starts at its first page that can be opened; the chosen page is sent to open', async () => {
    const { page, context } = await signIn();
    await go(page, '#/sites/learn/history');
    const panel = page.getByTestId('version-panel');
    await panel.filter({ hasText: 'live now' }).waitFor();
    // The zone is said once, in the header; the live version has its stamp and no make-live action.
    assert.match(await page.getByTestId('history-zone').innerText(), /^Times in .+ \(UTC[+-]\d+(:\d\d)?\)$/);
    assert.equal(await panel.getByTestId('make-live').count(), 0);
    assert.equal(await panel.getByTestId('version-technical').evaluate((d) => d.open), false, 'IDs under details');
    await openDetails(page, 'version-technical');
    await page.getByTestId('browse-start').filter({ hasText: 'Starts at /.' }).waitFor();
    await page.locator('li[data-release="sr_fixture_live_0001"] button').click();
    assert.match(page.url(), /#\/sites\/learn\/history\/sr_fixture_live_0001$/);
    await openDetails(page, 'version-technical');
    await page.getByTestId('browse-start').filter({ hasText: 'Starts at /lessons/parking (this version has no start page /)' }).waitFor();
    await openDetails(page, 'choose-page');
    assert.equal(await page.locator('input[name="history-start"][value="/lessons/weird path"]').isDisabled(), true, 'unsafe path not offered');
    await page.locator('input[name="history-start"][value="/lessons/roundabouts"]').check();
    const opened = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/history/sr_fixture_live_0001/open'));
    await page.getByTestId('browse-version').click();
    const body = JSON.parse((await opened).postData() ?? '{}');
    assert.equal(body.path, '/lessons/roundabouts');
    assert.ok(body.timeZone);
    // The fixture cannot open history: the error is shown, nothing else is substituted.
    await page.getByRole('alert').filter({ hasText: /needs a real/ }).waitFor();
    await page.collectCsp();
    await context.close();
  });

  test('History: the thread, the make-live dialog says which version goes live and that every page changes; the confirm names it and keeps the guard; the result offers Undo', async () => {
    const { page, context } = await signIn();
    const history = await routeHistory(page);
    await go(page, `#/sites/learn/history/${RELEASE(3)}`);
    await page.reload();
    const rows = page.locator('[data-testid="all-list"] li[data-release]');
    await rows.first().waitFor();
    assert.equal(await rows.count(), 8);
    assert.equal(await rows.first().getAttribute('data-live'), 'true');
    assert.match(await rows.first().innerText(), /Version\s+8[\s\S]*Published 3 pages[\s\S]*LIVE[\s\S]*live now[\s\S]*today 09:52/);
    assert.match(await page.locator(`li[data-release="${RELEASE(6)}"]`).innerText(), /Made version 4 live again\s+Undid version 5/);
    const panel = page.locator(`[data-testid="version-panel"][data-release="${RELEASE(3)}"]`);
    // The panel says the fact before the action: every page changes, and why.
    await panel.getByTestId('make-live-diff').filter({ hasText: 'Every page changes (8): the header and the code differ from live.' }).waitFor();
    await panel.getByTestId('make-live-button').click();
    const dialog = page.getByTestId('make-live-dialog');
    await dialog.getByTestId('rollback-changes').waitFor();
    assert.equal(await dialog.getByRole('heading').first().innerText(), 'Make version 3 live again?');
    assert.match(await dialog.getByTestId('rollback-lead').innerText(), /^From .+ 15:30\. It becomes version 9 on [^ ]+\.$/);
    assert.equal(
      await dialog.getByTestId('rollback-every-page').innerText(),
      'Every page changes (8): the header and the code differ from live.',
    );
    assert.doesNotMatch(await dialog.innerText(), /Other pages stay as they are/, 'never while every page changes');
    const marks = await dialog.locator('li[data-change]').evaluateAll((rows) => rows.map((r) => `${r.dataset.change}:${r.dataset.shared ?? ''}`));
    assert.deepEqual(marks, ['changed:header', 'changed:', 'changed:', 'returns:', 'removed:', 'removed:']);
    assert.match(await dialog.getByTestId('rollback-code').innerText(), /Back to\s+7e21b04\s+from\s+a91f3c2/);
    const confirm = dialog.getByTestId('make-live-confirm');
    assert.equal(await confirm.innerText(), 'Make version 3 live again');
    await confirm.click();
    // The rollback names the version reviewed, and expects the live version the screen showed.
    assert.deepEqual(history.calls, [{ site: 'learn', to: RELEASE(3), expect: { live: RELEASE(8) } }]);
    const result = page.locator('[data-testid="live-change-result"][data-state="succeeded"]');
    await result.waitFor();
    assert.match(await result.innerText(), /^Version 9 is live: version 3 is back on [^ ]+ at \d\d:\d\d\./);
    assert.equal(await result.getByTestId('history-undo').innerText(), 'Undo: make version 8 live');
    // Version 3 now reads live again as version 9, with the stamp and no make-live action.
    await panel.getByTestId('version-stamp').filter({ hasText: 'Live as version 9' }).waitFor();
    assert.match(await panel.getByTestId('version-event').innerText(), /live again as version 9/);
    assert.equal(await panel.getByTestId('make-live').count(), 0);
    // Undo asks again, for version 8, expecting version 9.
    await result.getByTestId('history-undo').click();
    await dialog.getByTestId('rollback-changes').waitFor();
    assert.equal(await dialog.getByRole('heading').first().innerText(), 'Undo: make version 8 live again?');
    assert.equal(await dialog.getByTestId('make-live-confirm').innerText(), 'Make version 8 live again');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await page.collectCsp();
    await context.close();
  });

  test('History at 390px: the list first, the make-live action in the phone action bar, nothing scrolls sideways', async () => {
    const { page, context } = await signIn({ viewport: { width: 390, height: 844 } });
    await routeHistory(page);
    await go(page, `#/sites/learn/history/${RELEASE(3)}`);
    await page.reload();
    await page.getByTestId('make-live-diff').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    const listTop = (await page.getByTestId('all-list').boundingBox())?.y ?? 0;
    const panelTop = (await page.getByTestId('version-panel').boundingBox())?.y ?? 0;
    assert.ok(listTop < panelTop, 'the list comes first');
    const bar = page.getByTestId('action-bar').getByRole('button', { name: 'Make version 3 live again…' });
    await bar.click();
    await page.getByTestId('make-live-dialog').getByTestId('rollback-changes').waitFor();
    await page.collectCsp();
    await context.close();
  });

  test('History › Activity: one list by day; a row that made a version links to it; a fixed failure says so, once', async () => {
    const { page, context } = await signIn();
    await routeActivity(page);
    await go(page, '#/sites/learn/history/activity');
    await page.reload();
    const list = page.getByTestId('activity-list');
    await list.waitFor();
    assert.deepEqual(await list.locator('section > h2').allInnerTexts(), ['Today', 'Yesterday']);
    const publish = list.locator('[data-operation="op_publish_8"]');
    assert.equal(await publish.getByRole('link', { name: 'Version 8' }).getAttribute('href'), `#/sites/learn/history/${RELEASE(8)}`);
    const failed = list.locator('[data-operation="op_preview_1"]');
    assert.match(await failed.innerText(), /Preview failed[\s\S]*Failed[\s\S]*Fixed 09:48/);
    assert.equal(await failed.getByTestId('activity-problem').count(), 0, 'collapsed to one row');
    await failed.getByRole('button', { name: 'Show' }).click();
    const problem = await failed.getByTestId('activity-problem').innerText();
    assert.match(problem, /What\s+a page has no title \(content\/notes\.md\)\./);
    assert.doesNotMatch(problem.split('Details')[0], /PREVIEW_FAILED/, 'the code only under Details');
    assert.doesNotMatch(await list.innerText(), /Live is unchanged/);
    await page.collectCsp();
    await context.close();
  });

  test('Settings: five tabs, Addresses first, a tab hash lands on its tab; the configuration file is under Installation › Sites', async () => {
    const { page, context } = await signIn();
    assert.equal(await page.locator('.config-banner').count(), 0, 'no configuration banner in the main flow');
    await go(page, '#/sites/learn/settings');
    await page.getByRole('heading', { level: 1, name: 'Settings' }).waitFor();
    const tabs = page.getByRole('navigation', { name: 'Settings sections' });
    assert.deepEqual(await tabs.getByRole('link').allInnerTexts(), ['Addresses', 'Preview token', 'Storage', 'Delivery & cache', 'Images']);
    assert.equal(await tabs.locator('a[aria-current="page"]').innerText(), 'Addresses');
    await go(page, '#/installation/sites');
    await openDetails(page, 'installation-details');
    assert.match(await page.getByTestId('config-file').innerText(), /foliwake\.config\.json/);
    assert.match(await page.getByTestId('config-revision').innerText(), /^sha256:/);
    await go(page, '#/sites/learn/settings/delivery');
    await page.getByTestId('cdn-providers').waitFor();
    assert.match(page.url(), /#\/sites\/learn\/settings\/delivery$/);
    assert.equal(await page.getByRole('navigation', { name: 'Settings sections' }).locator('a[aria-current="page"]').innerText(), 'Delivery & cache');
    await page.collectCsp();
    await context.close();
  });

  // A long unbroken source name wraps in the source drawer's heading; Close
  // stays on screen.
  test('Sources: a long unbroken source name wraps in the drawer heading; Close stays visible', async () => {
    const { page, context } = await signIn({ viewport: { width: 390, height: 844 } });
    const name = 'Lessons'.padEnd(160, 'x');
    await page.route('**/api/sites/learn', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      for (const source of body.sources) if (source.id === 'lessons') source.displayName = name;
      await route.fulfill({ response, json: body });
    });
    await go(page, '#/sites/learn/sources');
    await page.reload();
    await page.getByRole('heading', { level: 1, name: 'Sources' }).waitFor();
    await page.locator('[data-open-source="lessons"]').filter({ hasText: name }).click();
    const drawer = page.locator('[data-testid="source-drawer"][data-source="lessons"]');
    await drawer.waitFor();
    const close = drawer.locator('[data-close]');
    const box = await close.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390, `Close within the screen: ${JSON.stringify(box)}`);
    await close.click();
    await drawer.waitFor({ state: 'detached' });
    await page.collectCsp();
    await context.close();
  });

  // The Code screen's "Release policy" link must not touch the route, and the
  // «Deploying» card is read again until the code preparation ends.
  test('Code: «Deploying» turns into the next state when the preparation ends; "Release policy" focuses the card and keeps the route', async () => {
    const { page, context } = await signIn();
    const at = new Date().toISOString();
    const base = rolloutView(at);
    const deploying = {
      ...base,
      pending: null,
      lastDeploy: null,
      lastAttempt: {
        operationId: 'op_fixture_prepare',
        state: 'running',
        message: null,
        codeRelease: null,
        sourceRevision: 'git:2222222bbbbbbb',
        at,
      },
    };
    const held = {
      ...base,
      pending: {
        codeRelease: 'cd_fixture_next',
        sourceRevision: 'git:2222222bbbbbbb',
        previewRelease: 'sr_fixture_next',
        preparedAt: at,
        liveCodeRelease: 'cd_fixture_live',
      },
      lastAttempt: {
        operationId: 'op_fixture_prepare',
        state: 'done',
        message: null,
        codeRelease: 'cd_fixture_next',
        sourceRevision: 'git:2222222bbbbbbb',
        at,
      },
      lastDeploy: {
        result: 'prepared',
        mode: 'auto',
        revision: 'git:2222222bbbbbbb',
        codeRelease: 'cd_fixture_next',
        previewRelease: 'sr_fixture_next',
        siteRelease: null,
        code: 'PUBLISH_SUPERSEDED',
        reason: null,
        gates: [],
        at,
      },
    };
    let answer = deploying;
    let reads = 0;
    await page.route('**/api/sites/learn/code-rollout', (route) => {
      reads += 1;
      return route.fulfill({ json: answer });
    });
    await go(page, '#/sites/learn/code');
    const next = page.getByTestId('next-release');
    await page.locator('[data-testid="next-release"][data-next-state="deploying"]').waitFor();
    await next.getByTestId('next-deploying').waitFor();
    const before = reads;
    answer = held;
    // No Reload: the page reads again while the preparation runs and shows what it became.
    await page.locator('[data-testid="next-release"][data-next-state="held"]').waitFor({ timeout: 10_000 });
    assert.ok(reads > before, 'read again after the preparation was seen running');
    assert.equal(await next.getByTestId('next-deploying').count(), 0, 'the «Deploying» line is gone');
    const settled = reads;
    await page.waitForTimeout(2_000);
    assert.equal(reads, settled, 'no more polling once nothing runs');
    const hash = await page.evaluate(() => window.location.hash);
    await next.getByTestId('to-release-policy').click();
    assert.equal(await page.evaluate(() => window.location.hash), hash, 'the route is unchanged');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'release-policy', 'the Release policy card has the focus');
    await page.getByRole('heading', { level: 1, name: 'Code' }).waitFor();
    await page.collectCsp();
    await context.close();
  });

  test('Code: «Deploying» shows the step and stage of the running code deploy; Activity lists the recorded operations', async () => {
    const { page, context } = await signIn();
    const at = new Date().toISOString();
    await page.route('**/api/sites/learn/code-rollout', (route) => route.fulfill({ json: rolloutView(at) }));
    const deploy = runningDeploy(at);
    const publish = {
      id: 'op_fixture_publish',
      kind: 'publish',
      site: 'learn',
      state: 'failed',
      cancellable: false,
      cancelRequested: false,
      error: { code: 'PUBLISH_FAILED', message: 'The storage refused the write.' },
      startedAt: at,
      finishedAt: at,
    };
    let operations = [deploy, publish];
    await page.route(/\/api\/rpc\/operations\.list\?/, (route) => {
      assert.deepEqual(JSON.parse(new URL(route.request().url()).searchParams.get('input')), { site: 'learn', limit: 50 });
      return route.fulfill({ json: { result: { data: { site: 'learn', operations } } } });
    });
    await go(page, '#/sites/learn/code');
    const next = page.locator('[data-testid="next-release"][data-next-state="deploying"]');
    await next.getByTestId('deploy-progress').filter({ hasText: /^Step 4 of 5 · rebuild: 120 of 900 pages$/ }).waitFor();
    assert.match(await next.getByTestId('next-deploying').innerText(), /Live is unchanged until the new code is released/);

    // Activity, one list: the deploy with its stage and steps, and the failed publish with what went wrong.
    await go(page, '#/sites/learn/history/activity');
    const recorded = page.getByTestId('activity-list');
    const deployRow = recorded.locator('[data-operation="op_fixture_deploy"]');
    await deployRow.waitFor();
    assert.match(await deployRow.innerText(), /^\d\d:\d\d\s+Deployed code[\s\S]*Running/);
    assert.equal(await deployRow.getByTestId('operation-stage').innerText(), 'rebuild: 120 of 900 pages');
    assert.deepEqual(
      await deployRow.locator('[data-step]').evaluateAll((chips) => chips.map((c) => `${c.dataset.step}:${c.dataset.state}`)),
      ['fetch:succeeded', 'build:succeeded', 'prepare:succeeded', 'rebuild:running', 'verify:pending'],
    );
    // The state of each step is text as well (for screen readers), not only the chip's colour.
    assert.deepEqual(await deployRow.locator('[data-step]').allTextContents(), [
      'fetch: done',
      'build: done',
      'prepare: done',
      'rebuild: running',
      'verify: waiting',
    ]);
    const publishRow = recorded.locator('[data-operation="op_fixture_publish"]');
    assert.match(await publishRow.innerText(), /Publication failed[\s\S]*Failed/);
    assert.equal(await publishRow.getByTestId('operation-stage').count(), 0, 'no stage once finished');
    // The failure opens in place: what, then the fix; the code under Details.
    await publishRow.getByRole('button', { name: 'Show' }).click();
    assert.match(await publishRow.getByTestId('activity-problem').innerText(), /What\s+The storage refused the write\.[\s\S]*Fix\s+/);

    // The deploy ends: Activity shows it done, and the Code card goes (nothing waits).
    operations = [{ ...deploy, state: 'succeeded', stage: undefined, steps: deploySteps(Array(5).fill('succeeded')), finishedAt: at }, publish];
    await recorded.locator('[data-operation="op_fixture_deploy"][data-state="succeeded"]').waitFor({ timeout: 10_000 });
    assert.doesNotMatch(await deployRow.innerText(), /Running/);
    await go(page, '#/sites/learn/code');
    await page.getByRole('heading', { level: 1, name: 'Code' }).waitFor();
    await page.getByTestId('live-card').waitFor();
    assert.equal(await page.getByTestId('next-release').count(), 0, 'no «Deploying» card once the deploy ended');
    await page.collectCsp();
    await context.close();
  });

  test('Activity and «Deploying»: «Trace» links to the trace (new tab, noopener noreferrer) or shows its ID to copy; jobs too; the trace is never fetched', async () => {
    const id = (c) => c.repeat(32);
    const url = (traceId) => `https://traces.example.test/trace/${traceId}`;
    for (const colorScheme of ['light', 'dark']) {
      const shared = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme });
      const { page, context } = await signIn({ context: shared });
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.origin });
      const at = new Date().toISOString();
      await page.route('**/api/sites/learn/code-rollout', (route) => route.fulfill({ json: rolloutView(at) }));
      const deploy = { ...runningDeploy(at), trace: { id: id('a'), url: url(id('a')) } };
      const publish = { id: 'op_fixture_publish', kind: 'publish', site: 'learn', state: 'failed', cancellable: false, cancelRequested: false, error: { code: 'PUBLISH_FAILED', message: 'The storage refused the write.' }, startedAt: at, finishedAt: at, trace: { id: id('b') } };
      const sync = { id: 'op_fixture_sync', kind: 'sync', site: 'learn', state: 'succeeded', cancellable: false, cancelRequested: false, startedAt: at, finishedAt: at };
      await page.route(/\/api\/rpc\/operations\.list\?/, (route) => route.fulfill({ json: { result: { data: { site: 'learn', operations: [deploy, publish, sync] } } } }));
      const job = { id: 'job_fixture_traced', site: 'learn', kind: 'publish', sources: [], pages: ['home'], state: 'succeeded', stage: null, cancellable: false, startedAt: at, finishedAt: at, code: null, message: 'Published.', steps: [], progress: [], result: null, delivery: null, trace: { id: id('c'), url: url(id('c')) } };
      await page.route('**/api/sites/learn/operations', (route) => route.fulfill({ json: { operations: [job] } }));

      await go(page, '#/sites/learn/code');
      const deploying = page.getByTestId('next-deploying');
      await deploying.getByTestId('deploy-progress').waitFor();
      const deployingLink = deploying.getByRole('link', { name: /^Trace/ });
      assert.equal(await deployingLink.getAttribute('href'), url(id('a')));

      await go(page, '#/sites/learn/history/activity');
      const recorded = page.getByTestId('activity-list');
      const deployRow = recorded.locator('[data-operation="op_fixture_deploy"]');
      await deployRow.waitFor();
      // The trace is with the row's details, behind Show.
      await deployRow.getByRole('button', { name: 'Show' }).click();
      // A link with a text label, to a new tab, without the opener or the referrer.
      const link = deployRow.getByRole('link', { name: `Trace ${id('a')} (opens in a new tab)` });
      assert.equal(await link.getAttribute('href'), url(id('a')));
      assert.equal(await link.getAttribute('target'), '_blank');
      assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
      assert.equal(await deployRow.getByTestId('trace-id').count(), 0, 'a link, not the copyable ID');
      // Without a template: the ID and a Copy button, no link.
      const publishRow = recorded.locator('[data-operation="op_fixture_publish"]');
      await publishRow.getByRole('button', { name: 'Show' }).click();
      await publishRow.getByTestId('job-details').locator('summary').click();
      assert.equal(await publishRow.getByRole('link').count(), 0);
      assert.match(await publishRow.getByTestId('trace-id').innerText(), new RegExp(`^Trace\\s+${id('b')}\\s+Copy$`));
      await publishRow.getByRole('button', { name: 'Copy trace ID' }).click();
      await publishRow.getByRole('button', { name: 'Copy trace ID' }).filter({ hasText: 'Copied' }).waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), id('b'));
      // The operation's details name its trace too; an operation without one shows none.
      assert.match(await publishRow.getByTestId('job-details').innerText(), new RegExp(`trace ${id('b')}`));
      const syncRow = recorded.locator('[data-operation="op_fixture_sync"]');
      assert.equal((await syncRow.getByTestId('trace-link').count()) + (await syncRow.getByTestId('trace-id').count()), 0);
      assert.doesNotMatch(await syncRow.innerText(), /Trace/);
      // A dashboard job links to its trace as well.
      const jobRow = page.getByTestId('activity-list').locator('[data-job="job_fixture_traced"]');
      await jobRow.getByRole('button', { name: 'Show' }).click();
      assert.equal(await jobRow.getByRole('link', { name: /^Trace/ }).getAttribute('href'), url(id('c')));

      if (process.env.FOLIWAKE_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.FOLIWAKE_SCREENSHOT_DIR, `obs4-activity-${colorScheme}.png`), fullPage: true });
      await page.collectCsp();
      // Showing the links fetched nothing from the trace's host (openPage aborts and records every external request).
      assert.deepEqual(page.record.external, []);
      await context.close();
    }
  });

  test('Code: a reload reads the operations again (after a failed read, a deploy started since); a running deploy names no earlier commit', async () => {
    const { page, context } = await signIn();
    const at = new Date().toISOString();
    let rollout = rolloutView(at);
    await page.route('**/api/sites/learn/code-rollout', (route) => route.fulfill({ json: rollout }));
    let answer = { status: 501, json: { error: { code: 'NOT_AVAILABLE', message: 'Core is not reachable.' } } };
    await page.route(/\/api\/rpc\/operations\.list\?/, (route) => route.fulfill(answer));
    await go(page, '#/sites/learn/code');
    await page.getByTestId('operations-problem').filter({ hasText: 'Core is not reachable.' }).waitFor();
    assert.equal(await page.getByTestId('next-release').count(), 0);

    // Since then: the CLI started a deploy, and the rollout still reports an earlier rebuild running.
    answer = { json: { result: { data: { site: 'learn', operations: [runningDeploy(at)] } } } };
    const earlier = { operationId: 'op_fixture_earlier', state: 'running', message: null, codeRelease: null, sourceRevision: 'git:3333333ccccccc', at };
    rollout = { ...rolloutView(at), lastAttempt: earlier };
    await page.reload();
    const next = page.locator('[data-testid="next-release"][data-next-state="deploying"]');
    await next.getByTestId('deploy-progress').filter({ hasText: /^Step 4 of 5 · rebuild: 120 of 900 pages$/ }).waitFor();
    assert.equal(await page.getByTestId('operations-problem').count(), 0, 'the failed read is not shown any more');
    assert.match(await next.getByTestId('next-deploying').innerText(), /^Deploying new code/);
    assert.doesNotMatch(await next.innerText(), /3333333/, 'the earlier rebuild’s commit is not named');
    await page.collectCsp();
    await context.close();
  });

  // The header's "Running" strip follows the jobs itself, so it does not keep
  // showing a job as running after the screen that started it was left.
  test('header "Running" strip: one poller per site with Pages open; a job that ends after leaving Pages is no longer shown as running', async () => {
    const { page, context } = await signIn();
    const job = {
      id: 'job_fixture_strip',
      site: 'learn',
      kind: 'preview',
      sources: [],
      pages: null,
      state: 'running',
      stage: 'preparing',
      cancellable: false,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      code: null,
      message: 'Preparing.',
      steps: [],
      progress: [{ id: 'preparing', state: 'running' }],
      result: null,
      delivery: null,
    };
    let list = [job];
    let reads = 0;
    await page.route('**/api/sites/learn/operations', (route) => {
      reads += 1;
      return route.fulfill({ json: { operations: list } });
    });
    await go(page, '#/sites/learn/settings');
    await page.getByRole('heading', { level: 1, name: 'Settings' }).waitFor();
    await go(page, '#/sites/learn/pages');
    const strip = page.getByTestId('running-strip');
    await strip.filter({ hasText: 'Running: Preview (preparing)' }).waitFor();
    // Pages and the strip both read the jobs, through one poller per
    // site — about one read a second while the job runs (two pollers made about two).
    const counted = reads;
    await page.waitForTimeout(3_200);
    assert.ok(reads - counted <= 4, `one poller: ${reads - counted} reads in 3.2 s`);
    // Leave Pages (the screen that followed the job), then the job ends.
    await go(page, '#/sites/learn/settings');
    await page.getByRole('heading', { level: 1, name: 'Settings' }).waitFor();
    assert.equal(await strip.count(), 1, 'still running: still shown');
    list = [{ ...job, state: 'succeeded', stage: 'done', finishedAt: new Date().toISOString(), progress: [{ id: 'preparing', state: 'done' }] }];
    await strip.waitFor({ state: 'detached', timeout: 10_000 });
    await page.collectCsp();
    await context.close();
  });

  // Leaving every screen of a site while its jobs are being read,
  // then coming back, starts a fresh read; the old answer (from before leaving) is not used.
  test('jobs: a read still in flight when the site was left is not reused on return', async () => {
    const { page, context } = await signIn();
    const running = {
      id: 'job_fixture_return',
      site: 'learn',
      kind: 'preview',
      sources: [],
      pages: null,
      state: 'running',
      stage: 'preparing',
      cancellable: false,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      code: null,
      message: 'Preparing.',
      steps: [],
      progress: [{ id: 'preparing', state: 'running' }],
      result: null,
      delivery: null,
    };
    let list = [];
    // Every answer is the list as it was when the request arrived, sent 1.5 s later.
    await page.route('**/api/sites/learn/operations', async (route) => {
      const answer = list;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      await route.fulfill({ json: { operations: answer } });
    });
    await go(page, '#/installation/sites');
    await page.getByRole('heading', { level: 1, name: 'Sites' }).waitFor();
    // Open the site (a read starts), leave it before the answer, start a job meanwhile, come back.
    await go(page, '#/sites/learn/pages');
    await page.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
    await go(page, '#/installation/sites');
    await page.getByRole('heading', { level: 1, name: 'Sites' }).waitFor();
    list = [running];
    await go(page, '#/sites/learn/pages');
    await page.getByTestId('running-strip').filter({ hasText: 'Running: Preview (preparing)' }).waitFor({ timeout: 10_000 });
    await page.collectCsp();
    await context.close();
  });

  test('built bundle: no inline script/style, hashed assets, no external URLs', async () => {
    const html = await readFile(path.join(outDir, 'index.html'), 'utf8');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline <script>');
    assert.doesNotMatch(html, /<style[\s>]/, 'no inline <style>');
    assert.doesNotMatch(html, /\sstyle=/, 'no style attribute');
    assert.match(html, /src="\/assets\/index-[\w-]+\.js"/);
    assert.doesNotMatch(html, /https?:\/\//, 'no external URL in index.html');
    const manifest = JSON.parse(await readFile(path.join(outDir, '.vite/manifest.json'), 'utf8'));
    const js = await readFile(path.join(outDir, manifest['index.html'].file), 'utf8');
    assert.doesNotMatch(js, /fonts\.googleapis|cdn\.jsdelivr|unpkg\.com/);
  });

  test('no console errors, no external requests and no CSP violations on any page', () => {
    assert.ok(observed.length > 5);
    for (const record of observed) {
      assert.deepEqual(record.console, [], 'console errors/warnings');
      assert.deepEqual(record.external, [], 'external requests');
      assert.deepEqual(record.csp, [], 'CSP violations');
    }
  });
});
