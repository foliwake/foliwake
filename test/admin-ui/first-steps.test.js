// The first ten minutes with the dashboard, in Chrome against a real `foliwake server` with a new data folder. One
// dashboard stays open from the empty server to the site that is taken offline, while the commands run in a terminal.
// Nothing is reloaded unless the test says so. The tests follow each other.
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
  /** The preview that was made last is on the screen of `tab`. */
  const showsPreview = async (tab) => {
    const shown = tab.getByTestId('preview-release').filter({ hasText: await releaseNow('preview') });
    await shown.waitFor({ ...soon, state: 'attached' });
  };
  const shoot = async (name) => SHOTS && page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  const confirmPublish = (tab) =>
    tab
      .getByRole('dialog')
      .getByRole('button', { name: /^Publish \d+ pages?$/ })
      .click();
  /** The tab does not learn by itself where the site is now, as when its look comes a moment later. */
  async function late(tab) {
    const { selected } = await (await tab.request.get(`${server.origin}/api/sites/${SITE}/refs`)).json();
    await tab.route(REFS, (route) => route.fulfill({ json: { refs: null, selected } }));
    return () => tab.unroute(REFS);
  }
  async function takeOffline(button) {
    await button.filter({ hasText: /[Tt]ake the site offline/ }).click();
    const dialog = at('make-live-dialog');
    await dialog.getByTestId('rollback-offline').waitFor();
    assert.equal(await dialog.getByRole('heading').first().innerText(), 'Take the site offline?');
    assert.equal(await dialog.getByTestId('make-live-confirm').innerText(), 'Take the site offline');
    await dialog.getByTestId('make-live-confirm').click();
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

  test('a site made in a terminal opens by itself: nothing is live, nothing leads to a 404', async () => {
    await server.run(['create', SITE, '--no-interactive']);
    folder = path.join(server.home, SITE);
    await server.run(['connect', '--create', SITE, '--server', server.origin, '--no-interactive'], folder);
    await at('step-live').waitFor(soon);
    await at('step-live').filter({ hasText: 'Nothing is live yet' }).waitFor();
    assert.equal(await at('step-live').locator('a').count(), 0);
    assert.doesNotMatch(await at('step-live').innerText(), /\d/, 'no version number');
  });

  test('connected and nothing sent: said once, as the next step and not as a problem', async () => {
    const empty = at('pages-empty');
    assert.match(await empty.innerText(), /still in your project folder[\s\S]*foliwake preview/);
    assert.equal(await at('needs-attention').count(), 0);
    assert.equal(await at('take-into-preview').count(), 0, 'no button that cannot work');
    assert.equal(await at('blocked-reasons').locator('li').count(), 0);
  });

  test('History and the list of sites do not call the empty version live', async () => {
    await open('history');
    await at('all-list').filter({ hasText: 'No pages yet' }).waitFor();
    assert.equal(await page.locator('li[data-live], [data-testid="version-stamp"]').count(), 0);
    assert.match(await at('version-event').innerText(), /nothing is live$/);
    await page.evaluate(() => (window.location.hash = '#/installation/sites'));
    await at('installation-sites').getByText('Never').waitFor();
    await open('pages');
  });

  test('the first preview shows up by itself; no word about a password, since nobody is asked for one', async () => {
    await write('garden/roses.md', 'Water them in the evening.');
    await write('garden/trees.md', 'Cut them in winter.');
    await write('kitchen/soup.md', 'Lemon at the end.');
    await server.run(['preview'], folder);
    await at('publish-button').filter({ hasText: 'Publish 4 pages…' }).waitFor(soon);
    assert.equal(await at('link-note').count(), 0);
    assert.doesNotMatch(await page.locator('main').innerText(), /password/i);
    const preview = await page.context().newPage();
    const answer = await preview.goto(await page.locator('a[data-link="site-preview"]').getAttribute('href'));
    assert.equal(answer.status(), 200, 'the signed-in reader is let in');
    await preview.close();
  });

  test('nothing chosen: a new preview shows by itself; its first look failed, and it is looked for again', async () => {
    const release = `**/api/sites/${SITE}/release`;
    let failed = 0;
    await page.route(release, (route) => {
      failed += 1;
      return route.fulfill({ status: 503, json: { error: { code: 'BUSY', message: 'Not now.' } } });
    });
    await write('garden/herbs.md', 'A sunny window is enough.');
    await server.run(['preview'], folder);
    while (failed === 0) await page.waitForTimeout(100);
    await page.unroute(release);
    await at('publish-button').filter({ hasText: 'Publish 5 pages…' }).waitFor(soon);
    assert.equal(await at('newer-preview').count(), 0);
    refusedWith(503);
  });

  test('something chosen: the screen stays on that preview, and one line offers the later one', async () => {
    await tick('/garden/trees').uncheck();
    await write('garden/trees.md', 'Cut them in spring instead.');
    await write('garden/moss.md', 'Leave it alone.');
    await server.run(['preview'], folder);
    await at('newer-preview').filter({ hasText: 'A newer preview is ready. Show it' }).waitFor(soon);
    assert.equal(await row('/garden/moss').count(), 0);
    assert.equal(await tick('/garden/trees').isChecked(), false);
    assert.equal(await at('publish-button').isDisabled(), true);
    await shoot('newer-preview');
    await at('newer-preview').getByRole('button', { name: 'Show it' }).click();
    await row('/garden/moss').waitFor(soon);
    assert.equal(await tick('/garden/trees').isChecked(), true, 'a fresh choice');
    await at('publish-button').filter({ hasText: 'Publish 6 pages…' }).waitFor();
    assert.equal(await at('newer-preview').count(), 0);
  });

  test('a page changed between the look and the click: nothing is published, and the same line is shown', async () => {
    const unnoticed = await late(page);
    const before = await liveNow();
    await at('publish-button').click();
    await at('confirm-publish').waitFor();
    await write('garden/moss.md', 'Somebody wrote something else.');
    await server.run(['preview'], folder);
    await confirmPublish(page);
    await at('newer-preview').waitFor({ timeout: 60_000 });
    assert.equal(await liveNow(), before);
    await shoot('refused-newer-preview');
    await unnoticed();
    await at('newer-preview').getByRole('button', { name: 'Show it' }).click();
    await at('publish-button').and(page.locator(':enabled')).waitFor(soon);
    assert.equal(await at('publish-result').count(), 0, 'the refusal went with it');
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
    await dialog.getByTestId('make-live-confirm').click();
    await page.locator('[data-testid="live-change-result"][data-state="succeeded"]').waitFor({ timeout: 60_000 });
  });

  test('two people: live changed by one closes the question of the other, and is not undone', async () => {
    const other = await dashboardPage(browser, server, errors);
    await other.getByTestId('step-live').waitFor();
    await write('kitchen/soup.md', 'No lemon.');
    await server.run(['preview'], folder);
    for (const tab of [page, other]) await showsPreview(tab);
    await at('publish-button').click();
    await at('confirm-publish').waitFor();
    await other.getByTestId('publish-button').click();
    await confirmPublish(other);
    await at('selection-error').filter({ hasText: 'The site was changed meanwhile' }).waitFor({ timeout: 60_000 });
    assert.equal(await page.getByRole('dialog').count(), 0);
    await shoot('live-moved');
    await at('step-live').getByTestId('undo-button').click();
    await at('make-live-dialog').getByTestId('rollback-changes').waitFor();
    await server.run(['release', 'rollback', '--yes'], folder);
    await at('live-moved').waitFor(soon);
    assert.equal(await at('make-live-dialog').count(), 0);
    await other.context().close();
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

  test('going back to the empty version is called what it is, and so is the Undo of coming back', async () => {
    await open('history');
    await at('all-list').locator('li button').last().click();
    await at('make-live-offline').waitFor();
    await takeOffline(at('make-live-button'));
    await at('live-change-version').filter({ hasText: 'The site went offline' }).waitFor({ timeout: 60_000 });
    await at('all-list').filter({ hasText: 'Took the site offline' }).waitFor();
    await at('history-undo')
      .filter({ hasText: /^Undo: make version \d+ live$/ })
      .click();
    await at('make-live-confirm').and(page.locator(':enabled')).click();
    await at('history-undo').filter({ hasText: 'Undo: take the site offline' }).waitFor({ timeout: 60_000 });
    await shoot('undo-offline');
    await takeOffline(at('history-undo'));
    await open('pages');
    await at('step-live').filter({ hasText: 'Nothing is live now' }).waitFor({ timeout: 60_000 });
    assert.equal(await page.locator('a[data-link="site-live"]').count(), 0);
  });

  test('taking the last page off live is called the same', async () => {
    await page.getByRole('button', { name: 'Select none' }).click();
    await tick('/kitchen/soup').check();
    await publish();
    await page.locator('[data-open-page="soup"]').click();
    const button = page.locator('[data-action="drawer-unpublish"]').filter({ hasText: 'Take the site offline…' });
    await button.waitFor(soon);
    await button.click();
    const dialog = at('unpublish-dialog');
    assert.equal(await dialog.getByRole('heading').first().innerText(), 'Take the site offline?');
    assert.match(await dialog.getByTestId('unpublish-last').innerText(), /is the only live page/);
    await shoot('last-page');
    await dialog.getByTestId('unpublish-confirm').click();
    await page.getByRole('button', { name: 'Close page details' }).click();
    await at('step-live').filter({ hasText: 'Nothing is live now' }).waitFor({ timeout: 60_000 });
    await at('live-change-result').filter({ hasText: 'The site is offline.' }).waitFor();
    await open('code');
    await at('live-count').filter({ hasText: 'Nothing is live now' }).waitFor();
    assert.equal(await at('live-card').getByRole('link', { name: 'Open live' }).count(), 0);
    await shoot('code-offline');
    await page.evaluate(() => (window.location.hash = '#/installation/sites'));
    await at('installation-sites').getByText('Nothing', { exact: true }).first().waitFor();
    assert.equal(await at('installation-sites').getByText('Never').count(), 0, 'live was changed');
    await open('pages');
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
    await page.unroute(REFS);
    assert.equal(most, 1);
  });

  test('an open dashboard asks little: one small question every few seconds, none while it is hidden', async () => {
    await page.waitForTimeout(6_000); // what was done just now is noticed once
    const asked = [];
    page.on('request', (request) => request.url().includes('/api/') && asked.push(new URL(request.url()).pathname));
    await page.waitForTimeout(9_000);
    assert.ok(asked.length >= 1 && asked.length <= 4, asked.join());
    assert.deepEqual([...new Set(asked)], [`/api/sites/${SITE}/refs`]);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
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
