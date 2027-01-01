// Invariant: the rows on screen, what was said about them, its resolution on the server and the confirmation are one
// publication decision: one site, one reviewed preview, one revision of the selection. In Chrome against a real
// `foliwake admin` and a real site, while another operator publishes, rolls back and previews, and while answers come
// late. What counts in the end is the list of pages the browser sends to be published.
// FOLIWAKE_SHOTS=<folder> keeps screenshots of the longest way.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { signInBrowser } from '../admin/helpers.js';
import { launchBrowser } from '../helpers/browser.js';
import { s3Environment } from '../store/helpers.js';
import { realGraphSite } from './real-graph-site.js';

const env = await s3Environment();
const SHOTS = process.env.FOLIWAKE_SHOTS;
const TITLES = { boats: 'Boats and models', charts: 'Sea charts', visit: 'Plan your visit', school: 'School groups' };

describe('one publication decision', { skip: env.skip, timeout: 300_000 }, () => {
  let site;
  let browser;
  let page;
  const errors = [];

  before(async () => {
    assert.equal(env.unreachable, null);
    site = await realGraphSite();
    browser = await launchBrowser();
  });
  after(async () => {
    await browser?.close();
    await site?.close();
  });

  /** A browser of its own on Pages, as a list; everything to publish is selected. */
  async function open(count = 4) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    page = await context.newPage();
    page.on('pageerror', (error) => errors.push(String(error)));
    await signInBrowser(page, site.admin);
    await view('List');
    await says(count, 'at first');
  }
  const button = () => page.getByTestId('publish-button');
  const view = (name) => page.getByTestId('view-toggle').getByRole('button', { name }).click();
  const tick = (id) => page.getByRole('checkbox', { name: `Select ${TITLES[id]}`, exact: true });
  const pause = (ms) => page.waitForTimeout(ms);
  const shot = async (name) => {
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };
  const checkNow = () => page.getByTestId('check-now').click();
  /** The line that offers a later preview, where something was chosen in the one on the screen. */
  const showNewer = () => page.getByTestId('newer-preview').getByRole('button', { name: 'Show it' }).click();

  /** The button offers `count` pages and can be pressed. */
  async function says(count, when) {
    const text = `Publish ${count} page${count === 1 ? '' : 's'}…`;
    for (let i = 0; i < 100; i += 1) {
      if ((await button().count()) === 1 && (await button().innerText()) === text && (await button().isEnabled()))
        return;
      await pause(100);
    }
    assert.equal((await button().count()) === 1 ? await button().innerText() : 'no button', text, when);
    assert.fail(`${when}: the button stays disabled`);
  }

  /** Confirms, and answers the pages the browser asked to publish; nothing goes live unless `really`. */
  async function confirmed({ really = false } = {}) {
    const dialog = page.getByRole('dialog');
    const publish = `**/api/sites/${site.site}/publish`;
    if (!really) await page.route(publish, (route) => route.fulfill({ status: 409, json: { error: 'stopped here' } }));
    const sent = page.waitForRequest((request) => request.url().endsWith('/publish') && request.method() === 'POST');
    await dialog.getByRole('button', { name: /^Publish \d+ pages?$/ }).click();
    const { pages } = (await sent).postDataJSON();
    await dialog.waitFor({ state: 'hidden' });
    await page.unroute(publish);
    return pages;
  }

  /** Holds the answers of `procedures`, of those `which` names; release() lets them go. */
  async function holding(procedures, which = () => true) {
    const held = [];
    let open = false;
    const urls = (url) => procedures.some((name) => url.pathname.endsWith(`/api/rpc/${name}`));
    await page.route(urls, async (route) => {
      const input = JSON.parse(new URL(route.request().url()).searchParams.get('input'));
      if (!open && which(input)) await new Promise((resolve) => held.push(resolve));
      await route.continue();
    });
    const arrived = async () => {
      for (let i = 0; i < 100 && held.length === 0; i += 1) await pause(50);
      assert.ok(held.length > 0, `${procedures.join()} was asked`);
    };
    const release = () => {
      open = true;
      held.splice(0).forEach((resolve) => resolve());
    };
    return { arrived, release };
  }

  const LATER = {
    'a page is excluded': async () => tick('visit').uncheck(),
    'everything is cleared and one page ticked': async () => {
      await page.getByRole('button', { name: 'Select none' }).click();
      await tick('school').check();
    },
  };
  for (const [what, act] of Object.entries(LATER)) {
    test(`${what} while the selection is being checked: the late answer opens nothing`, async () => {
      await open();
      const late = await holding(['channels.changes']);
      await button().click();
      await late.arrived();
      await act();
      late.release();
      await pause(700);
      assert.equal(await page.getByRole('dialog').count(), 0, 'no confirmation of what was said before');
      const expected = what === 'a page is excluded' ? ['boats', 'charts', 'school'] : ['school'];
      await says(expected.length, 'as said last');
      await button().click();
      assert.deepEqual(await confirmed(), expected);
      await page.context().close();
    });
  }

  test('a site problem forgets nothing, and nothing can be published while it lasts', async () => {
    await open();
    await tick('visit').uncheck();
    await says(3, 'one is excluded');
    const own = (url) => url.pathname === `/api/sites/${site.site}`;
    await page.route(own, async (route) => {
      const answer = await route.fetch();
      const problem = { code: 'CONFIG_INVALID', message: 'The storage is not configured.' };
      await route.fulfill({ response: answer, json: { ...(await answer.json()), problem } });
    });
    const again = async () => {
      await page.evaluate(() => (window.location.hash = '#/account'));
      await page.getByTestId('path-strip').waitFor({ state: 'detached' });
      await page.evaluate((id) => (window.location.hash = `#/sites/${id}/pages`), site.site);
      await page.getByTestId('path-strip').waitFor();
      await pause(700);
    };
    await again();
    const ready = (await button().count()) === 1 && (await button().isEnabled());
    assert.equal(ready, false, 'nothing to press while the site has a problem');
    await page.unroute(own);
    await again();
    await says(3, 'once it is repaired');
    await button().click();
    assert.deepEqual(await confirmed(), ['boats', 'charts', 'school']);
    await page.context().close();
  });

  test('excluded, published by another operator, rolled back, another screen: still excluded', async () => {
    const live = await site.elsewhere.live();
    await open();
    await tick('boats').uncheck();
    await says(3, 'one is excluded');
    await site.elsewhere.publish(['boats']);
    await checkNow();
    await tick('boats').waitFor({ state: 'detached' });
    await says(3, 'it went live elsewhere');
    await shot('16-publication-live-elsewhere-light');
    await site.elsewhere.rollBack(live);
    await checkNow();
    await tick('boats').waitFor();
    assert.equal(await tick('boats').isChecked(), false, 'to publish again, and still excluded');
    await shot('17-publication-rolled-back-light');
    await page.evaluate((id) => (window.location.hash = `#/sites/${id}/history`), site.site);
    await page.getByTestId('path-strip').waitFor({ state: 'detached' });
    await page.goBack();
    await says(3, 'after another screen');
    await button().click();
    await page.getByRole('dialog').waitFor();
    await pause(300);
    await shot('18-publication-confirm-light');
    assert.deepEqual(await confirmed({ really: true }), ['charts', 'school', 'visit']);
    await page.locator('[data-testid="publish-result"][data-state="succeeded"]').waitFor({ timeout: 60_000 });
    await button().filter({ hasText: 'Publish 0 pages…' }).waitFor();
    assert.equal(await tick('boats').isChecked(), false, 'and it is offered, unticked');
    await shot('19-publication-done-light');
    await site.elsewhere.rollBack(live);
    await page.context().close();
  });

  const ROWS = {
    tree: { procedure: 'pages.tree', show: () => view('Tree') },
    list: { procedure: 'pages.list', show: () => view('List') },
    search: {
      procedure: 'pages.search',
      isChosen: true,
      show: async () => {
        await page.getByLabel('Search pages').fill('a');
        await page.locator('tr[data-page]').first().waitFor();
      },
    },
  };
  let pages = 4;
  for (const [name, { procedure, show, isChosen = false }] of Object.entries(ROWS)) {
    test(`another preview while its ${name} is still read: no row of the old one can be ticked`, async () => {
      await open(pages);
      await show();
      await pause(500);
      const release = await site.elsewhere.previewWith(`${name}-model`);
      pages += 1;
      const late = await holding([procedure], (input) => input.preview === release);
      await checkNow();
      if (isChosen) await showNewer();
      await late.arrived();
      await pause(300);
      assert.equal(await page.locator('tr[data-page] input, tr[data-folder] input').count(), 0, 'no tick of the old');
      assert.equal(await page.locator('tr[data-page]').count(), 0, 'no row of the old preview');
      assert.equal(await button().isEnabled(), false, 'and nothing to publish unseen');
      late.release();
      await says(pages, 'the new preview is on screen');
      await button().click();
      assert.equal((await confirmed()).length, pages);
      await page.context().close();
    });
  }

  test('another preview while the selection is being checked: no confirmation of the old one', async () => {
    await open(pages);
    const late = await holding(['channels.changes']);
    await button().click();
    await late.arrived();
    await site.elsewhere.previewWith('late-model');
    pages += 1;
    await checkNow();
    await page.getByTestId('newer-preview').waitFor();
    late.release();
    await pause(700);
    assert.equal(await page.getByRole('dialog').count(), 0);
    await says(pages, 'the new preview: nothing is asked about the old one any more');
    await button().click();
    assert.equal((await confirmed()).length, pages);
    await page.context().close();
  });

  test('a late answer about the preview before the new one: it is dropped, and the exclusion stays', async () => {
    await open(pages);
    const url = `**/api/sites/${site.site}/release`;
    const old = { read: null, go: null };
    const letGo = new Promise((resolve) => (old.go = resolve));
    await page.route(url, async (route) => {
      if (old.read !== null) return route.continue();
      old.read = route.fetch();
      const response = await old.read;
      await letGo;
      await route.fulfill({ response });
    });
    await checkNow();
    for (let i = 0; i < 100 && old.read === null; i += 1) await pause(50);
    await old.read;
    await site.elsewhere.previewWith('newer-model');
    pages += 1;
    await checkNow();
    await says(pages, 'the new preview');
    await tick('visit').uncheck();
    await says(pages - 1, 'one is excluded');
    old.go();
    await pause(1500);
    await says(pages - 1, 'after the late answer');
    assert.equal(await tick('visit').isChecked(), false, 'still excluded');
    await button().click();
    assert.equal((await confirmed()).includes('visit'), false);
    await page.context().close();
  });

  test('no page error on the way', () => assert.deepEqual(errors, []));
});
