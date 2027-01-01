// The dashboard's shell in a browser against the FIXTURE API (admin-ui/dev/fixture-api.js): the rail and its
// five destinations, the retired addresses, the remembered site, the account menu, the phone's menu sheet and
// the content column. The UI is built with Vite into a temporary directory, as in dashboard.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { launchBrowser } from '../helpers/browser.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NAV = ['Pages', 'Redirects', 'Media', 'Sources', 'Code', 'History', 'Settings'];

let outDir;
let server;
let browser;
const errors = [];

before(async () => {
  outDir = await mkdtemp(path.join(tmpdir(), 'foliwake-admin-shell-'));
  const { build } = await import('vite');
  const config = path.join(ROOT, 'admin-ui/vite.config.ts');
  await build({ configFile: config, logLevel: 'warn', build: { outDir, emptyOutDir: true } });
  const { startFixtureServer } = await import('../../admin-ui/dev/serve-built.js');
  server = await startFixtureServer({ dir: outDir, delayMs: 10 });
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.close();
  if (outDir) await rm(outDir, { recursive: true, force: true });
});

/** A signed-in page on the first site's Pages. */
async function signIn({ width = 1280, height = 900, colorScheme = 'light' } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(server.loginUrl);
  await heading(page, 'Pages');
  return { page, context };
}

const go = (page, hash) => page.evaluate((h) => (window.location.hash = h), hash);
const heading = (page, name) => page.getByRole('heading', { level: 1, name, exact: true }).waitFor();
const hash = (page) => page.evaluate(() => window.location.hash);
const siteName = (page) => page.getByTestId('site-name').innerText();
const rail = (page) => page.getByRole('navigation', { name: 'Site sections' });
const focused = (page) => page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');

describe('dashboard shell', () => {
  test('the rail: seven destinations in order, the current one marked, one link each', async () => {
    const { page, context } = await signIn();
    assert.deepEqual(await rail(page).getByRole('link').allInnerTexts(), NAV);
    assert.equal(await rail(page).locator('[aria-current="page"]').innerText(), 'Pages');
    for (const name of NAV) {
      await rail(page).getByRole('link', { name, exact: true }).click();
      await heading(page, name);
      assert.equal(await rail(page).locator('[aria-current="page"]').innerText(), name);
    }
    // Every destination is a single tab stop: no nested buttons, nothing taken out of the order.
    const stops = await rail(page)
      .locator('li')
      .evaluateAll((items) => items.map((li) => li.querySelectorAll('a, button, [tabindex]').length));
    assert.deepEqual(stops, [1, 1, 1, 1, 1, 1, 1]);
    await context.close();
  });

  test('retired addresses open their new place: Overview, Frontend and Activity', async () => {
    const { page, context } = await signIn();
    await go(page, '#/sites/learn/overview');
    await heading(page, 'Pages');
    assert.equal(await hash(page), '#/sites/learn/pages');
    await go(page, '#/sites/learn/frontend');
    await heading(page, 'Code');
    assert.equal(await hash(page), '#/sites/learn/code');
    assert.equal(await page.title(), 'Code · learn · Foliwake admin');
    await go(page, '#/sites/learn/activity');
    await page.getByTestId('activity-empty').waitFor(); // the fixture API records no operations
    assert.equal(await hash(page), '#/sites/learn/history/activity');
    assert.equal(await rail(page).locator('[aria-current="page"]').innerText(), 'History');
    const tabs = page.getByTestId('history-tabs');
    assert.equal(await tabs.locator('[aria-current="page"]').innerText(), 'Activity');
    await tabs.getByRole('link', { name: 'Versions' }).click();
    await page.waitForFunction(() => window.location.hash === '#/sites/learn/history');
    assert.equal(await tabs.locator('[aria-current="page"]').innerText(), 'Versions');
    await context.close();
  });

  test('the site switcher remembers the last site: installation pages never say "No site"', async () => {
    const { page, context } = await signIn();
    await page.getByTestId('site-switcher').click();
    await page.locator('#site-menu a[data-site="hello-world"]').click();
    await page.waitForFunction(() => window.location.hash === '#/sites/hello-world/pages');
    await page.getByTestId('site-switcher').click();
    await page.locator('#site-menu').getByRole('link', { name: 'All sites' }).click();
    await heading(page, 'Sites');
    assert.equal(await siteName(page), 'hello-world');
    assert.equal(await page.getByTestId('installation-group').evaluate((d) => d.open), true);
    assert.equal(await page.getByTestId('nav-sites').getAttribute('aria-current'), 'page');
    // The rail opens the remembered site's screens.
    assert.equal(await rail(page).getByRole('link', { name: 'Code' }).getAttribute('href'), '#/sites/hello-world/code');
    await go(page, '#/org/members');
    await heading(page, 'Members');
    assert.equal(await siteName(page), 'hello-world');
    // A fresh start opens the remembered site.
    await page.goto(`${server.origin}/`);
    await page
      .getByTestId('site-name')
      .filter({ hasText: /^hello-world$/ })
      .waitFor();
    assert.equal(await hash(page), '#/sites/hello-world/pages');
    await context.close();
  });

  test('the account menu: who, the role once, the theme, Signed-in computers and Sign out', async () => {
    const { page, context } = await signIn();
    const button = page.getByTestId('account-button');
    assert.match(await button.getAttribute('aria-label'), /^Account: .+@example\.com$/);
    assert.equal(await page.getByTestId('session-role').count(), 0, 'the role is not repeated outside the menu');
    await button.click();
    const menu = page.locator('#account-menu');
    await menu.waitFor();
    assert.equal(await button.getAttribute('aria-expanded'), 'true');
    assert.match(await menu.getByTestId('session-role').innerText(), /Installation admin/);
    assert.equal(await page.getByText('Local admin · this computer only').count(), 0);
    await menu.getByText('Dark', { exact: true }).click();
    assert.equal(await menu.getByRole('radio', { name: 'Dark' }).isChecked(), true);
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), true);
    await menu.getByText('Light', { exact: true }).click();
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), false);
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), 'account-button');
    await button.click();
    assert.equal(await menu.getByRole('radio', { name: 'Light' }).isChecked(), true, 'the choice is kept');
    await page.getByTestId('nav-computers').click();
    await heading(page, 'Signed-in computers');
    assert.equal(await hash(page), '#/account/computers');
    assert.equal(await siteName(page), 'learn');
    await button.click();
    await menu.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('heading', { name: 'Sign in to the admin' }).waitFor();
    await context.close();
  });

  test('the account menu names the engine, with a button that copies the line', async () => {
    const { page, context } = await signIn();
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.origin });
    await page.getByTestId('account-button').click();
    const menu = page.locator('#account-menu');
    await menu.getByText('Engine unreleased (0123abc)', { exact: true }).waitFor();
    await menu.getByRole('button', { name: 'Copy the engine version' }).click();
    await menu.getByText('Copied', { exact: true }).waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(copied, 'Foliwake engine unreleased (0123abc)');
    await context.close();
  });

  test('after an update under an open dashboard the menu names the new engine, or none', async () => {
    const { page, context } = await signIn();
    let answer = 'unreleased (4567def)';
    await page.route('**/api/session', async (route) => {
      if (answer === null) return route.abort();
      const response = await route.fetch();
      return route.fulfill({ response, json: { ...(await response.json()), engine: answer } });
    });
    const button = page.getByTestId('account-button');
    const line = page.getByTestId('engine-version');
    const shows = async (text) => {
      await button.click();
      await line.filter({ hasText: text }).waitFor();
      assert.equal(await line.innerText(), text);
      const copies = await page.getByRole('button', { name: 'Copy the engine version' }).count();
      await button.click();
      await line.waitFor({ state: 'detached' });
      return copies;
    };
    assert.equal(await shows('Engine unreleased (4567def)'), 1);
    answer = 'unreleased (89abcde)';
    assert.equal(await shows('Engine unreleased (89abcde)'), 1);
    answer = null;
    assert.equal(await shows('Engine: the server did not say'), 0, 'an old version is not offered');
    await context.close();
  });

  test('the content column is centred right of the rail, at most as wide as the screen needs', async () => {
    const { page, context } = await signIn({ width: 1920, height: 1080 });
    const column = async () => {
      const box = await page.locator('main#main').boundingBox();
      return { left: Math.round(box.x), width: Math.round(box.width) };
    };
    const area = { left: 240, width: 1920 - 240 };
    for (const [hashOf, width] of [
      ['#/sites/learn/pages', 1200],
      ['#/sites/learn/history', 1088],
      ['#/sites/learn/settings', 960],
      ['#/installation/sites', 960],
    ]) {
      await go(page, hashOf);
      await page.waitForTimeout(150);
      const box = await column();
      assert.equal(box.width, width, hashOf);
      assert.equal(box.left, area.left + (area.width - width) / 2, `${hashOf} is centred`);
    }
    await page.setViewportSize({ width: 1100, height: 900 });
    await go(page, '#/sites/learn/settings');
    await page.waitForTimeout(150);
    assert.deepEqual(await column(), { left: 240, width: 1100 - 240 }, 'below its width it fills the area');
    await context.close();
  });

  test('keyboard: skip link, visible focus, 24 px targets on a mouse', async () => {
    const { page, context } = await signIn();
    const skip = page.getByRole('link', { name: 'Skip to content' });
    await skip.focus();
    assert.ok((await skip.boundingBox()).y >= 0, 'the focused skip link is on screen');
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'main');
    await rail(page).getByRole('link', { name: 'Sources' }).focus();
    const ring = await page.evaluate(() => getComputedStyle(document.activeElement).boxShadow);
    assert.notEqual(ring, 'none', 'focus shows a ring');
    const small = await page.evaluate(() =>
      [...document.querySelectorAll('#rail a, #rail summary, header a, header button')]
        .filter((el) => el.checkVisibility())
        .map((el) => [el.textContent.trim() || el.getAttribute('aria-label'), el.getBoundingClientRect()])
        .filter(([, r]) => r.height < 24 || r.width < 24)
        .map(([name]) => name),
    );
    assert.deepEqual(small, []);
    await context.close();
  });

  test("phone (390 px): the rail is a menu sheet; the action bar holds Pages' one action and stays hidden while empty", async () => {
    const { page, context } = await signIn({ width: 390, height: 844 });
    const menuButton = page.getByTestId('menu-button');
    assert.equal(await rail(page).isVisible(), false, 'the rail is closed');
    await page.getByTestId('action-bar').getByTestId('publish-button').waitFor();
    await page.evaluate(() => (window.location.hash = '#/sites/learn/history'));
    await page.getByRole('heading', { level: 1, name: 'History' }).waitFor();
    assert.equal(
      await page.getByTestId('action-bar').isVisible(),
      false,
      'a screen without a main action leaves it empty',
    );
    await page.evaluate(() => (window.location.hash = '#/sites/learn/pages'));
    await page.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
    assert.ok((await page.evaluate(() => document.documentElement.scrollWidth)) <= 390);
    await menuButton.click();
    assert.equal(await menuButton.getAttribute('aria-expanded'), 'true');
    await rail(page).getByRole('link', { name: 'Pages' }).waitFor();
    assert.equal(await focused(page), 'Pages', 'focus moves to the current destination');
    const heights = await rail(page)
      .getByRole('link')
      .evaluateAll((links) => links.map((a) => a.getBoundingClientRect().height));
    assert.ok(
      heights.every((h) => h >= 44),
      `44 px targets: ${heights}`,
    );
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement?.dataset.testid === 'menu-button');
    await rail(page).waitFor({ state: 'hidden' });
    await menuButton.click();
    await rail(page).getByRole('link', { name: 'History' }).click();
    await heading(page, 'History');
    await rail(page).waitFor({ state: 'hidden' }); // choosing a destination closes the sheet
    await menuButton.click();
    await page.getByTestId('menu-scrim').click({ position: { x: 370, y: 400 } });
    assert.equal(await menuButton.getAttribute('aria-expanded'), 'false');
    await context.close();
  });

  test('no page errors', () => {
    assert.deepEqual(errors, []);
  });
});
