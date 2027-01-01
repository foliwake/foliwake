// The first ten minutes with the dashboard, in Chrome against a real `foliwake server` with a new data folder. One
// Pages screen stays open from the first preview to the site that is taken offline, while the commands run in a
// terminal. Nothing is reloaded unless the test says so. The tests follow each other.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { dashboardPage, ownServer } from './own-server.js';

const SITE = 'my-notes';
/** «Within a few seconds»: the pause between two looks, the time an answer is kept, and a slow computer. */
const SOON_MS = 15_000;
const REFS = `**/api/sites/${SITE}/refs`;
const SHOTS = process.env.FOLIWAKE_SHOTS;

describe('the first steps', { timeout: 300_000 }, () => {
  let server;
  let browser;
  let page;
  let folder;
  const errors = [];
  /** The browser reports an answer that the test itself made a refusal. */
  const refusedWith = (status) =>
    assert.match(errors.splice(0).join(), new RegExp(`^(Failed to load resource: .* status of ${status} [^,]*,?)+$`));

  const at = (id) => page.getByTestId(id);
  const soon = { timeout: SOON_MS };
  const open = (screen) => page.evaluate((hash) => (window.location.hash = hash), `#/sites/${SITE}/${screen}`);
  const row = (address) => page.locator(`tr[data-path="${address}"]`);
  const tick = (address) => row(address).getByRole('checkbox');
  const until = async (isSo, what) => {
    const end = Date.now() + 40_000;
    while (!isSo()) {
      assert.ok(Date.now() < end, what);
      await page.waitForTimeout(100);
    }
  };
  const write = async (name, text) => {
    const file = path.join(folder, 'content', name);
    await mkdir(path.dirname(file), { recursive: true });
    const address = `/${name.replace(/\.md$/, '')}`;
    const id = path.basename(address);
    await writeFile(file, `---\nid: ${id}\npath: ${address}\ntitle: ${id}\n---\n\n# ${id}\n\n${text}\n`);
  };
  const releaseNow = async (channel) => {
    const answer = await page.request.get(`${server.origin}/api/sites/${SITE}/release`);
    return (await answer.json())[channel].release;
  };
  const liveNow = () => releaseNow('live');
  const shoot = async (name) => SHOTS && page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  const confirmPublish = (tab) =>
    tab
      .getByRole('dialog')
      .getByRole('button', { name: /^Publish \d+ pages?$/ })
      .click();
  /** The tab does not learn by itself where the site is now, as when its look comes a moment later. */
  async function late(tab) {
    await tab.route(REFS, (route) => route.fulfill({ json: { refs: null } }));
    return () => tab.unroute(REFS);
  }
  async function publish() {
    await at('publish-button').click();
    await confirmPublish(page);
    await page.locator('[data-testid="publish-result"][data-phase="delivered"]').waitFor({ timeout: 60_000 });
  }

  before(async () => {
    server = await ownServer();
    browser = await launchBrowser();
    page = await dashboardPage(browser, server, errors);
  });
  after(async () => {
    await browser?.close();
    await server?.close();
  });

  test('no site: the next step with a project folder, and the one without', async () => {
    await page.getByRole('heading', { level: 1, name: 'No sites yet' }).waitFor();
    const text = await at('first-site-cli').innerText();
    assert.match(
      text,
      /You have a project folder[\s\S]*foliwake connect\b[\s\S]*You have none yet[\s\S]*foliwake create/,
    );
  });

  test('a new site: nothing is live, nothing leads to a 404', async () => {
    await server.run(['create', SITE, '--no-interactive']);
    folder = path.join(server.home, SITE);
    await server.run(['connect', '--create', SITE, '--server', server.origin, '--no-interactive'], folder);
    await page.reload();
    await at('step-live').filter({ hasText: 'Nothing is live yet' }).waitFor();
    assert.equal(await at('step-live').locator('a').count(), 0);
    assert.doesNotMatch(await at('step-live').innerText(), /\d/, 'no version number');
  });

  test('the first preview shows up by itself', async () => {
    await write('garden/roses.md', 'Water them in the evening.');
    await write('garden/trees.md', 'Cut them in winter.');
    await write('kitchen/soup.md', 'Lemon at the end.');
    await server.run(['preview'], folder);
    await at('publish-button').filter({ hasText: 'Publish 4 pages…' }).waitFor(soon);
    assert.equal(await at('newer-preview').count(), 0);
  });

  test('nothing chosen: a new preview shows by itself, also when its first reading failed', async () => {
    const release = `**/api/sites/${SITE}/release`;
    const url = `${server.origin}/api/sites/${SITE}/release`;
    const { selections, links } = await (await page.request.get(url)).json();
    const unavailable = { available: false, reason: 'The bucket did not answer.', selections, links };
    let asked = 0;
    await page.route(release, (route) => {
      asked += 1;
      return route.fulfill({ json: unavailable });
    });
    await write('garden/herbs.md', 'A sunny window is enough.');
    await server.run(['preview'], folder);
    await until(() => asked > 1, 'the same answer about the preview is followed again');
    await page.unroute(release);
    await at('publish-button').filter({ hasText: 'Publish 5 pages…' }).waitFor({ timeout: 40_000 });
  });

  test('something chosen: the screen stays on that preview, and one line offers the later one', async () => {
    await tick('/garden/trees').uncheck();
    await write('garden/trees.md', 'Cut them in spring instead.');
    await write('garden/moss.md', 'Leave it alone.');
    const release = `**/api/sites/${SITE}/release`;
    await page.route(release, (route) => route.fulfill({ json: { available: false, reason: 'No answer.' } }));
    await server.run(['preview'], folder);
    await at('read-error').filter({ hasText: 'No answer.' }).waitFor(soon);
    assert.equal(await tick('/garden/trees').isChecked(), false, 'the storage did not answer: the screen stays');
    await page.unroute(release);
    await at('newer-preview').filter({ hasText: 'A newer preview is ready. Show it' }).waitFor({ timeout: 40_000 });
    assert.equal(await row('/garden/moss').count(), 0);
    assert.equal(await tick('/garden/trees').isChecked(), false);
    assert.equal(await at('publish-button').isDisabled(), true);
    await shoot('newer-preview');
    await page.route(release, (route) =>
      route.fulfill({ status: 503, json: { error: { code: 'BUSY', message: 'No' } } }),
    );
    await at('newer-preview').getByRole('button', { name: 'Show it' }).click();
    await at('read-error').waitFor();
    assert.equal(await tick('/garden/trees').isChecked(), false, 'the newer one was not read: the choice stays');
    await page.unroute(release);
    refusedWith(503);
    await at('newer-preview').getByRole('button', { name: 'Show it' }).click();
    await row('/garden/moss').waitFor(soon);
    assert.equal(await tick('/garden/trees').isChecked(), true, 'a fresh choice');
    await at('publish-button').filter({ hasText: 'Publish 6 pages…' }).waitFor();
    assert.equal(await at('newer-preview').count(), 0);
  });

  test('a newer preview while the confirmation is open: it cannot be confirmed any more', async () => {
    await at('publish-button').click();
    await at('confirm-publish').waitFor();
    await write('garden/moss.md', 'Somebody wrote something else.');
    await server.run(['preview'], folder);
    const dialog = page.getByRole('dialog');
    await dialog.getByTestId('newer-preview').waitFor(soon);
    assert.equal(await dialog.getByRole('button', { name: /^Publish/ }).isDisabled(), true);
    await dialog.getByRole('button', { name: 'Show it' }).click();
    await dialog.waitFor({ state: 'detached' });
    await at('publish-button').and(page.locator(':enabled')).waitFor(soon);
  });

  test('the first publication has no Undo: the version before it is empty', async () => {
    await publish();
    await page.locator('a[data-link="site-live"]').waitFor();
    assert.equal(
      (await page.request.get(await page.locator('a[data-link="site-live"]').getAttribute('href'))).status(),
      200,
    );
    assert.equal(await page.getByRole('button', { name: /Undo/ }).count(), 0);
  });

  test('a later one has one Undo, at the same place after a reload', async () => {
    await write('kitchen/soup.md', 'Extra lemon at the end.');
    await server.run(['preview'], folder);
    await at('preview-diff').filter({ hasText: '1 differs' }).waitFor(soon);
    await publish();
    await at('step-live').getByTestId('undo-button').waitFor();
    await page.reload();
    await at('step-live').getByTestId('undo-button').click();
    const dialog = at('make-live-dialog');
    await dialog.getByTestId('rollback-changes').waitFor();
    assert.match(await dialog.innerText(), /make version 2 live again\?/);
    assert.doesNotMatch(await dialog.innerText(), /offline/);
    await dialog.getByTestId('make-live-confirm').click();
    await page.locator('[data-testid="live-change-result"][data-state="succeeded"]').waitFor({ timeout: 60_000 });
  });

  test('live changed unnoticed: the server refuses what was confirmed for the version before', async () => {
    await at('publish-button').and(page.locator(':enabled')).waitFor(soon);
    const unnoticed = await late(page);
    await at('publish-button').click();
    await at('confirm-publish').waitFor();
    await server.run(['page', 'unpublish', 'herbs', '--expect', await liveNow(), '--yes'], folder);
    const live = await liveNow();
    await confirmPublish(page);
    await page.locator('[data-testid="publish-result"][data-state="failed"]').waitFor({ timeout: 60_000 });
    assert.equal(await liveNow(), live);
    await unnoticed();
  });

  test('an open page: when a newer preview is ready, it is taken off live only after that was shown', async () => {
    const button = page.locator('[data-action="drawer-unpublish"]');
    const moved = '---\nid: roses\npath: /garden/old-roses\ntitle: roses\n---\n\n# roses\n';
    await page.locator('[data-open-page="roses"]').click();
    await button.and(page.locator(':enabled')).waitFor(soon);
    await writeFile(path.join(folder, 'content/garden/roses.md'), moved);
    await server.run(['preview'], folder);
    await server.run(['publish', 'content/garden/roses.md', '--yes'], folder);
    await at('take-off-live-reason').filter({ hasText: 'A newer preview is ready' }).waitFor(soon);
    await at('compare-preview-changed').waitFor(soon);
    refusedWith(409);
    assert.equal(await button.isDisabled(), true);
    await page.getByRole('button', { name: 'Close page details' }).click();
    await at('newer-preview').getByRole('button', { name: 'Show it' }).click();
    await row('/garden/old-roses').waitFor(soon);
  });

  test('going back to the empty version is called what it is', async () => {
    await open('history');
    await at('all-list').locator('li button').last().click();
    await at('make-live-button').click();
    const dialog = at('make-live-dialog');
    await dialog.getByTestId('rollback-no-pages').filter({ hasText: 'No page will be live.' }).waitFor();
    assert.equal(await dialog.getByRole('heading').first().innerText(), 'Take the site offline?');
    const confirm = dialog.getByTestId('make-live-confirm');
    assert.equal(await confirm.innerText(), 'Take the site offline');
    await shoot('offline-question');
    await confirm.click();
    await at('live-change-version').waitFor({ timeout: 60_000 });
    await open('pages');
    await at('step-live').filter({ hasText: 'Nothing is live now' }).waitFor(soon);
    assert.equal(await page.locator('a[data-link="site-live"]').count(), 0);
    assert.equal(await at('undo-button').count(), 0);
  });

  test('so is taking the only page off live', async () => {
    await page.getByRole('button', { name: 'Select none' }).click();
    await tick('/kitchen/soup').check();
    await publish();
    await page.locator('[data-open-page="soup"]').click();
    await page.locator('[data-action="drawer-unpublish"]').and(page.locator(':enabled')).click();
    const dialog = at('unpublish-dialog');
    await dialog.getByTestId('unpublish-last').waitFor();
    assert.equal(await dialog.getByRole('heading').first().innerText(), 'Take the site offline?');
    await shoot('last-page');
    await dialog.getByTestId('unpublish-confirm').click();
    await page.getByRole('button', { name: 'Close page details' }).click();
    await at('step-live').filter({ hasText: 'Nothing is live now' }).waitFor({ timeout: 60_000 });
  });

  test('a slow answer: one question at a time', async () => {
    let [now, most] = [0, 0];
    await page.route(REFS, async (route) => {
      most = Math.max(most, (now += 1));
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      now -= 1;
      await route.continue();
    });
    await page.waitForTimeout(14_000);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    assert.equal(most, 1);
  });

  test('an open dashboard asks little: one small question every few seconds, none while it is hidden', async () => {
    await page.waitForTimeout(6_000); // what was done just now is noticed once
    const asked = [];
    page.on('request', (request) => request.url().includes('/api/') && asked.push(new URL(request.url()).pathname));
    await page.waitForTimeout(9_000);
    const small = asked.filter((url) => url === `/api/sites/${SITE}/refs`);
    const others = asked.filter((url) => !small.includes(url));
    assert.ok(small.length >= 1 && small.length <= 4, asked.join());
    assert.equal(new Set(others).size, others.length, `the check of the sources, once a minute: ${others.join()}`);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    asked.length = 0;
    await page.waitForTimeout(6_000);
    assert.deepEqual(asked, []);
  });

  test('the stations of the strip keep their words inside, at every width', async () => {
    const leaving = () =>
      page.evaluate(() => {
        const found = [];
        for (const station of document.querySelectorAll(
          '[data-testid="path-strip"] li, [data-testid="strip-action"]',
        )) {
          const box = station.getBoundingClientRect();
          for (const part of station.querySelectorAll('p, a, button, h3')) {
            if (part.textContent.trim() === '' || !part.checkVisibility()) continue;
            const range = document.createRange();
            range.selectNodeContents(part);
            const { left, right } = range.getBoundingClientRect();
            if (left < box.left || right > box.right) found.push(part.textContent);
          }
        }
        if (document.documentElement.scrollWidth > window.innerWidth) found.push('the page scrolls sideways');
        return found;
      });
    for (let width = 360; width <= 1440; width += 20) {
      await page.setViewportSize({ width, height: 900 });
      assert.deepEqual(await leaving(), [], `${width} pixels`);
    }
  });

  test('no error in the console on the way', () => assert.deepEqual(errors, []));
});
