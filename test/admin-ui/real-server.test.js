// Browser tests of the dashboard against a REAL `foliwake admin` process
// (not the fixture API) on a temporary configuration file with two
// single-folder sites (one `local-markdown` source) and one site with several
// `sources` (plugins installed through foliwake.plugins.json). System Chrome via playwright-core, like the
// other browser tests. Covers: login → load → save → restart the process →
// saved data present; revision conflict after an external edit; logout;
// content sources (catalog, states, checks incl. SOURCE_UNSUPPORTED for Git —
// no Git transport in this build —, schema forms, operator settings read-only, diagnostics); add a
// site with a source; and the server's refusals (401, 421, 403).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { installAdminPlugins, folderSite, request, signIn as apiSignIn, sourcesSite, startAdmin, tempProject, writeConfig, signInBrowser } from '../admin/helpers.js';
import { writeFixturePages } from '../sources/helpers.js';
import { createTestBucket, deleteTestBucket, s3Environment } from '../store/helpers.js';
import { runCommand } from '../../dist/cli/commands.js';
import { codePrepareThroughCore } from '../helpers/core-sync.js';
import { createS3Store } from '../../dist/store/index.js';
import { makeProject } from '../publish/sites-helpers.js';
import { setupSite } from './setup-helpers.js';

const storeEnv = await s3Environment();

let project;
let admin;
let adminEnv;
let browser;
const observed = [];

before(async () => {
  project = await tempProject(['alpha', 'beta', 'gamma', 'sigma']);
  const registry = await installAdminPlugins(project.dir, { missing: true });
  await writeFixturePages(path.join(project.dir, 'upstream'), { revision: 'r7', token: 'ui-secret-value-55', items: [] });
  await writeConfig(project.file, {
    version: 1,
    listeners: { livePort: 18080, previewPort: 18081 },
    sites: [
      folderSite('alpha'),
      folderSite('beta'),
      sourcesSite('sigma', [
        { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content-sigma' } },
        { id: 'guides', plugin: 'fixture-pages', displayName: 'Guides', owns: ['/guides'], settings: { file: './upstream/pages.json' }, credentials: { token: 'UI_FIX_TOKEN' }, operator: { allowPrivateHosts: ['cms.internal'] } },
        { id: 'repo', plugin: 'fixture-git', owns: ['/repo'], settings: { repository: 'https://git.example.com/site.git' } },
        { id: 'wiki', plugin: 'not-installed', owns: ['/wiki'], enabled: false },
      ]),
    ],
  });
  adminEnv = { FOLIWAKE_PLUGINS: registry, UI_FIX_TOKEN: 'ui-secret-value-55' };
  admin = await startAdmin(project.file, { env: adminEnv });
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await admin?.stop();
  if (project) await rm(project.dir, { recursive: true, force: true });
});

/** The site a request asks a removal plan for; null: it asks for something else. */
function planAskedFor(url) {
  const { pathname, searchParams } = new URL(url, 'http://127.0.0.1');
  if (pathname !== '/api/rpc/sources.removePlan') return null;
  return JSON.parse(searchParams.get('input') ?? '{}').site ?? null;
}

/**
 * `withoutStorage`: the one site of the test whose storage does not exist, so its plan cannot tell whether a removal
 * was lost. Only that refusal is expected; `closeChecked` closes the page once every one of them was checked.
 */
async function openPage({ withoutStorage = null } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const record = { console: [], external: [], csp: [], api: [] };
  observed.push(record);
  await page.addInitScript(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith('http://127.0.0.1:')) return route.continue();
    record.external.push(url);
    return route.abort();
  });
  page.on('console', (m) => {
    if (m.type() !== 'error' && m.type() !== 'warning') return;
    // Expected API refusals of the flows under test (session ended, conflict, deliberate 403 probe).
    if (/status of (401|403|409|422)/.test(m.text()) && m.location().url.includes('/api/')) return;
    const isPlanRefused = /status of 503/.test(m.text()) && withoutStorage !== null;
    if (isPlanRefused && planAskedFor(m.location().url) === withoutStorage) return;
    record.console.push(`${m.type()}: ${m.text()} (${m.location().url})`);
  });
  page.on('pageerror', (e) => record.console.push(`pageerror: ${e.message}`));
  page.on('request', (r) => {
    if (r.url().includes('/api/')) record.api.push(`${r.method()} ${new URL(r.url()).pathname}`);
  });
  const refusedPlans = [];
  page.on('response', (response) => {
    if (planAskedFor(response.url()) === null || response.status() !== 503) return;
    refusedPlans.push(response.json().then((body) => body.error.data.coreError.code));
  });
  const closeChecked = async () => {
    await page.waitForLoadState('networkidle');
    await Promise.all(refusedPlans);
    // Nothing is asked any more after this, so the list is whole.
    await page.goto('about:blank');
    const codes = await Promise.all(refusedPlans);
    assert.ok(codes.length > 0, 'the plan was asked for');
    assert.deepEqual([...new Set(codes)], ['STORE_UNAVAILABLE']);
    await context.close();
  };
  page.collectCsp = async () => record.csp.push(...(await page.evaluate(() => window.__csp ?? [])));
  page.record = record;
  return { page, context, closeChecked };
}

const go = (page, hash) => page.evaluate((h) => (window.location.hash = h), hash);
// Preview & publish keeps Recent activity and Technical details in disclosures (closed by default).
async function openDisclosure(page, testId) {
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
  await openDisclosure(page, `details-${id}`);
  return drawer;
}
const readConfig = async () => JSON.parse(await readFile(project.file, 'utf8'));
/** The screen's h1 (Pages unless named; the workspace opens on Pages) and the selected site in the site switcher. */
async function waitForSite(page, id, heading = 'Pages') {
  await page.getByRole('heading', { level: 1, name: heading }).waitFor();
  await page.getByTestId('site-name').filter({ hasText: new RegExp(`^${id}$`) }).waitFor();
}

/** Signs in: the workspace opens on the first site's Pages. */
async function signIn(page, a = admin) {
  await signInBrowser(page, a);
  await waitForSite(page, 'alpha');
}

describe('admin dashboard against a real `foliwake admin`', () => {
  test('login → load configuration → save a change → restart the server process → the saved data is present', async () => {
    const { page, context } = await openPage();
    await signIn(page);
    await go(page, '#/installation/sites');
    await openDisclosure(page, 'installation-details');
    assert.equal(await page.getByTestId('config-file').innerText(), project.file);
    await go(page, '#/sites/alpha/settings/addresses');
    const field = page.getByLabel('Preview base host');
    await field.waitFor();
    assert.equal(await field.inputValue(), 'preview.alpha.localhost');
    await field.fill('review.alpha.localhost');
    await page.getByRole('button', { name: 'Save addresses' }).click();
    const notice = page.getByTestId('saved-notice').first();
    await notice.waitFor();
    assert.match(await notice.innerText(), /Restart serve/);
    assert.equal((await readConfig()).sites[0].previewBaseHost, 'review.alpha.localhost', 'written to the file');

    // Restart the server process: the file stays.
    await page.goto('about:blank'); // no request may hit the stopped listener
    await admin.stop();
    admin = await startAdmin(project.file, { env: adminEnv });
    // The account session lives in the server's auth database: it outlives the restart.
    await page.goto(`${admin.origin}/#/sites/alpha/settings/addresses`);
    await go(page, '#/sites/alpha/settings/addresses');
    await page.getByLabel('Preview base host').waitFor();
    assert.equal(await page.getByLabel('Preview base host').inputValue(), 'review.alpha.localhost', 'saved value after restart');
    await page.collectCsp();
    await context.close();
  });

  test('revision conflict: an external edit between load and save → 409 banner, edit kept, reload shows the file', async () => {
    const { page, context } = await openPage();
    await signIn(page);
    await go(page, '#/sites/alpha/settings/storage');
    const region = page.getByLabel('Signing region');
    await region.waitFor();
    await region.fill('us-west-2');
    // External editor (different formatting on purpose).
    const config = await readConfig();
    config.sites[0].storage.region = 'eu-central-1';
    const externalBytes = `${JSON.stringify(config, null, 4)}\n`;
    await writeFile(project.file, externalBytes);
    await page.getByRole('button', { name: 'Save storage' }).click();
    await page.getByTestId('conflict').waitFor();
    assert.match(await page.getByTestId('conflict').innerText(), /changed after you loaded it[\s\S]*Nothing was saved/);
    assert.equal(await region.inputValue(), 'us-west-2', 'the edit is kept');
    assert.equal(await readFile(project.file, 'utf8'), externalBytes, 'the external edit is untouched');
    await page.getByRole('button', { name: 'Reload configuration' }).click();
    await page.getByTestId('conflict').waitFor({ state: 'detached' });
    assert.equal(await page.getByLabel('Signing region').inputValue(), 'eu-central-1', 'reload shows the current file');
    await page.collectCsp();
    await context.close();
  });

  test('single-folder site: the folder is editable in its source drawer; the plugin catalog lists installed, unavailable and planned plugins with the registry problem', async () => {
    const { page, closeChecked } = await openPage({ withoutStorage: 'beta' });
    await signIn(page);
    await go(page, '#/sites/beta/sources');
    await page.locator('li[data-source="content"]').waitFor();
    assert.equal(await page.getByTestId('sources-unavailable').count(), 0);
    await openDisclosure(page, 'sources-more');
    const catalog = page.getByTestId('plugin-catalog');
    await catalog.waitFor();
    const text = await catalog.innerText();
    assert.match(text, /Fixture pages\s*1\.2\.3\s*Installed/);
    assert.match(text, /@fixture\/not-installed\s*Unavailable.*cannot be resolved/s);
    assert.match(text, /Google Docs\s*Disabled by configuration.*\{"shipped": "google-docs"\}/s, 'a shipped connector the explicit registry omits');
    assert.match(text, /Notion\s*Not available yet/);
    assert.equal(await catalog.locator('[data-plugin="@fixture/not-installed"]').getAttribute('aria-disabled'), 'true');
    assert.match(await page.getByTestId('registry-problems').innerText(), /SOURCE_PLUGIN_UNAVAILABLE/);
    const card = await openSourceDetails(page, 'content');
    await card.getByRole('button', { name: /Check connection/ }).click();
    await page.getByTestId('check-content').filter({ hasText: 'Passed' }).waitFor();
    // The folder is edited in the same drawer (Edit settings), through the local-markdown schema form.
    await card.getByRole('button', { name: 'Edit settings' }).click();
    await card.getByRole('textbox', { name: 'Content folder' }).fill('./content-gamma');
    await card.getByRole('button', { name: 'Save source settings' }).click();
    await page.getByTestId('saved-notice').first().waitFor();
    assert.equal((await readConfig()).sites[1].sources[0].settings.root, './content-gamma');
    await openSourceDetails(page, 'content');
    await page.getByTestId('states-content').filter({ hasText: 'Stale' }).waitFor();
    await page.collectCsp();
    await closeChecked();
  });

  test('sources site: four separate states, operator settings read-only, diagnostics; check passes (labelled), Git check is "not supported" (no Git transport in this build); add and edit a source through the schema form', async () => {
    const { page, closeChecked } = await openPage({ withoutStorage: 'sigma' });
    await signIn(page);
    await go(page, '#/sites/sigma/sources');
    await page.locator('li[data-source="guides"]').waitFor();
    await openDisclosure(page, 'sources-more');
    assert.match(await page.getByTestId('site-diagnostics').innerText(), /SOURCE_PLUGIN_UNAVAILABLE \(source wiki\)/);
    assert.match(await page.getByTestId('removal-guidance').innerText(), /choose Remove source… under ⋯/);
    // Each source's states are under Details in its drawer.
    let guides = await openSourceDetails(page, 'guides');
    const states = await page.getByTestId('states-guides').innerText();
    assert.match(states, /Installed · compatible/);
    assert.match(states, /Never checked/);
    assert.match(states, /Never synced/);
    assert.match(await page.getByTestId('operator-guides').innerText(), /Private hosts allowed:\s*cms\.internal/);
    assert.match(await page.getByTestId('operator-guides').innerText(), /read-only/);
    assert.equal(await page.getByTestId('operator-guides').locator('input, textarea, select').count(), 0, 'operator settings are read-only');
    assert.match(await page.getByTestId('credentials-guides').innerText(), /UI_FIX_TOKEN\s*Variable set/);
    await openSourceDetails(page, 'content');
    assert.match(await page.getByTestId('states-content').innerText(), /read from the folder when a command starts/);
    const wiki = await openSourceDetails(page, 'wiki');
    assert.match(await page.getByTestId('states-wiki').innerText(), /Unavailable/);
    assert.equal(await wiki.getByRole('button', { name: /Check connection/ }).isDisabled(), true);
    await wiki.getByRole('button', { name: 'Edit settings' }).click();
    assert.equal(await wiki.locator('form').count(), 0, 'an unavailable plugin: settings are not editable here');
    assert.match(await wiki.getByTestId('not-editable-wiki').innerText(), /not available on this server.*CLI/s);

    guides = await openSourceDetails(page, 'guides');
    await guides.getByRole('button', { name: /Check connection/ }).click();
    await page.getByTestId('check-guides').filter({ hasText: 'Passed' }).waitFor();
    assert.match(await page.getByTestId('check-guides').innerText(), /upstream revision r7/);
    await page.getByTestId('states-guides').filter({ hasText: 'Passed' }).waitFor();
    const repo = await openSourceDetails(page, 'repo');
    await repo.getByRole('button', { name: /Check connection/ }).click();
    // Every platform: the Git transport is not in this build (merge preparation).
    await page.getByTestId('check-repo').filter({ hasText: 'Not supported on this server' }).waitFor();
    assert.doesNotMatch(await page.getByTestId('check-repo').innerText(), /Passed/);
    // The states list is re-read after the check (reloadSite): wait for it instead of reading it at once.
    await page.getByTestId('states-repo').filter({ hasText: 'Not supported on this server' }).waitFor();

    // Edit the community source: rendered from its schema; the operator settings are untouched.
    guides = await openSource(page, 'guides', 'configure');
    const form = guides.locator('form');
    const schema = form.locator('[data-plugin="fixture-pages"]');
    // An optional setting is under «More settings», folded while it has no value.
    await schema.getByTestId('optional-settings').locator('summary').click();
    await schema.getByLabel('Items per listing batch').fill('60');
    await form.getByRole('button', { name: 'Save source settings' }).click();
    await form.getByText(/pageSize must be at most 50/).waitFor(); // the plugin's validateConfig, via the server
    await schema.getByLabel('Items per listing batch').fill('7');
    await form.getByLabel(/Owned URL paths/).fill('/guides\n=/faq');
    await form.getByRole('button', { name: 'Save source settings' }).click();
    await page.getByTestId('saved-notice').first().waitFor();
    let file = (await readConfig()).sites.find((x) => x.id === 'sigma');
    assert.deepEqual(file.sources[1].settings, { file: './upstream/pages.json', pageSize: 7 });
    assert.deepEqual(file.sources[1].owns, ['/guides', '=/faq']);
    assert.deepEqual(file.sources[1].operator, { allowPrivateHosts: ['cms.internal'] });
    await openSourceDetails(page, 'guides');
    await page.getByTestId('states-guides').filter({ hasText: 'Stale' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByTestId('source-drawer').waitFor({ state: 'detached' });

    // Add a source (a drawer): planned/unavailable plugins are disabled in the picker; the new one is written.
    await page.getByRole('button', { name: 'Add source' }).click();
    const editor = page.getByRole('form', { name: 'New content source' });
    for (const id of ['@fixture/not-installed', 'google-docs']) assert.equal(await editor.locator(`input[value="${id}"]`).isDisabled(), true, id);
    await editor.locator('input[value="fixture-pages"]').check();
    await editor.getByLabel('Source ID').fill('news');
    await editor.getByLabel(/Owned URL paths/).fill('/news');
    await editor.locator('[data-plugin="fixture-pages"]').getByLabel('Pages file').fill('./upstream/pages.json');
    await editor.getByLabel('Access token').fill('UI_FIX_TOKEN');
    await editor.getByRole('button', { name: 'Save source' }).click();
    await page.locator('li[data-source="news"]').waitFor();
    await page.getByTestId('source-drawer').waitFor({ state: 'detached' });
    file = (await readConfig()).sites.find((x) => x.id === 'sigma');
    assert.deepEqual(file.sources[4], { id: 'news', plugin: 'fixture-pages', owns: ['/news'], settings: { file: './upstream/pages.json' }, credentials: { token: 'UI_FIX_TOKEN' } });
    assert.ok(!(await page.content()).includes('ui-secret-value-55'), 'no credential value in the page');
    await page.collectCsp();
    await closeChecked();
  });

  test('add site with a Markdown-folder source through the wizard; the file gains the site', async () => {
    const { page, context } = await openPage();
    await signIn(page);
    // The full-page setup; the server's whole-registry validation refuses beta's bucket at the field.
    await setupSite(page, {
      name: 'Gamma',
      liveHosts: 'gamma.localhost',
      previewHost: 'preview.gamma.localhost',
      content: './content-gamma',
      code: './code-gamma',
      endpoint: 'http://127.0.0.1:8333',
      duplicateBucket: { bucket: 'foliwake-test-admin-beta', message: /same storage target/ },
      bucket: 'foliwake-test-admin-gamma',
      stateDir: './state-gamma',
    });
    const gamma = (await readConfig()).sites.find((s) => s.id === 'gamma');
    assert.deepEqual(gamma.sources, [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content-gamma' } }]);
    assert.equal(gamma.code.repository, null);
    await page.collectCsp();
    await context.close();
  });

  test('requests that are not the signed-in page are refused: 401 unauthenticated, 421 wrong Host, 403 missing CSRF / wrong Origin', async () => {
    const { page, context } = await openPage();
    await signIn(page);
    // From the signed-in page itself, a POST without the CSRF header is refused.
    const noCsrf = await page.evaluate(async () => (await fetch('/api/sites/alpha/checks/repository', { method: 'POST' })).status);
    assert.equal(noCsrf, 403);
    // Same process, other clients.
    assert.equal((await request(admin, { path: '/api/project' })).status, 401, 'no session cookie');
    assert.equal((await request(admin, { path: '/', host: 'attacker.example' })).status, 421);
    assert.equal((await request(admin, { path: '/api/project', host: `rebind.example:${admin.port}` })).status, 421);
    const client = await apiSignIn(admin);
    assert.equal((await client.post('/api/sites/alpha/checks/repository', undefined, { 'X-Foliwake-CSRF': '' })).status, 403, 'missing CSRF');
    assert.equal((await client.post('/api/sites/alpha/checks/repository', undefined, { Origin: 'http://attacker.example' })).status, 403, 'wrong Origin');
    // A page on another origin cannot use the session (SameSite=Strict, no CORS).
    const foreign = await context.newPage();
    await foreign.route('http://attacker.test/', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>x</title>' }));
    await context.unroute('**/*');
    await foreign.goto('http://attacker.test/');
    const crossSite = await foreign.evaluate(async (origin) => {
      try {
        const res = await fetch(`${origin}/api/project`, { credentials: 'include' });
        return `status ${res.status}`;
      } catch {
        return 'blocked';
      }
    }, admin.origin);
    assert.equal(crossSite, 'blocked', 'no CORS: the response is not readable cross-origin');
    await page.collectCsp();
    await context.close();
  });

  test('logout ends the session in the browser and on the server', async () => {
    const { page, context } = await openPage();
    await signIn(page);
    await page.getByTestId('account-button').click();
    await page.locator('#account-menu').getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('heading', { name: 'Sign in to the admin' }).waitFor();
    assert.equal(await page.evaluate(async () => (await fetch('/api/project')).status), 401);
    await page.reload();
    await page.getByRole('heading', { name: 'Sign in to the admin' }).waitFor();
    const cookies = await context.cookies();
    const session = cookies.find((c) => c.name === 'foliwake_admin');
    assert.ok(!session || session.value === '', 'cookie cleared');
    await page.collectCsp();
    await context.close();
  });

  test('status shows only “Default branch” (never a full branch list); Varnish is "configured, not verified"', { skip: storeEnv.skip || storeEnv.unreachable || false }, async () => {
    const bucket = await createTestBucket(storeEnv);
    try {
      // The test acts as an external editor: a site on a real (empty) bucket and a cache URL.
      const config = await readConfig();
      config.cache = { url: 'http://127.0.0.1:18090' };
      config.sites.push(folderSite('delta', { endpoint: storeEnv.config.endpoint, bucket: bucket.bucket }));
      await writeFile(project.file, `${JSON.stringify(config, null, 2)}\n`);
      const { page, context } = await openPage();
      await signInBrowser(page, admin);
      await page.getByRole('heading', { level: 1 }).first().waitFor();
      // Overview is retired: its address opens Pages; the old Frontend address opens Code.
      await go(page, '#/sites/delta/overview');
      await page.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
      assert.match(page.url(), /#\/sites\/delta\/pages$/, 'Overview opens Pages');
      await go(page, '#/sites/delta/frontend');
      await page.getByRole('heading', { level: 1, name: 'Code' }).waitFor();
      assert.match(page.url(), /#\/sites\/delta\/code$/, 'Frontend opens Code');
      await openDisclosure(page, 'frontend-setup'); // branch previews are under Developers
      await page.getByTestId('branch-heading').filter({ hasText: 'Branch previews' }).waitFor();
      await page.getByTestId('branch-previews').getByText(/No branch previews yet|Not read:/).first().waitFor();
      assert.equal(await page.locator('select').count(), 0, 'no branch picker implying a list');
      assert.doesNotMatch(await page.getByTestId('branch-previews').innerText(), /All branches|Все ветки|Existing branch previews/);
      await go(page, '#/sites/delta/settings/delivery');
      await page.getByTestId('cdn-verification').waitFor();
      assert.match(await page.getByTestId('cdn-verification').innerText(), /Configured, not verified/);
      assert.match(await page.getByTestId('cdn-current').innerText(), /configured, not verified/);
      await go(page, '#/sites/delta/settings/addresses');
      // The redesigned Settings forms keep only the button next to the form: no save note.
      await page.getByRole('button', { name: 'Save addresses' }).waitFor();
      assert.equal(await page.getByTestId('save-note').count(), 0);
      await page.collectCsp();
      await context.close();
    } finally {
      await bucket.cleanup();
    }
  });

  test('Preview & publish (redesign): sync on Content sources shows the pinned revision, Update preview fetches first with reported steps, only the selected page is published; a newer snapshot is a blocked reason before submission; a failed update keeps the older preview', { skip: storeEnv.skip || storeEnv.unreachable || false }, async () => {
    const secret = 'ui-ops-secret-31';
    const p = await makeProject({ ids: ['a'] });
    const registry = await installAdminPlugins(p.root);
    const docs = (revision, body, extra = {}) => writeFixturePages(path.join(p.root, 'a-docs'), { revision, token: secret, items: [{ nativeId: 'doc:a', path: '/docs/a', title: 'Doc A', body, ...extra }] });
    await docs('r1', 'Docs v1.');
    const config = JSON.parse(await readFile(p.file, 'utf8'));
    const site = config.sites[0];
    const contentFolder = site.sources[0].settings.root; // the single local folder of the site
    config.sites = [{ ...site, sources: [
      { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: contentFolder } },
      { id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './a-docs/pages.json' }, credentials: { token: 'UI_DOCS_TOKEN' } },
    ] }];
    await writeFile(p.file, JSON.stringify(config, null, 2));
    const store = createS3Store(p.site('a').store);
    const bytes = async (key) => {
      const got = await store.get(key);
      return got.status === 'ok' ? got.body : null;
    };
    const liveKeys = async () => {
      const ref = JSON.parse(await bytes('refs/live.json'));
      const sr = JSON.parse(await bytes(`site-releases/${ref.site_release}.json`));
      return Object.keys(JSON.parse(await bytes(`content-releases/${sr.content_release}.json`)).entries);
    };
    const saved = { plugins: process.env.FOLIWAKE_PLUGINS, token: process.env.UI_DOCS_TOKEN };
    process.env.FOLIWAKE_PLUGINS = registry;
    process.env.UI_DOCS_TOKEN = secret;
    const log = console.log;
    console.log = () => {};
    let a2;
    try {
      assert.equal(await codePrepareThroughCore({ configFile: p.file, site: 'a' }).then((r) => r.code), 0);
      console.log = log;
      a2 = await startAdmin(p.file, { env: { FOLIWAKE_PLUGINS: registry, UI_DOCS_TOKEN: secret, FOLIWAKE_SETTLE_DELAY_MS: '20' } });
      const { page, context } = await openPage();
      await signInBrowser(page, a2);
      await waitForSite(page, 'a');
      await go(page, '#/sites/a/pages');
      await page.getByTestId('pages-empty').waitFor();
      // Redesign §3: no source Check (connection) / Sync on Preview & publish; they live on Content sources.
      // The path strip's «Check now» (design 2026-11-13 §6) re-reads the pending edits and is allowed: exactly that one.
      assert.equal(await page.getByRole('button', { name: /^(Check|Sync)/ }).filter({ hasNotText: /^Check now$/ }).count(), 0, 'no source Check/Sync on Pages');
      // The strip's own check control is there (named «Check now», or «Retry» after a failed read; hidden only while a check runs).
      await page.getByTestId('path-strip').getByTestId('check-now').waitFor();

      // Content sources: a sync shows the pinned revision; refs are untouched; a Markdown folder has no sync.
      await go(page, '#/sites/a/sources');
      await openSourceDetails(page, 'docs');
      await page.locator('[data-source="docs"]').getByRole('button', { name: /^Fetch without updating preview/ }).click();
      await page.locator('[data-testid="sync-docs"][data-state="succeeded"]').waitFor();
      await openSourceDetails(page, 'docs');
      await page.getByTestId('states-docs').filter({ hasText: /ss_[0-9a-f]+ · upstream r1/ }).waitFor();
      assert.equal(await bytes('refs/preview.json'), null, 'sync never previews');
      const folder = await openSourceDetails(page, 'content');
      assert.equal(await folder.getByRole('button', { name: /Fetch without updating preview|Sync/ }).count(), 0, 'a Markdown folder has no sync');

      // Update preview: fetches the snapshot source first, then prepares; the steps shown are the reported ones.
      await go(page, '#/sites/a/pages');
      await page.getByTestId('take-into-preview').click();
      // Path strip: the finished fetch is one result banner with its reported steps.
      const progress = page.getByTestId('take-result');
      await progress.waitFor({ timeout: 60_000 });
      assert.deepEqual(await progress.getByTestId('take-result-steps').locator('li[data-step]').evaluateAll((items) => items.map((li) => `${li.dataset.step}:${li.dataset.state}`)), ['fetching:done', 'checking:done', 'preparing:done', 'ready:done']);
      await openDisclosure(page, 'technical-details');
      await page.getByTestId('preview-release').filter({ hasText: /^sr_[0-9a-f]{32}$/ }).waitFor();
      const reviewed = await page.getByTestId('preview-release').innerText();
      assert.match(await page.getByTestId('preview-inputs').innerText(), /docs: ss_[0-9a-f]+ · upstream r1/);
      await page.getByTestId('preview-current').filter({ hasText: 'Matches the selected snapshots' }).waitFor();
      const statusBefore = await page.getByTestId('step-preview').innerText();
      assert.match(statusBefore, /\d+ differs? from live\s+Prepared today at .+/);

      // Publish only the selected page, after the confirmation naming the pages (IDs only under Technical details).
      await page.getByRole('button', { name: 'Select none' }).click();
      await page.locator('tr[data-path="/docs/a"]').getByRole('checkbox').check();
      await page.getByRole('button', { name: 'Publish 1 page…', exact: true }).click();
      const dialog = page.getByRole('dialog');
      assert.match(await dialog.getByTestId('confirm-publish').innerText(), /^Doc A \/docs\/a\s+Publish the preview prepared today at .+ to a\.localhost\. (\d+ other changed pages? stays? unpublished\. )?Other pages stay unchanged\.$/);
      assert.doesNotMatch(await dialog.getByTestId('confirm-publish').innerText(), /sr_|ss_|cd_/);
      await dialog.getByTestId('confirm-technical').locator('summary').click();
      assert.match(await dialog.getByTestId('confirm-technical').innerText(), new RegExp(`from preview ${reviewed} built from docs ss_`));
      await dialog.getByRole('button', { name: 'Publish 1 page', exact: true }).click();
      await page.locator('[data-testid="publish-result"][data-state="succeeded"]').filter({ hasText: '1 page published.' }).waitFor();
      assert.deepEqual(await liveKeys(), ['/docs/a'], 'only the selected page went live');
      await page.getByTestId('live-release-id').waitFor();

      // A newer snapshot after the review: the reason is shown next to the button before any submission.
      await docs('r2', 'Docs v2.');
      await go(page, '#/sites/a/sources');
      await openSourceDetails(page, 'docs');
      await page.locator('[data-source="docs"]').getByRole('button', { name: /^Fetch without updating preview/ }).click();
      await openSourceDetails(page, 'docs');
      await page.getByTestId('states-docs').filter({ hasText: 'upstream r2' }).waitFor();
      await go(page, '#/sites/a/pages');
      await page.getByTestId('preview-outdated').filter({ hasText: 'A newer version of "docs" was fetched after this preview was prepared.' }).waitFor();
      const liveBefore = await bytes('refs/live.json');
      const publishRequests = page.record.api.filter((r) => r.endsWith('/publish')).length;
      // The other pages were left out by hand before the visit to Sources, and still are: the preview is the same one.
      await page.getByTestId('selection-summary').filter({ hasText: /^0 selected$/ }).waitFor();
      await page.locator('tr[data-path="/help"]').getByRole('checkbox').check();
      await page.getByTestId('blocked-reasons').locator('li[data-code="SNAPSHOT_CHANGED"]').filter({ hasText: /A newer version of "docs" was fetched[\s\S]*Update the preview and review it again/ }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Publish 1 page…', exact: true }).isDisabled(), true, 'blocked before submission');
      assert.equal(page.record.api.filter((r) => r.endsWith('/publish')).length, publishRequests, 'nothing was submitted');
      assert.deepEqual(await bytes('refs/live.json'), liveBefore, 'refs/live.json unchanged');

      // A failed update: the sync step fails; the older preview stays (with its time) and live is unchanged.
      const previewBefore = await bytes('refs/preview.json');
      await docs('r3', 'Docs v3.', { fail: true });
      await page.getByTestId('take-into-preview').click();
      const failed = page.getByTestId('attempt-failed');
      await failed.waitFor();
      // With problems for authors: a header, the problems listed, the engine's reason folded under "Details for support"; else the reason.
      assert.match(await failed.innerText(), /(Preview not updated at “Fetching content” · published pages unchanged · \d+ problems?|The last preview update failed at “Fetching content”[\s\S]*Reason: )[\s\S]*The preview and live are unchanged: the older preview prepared today at .+ stays\./);
      assert.deepEqual(await failed.getByTestId('preview-progress').locator('li[data-step]').evaluateAll((items) => items.map((li) => `${li.dataset.step}:${li.dataset.state}`)), ['fetching:failed']);
      assert.deepEqual(await bytes('refs/preview.json'), previewBefore, 'refs/preview.json byte-identical');
      assert.equal(await page.getByTestId('preview-release').innerText(), reviewed, 'not presented as a new preview');
      const preparedAt = (text) => /Prepared (today at [^\n]+)/.exec(text)?.[1];
      assert.equal(preparedAt(await page.getByTestId('step-preview').innerText()), preparedAt(statusBefore), 'step 2 still names the older preview and its time');
      assert.deepEqual(await bytes('refs/live.json'), liveBefore);

      // The Sources screen offers the explicit troubleshooting actions per source.
      await go(page, '#/sites/a/sources');
      const card = page.locator('li[data-source="docs"]');
      const drawer = await openSourceDetails(page, 'docs');
      await drawer.getByRole('button', { name: /Fetch without updating preview/ }).waitFor();
      await drawer.getByRole('button', { name: 'Update', exact: true }).waitFor();
      assert.match(await drawer.innerText(), /it never changes the preview or live/);
      await drawer.getByRole('button', { name: /Check connection/ }).waitFor();
      await page.keyboard.press('Escape');
      await card.getByTestId('source-menu-button').click();
      await card.getByTestId('source-menu').getByRole('button', { name: 'Update', exact: true }).waitFor();
      await page.collectCsp();
      await context.close();
    } finally {
      console.log = log;
      await a2?.stop();
      if (saved.plugins === undefined) delete process.env.FOLIWAKE_PLUGINS;
      else process.env.FOLIWAKE_PLUGINS = saved.plugins;
      if (saved.token === undefined) delete process.env.UI_DOCS_TOKEN;
      else process.env.UI_DOCS_TOKEN = saved.token;
      await deleteTestBucket(p.site('a').store).catch(() => {});
      await p.cleanup();
    }
  });

  // its own site, state database (under its project root) and fresh
  // `foliwake-test-a-<random>` bucket; two tabs of one session, as two reviewers would use it.
  describe('a publication job ends, a new preview waits while pages are ticked or a confirmation is open, a stale confirmation publishes nothing', { skip: storeEnv.skip || storeEnv.unreachable || false }, () => {
    const secret = 'ui-r3-secret-48';
    let p;
    let a3;
    let api;
    let context;
    let tab1;
    let tab2;
    let store;
    const saved = { plugins: process.env.FOLIWAKE_PLUGINS, token: process.env.UI_R3_TOKEN };
    const docs = (revision, body) => writeFixturePages(path.join(p.root, 'a-docs'), { revision, token: secret, items: [{ nativeId: 'doc:a', path: '/docs/a', title: 'Doc A', body }] });
    const bytes = async (key) => {
      const got = await store.get(key);
      return got.status === 'ok' ? got.body : null;
    };
    const refs = async () => ({ live: await bytes('refs/live.json'), preview: await bytes('refs/preview.json') });
    const liveKeys = async () => {
      const ref = JSON.parse(await bytes('refs/live.json'));
      const sr = JSON.parse(await bytes(`site-releases/${ref.site_release}.json`));
      return Object.keys(JSON.parse(await bytes(`content-releases/${sr.content_release}.json`)).entries).sort();
    };
    // Redesign: rows carry their path (data-path); release IDs sit under Technical details; the job log
    // is under Recent activity; syncs are started on Content sources (job entries `sync-<source>`).
    const row = (tab, pagePath) => tab.locator(`tr[data-path="${pagePath}"]`).getByRole('checkbox');
    /** Ticks only this page (the selection starts as every page to publish). */
    const tick = async (tab, pagePath) => {
      await tab.getByTestId('selection-summary').waitFor();
      const none = tab.getByRole('button', { name: 'Select none' });
      if (await none.count()) await none.click();
      await row(tab, pagePath).check();
    };
    /** The line that offers a later preview; showing it starts a fresh choice: every page to publish is ticked. */
    const showNewer = async (tab, release) => {
      await tab.getByTestId('newer-preview').first().getByRole('button', { name: 'Show it' }).click();
      await tab.getByTestId('preview-release').filter({ hasText: release }).waitFor();
      await tab.getByTestId('newer-preview').waitFor({ state: 'detached' });
      assert.match(await tab.getByTestId('selection-summary').innerText(), /^[2-9] selected$/);
    };
    /** The tab does not learn by itself where the preview is, as when its look comes a moment later. */
    const unnoticed = async (tab) => {
      const url = '**/api/sites/a/refs';
      await tab.route(url, (route) => route.fulfill({ json: { refs: null } }));
      return () => tab.unroute(url);
    };
    const previewRelease = async (tab) => {
      await openDisclosure(tab, 'technical-details');
      return (await tab.getByTestId('preview-release').innerText()).trim();
    };
    const technical = (tab) => openDisclosure(tab, 'technical-details');
    const confirmTechnical = async (tab) => {
      const details = tab.getByRole('dialog').getByTestId('confirm-technical');
      await details.locator('summary').click();
      return details.innerText();
    };
    const publishButton = (tab, n) => tab.getByRole('button', { name: `Publish ${n} page${n === 1 ? '' : 's'}…`, exact: true });
    const confirmButton = (tab, n) => tab.getByRole('dialog').getByRole('button', { name: `Publish ${n} page${n === 1 ? '' : 's'}`, exact: true });
    async function syncDocs(tab) {
      await go(tab, '#/sites/a/sources');
      await openSourceDetails(tab, 'docs');
      const job = await startedJob(tab, 'sync', () => tab.locator('[data-source="docs"]').getByRole('button', { name: /^Fetch without updating preview/ }).click(), 'sync-docs');
      await go(tab, '#/sites/a/pages');
      return job;
    }
    // The job this click started: the newest entry of that kind, followed by its ID until it ends.
    async function startedJob(tab, kind, click, testId = `job-${kind}`) {
      if (testId.startsWith('job-')) await openDisclosure(tab, 'recent-activity');
      const known = await tab.locator(`[data-testid="${testId}"]`).evaluateAll((nodes) => nodes.map((n) => n.dataset.job));
      await click();
      const fresh = tab.locator(`[data-testid="${testId}"]${known.map((id) => `:not([data-job="${id}"])`).join('')}`).first();
      await fresh.waitFor();
      const id = await fresh.getAttribute('data-job');
      const ended = tab.locator(`[data-job="${id}"]:not([data-state="running"])`);
      await ended.waitFor({ timeout: 60_000 });
      // Follow-up 1: the engine's message (release IDs) is under the job's Details; the text read here includes it.
      await ended.getByTestId('job-details').locator('summary').click();
      await tab.locator(`[data-job="${id}"] [data-testid="job-details"][open]`).waitFor({ state: 'attached' });
      return { id, state: await ended.getAttribute('data-state'), text: await ended.innerText(), summary: await ended.getByTestId('job-summary').innerText() };
    }

    before(async () => {
      p = await makeProject({ ids: ['a'] });
      assert.match(p.site('a').store.bucket, /^foliwake-test-a-/, 'a fresh test bucket');
      const registry = await installAdminPlugins(p.root);
      await docs('r1', 'Docs v1.');
      const config = JSON.parse(await readFile(p.file, 'utf8'));
      const site = config.sites[0];
      const contentFolder = site.sources[0].settings.root; // the single local folder of the site
      config.sites = [{ ...site, sources: [
        { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: contentFolder } },
        { id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './a-docs/pages.json' }, credentials: { token: 'UI_R3_TOKEN' } },
      ] }];
      await writeFile(p.file, JSON.stringify(config, null, 2));
      store = createS3Store(p.site('a').store);
      process.env.FOLIWAKE_PLUGINS = registry;
      process.env.UI_R3_TOKEN = secret;
      const log = console.log;
      console.log = () => {};
      try {
        assert.equal(await codePrepareThroughCore({ configFile: p.file, site: 'a' }).then((r) => r.code), 0);
      } finally {
        console.log = log;
      }
      a3 = await startAdmin(p.file, { env: { FOLIWAKE_PLUGINS: registry, UI_R3_TOKEN: secret, FOLIWAKE_SETTLE_DELAY_MS: '20' } });
      api = await apiSignIn(a3);
      ({ page: tab1, context } = await openPage());
      await signInBrowser(tab1, a3);
      await waitForSite(tab1, 'a');
      tab2 = await context.newPage(); // the same session in a second tab
      tab2.on('console', (m) => {
        if (m.type() === 'error' || m.type() === 'warning') tab1.record.console.push(`tab2 ${m.type()}: ${m.text()}`);
      });
      tab2.on('pageerror', (e) => tab1.record.console.push(`tab2 pageerror: ${e.message}`));
      await go(tab1, '#/sites/a/sources');
      await openSourceDetails(tab1, 'docs');
      await tab1.getByTestId('states-docs').filter({ hasText: 'Never synced' }).waitFor();
      await go(tab1, '#/sites/a/pages');
    });

    after(async () => {
      if (tab1) await tab1.collectCsp();
      await context?.close();
      await a3?.stop();
      if (saved.plugins === undefined) delete process.env.FOLIWAKE_PLUGINS;
      else process.env.FOLIWAKE_PLUGINS = saved.plugins;
      if (saved.token === undefined) delete process.env.UI_R3_TOKEN;
      else process.env.UI_R3_TOKEN = saved.token;
      if (p) {
        await deleteTestBucket(p.site('a').store).catch(() => {});
        await p.cleanup();
      }
    });

    test('after a dashboard publication the job ends (not "Running") and "Publish selected" is enabled again', async () => {
      assert.equal((await syncDocs(tab1)).state, 'succeeded');
      assert.equal((await startedJob(tab1, 'preview', () => tab1.getByTestId('take-into-preview').click())).state, 'succeeded');
      await technical(tab1);
      await tab1.getByTestId('preview-current').filter({ hasText: 'Matches the selected snapshots' }).waitFor();
      await tick(tab1, '/docs/a');
      await publishButton(tab1, 1).click();
      const published = await startedJob(tab1, 'publish', () => confirmButton(tab1, 1).click());
      assert.equal(published.state, 'succeeded', published.text);
      assert.match(published.text, /Done[\s\S]*Published → release \d+ \(sr_[0-9a-f]{32}\)/);
      // The release named in the job's Details is the one live now (not just "a" release).
      const [, generation, releaseId] = /Published → release (\d+) \((sr_[0-9a-f]{32})\)/.exec(published.text);
      const liveRef = JSON.parse(await bytes('refs/live.json'));
      assert.equal(releaseId, liveRef.site_release);
      assert.equal(Number(generation), liveRef.generation);
      // The visible summary is plain words; the IDs are only in the Details.
      assert.equal(published.summary, '1 page published.');
      assert.doesNotMatch(published.summary, /sr_|ss_|cd_/);
      assert.doesNotMatch(published.text, /Running/);
      assert.deepEqual(await liveKeys(), ['/docs/a'], 'only the selected page went live');
      // The server agrees: no job of the site is still running (busy and the queue slot are released).
      const listed = (await api.get('/api/sites/a/operations')).json.operations;
      assert.deepEqual(listed.filter((j) => j.state === 'running'), [], JSON.stringify(listed));
      assert.equal(listed.find((j) => j.id === published.id).state, 'succeeded');
      assert.equal(await tab1.getByTestId('operations').getByText(/^Running/).count(), 0, 'no job is shown as running');
      // The page is usable again: tick another page → "Publish selected (1)" is enabled; so is "Update preview".
      await tick(tab1, '/help');
      assert.equal(await publishButton(tab1, 1).isEnabled(), true);
      assert.equal(await tab1.getByTestId('take-into-preview').isEnabled(), true);
    });

    test('a new preview waits for the ticked pages (this tab’s preview) and for the open confirmation (another tab’s preview, seen when this tab reloads)', async () => {
      // This tab's own new preview: the one in which the page was ticked stays until the person asks.
      assert.equal(await row(tab1, '/help').isChecked(), true);
      const old = await previewRelease(tab1);
      assert.equal((await startedJob(tab1, 'preview', () => tab1.getByTestId('take-into-preview').click())).state, 'succeeded');
      await tab1.getByTestId('newer-preview').filter({ hasText: 'A newer preview is ready. Show it' }).waitFor();
      assert.equal(await previewRelease(tab1), old);
      assert.equal(await tab1.getByTestId('selection-summary').innerText(), '1 selected');
      assert.equal(await publishButton(tab1, 1).isDisabled(), true, 'it cannot be published any more');
      const mine = JSON.parse(await bytes('refs/preview.json')).site_release;
      await showNewer(tab1, mine);
      await tab1.getByTestId('selection-cleared').filter({ hasText: 'Your selection was reset: every page to publish is ticked again. Review them before you publish.' }).waitFor();

      // Another tab's preview while this tab's confirmation is open. This tab learns about it when it
      // reloads the release view: when a job it follows ends. Its sync's progress responses are held
      // until tab 2's preview has committed, so the order is fixed (no timing assumption).
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      const held = async (route) => {
        await gate;
        await route.continue();
      };
      await tab1.route('**/api/sites/a/operations', held);
      const notices = await unnoticed(tab1);
      try {
        // The sync is started on Content sources; this tab keeps following it on Preview & publish.
        await go(tab1, '#/sites/a/sources');
        await openSourceDetails(tab1, 'docs');
        await tab1.locator('[data-source="docs"]').getByRole('button', { name: /^Fetch without updating preview/ }).click();
        const syncId = await tab1.locator('[data-testid="sync-docs"][data-state="running"]').first().getAttribute('data-job');
        await go(tab1, '#/sites/a/pages');
        await tick(tab1, '/help');
        await publishButton(tab1, 1).click();
        assert.match(await confirmTechnical(tab1), new RegExp(`from preview ${mine}`));
        // Update preview fetches docs first: wait (server state, not time) until this tab's sync has ended there.
        for (;;) {
          const listed = (await api.get('/api/sites/a/operations')).json.operations;
          if (listed.find((j) => j.id === syncId)?.state !== 'running') break;
          await new Promise((r) => setTimeout(r, 50));
        }

        await tab2.goto(`${a3.origin}/#/sites/a/pages`);
        await technical(tab2);
        await tab2.getByTestId('preview-release').filter({ hasText: mine }).waitFor();
        assert.equal((await startedJob(tab2, 'preview', () => tab2.getByTestId('take-into-preview').click())).state, 'succeeded');
        await tab2.getByTestId('preview-release').filter({ hasNotText: mine }).waitFor();
        const theirs = await previewRelease(tab2);
        assert.equal(await tab1.getByTestId('confirm-publish').isVisible(), true, 'tab 1 has not reloaded yet');
        release();
        const dialog = tab1.getByRole('dialog');
        await dialog.getByTestId('newer-preview').waitFor();
        assert.equal(await confirmButton(tab1, 1).isDisabled(), true);
        await dialog.getByRole('button', { name: 'Show it' }).click();
        await tab1.getByTestId('preview-release').filter({ hasText: theirs }).waitFor();
        await tab1.getByTestId('selection-cleared').waitFor();
      } finally {
        release();
        await tab1.unroute('**/api/sites/a/operations', held);
        await notices();
      }
      assert.equal(await tab1.getByRole('dialog').count(), 0, 'the old confirmation is gone');
    });

    test('a stale confirmation publishes nothing: (a) the selected snapshot moved after a sync, without a new preview; (b) another tab made a new preview', async () => {
      // (a) Confirmation opened for the current preview; then a sync (tab 2) selects a newer snapshot; no new preview.
      await technical(tab1);
      await tab1.getByTestId('preview-current').filter({ hasText: 'Matches the selected snapshots' }).waitFor();
      const reviewed = await previewRelease(tab1);
      await tick(tab1, '/help');
      await publishButton(tab1, 1).click();
      assert.match(await confirmTechnical(tab1), new RegExp(`from preview ${reviewed} built from docs ss_[0-9a-f]+`));
      const before = await refs();
      const liveBefore = await liveKeys();
      await docs('r2', 'Docs v2.');
      await go(tab2, '#/sites/a/sources');
      await openSourceDetails(tab2, 'docs');
      assert.equal((await startedJob(tab2, 'sync', () => tab2.locator('[data-source="docs"]').getByRole('button', { name: /^Fetch without updating preview/ }).click(), 'sync-docs')).state, 'succeeded');
      await openSourceDetails(tab2, 'docs');
      await tab2.getByTestId('states-docs').filter({ hasText: 'upstream r2' }).waitFor();
      assert.deepEqual(await bytes('refs/preview.json'), before.preview, 'the sync made no new preview');
      const moved = await startedJob(tab1, 'publish', () => confirmButton(tab1, 1).click());
      assert.equal(moved.state, 'failed', moved.text);
      assert.match(moved.text, /PUBLISH_PREVIEW_CHANGED[\s\S]*Source "docs" changed since the preview[\s\S]*Review the preview again/);
      assert.deepEqual(await refs(), before, 'refs/live.json and refs/preview.json byte-identical');
      assert.deepEqual(await liveKeys(), liveBefore);

      // (b) A fresh preview in tab 1 and its confirmation; tab 2 then makes a new preview; tab 1's confirmation is refused.
      assert.equal((await startedJob(tab1, 'preview', () => tab1.getByTestId('take-into-preview').click())).state, 'succeeded');
      await showNewer(tab1, JSON.parse(await bytes('refs/preview.json')).site_release);
      await technical(tab1);
      await tab1.getByTestId('preview-current').filter({ hasText: 'Matches the selected snapshots' }).waitFor();
      const second = await previewRelease(tab1);
      assert.notEqual(second, reviewed);
      await tick(tab1, '/help');
      const notices = await unnoticed(tab1);
      await publishButton(tab1, 1).click();
      assert.match(await confirmTechnical(tab1), new RegExp(`from preview ${second}`));
      await go(tab2, '#/sites/a/pages');
      await tab2.getByTestId('check-now').click();
      await technical(tab2);
      await tab2.getByTestId('preview-release').filter({ hasText: second }).waitFor();
      assert.equal((await startedJob(tab2, 'preview', () => tab2.getByTestId('take-into-preview').click())).state, 'succeeded');
      await tab2.getByTestId('preview-release').filter({ hasNotText: second }).waitFor();
      const newer = await previewRelease(tab2);
      const beforeB = await refs();
      assert.equal(await tab1.getByTestId('confirm-publish').isVisible(), true, 'tab 1 still shows its old confirmation');
      const replaced = await startedJob(tab1, 'publish', () => confirmButton(tab1, 1).click());
      assert.equal(replaced.state, 'failed', replaced.text);
      assert.match(replaced.text, new RegExp(`PUBLISH_PREVIEW_CHANGED[\\s\\S]*you reviewed ${second}, the current preview is ${newer}[\\s\\S]*Review the preview again`));
      assert.deepEqual(await refs(), beforeB, 'refs/live.json and refs/preview.json byte-identical');
      assert.deepEqual(await liveKeys(), liveBefore, 'nothing new is live');
      // tab 1 then reads the release again (its publish job ended): the newer preview is offered, with the same line.
      await showNewer(tab1, newer);
      await notices();
    });
  });

  // Preview & publish in the browser: a site with local
  // Markdown folders only (two sources), its own project, state database, fresh `foliwake-test-l-<random>`
  // bucket and admin process. A purge token with a closed cache port makes the CDN refresh of a publication
  // stay pending (bounded by FOLIWAKE_ADMIN_REFRESH_TIMEOUT_MS).
  describe('Preview & publish redesign: a local Markdown site', { skip: storeEnv.skip || storeEnv.unreachable || false }, () => {
    const PREVIEW_SECRET = 'ux-preview-secret-value-5521';
    let p;
    let admin4;
    let context;
    let page;
    let store;
    let content;
    const bytes = async (key) => {
      const got = await store.get(key);
      return got.status === 'ok' ? got.body : null;
    };
    const md = (id, pagePath, title, body = 'Text.') => `---\nid: ${id}\npath: ${pagePath}\ntitle: ${title}\n---\n\n# ${title}\n\n${body}\n`;
    const paths = () => page.locator('tr[data-page]').evaluateAll((rows) => rows.map((r) => r.dataset.path));
    const row = (pagePath) => page.locator(`tr[data-path="${pagePath}"]`);
    const summary = () => page.getByTestId('selection-summary').innerText();
    async function updatePreview() {
      const before = await page.locator('[data-testid="preview-progress"]').getAttribute('data-job').catch(() => null);
      await page.getByTestId('take-into-preview').click();
      await page.locator('[data-testid="preview-progress"][data-state="running"], [data-testid="preview-progress"][data-state="succeeded"], [data-testid="take-result"], [data-testid="attempt-failed"]').first().waitFor();
      return before;
    }
    async function previewOk() {
      await updatePreview();
      // The result of a finished update: its pages against the previous preview (or its steps, without a count).
      await page.locator('[data-testid="take-result"], [data-testid="preview-progress"][data-state="succeeded"]').first().waitFor();
    }

    before(async () => {
      p = await makeProject({ ids: ['l'] });
      assert.match(p.site('l').store.bucket, /^foliwake-test-l-/, 'a fresh test bucket');
      store = createS3Store(p.site('l').store);
      const config = JSON.parse(await readFile(p.file, 'utf8'));
      const site = config.sites[0];
      const contentFolder = site.sources[0].settings.root; // the single local folder of the site
      content = path.join(p.root, contentFolder);
      const lessons = path.join(p.root, 'l-lessons');
      await mkdir(lessons, { recursive: true });
      await writeFile(path.join(lessons, 'lessons.md'), md('lessons', '/lessons', 'Lessons'));
      await writeFile(path.join(lessons, 'beacons.md'), md('beacons', '/lessons/beacons', 'Beacons'));
      await writeFile(path.join(lessons, 'signals.md'), md('signals', '/lessons/signals', 'Signals'));
      await writeFile(path.join(lessons, 'old.md'), md('lessons-old', '/lessons-old', 'Old lessons'));
      const closed = await new Promise((resolve) => {
        const server = net.createServer().listen(0, '127.0.0.1', () => {
          const { port } = server.address();
          server.close(() => resolve(port));
        });
      });
      config.listeners = { livePort: 28580, previewPort: 28581 };
      config.cache = { url: `http://127.0.0.1:${closed}` };
      config.sites = [{ ...site, cache: { purgeTokenEnv: 'UX_PURGE_TOKEN' }, sources: [
        { id: 'content', plugin: 'local-markdown', displayName: 'Pages', owns: ['=/', '/help', '/questions', '/support', '/other'], settings: { root: contentFolder } },
        { id: 'lessons', plugin: 'local-markdown', displayName: 'Lessons', owns: ['/lessons', '=/lessons-old'], settings: { root: './l-lessons' } },
      ] }];
      await writeFile(p.file, `${JSON.stringify(config, null, 2)}\n`);
      const log = console.log;
      console.log = () => {};
      try {
        assert.equal(await codePrepareThroughCore({ configFile: p.file, site: 'l' }).then((r) => r.code), 0);
      } finally {
        console.log = log;
      }
      admin4 = await startAdmin(p.file, { env: { FOLIWAKE_SETTLE_DELAY_MS: '20', FOLIWAKE_ADMIN_REFRESH_TIMEOUT_MS: '1500', UX_PURGE_TOKEN: 'ux-purge-token-value', UX_PREVIEW_TOKEN: PREVIEW_SECRET } });
      ({ page, context } = await openPage());
      await signInBrowser(page, admin4);
      await waitForSite(page, 'l');
      await go(page, '#/sites/l/pages');
      await page.getByTestId('pages-empty').waitFor();
    });

    after(async () => {
      if (page) await page.collectCsp();
      await context?.close();
      await admin4?.stop();
      if (p) {
        await deleteTestBucket(p.site('l').store).catch(() => {});
        await p.cleanup();
      }
    });

    test('every page by default, To publish narrows; links from the configuration with "Local preview, no password"; the confirmation text; dialog keyboard (focus trap, Escape, Enter on the primary action); the result with a pending CDN refresh; no sync/snapshot/pinned wording', async () => {
      assert.equal(await page.getByTestId('link-note').innerText(), 'Local preview, no password.');
      await previewOk();
      // Sorted by path; every page differs from live (new).
      assert.equal(await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: /^All/ }).getAttribute('aria-pressed'), 'true');
      assert.deepEqual(await paths(), ['/', '/help', '/lessons', '/lessons-old', '/lessons/beacons', '/lessons/signals', '/questions']);
      for (const pagePath of await paths()) {
        assert.equal(await row(pagePath).locator('a[data-link="preview"]').getAttribute('href'), `http://preview.l.localhost:28581${pagePath}`);
        assert.equal(await row(pagePath).locator('a[data-link="live"]').count(), 0, 'a new page has no live link');
      }
      // Path strip: step 2 describes the preview; step 1 has a row per local folder (two sources): it cannot be checked.
      assert.match(await page.getByTestId('step-preview').innerText(), /7 differ from live\s+Prepared today at .+/);
      const rowStates = await page.getByTestId('source-row-state').allInnerTexts();
      assert.deepEqual(rowStates, ["can't be checked (local folder)", "can't be checked (local folder)"]);
      assert.equal(await page.getByTestId('pending-unsupported').count(), 0, 'said once, in the rows');

      // Keyboard: Space ticks a row, Enter opens the confirmation; Cancel has the focus; Tab stays inside the dialog.
      await page.getByRole('button', { name: 'Select none' }).click();
      await row('/help').focus();
      await page.keyboard.press('Space');
      assert.equal(await row('/help').getByRole('checkbox').isChecked(), true);
      const publish = page.getByRole('button', { name: 'Publish 1 page…', exact: true });
      await publish.focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog');
      await dialog.waitFor();
      assert.equal(await dialog.locator('h2').innerText(), 'Publish 1 page?');
      assert.match(await dialog.getByTestId('confirm-publish').innerText(), /^Help \/help\s+Publish the preview prepared today at .+ to l\.localhost\. (\d+ other changed pages? stays? unpublished\. )?Other pages stay unchanged\.$/);
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Cancel');
      const inside = async () => page.evaluate(() => Boolean(document.activeElement?.closest('dialog')));
      for (let i = 0; i < 6; i += 1) {
        await page.keyboard.press('Tab');
        assert.equal(await inside(), true, `Tab ${i + 1} stays in the dialog`);
      }
      for (let i = 0; i < 6; i += 1) {
        await page.keyboard.press('Shift+Tab');
        assert.equal(await inside(), true, `Shift+Tab ${i + 1} stays in the dialog`);
      }
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      assert.equal(page.record.api.filter((r) => r.endsWith('/publish')).length, 0, 'Escape published nothing');
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Publish 1 page…', 'focus returns to the button');
      await page.keyboard.press('Enter');
      await dialog.waitFor();
      await page.keyboard.press('Tab'); // Cancel → the primary action
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Publish 1 page');
      await page.keyboard.press('Enter');

      // The result: one compact line, and the pending CDN refresh while it is pending.
      const result = page.locator('[data-testid="publish-result"][data-state="succeeded"]');
      await result.waitFor({ timeout: 60_000 });
      assert.match(await result.innerText(), /^1 page published\. Open live/);
      // W3 (in the redesigned Pages result): published (never failed); the refresh is reported as not confirmed
      // after the bounded wait, with the button that finishes it.
      assert.equal(await result.getAttribute('data-delivery'), 'pending');
      assert.equal(await result.getAttribute('data-phase'), 'unconfirmed');
      assert.match(await result.getByTestId('refresh-pending').innerText(), /^Cache update not confirmed yet\. Live is version \d+ and stays published \(nothing is rolled back\); visitors may still see the previous version until the update is finished\.$/);
      // The recovery action is visible in the main view (not only in the closed Troubleshooting); the raw reason is in Troubleshooting.
      const finish = result.getByTestId('recover-action');
      assert.equal(await finish.getByRole('button', { name: 'Finish it' }).isVisible(), true);
      const promise = /^Finishing sends the cache update again and waits for the cache\. It publishes no pages again\./;
      assert.match(await finish.innerText(), promise);
      assert.equal(await result.getByTestId('delivery-troubleshooting').getAttribute('open'), null, 'Troubleshooting stays closed');
      assert.match((await result.getByTestId('refresh-reason').textContent()) ?? '', /^Reason: the cache purge failed .+$/);
      assert.equal(await result.getByRole('link', { name: /Open live/ }).getAttribute('href'), 'http://l.localhost:28580/help');

      // The published page carries no mark, has no checkbox and links to live; «To publish» leaves it out.
      await page.locator('tr[data-path="/help"][data-status="same"]').waitFor();
      assert.equal(await row('/help').getByTestId('page-mark').count(), 0);
      assert.equal(await row('/help').getByRole('checkbox').count(), 0, 'a published page is not selectable');
      assert.equal(await row('/help').locator('a[data-link="live"]').getAttribute('href'), 'http://l.localhost:28580/help');
      const show = page.getByRole('group', { name: 'Show' });
      await show.getByRole('button', { name: /^To publish/ }).click();
      await page.locator('tr[data-path="/help"]').waitFor({ state: 'detached' });
      await show.getByRole('button', { name: /^All/ }).click();

      // Local folders only: no sync / snapshot / pinned wording anywhere on the screen.
      await openDisclosure(page, 'recent-activity');
      await openDisclosure(page, 'technical-details');
      const text = await page.locator('main').innerText();
      assert.doesNotMatch(text, /sync|snapshot|pinned/i, text);
      assert.doesNotMatch(text, /\bprotected\b|compare|reviewed\b/i, 'no "protected" status, no Compare button, no Reviewed badge');
    });

    test('the tree: a folder holds its own page first, a folder tick selects every page to publish beneath it; search and source narrow the rows, never the selection; keyboard order', async () => {
      // Keyboard order: the filters, the selection line, then the table as one stop.
      await page.getByRole('button', { name: 'Select all' }).click();
      await page.getByLabel('Search pages').focus();
      const order = [];
      for (let i = 0; i < 7; i += 1) {
        await page.keyboard.press('Tab');
        order.push(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim() ?? null));
      }
      assert.match(order[0], /^All/);
      assert.match(order[1], /^To publish/);
      assert.deepEqual(order.slice(2, 6), ['Source', 'Tree', 'List', 'Select none']);
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'TR', 'then the table, one stop');
      assert.deepEqual(await page.getByLabel('Source', { exact: true }).locator('option').allInnerTexts(), ['All sources', 'Pages', 'Lessons'], 'in the order of the configuration');

      await page.getByTestId('view-toggle').getByRole('button', { name: 'Tree' }).click();
      const grid = page.getByRole('treegrid', { name: 'Pages by folder' });
      const lessons = grid.locator('tr[data-folder="/lessons"]');
      await lessons.waitFor();
      // Prefix boundary: /lessons holds /lessons and /lessons/…, not /lessons-old.
      assert.equal(await lessons.getByTestId('folder-counts').innerText(), '3 pages');
      const own = grid.locator('tr[data-path="/lessons"]');
      assert.equal(await own.getAttribute('aria-level'), '2', 'its own page is its first child');
      assert.match(await own.innerText(), /Lessons\s+\/lessons/);
      await page.getByRole('button', { name: 'Select none' }).click();
      await lessons.getByRole('checkbox').check();
      assert.equal(await summary(), '3 selected');
      await grid.locator('tr[data-path="/questions"]').getByRole('checkbox').check();
      assert.equal(await summary(), '4 selected');
      // Search matches the path as well as the title; the selection stays.
      await page.getByLabel('Search pages').fill('/lessons/sig');
      await grid.locator('tr[data-path="/lessons/signals"]').waitFor();
      await grid.locator('tr[data-path="/questions"]').waitFor({ state: 'detached' });
      assert.deepEqual(await paths(), ['/lessons/signals']);
      assert.equal(await summary(), '4 selected');
      await page.getByLabel('Search pages').fill('old');
      await grid.locator('tr[data-path="/lessons-old"]').waitFor();
      assert.deepEqual(await paths(), ['/lessons-old']);
      await page.getByLabel('Source', { exact: true }).selectOption('content');
      await page.getByTestId('no-pages').filter({ hasText: 'No pages match “old”.' }).waitFor();
      await page.getByLabel('Source', { exact: true }).selectOption('');
      await page.getByLabel('Search pages').fill('');
      // The confirmation lists every concrete page the server resolved, the folder's pages included.
      await page.getByRole('button', { name: 'Publish 4 pages…', exact: true }).click();
      await page.getByRole('dialog').getByTestId('confirm-publish').locator('li').first().waitFor();
      assert.deepEqual(await page.getByRole('dialog').getByTestId('confirm-publish').locator('li').allInnerTexts(), ['Lessons /lessons', 'Beacons /lessons/beacons', 'Signals /lessons/signals', 'Questions /questions']);
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
      // Nothing ticked: Publish is disabled, and it is not said again as a blocked reason.
      await page.getByRole('button', { name: 'Select none' }).click();
      assert.equal(await summary(), '0 selected');
      assert.equal(await page.getByTestId('publish-button').isDisabled(), true);
      assert.equal(await page.getByTestId('blocked-reasons').locator('li[data-code="NOTHING_SELECTED"]').count(), 0);
      await page.getByTestId('view-toggle').getByRole('button', { name: 'List' }).click();
    });
    test('a moved page: Open live goes to the old path, Open preview to the new one; a new preview waits for the selection and is shown on request', async () => {
      await row('/questions').getByRole('checkbox').check();
      assert.equal(await summary(), '1 selected');
      await writeFile(path.join(content, 'help.md'), md('help', '/support', 'Help', 'Moved.'));
      await previewOk();
      await page.getByTestId('newer-preview').waitFor();
      assert.equal(await summary(), '1 selected', 'the screen stays as it was');
      await page.getByTestId('newer-preview').getByRole('button', { name: 'Show it' }).click();
      await row('/support').waitFor();
      await page.getByTestId('selection-cleared').filter({ hasText: 'Your selection was reset: every page to publish is ticked again. Review them before you publish.' }).waitFor();
      await page.locator('tr[data-path="/questions"]').getByRole('checkbox').and(page.locator(':checked')).waitFor();
      assert.notEqual(await summary(), '1 selected', 'reset to every page to publish');
      const moved = row('/support');
      assert.equal(await moved.getAttribute('data-status'), 'moved');
      assert.match(await moved.innerText(), /Moved[\s\S]*Help\s+\/support/);
      assert.equal(await moved.locator('[role="tooltip"]').textContent(), 'Moved: this page has a new address in the preview (live: /help). Publishing moves it.');
      assert.equal(await moved.locator('a[data-link="preview"]').getAttribute('href'), 'http://preview.l.localhost:28581/support');
      assert.equal(await moved.locator('a[data-link="live"]').getAttribute('href'), 'http://l.localhost:28580/help', 'live: the old address');
      await page.getByRole('button', { name: 'Select none' }).click();
      await moved.getByRole('checkbox').check();
      await page.getByRole('button', { name: 'Publish 1 page…', exact: true }).click();
      assert.match(await page.getByRole('dialog').getByTestId('confirm-publish').innerText(), /^Help \/support \(address changes from \/help to \/support\)/);
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
    });

    test('a failed update: the older preview stays with its time, the error is visible and not presented as the new preview; preview and live are unchanged', async () => {
      await openDisclosure(page, 'technical-details');
      const release = await page.getByTestId('preview-release').innerText();
      const statusLine = await page.getByTestId('step-preview').innerText();
      const refsBefore = { live: await bytes('refs/live.json'), preview: await bytes('refs/preview.json') };
      // The live page "help" is gone from the folder and a new page takes its published path.
      await rm(path.join(content, 'help.md'));
      await writeFile(path.join(content, 'other.md'), md('other', '/help', 'Other'));
      try {
        await updatePreview();
        const failed = page.getByTestId('attempt-failed');
        await failed.waitFor();
        assert.match(await failed.innerText(), /The last preview update failed at “(Checking pages|Preparing preview)” \(today at [^)]+\)\. Reason: [\s\S]*\/help[\s\S]*The preview and live are unchanged: the older preview prepared today at .+ stays\./);
        assert.equal(await page.getByTestId('preview-release').innerText(), release, 'the older preview is still the one shown');
        assert.equal(await page.getByTestId('step-preview').innerText(), statusLine, 'step 2 still describes the older preview');
        assert.deepEqual({ live: await bytes('refs/live.json'), preview: await bytes('refs/preview.json') }, refsBefore);
      } finally {
        await rm(path.join(content, 'other.md'));
        await writeFile(path.join(content, 'help.md'), md('help', '/support', 'Help', 'Moved.'));
      }
    });

    test('mobile width (390 × 844): the screen, the filters, the rows and the dialog fit without horizontal scrolling', async () => {
      const { page: phone, context: phoneContext } = await openPage();
      try {
        await phone.setViewportSize({ width: 390, height: 844 });
        await signInBrowser(phone, admin4);
        await waitForSite(phone, 'l');
        await go(phone, '#/sites/l/pages');
        await phone.locator('tr[data-page]').first().waitFor();
        await openDisclosure(phone, 'recent-activity');
        await openDisclosure(phone, 'technical-details');
        const width = () => phone.evaluate(() => document.documentElement.scrollWidth);
        assert.ok((await width()) <= 390, `page is ${await width()}px wide`);
        await phone.getByRole('button', { name: 'Select none' }).click();
        await phone.locator('tr[data-path="/questions"]').getByRole('checkbox').check();
        await phone.getByRole('button', { name: 'Publish 1 page…', exact: true }).click();
        await phone.getByRole('dialog').waitFor();
        assert.ok((await width()) <= 390, `with the dialog: ${await width()}px`);
        const box = await phone.getByRole('dialog').boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
        await phone.keyboard.press('Escape');
        await phone.collectCsp();
      } finally {
        await phoneContext.close();
      }
    });

    test('links from the configuration: none on a public host without an address (what to set instead); an explicit public address with the neutral note; "Preview password configured"; never a token in a link', async () => {
      await go(page, '#/sites/l/settings/addresses');
      assert.equal(await page.getByText(/^Protected$/).count(), 0, 'no "Protected" badge');
      await page.getByLabel('Live hosts').fill('l.example');
      await page.getByLabel('Preview base host').fill('preview.l.example');
      await page.getByRole('button', { name: 'Save addresses' }).click();
      await page.getByTestId('saved-notice').first().waitFor();
      await go(page, '#/sites/l/pages');
      await page.getByTestId('check-now').click();
      await page.getByTestId('link-missing').filter({ hasText: 'Set the public preview address in Addresses & access.' }).waitFor();
      await page.getByTestId('link-missing').filter({ hasText: 'Set the public live address in Addresses & access.' }).waitFor();
      assert.equal(await page.locator('a[data-link]').count(), 0, 'no link without an address (never the internal port on a public host)');
      assert.equal(await page.getByTestId('link-missing').first().getByRole('link', { name: 'Addresses & access' }).getAttribute('href'), '#/sites/l/settings/addresses');

      await go(page, '#/sites/l/settings/addresses');
      await page.getByLabel('Public preview address').fill(`https://preview:${PREVIEW_SECRET}@preview.l.example`);
      await page.getByRole('button', { name: 'Save addresses' }).click();
      await page.locator('[data-slot="field-error"]').filter({ hasText: /credentials are never allowed/ }).first().waitFor();
      assert.ok(!(await readFile(p.file, 'utf8')).includes(PREVIEW_SECRET), 'nothing written');
      await page.getByLabel('Public preview address').fill('https://preview.l.example');
      await page.getByLabel('Public live address').fill('https://l.example/');
      await page.getByLabel('Preview token variable').fill('UX_PREVIEW_TOKEN');
      await page.getByRole('button', { name: 'Save addresses' }).click();
      await page.getByTestId('saved-notice').first().waitFor();
      await page.getByTestId('preview-protection').filter({ hasText: 'Preview password configured (variable UX_PREVIEW_TOKEN)' }).waitFor();
      assert.doesNotMatch(await page.getByTestId('preview-protection').innerText(), /\bprotected\b|\bset\b/i);
      const saved = JSON.parse(await readFile(p.file, 'utf8')).sites[0];
      assert.equal(saved.previewUrl, 'https://preview.l.example');
      assert.equal(saved.liveUrl, 'https://l.example/');
      // Follow-up 1 (P3-D): a save that changes nothing says so instead of "saved".
      const revisionBefore = createHash('sha256').update(await readFile(p.file)).digest('hex');
      await page.getByRole('button', { name: 'Save addresses' }).click();
      await page.getByTestId('saved-notice').filter({ hasText: 'Nothing changed.' }).waitFor();
      assert.equal(createHash('sha256').update(await readFile(p.file)).digest('hex'), revisionBefore, 'nothing written');

      await go(page, '#/sites/l/pages');
      await page.getByTestId('check-now').click();
      await page.getByTestId('link-note').filter({ hasText: 'Protection of the public preview is not verified by Foliwake. Access may be controlled by the CDN or your sign-in system. Preview password configured.' }).waitFor();
      assert.equal(await row('/support').locator('a[data-link="preview"]').getAttribute('href'), 'https://preview.l.example/support');
      assert.equal(await row('/support').locator('a[data-link="live"]').getAttribute('href'), 'https://l.example/help');
      for (const href of await page.locator('a[data-link]').evaluateAll((links) => links.map((a) => a.getAttribute('href')))) {
        assert.doesNotMatch(href, /@|:2858[01]|token/i, href);
      }
      const html = await page.content();
      assert.ok(!html.includes(PREVIEW_SECRET) && !html.includes('session_token'), 'no session value anywhere in the page');
      assert.doesNotMatch(await page.locator('main').innerText(), /\bprotected\b/i);
    });
  });

  // Follow-up 2: an external configuration change never silently resets an unsaved draft. The browser
  // tells a tab that the user came back to it with a `focus` event; the test dispatches that event on the
  // tab instead of switching OS windows (deterministic; no timing involved).
  test('an unsaved draft survives external changes (second tab save, direct file edit, another form of this tab): the notice is shown, a stale save is refused as a conflict with the external bytes untouched, "Re-read settings" replaces the draft', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const record = { console: [], external: [], csp: [], api: [] };
    observed.push(record);
    const watch = (tab) => {
      tab.on('console', (m) => {
        if ((m.type() === 'error' || m.type() === 'warning') && !(/status of (401|403|409|422)/.test(m.text()) && m.location().url.includes('/api/'))) record.console.push(`${m.type()}: ${m.text()}`);
      });
      tab.on('pageerror', (e) => record.console.push(`pageerror: ${e.message}`));
    };
    const one = await context.newPage();
    const two = await context.newPage();
    watch(one);
    watch(two);
    const returnTo = (tab) => tab.evaluate(() => window.dispatchEvent(new Event('focus')));
    try {
      await signInBrowser(one, admin);
      await one.getByRole('heading', { level: 1 }).first().waitFor();
      await go(one, '#/sites/beta/settings/storage');
      const region = one.getByLabel('Signing region');
      await region.waitFor();

      // (1) Another tab saves (a different form) while this tab holds an unsaved value.
      await region.fill('eu-north-1');
      await two.goto(`${admin.origin}/#/sites/beta/settings/addresses`);
      await two.getByLabel('Preview base host').fill('preview2.beta.localhost');
      await two.getByRole('button', { name: 'Save addresses' }).click();
      await two.getByTestId('saved-notice').filter({ hasText: 'Saved.' }).waitFor();
      const afterTwo = await readFile(project.file, 'utf8');
      await returnTo(one);
      await one.getByTestId('external-change').filter({ hasText: 'The configuration changed outside this form.' }).waitFor();
      assert.equal(await region.inputValue(), 'eu-north-1', 'the unsaved value is kept');
      // Saving the stale draft without re-reading: 409, nothing written.
      await one.getByRole('button', { name: 'Save storage' }).click();
      await one.getByTestId('conflict').waitFor();
      assert.equal(await readFile(project.file, 'utf8'), afterTwo, 'the other tab’s bytes are untouched');
      assert.equal(await region.inputValue(), 'eu-north-1', 'still kept after the refusal');
      await one.getByRole('button', { name: 'Reload configuration' }).click();
      await one.getByTestId('conflict').waitFor({ state: 'detached' });
      await one.getByTestId('external-change').waitFor({ state: 'detached' });
      assert.equal(await one.getByLabel('Signing region').inputValue(), (await readConfig()).sites[1].storage.region ?? '', 're-read: the file’s value');

      // (2) A direct edit of the file (other formatting) while this tab holds an unsaved value.
      await one.getByLabel('Signing region').fill('ap-east-1');
      const external = await readConfig();
      external.sites[1].storage.region = 'sa-east-1';
      const externalBytes = `${JSON.stringify(external, null, 4)}\n`;
      await writeFile(project.file, externalBytes);
      await returnTo(one);
      await one.getByTestId('external-change').waitFor();
      assert.equal(await one.getByLabel('Signing region').inputValue(), 'ap-east-1', 'the unsaved value is kept');
      await one.getByRole('button', { name: 'Save storage' }).click();
      await one.getByTestId('conflict').waitFor();
      assert.equal(await readFile(project.file, 'utf8'), externalBytes, 'the external edit is untouched');
      await one.getByRole('button', { name: 'Reload configuration' }).click();
      await one.getByTestId('conflict').waitFor({ state: 'detached' });
      assert.equal(await one.getByLabel('Signing region').inputValue(), 'sa-east-1');
      // The notice's own action does the same: type, edit the file again, Re-read settings.
      await one.getByLabel('Signing region').fill('me-south-1');
      const again = await readConfig();
      again.sites[1].storage.region = 'af-south-1';
      await writeFile(project.file, `${JSON.stringify(again, null, 2)}\n`);
      await returnTo(one);
      await one.getByTestId('external-change').waitFor();
      assert.equal(await one.getByLabel('Signing region').inputValue(), 'me-south-1');
      await one.getByRole('button', { name: 'Re-read settings' }).click();
      await one.getByTestId('external-change').waitFor({ state: 'detached' });
      assert.equal(await one.getByLabel('Signing region').inputValue(), 'af-south-1', 'the draft is replaced by the file’s value');

      // (3) The shared settings are saved on Installation › Sites (another tab): the draft survives.
      await go(one, '#/sites/beta/settings/addresses');
      const previewHost = one.getByLabel('Preview base host');
      await previewHost.waitFor();
      await previewHost.fill('typed.beta.localhost');
      await two.goto(`${admin.origin}/#/installation/sites`);
      await two.reload(); // a hash change alone keeps the revision tab two loaded before the file edit
      await two.getByRole('button', { name: 'Edit shared settings' }).click();
      const livePort = two.getByLabel('Live origin port');
      await livePort.fill(String(Number(await livePort.inputValue()) + 10));
      await two.getByRole('button', { name: 'Save shared settings' }).click();
      await two.getByTestId('saved-notice').filter({ hasText: 'Shared settings saved' }).waitFor();
      await returnTo(one);
      await one.getByTestId('external-change').waitFor();
      assert.equal(await one.getByLabel('Preview base host').inputValue(), 'typed.beta.localhost', 'the unsaved value is kept');
      const beforeStale = await readFile(project.file, 'utf8');
      await one.getByRole('button', { name: 'Save addresses' }).click();
      await one.getByTestId('conflict').waitFor();
      assert.equal(await readFile(project.file, 'utf8'), beforeStale, 'nothing written by the stale draft');
      await one.getByRole('button', { name: 'Reload configuration' }).click();
      await one.getByTestId('conflict').waitFor({ state: 'detached' });
      assert.equal(await one.getByLabel('Preview base host').inputValue(), (await readConfig()).sites[1].previewBaseHost);
      // Leaving the form drops an unsaved draft: back on Storage the file's value is shown.
      await one.getByLabel('Preview base host').fill('left.beta.localhost');
      await go(one, '#/sites/beta/settings/storage');
      await go(one, '#/sites/beta/settings/addresses');
      assert.equal(await one.getByLabel('Preview base host').inputValue(), (await readConfig()).sites[1].previewBaseHost);
    } finally {
      await context.close();
    }
  });

  test('no console errors, no external requests and no CSP violations', () => {
    for (const record of observed) {
      assert.deepEqual(record.console, []);
      assert.deepEqual(record.external, []);
      assert.deepEqual(record.csp, []);
    }
  });
});
