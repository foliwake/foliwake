// Catalog pictures in the storage graph, in Chrome against a real `foliwake admin` and a real published site: one card
// for a version and its private original, what the release bound beside what the catalog says now, a replaced picture in
// the comparison, a missing original and uses record in red with what that means, on a wide window and on a phone, light
// and dark. FOLIWAKE_SHOTS=<folder> keeps screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { SITE, graphItemsSite } from '../core/graph-items-site.js';
import { launchBrowser } from '../helpers/browser.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
const WIDE = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const VIEWS = [
  ['1280-light', WIDE, 'light'],
  ['1280-dark', WIDE, 'dark'],
  ['390-light', PHONE, 'light'],
  ['390-dark', PHONE, 'dark'],
];

describe('catalog pictures in the storage graph', { timeout: 280_000 }, () => {
  let site;
  let admin;
  let browser;
  const problems = [];
  const views = {};

  async function open(viewport, colorScheme) {
    const context = await browser.newContext({ viewport, colorScheme, hasTouch: viewport === PHONE });
    const page = await context.newPage();
    page.on('console', (m) => m.type() === 'error' && problems.push(`${m.text()} ${m.location().url}`));
    page.on('pageerror', (error) => problems.push(String(error)));
    await signInBrowser(page, admin);
    await page.getByTestId('pages-panel').waitFor();
    return page;
  }

  async function shot(name, page) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await page.waitForTimeout(300); // focus and drawer transitions
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }

  /** Opens the graph of `pages` and waits for a fresh answer. */
  async function show(page, pages, more = '') {
    const hash = `#/sites/${SITE}/pages?graph=${pages}${more}`;
    await page.evaluate((to) => (window.location.hash = to), hash);
    const settled = page.locator('[data-testid="graph-sheet"][aria-busy="false"]');
    await settled.waitFor();
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('sites.storageGraph') && r.status() === 200),
      page.getByRole('button', { name: 'Check again' }).click(),
    ]);
    await settled.waitFor();
    await page.locator('[data-card]').first().waitFor();
  }

  const card = (page, item, n) => page.locator(`[data-card="item:${item.id}@${n}"]`);
  const usesCards = (page) => page.locator('[data-card][data-kind="asset-uses"]');
  const panel = (page) => page.getByTestId('graph-panel');
  /** Selects a card as a person with a keyboard does, wherever the canvas stands. */
  const select = async (page, one) => {
    await one.focus();
    await page.keyboard.press('Enter');
    await panel(page).waitFor();
  };
  const closePanel = async (page) => {
    const drawer = page.getByTestId('graph-drawer');
    if ((await drawer.count()) > 0) await page.keyboard.press('Escape');
    await drawer.waitFor({ state: 'detached' });
  };

  before(async () => {
    site = await graphItemsSite();
    admin = await startAdmin(site.project.file);
    browser = await launchBrowser();
    for (const [name, viewport, scheme] of VIEWS) views[name] = await open(viewport, scheme);
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await site?.close();
  });

  test('a picture two pages share is one card, with a line from each; its panel tells then from now', async () => {
    const page = views['1280-light'];
    const { harbour, dunes } = site.items;
    await show(page, 'home,boats,charts');
    assert.equal(await page.locator('[data-card][data-kind="item"]').count(), 4);
    assert.equal(await page.locator('[data-card][data-kind="original"]').count(), 0, 'an original is in its card');
    assert.match(await card(page, dunes, 1).innerText(), /version 1[\s\S]*museum\/dunes[\s\S]*Original: present/);
    await select(page, card(page, harbour, 1));
    assert.match(await page.getByTestId('item-bound').innerText(), /asset:museum\/harbour[\s\S]*1 · PNG/);
    assert.match(await page.getByTestId('item-now').innerText(), /The harbour[\s\S]*museum\/old-harbour/);
    assert.match(await page.getByTestId('item-now-text').innerText(), /Version 2 is current/);
    assert.match(await page.getByTestId('kept-by').innerText(), /The live version/);
    assert.match(await panel(page).locator('[data-key]').innerText(), /private\/[0-9a-f]{64}\.png/);
    const named = (n) => page.getByRole('button', { name: `Catalog picture · version ${n}: museum/harbour` });
    for (const n of [1, 2]) assert.equal(await named(n).count(), 1, 'the name tells the two versions apart');
    await select(page, page.locator('[data-card="page:boats"]'));
    const used = page.getByTestId('graph-uses').getByRole('button', { name: /museum\/harbour version 1/ });
    assert.equal(await used.count(), 1);
    for (const [name, view] of Object.entries(views)) {
      await show(view, 'home,boats,charts');
      await shot(`01-graph-${name}`, view);
      await select(view, card(view, harbour, 1));
      await shot(`02-picture-${name}`, view);
      await closePanel(view);
    }
  });

  test('a replaced picture in the comparison: both versions, each naming the other', async () => {
    const { harbour } = site.items;
    for (const [name, view] of Object.entries(views)) {
      await show(view, 'home', '&diff=1');
      assert.equal(await card(view, harbour, 2).locator('[data-change="added"]').count(), 1);
      assert.equal(await card(view, harbour, 1).locator('[data-change="removed"]').count(), 1);
      await select(view, card(view, harbour, 2));
      assert.match(await panel(view).innerText(), /Used here before: version 1 of this picture/);
      await shot(`03-compared-${name}`, view);
      await closePanel(view);
    }
    const page = views['1280-light'];
    await select(page, page.locator('[data-card="entry:home"]'));
    assert.match(await panel(page).innerText(), /Its pictures from the media catalog changed/);
  });

  /** The answer as if the page showed six pictures: copies of its one, the second without its original. */
  function withSix(graph) {
    const isPicture = ({ kind, roles }) => kind === 'item' || roles?.includes('original');
    const [item, original] = graph.nodes.filter(isPicture);
    const add = (from, to, kind) => graph.edges.push({ id: `${from}→${to}#${kind}`, from, to, kind });
    for (let i = 1; i < 6; i += 1) {
      const id = `as_${String(i).padStart(20, '0')}`;
      const key = `private/${String(i).repeat(64)}.png`;
      const now = { ...item.item.now, title: `Picture ${i}`, path: `museum/${i}` };
      const copy = { ...item, id: `item:${id}@1`, item: { ...item.item, id, now }, names: [`asset:museum/${i}`] };
      const broken = i === 1 ? { presence: 'missing', size: null, problems: [{ code: 'OBJECT_MISSING' }] } : {};
      graph.nodes.push(copy, { ...original, id: `object:${key}`, key, ...broken });
      add('entry:charts', copy.id, 'binds');
      add(copy.id, `object:${key}`, 'original');
    }
    return graph;
  }

  test('six pictures share a card, whose panel says everything of each beside its name', async () => {
    const url = '**/api/rpc/sites.storageGraph**';
    for (const [name, view] of Object.entries(views)) {
      const [response] = await Promise.all([
        view.waitForResponse((r) => r.url().includes('sites.storageGraph') && r.status() === 200),
        show(view, 'charts'),
      ]);
      const json = await response.json();
      withSix((Array.isArray(json) ? json[0] : json).result.data);
      await view.route(url, (route) => route.fulfill({ json }));
      await show(view, 'charts');
      await select(view, view.locator('[data-card][data-kind="item"]'));
      const pictures = panel(view).locator('[data-picture]');
      assert.equal(await pictures.count(), 6);
      const first = await pictures.first().innerText();
      assert.match(first, /museum\/1 version 1[\s\S]*Original: missing[\s\S]*replace the picture on the Media page/);
      assert.match(first, /Open in Media[\s\S]*private\/1{64}/);
      assert.doesNotMatch(await pictures.nth(1).innerText(), /missing|new preview/);
      await shot(`06-many-pictures-${name}`, view);
      await closePanel(view);
      await view.unroute(url);
    }
  });

  test('from the panel to the picture in Media', async () => {
    const page = views['1280-light'];
    await show(page, 'boats');
    await select(page, card(page, site.items.dunes, 1));
    await panel(page).getByRole('link', { name: 'Open in Media' }).click();
    await page.getByTestId('media-drawer').getByText('museum/dunes').first().waitFor();
  });

  test('an original and a uses record that are gone: red, and what that means', async () => {
    const page = views['1280-light'];
    const { night } = site.items;
    site.remove(`private/${night.versions[0].sha256}.png`);
    await show(page, 'charts');
    await select(page, usesCards(page));
    const usesKey = await panel(page).locator('[data-key]').getAttribute('data-key');
    site.remove(usesKey);
    for (const [name, view] of Object.entries(views)) {
      await show(view, 'charts');
      await view.getByRole('checkbox', { name: 'Only problems (2)' }).waitFor();
      assert.equal(await card(view, night, 1).getAttribute('data-state'), 'missing');
      assert.equal(await usesCards(view).getAttribute('data-state'), 'missing');
      await select(view, usesCards(view));
      assert.match(
        await panel(view).innerText(),
        /copies in this release are present[\s\S]*cannot be published before a new preview/,
      );
      await shot(`04-uses-missing-${name}`, view);
      await closePanel(view);
      await select(view, card(view, night, 1));
      assert.match(
        await panel(view).innerText(),
        /cannot be published before a new preview[\s\S]*replace the picture on the Media page/,
      );
      await shot(`05-original-missing-${name}`, view);
      await closePanel(view);
      const wide = await view.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(wide <= 0, `${name}: no sideways scroll`);
    }
  });

  test('no console error on the way', () => assert.deepEqual(problems, []));
});
