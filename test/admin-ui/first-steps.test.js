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

describe('the first steps', { timeout: 300_000 }, () => {
  let server;
  let browser;
  let page;
  let folder;
  const errors = [];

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
  async function publish() {
    await at('publish-button').click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /^Publish \d+ pages?$/ })
      .click();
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

  test('a new preview loses nothing that was chosen: the ticks, the open folders, the search', async () => {
    await at('view-toggle').getByRole('button', { name: 'Tree' }).click();
    await page.getByRole('button', { name: 'Collapse all' }).click();
    await page.locator('tr[data-tree-key="folder:/garden"] button').first().click();
    await tick('/garden/trees').uncheck();
    assert.equal(await row('/kitchen/soup').count(), 0, 'closed');
    await write('garden/herbs.md', 'A sunny window is enough.');
    await server.run(['preview'], folder);
    await row('/garden/herbs').waitFor(soon);
    assert.equal(await tick('/garden/trees').isChecked(), false);
    assert.equal(await tick('/garden/herbs').isChecked(), true, 'a new page is offered like every other');
    assert.equal(await row('/kitchen/soup').count(), 0, 'still closed');
    await at('selection-kept').waitFor();
    await at('publish-button').filter({ hasText: 'Publish 4 pages…' }).waitFor();
  });

  test('a long list stays as long as it was read, and where it was scrolled', async () => {
    for (let number = 100; number < 180; number += 1) await write(`long/page-${number}.md`, 'One of many.');
    await server.run(['preview'], folder);
    await at('publish-button').filter({ hasText: 'Publish 84 pages…' }).waitFor(soon);
    await at('view-toggle').getByRole('button', { name: 'List' }).click();
    const rows = page.locator('tr[data-page]');
    await rows.nth(40).scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await rows.nth(60).waitFor();
    await page.evaluate(() => window.scrollTo(0, 1_500));
    await write('long/page-200.md', 'The last one.');
    await server.run(['preview'], folder);
    await at('publish-button').filter({ hasText: 'Publish 85 pages…' }).waitFor(soon);
    await rows.nth(60).waitFor();
    assert.equal(await page.evaluate(() => window.scrollY), 1_500);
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
    await at('preview-diff').filter({ hasText: '2 differ' }).waitFor(soon);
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

  test('going back to the empty version is called what it is, and Pages says what came of it', async () => {
    await open('history');
    await at('all-list').locator('li button').last().click();
    await at('make-live-offline').waitFor();
    await at('make-live-button').filter({ hasText: 'Take the site offline…' }).click();
    const dialog = at('make-live-dialog');
    await dialog.getByTestId('rollback-offline').waitFor();
    assert.equal(await dialog.getByRole('heading').first().innerText(), 'Take the site offline?');
    assert.equal(await dialog.getByTestId('make-live-confirm').innerText(), 'Take the site offline');
    await dialog.getByTestId('make-live-confirm').click();
    await at('live-change-version').filter({ hasText: 'The site went offline' }).waitFor({ timeout: 60_000 });
    await at('all-list').filter({ hasText: 'Took the site offline' }).waitFor();
    await open('pages');
    await at('step-live').filter({ hasText: 'Nothing is live now' }).waitFor();
    assert.equal(await page.locator('a[data-link="site-live"]').count(), 0);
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
