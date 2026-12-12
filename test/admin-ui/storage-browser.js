// What the browser tests of Settings › Storage share: the built dashboard on the FIXTURE API, system Chrome,
// a page that records page errors and every API answer, the owner on learn's Storage tab with core's storage
// procedures routed to storage-routes.js (and the move's to storage-run-routes.js), and the drawer's helpers.
// No key value may reach the page: SENTINEL stands for one.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchBrowser } from '../helpers/browser.js';
import { routeStorage, SENTINEL } from './storage-routes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ENV = { LEARN2_R2_KEY_ID: SENTINEL, LEARN_R2_ACCESS_KEY_ID: SENTINEL, LEARN_R2_SECRET_ACCESS_KEY: SENTINEL };

/** Builds the dashboard and starts the fixture API and Chrome; `close()` ends all three. */
export async function startStorageBrowser() {
  const outDir = await mkdtemp(path.join(tmpdir(), 'foliwake-admin-ui-storage-'));
  const { build } = await import('vite');
  const configFile = path.join(ROOT, 'admin-ui/vite.config.ts');
  await build({ configFile, logLevel: 'warn', build: { outDir, emptyOutDir: true } });
  const { startFixtureServer } = await import('../../admin-ui/dev/serve-built.js');
  const server = await startFixtureServer({ dir: outDir, env: ENV, delayMs: 20 });
  const browser = await launchBrowser();
  const problems = [];
  const close = async () => {
    await browser.close();
    await server.close();
    await rm(outDir, { recursive: true, force: true });
  };
  return { server, browser, problems, close };
}

/** A page that records page errors and every API answer (to look for key values in them). */
export async function recordedPage({ browser, problems }, viewport) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const bodies = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    // Expected refusals of the fixture API (the same rule as dashboard.test.js) are not page errors.
    if (/status of (403|404|409)/.test(m.text()) && m.location().url.includes('/api/')) return;
    problems.push(`${m.text()} ${m.location().url}`);
  });
  page.on('response', async (r) => {
    if (r.url().includes('/api/')) bodies.push(await r.text().catch(() => ''));
  });
  return { context, page, bodies };
}

/**
 * Signs in as the owner and opens learn's Storage tab. The storage procedures answer from storage-routes.js;
 * with `{ fixture: true }` the fixture API's own implementations answer instead. `before(page, storage)` adds
 * more routes before the tab opens (Playwright tries the routes added last first).
 */
export async function openStorage(env, options = {}, viewport = { width: 1280, height: 900 }) {
  const { context, page, bodies } = await recordedPage(env, viewport);
  const storage = options.fixture ? null : await routeStorage(page, options);
  const extra = options.before ? await options.before(page, storage) : null;
  await page.goto(env.server.loginUrl);
  await page
    .getByTestId('site-name')
    .filter({ hasText: /^learn$/ })
    .waitFor();
  await page.evaluate(() => (window.location.hash = '#/sites/learn/settings/storage'));
  await page.locator('[data-testid="storage-summary"], [data-testid="move-run"]').first().waitFor();
  return { context, page, storage, extra, bodies };
}

export const text = (locator) => locator.innerText();

/** No key value in the page, its storage or any API answer. */
export async function assertNoSecret(page, bodies) {
  const kept = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  for (const haystack of [await page.content(), kept, ...bodies]) {
    assert.ok(!haystack.includes(SENTINEL), 'a key value reached the browser');
  }
}

/** Opens the drawer from Move storage…. */
export async function openDrawer(page) {
  await page.getByRole('button', { name: 'Move storage…' }).click();
  const drawer = page.getByRole('dialog', { name: 'Move learn’s storage' });
  await drawer.waitFor();
  return drawer;
}

/** A field of the drawer by its exact label. */
export const field = (drawer, name) => drawer.getByRole('textbox', { name, exact: true });

/** Picks R2 and fills its fields with variable names. */
export async function fillR2(drawer, { secret = 'LEARN2_R2_SECRET' } = {}) {
  await drawer.getByRole('radio', { name: /Cloudflare R2/ }).check();
  await field(drawer, 'Account ID').fill('4b1d9c07a2e5f86d31c0b9e7d4a2f1e9');
  await field(drawer, 'Bucket').fill('foliwake-learn2');
  await field(drawer, 'Key ID variable').fill('LEARN2_R2_KEY_ID');
  await field(drawer, 'Secret variable').fill(secret);
}
