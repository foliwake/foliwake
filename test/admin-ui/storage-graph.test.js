// The storage graph in the dashboard, in Chrome against a real `foliwake admin` and a real published site: choosing up
// to five pages, the drawing with its lines, a missing file, the side panel, only problems, older and newer versions,
// the comparison, the phone, and what loads when. FOLIWAKE_SHOTS=<folder> keeps screenshots of every state.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { signIn, signInBrowser } from '../admin/helpers.js';
import { launchBrowser } from '../helpers/browser.js';
import { s3Environment } from '../store/helpers.js';
import { realGraphSite } from './real-graph-site.js';

const env = await s3Environment();
const SHOTS = process.env.FOLIWAKE_SHOTS;
const WIDE = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
const TITLES = ['Tidewater Museum', 'Boats and models', 'Sea charts', 'Plan your visit', 'School groups'];

describe('storage graph', { skip: env.skip, timeout: 240_000 }, () => {
  let site;
  let browser;
  let page;
  const seen = { console: [], scripts: [], outside: [] };

  async function open(viewport, colorScheme = 'light') {
    const context = await browser.newContext({ viewport, colorScheme, hasTouch: viewport === PHONE });
    const opened = await context.newPage();
    await opened.addInitScript(() => {
      window.csp = [];
      document.addEventListener('securitypolicyviolation', (e) =>
        window.csp.push(`${e.violatedDirective} ${e.blockedURI}`),
      );
    });
    opened.on('console', (m) => ['error', 'warning'].includes(m.type()) && seen.console.push(m.text()));
    opened.on('pageerror', (e) => seen.console.push(String(e)));
    opened.on('request', (r) => {
      if (r.resourceType() === 'script') seen.scripts.push(new URL(r.url()).pathname);
      if (!r.url().startsWith(site.admin.origin)) seen.outside.push(r.url());
    });
    await signInBrowser(opened, site.admin);
    await opened.getByTestId('pages-panel').waitFor();
    return opened;
  }

  async function shot(name, of = page) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await of.waitForTimeout(250); // hover and focus transitions
    await of.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }

  /** The copies of the harbour picture: the one image three of the first four pages share. */
  const harbour = () => page.locator('[data-card][data-kind="image-copy"]', { hasText: 'Used by 3 pages here' });
  const card = (name, of = page) => of.locator('[data-card]', { hasText: name });
  const pageCard = (title, of = page) => card(title, of).and(of.locator('[data-kind="page"]'));
  const settled = async (of = page) => {
    await of.locator('[data-testid="graph-sheet"][aria-busy="false"]').waitFor();
    await of.locator('[data-card]').first().waitFor();
  };
  /** Does `act` and waits for the graph it asks for. */
  const reading = async (act, of = page) => {
    const answered = of.waitForResponse((r) => r.url().includes('sites.storageGraph') && r.status() === 200);
    await act();
    await answered;
    await settled(of);
  };
  const go = (hash, of = page) => reading(() => of.evaluate((to) => (window.location.hash = to), hash), of);
  const graphOf = (pages, more = '') => `#/sites/${site.site}/pages?graph=${pages}${more}`;

  before(async () => {
    assert.equal(env.unreachable, null);
    site = await realGraphSite();
    browser = await launchBrowser();
    page = await open(WIDE);
  });
  after(async () => {
    await browser?.close();
    await site?.close();
  });

  test('choose pages: up to five, Clear, and the graph library is not loaded yet', async () => {
    await page.getByTestId('graph-pick-start').waitFor();
    await shot('00-pages-light');
    await page.getByTestId('graph-pick-start').click();
    const list = page.getByTestId('pages-panel');
    await list.getByTestId('view-toggle').getByRole('button', { name: 'List' }).click();
    const bar = page.getByTestId('graph-pick-bar');
    assert.match(await bar.innerText(), /0 of 5 pages selected/);
    assert.equal(await bar.getByRole('button', { name: 'Show storage graph' }).isDisabled(), true);
    const tick = (title) => page.getByRole('checkbox', { name: `Select ${title} for the storage graph` });
    for (const title of TITLES.slice(0, 3)) await tick(title).check();
    await bar.getByText('3 of 5 pages selected').waitFor();
    await shot('01-pages-3-selected-light');
    for (const title of TITLES.slice(3)) await tick(title).check();
    await bar.getByText('5 of 5 pages selected').waitFor();
    const others = page.locator('tr[data-page] input[type="checkbox"]:not(:checked)');
    for (const box of await others.all()) assert.equal(await box.isDisabled(), true, 'the others cannot be ticked');
    await bar.getByRole('button', { name: 'Clear' }).click();
    await bar.getByText('0 of 5 pages selected').waitFor();
    for (const title of TITLES.slice(0, 4)) await tick(title).check();
    assert.ok(!seen.scripts.some((file) => file.includes('StorageGraph')), 'loaded only when opened');
    await bar.getByTestId('show-storage-graph').click();
    await settled();
    assert.ok(seen.scripts.some((file) => file.includes('StorageGraph')));
  });

  // Invariant: looking at the graph never changes what is selected for publication.
  test('publication: what was excluded stays excluded through the graph, by the link, Back and Cancel', async () => {
    const own = await open(WIDE);
    const list = own.getByTestId('pages-panel');
    const button = own.getByTestId('publish-button');
    await button.filter({ hasText: 'Publish 4 pages…' }).waitFor();
    await list.getByTestId('view-toggle').getByRole('button', { name: 'Tree' }).click();
    const tick = (name) => own.getByRole('checkbox', { name, exact: true });
    await list
      .getByRole('row', { name: /collection/ })
      .getByRole('checkbox')
      .uncheck();
    await list.getByTestId('view-toggle').getByRole('button', { name: 'List' }).click();
    await tick('Select School groups').uncheck();
    const same = async (when) => {
      await own.getByTestId('count-line').waitFor();
      await own.waitForTimeout(500); // the release view is read, and what it changes is drawn
      assert.equal(await button.innerText(), 'Publish 1 page…', when);
      await button.click();
      const dialog = own.getByRole('dialog', { name: 'Publish 1 page?' });
      const text = await dialog.getByTestId('confirm-publish').innerText();
      assert.match(text, /Plan your visit/, when);
      assert.doesNotMatch(text, /School groups|Sea charts|Boats and models/, `${when}: an excluded page`);
      await dialog.locator('[data-cancel]').click();
      await dialog.waitFor({ state: 'hidden' });
    };
    const bar = own.getByTestId('graph-pick-bar');
    const note = own.getByTestId('strip-action').getByText(/choosing pages for the storage graph/);
    /** The ticks are those of the graph: Publish waits, and says why. */
    const publishWaits = async (when) => {
      await bar.waitFor();
      await note.waitFor();
      assert.equal(await button.innerText(), 'Publish 1 page…', when);
      assert.equal(await button.isDisabled(), true, `${when}: Publish waits`);
    };
    const throughTheGraph = async (when, comeBack) => {
      await own.getByTestId('graph-pick-start').click();
      await publishWaits(`${when}, choosing`);
      await own.getByRole('checkbox', { name: 'Select School groups for the storage graph' }).check();
      await own.getByTestId('show-storage-graph').click();
      await settled(own);
      await comeBack();
      await publishWaits(when);
      await bar.getByRole('button', { name: 'Cancel' }).click();
      await note.waitFor({ state: 'hidden' });
      await same(`${when}, after Cancel`);
    };
    await same('before');
    await shot('12-publication-before-light', own);
    await throughTheGraph('by the link', () => own.getByRole('link', { name: '← Pages' }).click());
    await throughTheGraph('by Back', () => own.goBack());
    await tick('Select School groups').waitFor();
    assert.equal(await tick('Select School groups').isChecked(), false);
    assert.equal(await tick('Select Sea charts').isChecked(), false);
    assert.equal(await tick('Select Plan your visit').isChecked(), true);
    await shot('13-publication-after-light', own);
    await own.context().close();
  });

  test('the drawing: every stored object once, with a line from every page that uses it', async () => {
    for (const title of TITLES.slice(0, 4)) assert.equal(await pageCard(title).count(), 1, title);
    await harbour().click();
    const users = page.getByTestId('used-by').locator('li');
    assert.equal(await users.count(), 3, 'the harbour picture is on three pages');
    await page.locator('.graph-line-near').nth(5).waitFor({ state: 'attached' });
    assert.equal(await page.locator('.graph-line-near').count(), 6, 'to three records and on to their pages');
    assert.match(
      await page.getByTestId('kept-by').innerText(),
      /The live version[\s\S]*The current preview[\s\S]*earlier version/,
    );
    assert.equal(await page.locator('[data-state="missing"]').count(), 0);
    const inside = await page.locator('[data-card]').first().boundingBox();
    assert.ok(inside.width > 150 && inside.height > 40, 'cards are drawn at a readable size');
    await shot('02-graph-shared-copies-light');
  });

  test('a missing file: red, with an x and the word; found again under Only problems', async () => {
    await harbour().click();
    const key = await page.getByTestId('graph-panel').locator('[data-key]').nth(1).getAttribute('data-key');
    await site.remove(key);
    await reading(() => page.getByRole('button', { name: 'Check again' }).click());
    const missing = page.locator('[data-card][data-state="missing"]');
    await missing.waitFor();
    assert.match(await missing.innerText(), /1 of \d+ copies missing/);
    assert.equal(await missing.locator('.lucide-circle-x').count(), 1);
    await missing.click();
    const first = page.getByTestId('graph-panel').locator('[data-key]').first();
    assert.equal(await first.getAttribute('data-key'), key, 'the missing one comes first');
    assert.match(await first.innerText(), /Missing/);
    await shot('03-graph-missing-light');
    await page.getByRole('checkbox', { name: 'Only problems (1)' }).check();
    assert.equal(await page.locator('[data-card][data-kind="body"]').count(), 0);
    assert.equal(await missing.count(), 1);
    assert.equal(await page.locator('[data-card][data-kind="page"]').count(), 3, 'and the pages that use it');
    await shot('04-graph-only-problems-light');
    await page.getByRole('checkbox', { name: 'Only problems (1)' }).uncheck();
  });

  test('older, newer and the comparison with the version before', async () => {
    await go(graphOf('boats,charts', '&diff=1'));
    const badge = (change) => page.locator(`[data-change="${change}"]`);
    await badge('added').first().waitFor();
    assert.ok((await badge('removed').count()) > 0, 'what only the version before used');
    assert.equal(await pageCard('Boats and models').count(), 1);
    await shot('05-graph-compare-light');
    assert.match(await page.getByTestId('graph-release').innerText(), /Live now/);
    assert.equal(await page.getByRole('button', { name: 'Newer' }).isDisabled(), true);
    await page.getByRole('button', { name: 'Older' }).click();
    await page.getByTestId('graph-release').filter({ hasText: 'Earlier version' }).waitFor();
    await settled();
    assert.match(page.url(), /at=sr_[0-9a-f]{32}/);
    await page.getByRole('button', { name: 'Newer' }).click();
    await page.getByTestId('graph-release').filter({ hasText: 'Live now' }).waitFor();
    await page.goBack();
    await page.getByTestId('graph-release').filter({ hasText: 'Earlier version' }).waitFor();
  });

  test('a shared picture lost one of its pages: named apart, with a dashed line, now and before', async () => {
    await go(graphOf('home,boats,charts', '&diff=1'));
    await page.locator('.graph-line-removed').first().waitFor({ state: 'attached' });
    const { now, before } = await page.evaluate(async () => {
      const cards = [...document.querySelectorAll('[data-card][data-kind="image-copy"]')];
      const listed = (id) => [...document.querySelectorAll(`[data-testid="${id}"] li span:first-child`)];
      for (const one of cards) {
        one.click();
        await new Promise((resolve) => setTimeout(resolve, 100));
        const texts = (id) => listed(id).map((span) => span.textContent);
        if (texts('used-by').length === 2) return { now: texts('used-by'), before: texts('used-by-before') };
      }
      return {};
    });
    assert.deepEqual(now?.sort(), ['Boats and models', 'Tidewater Museum']);
    assert.deepEqual(before, ['Sea charts']);
    await shot('14-graph-page-lost-light');
    await pageCard('Sea charts').click();
    const uses = (id) => page.getByTestId(id).locator('li');
    const images = (id) => uses(id).filter({ hasText: 'copies' }).count();
    assert.deepEqual([await images('graph-uses'), await images('graph-uses-before')], [1, 1]);
    await shot('15-graph-page-uses-light');
  });

  test('a slow answer: nothing of the old address stands under the new controls', async () => {
    await go(graphOf('charts'));
    const held = [];
    await page.route('**/api/rpc/sites.storageGraph**', async (route) => {
      await new Promise((resolve) => held.push(resolve));
      await route.continue();
    });
    const label = page.getByTestId('graph-release');
    const steps = [
      ['the preview', () => page.getByRole('button', { name: 'Preview' }).click(), /The current preview/],
      ['live again', () => page.getByRole('button', { name: 'Live', exact: true }).click(), /Live now/],
      ['compared', () => page.getByRole('checkbox', { name: 'Compare with the version before' }).click(), /Live now/],
      ['an older version', () => page.getByRole('button', { name: 'Older' }).click(), /Earlier version/],
      ['other pages', () => page.evaluate((to) => (window.location.hash = to), graphOf('boats')), /Live now/],
    ];
    for (const [what, act, then] of steps) {
      await act();
      await label.filter({ hasText: 'Reading…' }).waitFor({ timeout: 5000 });
      assert.equal(await page.locator('[data-card]').count(), 0, `${what}: no card of the old address`);
      assert.equal(await page.getByTestId('graph-panel').count(), 0, `${what}: no panel of it`);
      while (held.length === 0) await page.waitForTimeout(10);
      held.shift()();
      await label.filter({ hasText: then }).waitFor();
      await settled();
    }
    await page.unroute('**/api/rpc/sites.storageGraph**');
  });

  test('the first version has none before it; a page it lacks says so', async () => {
    await go(graphOf('boats', '&diff=1'));
    const older = page.getByRole('button', { name: 'Older' });
    for (let i = 0; i < 6 && (await older.isEnabled()); i += 1) await reading(() => older.click());
    await page.getByTestId('graph-notices').filter({ hasText: 'first version' }).waitFor();
    assert.equal(await page.locator('[data-kind="page"][data-state="absent"]').count(), 1);
    await shot('06-graph-first-version-light');
  });

  test('the preview, and a card opened with the keyboard', async () => {
    await go(graphOf('charts'));
    await page.getByRole('button', { name: 'Preview' }).click();
    await page.getByTestId('graph-release').filter({ hasText: 'The current preview' }).waitFor();
    await card('Markdown source').waitFor();
    assert.equal(
      await page.locator('[data-card].opacity-45').count(),
      0,
      'a card chosen in another graph dims nothing',
    );
    await pageCard('Sea charts').focus();
    await page.keyboard.press('Enter');
    assert.match(await page.getByTestId('graph-panel').innerText(), /\/collection\/charts/);
  });

  test('Tab reaches every card and brings it into view; the wheel moves, the buttons scale', async () => {
    const low = await open({ width: 1100, height: 560 });
    await go(graphOf('home,boats,charts,visit,school', '&diff=1'), low);
    const canvas = await low.getByTestId('graph-canvas').boundingBox();
    const boxOf = (one) => one.evaluate((node) => node.getBoundingClientRect().toJSON());
    const outside = (box) => box.top < canvas.y || box.bottom > canvas.y + canvas.height;
    const cards = low.locator('[data-card]');
    const total = await cards.count();
    const boxes = await Promise.all((await cards.all()).map(boxOf));
    assert.ok(boxes.some(outside), 'the drawing is taller than the canvas');
    await cards.first().focus();
    const reached = new Set();
    for (let i = 0; i < total; i += 1) {
      await low.keyboard.press('Tab');
      await low.waitForTimeout(60);
      const focused = low.locator('[data-card]:focus');
      if ((await focused.count()) === 0) break;
      reached.add(await focused.getAttribute('data-card'));
      const [box, frame] = [await boxOf(focused), await boxOf(low.getByTestId('graph-canvas'))];
      const visible = box.top >= frame.top && box.bottom <= frame.bottom && box.left >= frame.left;
      assert.ok(visible, `card ${i + 2} of ${total} has the focus and is seen`);
    }
    assert.equal(reached.size, total - 1, 'every card after the first');
    const place = () => low.locator('.react-flow__viewport').evaluate((node) => node.style.transform);
    const still = await place();
    await low.mouse.move(canvas.x + 300, canvas.y + 200);
    await low.mouse.wheel(0, -240);
    await low.waitForFunction((was) => document.querySelector('.react-flow__viewport').style.transform !== was, still);
    const scaleOf = (text) => Number(/scale\(([\d.]+)\)/.exec(text)[1]);
    const moved = await place();
    assert.equal(scaleOf(moved), scaleOf(still), 'the wheel moves');
    await low.locator('.react-flow__controls-zoomout').click();
    await low.waitForFunction((was) => document.querySelector('.react-flow__viewport').style.transform !== was, moved);
    await low.waitForTimeout(400);
    assert.ok(scaleOf(await place()) < scaleOf(moved), 'the button scales');
    assert.deepEqual(await low.evaluate(() => window.csp), []);
    await low.context().close();
  });

  test('dark, and on a phone', async () => {
    const dark = await open(WIDE, 'dark');
    await go(graphOf('home,boats,charts,visit', '&diff=1'), dark);
    await dark.locator('[data-card][data-state="missing"]').click();
    await shot('07-graph-dark', dark);
    for (const scheme of ['light', 'dark']) {
      const phone = await open(PHONE, scheme);
      await phone.getByTestId('graph-pick-start').click();
      await phone.locator('tr[data-page] input[type="checkbox"]').first().check();
      await shot(`08-phone-pages-${scheme}`, phone);
      await go(graphOf('home,boats,charts'), phone);
      const wide = await phone.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(wide <= PHONE.width, `no sideways scroll (${wide})`);
      await shot(`09-phone-graph-${scheme}`, phone);
      await pageCard('Boats and models', phone).click();
      await phone.getByTestId('graph-drawer').waitFor();
      await shot(`10-phone-page-${scheme}`, phone);
      const uses = phone.getByTestId('graph-uses');
      await uses.getByRole('button', { name: /copies missing/ }).click();
      await phone.getByTestId('used-by').waitFor();
      await shot(`11-phone-missing-${scheme}`, phone);
      await phone.context().close();
    }
    await dark.context().close();
  });

  test('a refusal is shown with a way on; developers are not offered the graph', async () => {
    await page.route('**/api/rpc/sites.storageGraph**', (route) => route.abort());
    await page.evaluate((to) => (window.location.hash = to), graphOf('school'));
    await page.getByTestId('graph-error').waitFor();
    await page.unroute('**/api/rpc/sites.storageGraph**');
    await page.getByRole('button', { name: 'Try again' }).click();
    await settled();
    const client = await signIn(site.admin);
    const input = encodeURIComponent(JSON.stringify({ site: site.site }));
    const access = (await client.get(`/api/rpc/sites.access?input=${input}`)).json.result.data;
    assert.equal(access.actions['storage.inspect'], true);
    const refused = { ...access, actions: { ...access.actions, 'storage.inspect': false } };
    await page.route('**/api/rpc/sites.access**', (route) => route.fulfill({ json: { result: { data: refused } } }));
    await page.goto(`${site.admin.origin}/#/sites/${site.site}/pages`);
    await page.reload();
    await page.getByTestId('count-line').waitFor();
    assert.equal(await page.getByTestId('graph-pick-start').count(), 0);
  });

  test('the page kept its own policy: no violation, nothing from outside, no console error', async () => {
    assert.deepEqual(await page.evaluate(() => window.csp), []);
    assert.deepEqual(seen.outside, []);
    assert.deepEqual(
      seen.console.filter((text) => !text.includes('ERR_FAILED')),
      [],
    );
  });
});
