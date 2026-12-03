import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useBrowser, stubAccordion } from './setup.js';
import { shell, F01_BODY, F02_BODY, F11_BODY, requestedPaths, waitForSettled, statuses } from './harness.js';

const ctx = useBrowser();

async function load(body, options) {
  const url = ctx.server.setPage('/page', shell(body, options));
  const opened = await ctx.open();
  await opened.page.goto(url);
  await waitForSettled(opened.page);
  await opened.page.waitForLoadState('networkidle');
  return { ...opened, url };
}

const sorted = (list) => [...list].sort();

test('F01: requests per §8.4, no hero.js, hero ready', async () => {
  const { page, requests, url } = await load(F01_BODY);
  assert.deepEqual(sorted(requestedPaths(requests, url)), sorted([
    '/styles/styles.css',
    '/scripts/components.js',
    '/components/components.json',
    '/components/hero/hero.css',
    '/media/images/road.jpg',
  ]));
  assert.deepEqual(await statuses(page), ['ready']);
  assert.equal(await page.locator('link[data-component-css="hero"]').count(), 1);
});

test('F02: requests per §8.4, accordion ready', async () => {
  const { page, requests, url } = await load(F02_BODY);
  assert.deepEqual(sorted(requestedPaths(requests, url)), sorted([
    '/styles/styles.css',
    '/scripts/components.js',
    '/components/components.json',
    '/components/accordion/accordion.css',
    '/components/accordion/accordion.js',
  ]));
  assert.deepEqual(await statuses(page), ['ready']);
});

test('F11: shared assets once, no image, two independent toggle buttons', async () => {
  const { page, requests, url } = await load(F11_BODY);
  const paths = requestedPaths(requests, url);
  assert.deepEqual(sorted(paths), sorted([
    '/styles/styles.css',
    '/scripts/components.js',
    '/components/components.json',
    '/components/hero/hero.css',
    '/components/accordion/accordion.css',
    '/components/accordion/accordion.js',
  ]));
  assert.ok(!paths.some((p) => p.startsWith('/media/')), 'no image request');
  assert.ok(!paths.includes('/components/hero/hero.js'), 'no hero.js');
  assert.deepEqual(await statuses(page), ['ready', 'ready', 'ready']);
  assert.equal(await page.locator('link[data-component-css]').count(), 2);

  const accordions = page.locator('[data-component="accordion"]');
  assert.equal(await accordions.count(), 2);
  for (let i = 0; i < 2; i += 1) {
    assert.equal(await accordions.nth(i).locator(':scope > button.accordion-toggle-all').count(), 1);
  }
  const openStates = () => page.$$eval('[data-component="accordion"]', (roots) =>
    roots.map((r) => [...r.querySelectorAll('details')].map((d) => d.open)));

  await accordions.nth(0).locator('button.accordion-toggle-all').click();
  assert.deepEqual(await openStates(), [[true], [false]]);
  await accordions.nth(1).locator('button.accordion-toggle-all').click();
  assert.deepEqual(await openStates(), [[true], [true]]);
  await accordions.nth(0).locator('button.accordion-toggle-all').click();
  assert.deepEqual(await openStates(), [[false], [true]]);
});

test('F11: init is called exactly twice, once per accordion root', async () => {
  await stubAccordion(ctx.server);
  const { page } = await load(F11_BODY);
  assert.equal(await page.evaluate(() => window.__initCalls), 2);
  assert.deepEqual(await statuses(page), ['ready', 'ready', 'ready']);
});

test('loader included twice (same URL and a second URL): one init per root, assets once', async () => {
  await stubAccordion(ctx.server);
  const { page, requests, url } = await load(F11_BODY, {
    scripts: ['/scripts/components.js', '/scripts/components.js', '/scripts/components.js?copy=2'],
  });
  assert.equal(await page.evaluate(() => window.__initCalls), 2);
  assert.equal(await page.locator('button.accordion-toggle-all').count(), 2);
  const paths = requestedPaths(requests, url);
  const count = (p) => paths.filter((x) => x === p).length;
  assert.equal(count('/scripts/components.js?copy=2'), 1, 'second copy really loaded');
  assert.equal(count('/components/components.json'), 1);
  assert.equal(count('/components/accordion/accordion.js'), 1);
  assert.equal(count('/components/accordion/accordion.css'), 1);
  assert.equal(count('/components/hero/hero.css'), 1);
  assert.equal(await page.locator('link[data-component-css]').count(), 2);
  assert.deepEqual(await statuses(page), ['ready', 'ready', 'ready']);
});
