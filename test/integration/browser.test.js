// End-to-end through the real local server in a headless browser.
// Covers AC1: useful HTML without JavaScript, enhancement with JavaScript.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { launchBrowser, openPage } from '../helpers/browser.js';
import { createWorkspace, startServer } from './helpers.js';

describe('browser end to end', () => {
  let workspace;
  let app;
  let browser;

  before(async () => {
    workspace = await createWorkspace();
    app = await startServer(workspace);
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    await app?.close();
    await workspace?.remove();
  });

  test('without JavaScript the home page has its text, link and image', async () => {
    const { context, page } = await openPage(browser, { javaScriptEnabled: false });
    try {
      await page.goto(`${app.origin}/`, { waitUntil: 'load' });
      assert.equal(await page.textContent('h1'), 'Welcome');
      assert.equal(await page.getAttribute('main p a', 'href'), '/questions');
      assert.equal(await page.textContent('.hero > [data-field="title"]'), 'Learn at your own pace');
      const image = await page.$eval('.hero > img', (img) => ({ alt: img.alt, width: img.naturalWidth }));
      assert.equal(image.alt, 'A road through the countryside');
      assert.ok(image.width > 0, 'image loaded');
      assert.equal(await page.$('[data-component-status]'), null);
    } finally {
      await context.close();
    }
  });

  test('without JavaScript the accordion still opens natively', async () => {
    const { context, page } = await openPage(browser, { javaScriptEnabled: false });
    try {
      await page.goto(`${app.origin}/questions`, { waitUntil: 'load' });
      assert.equal(await page.$('.accordion-toggle-all'), null);
      const answer = page.locator('details >> nth=0').locator('[data-field="answer"]');
      assert.equal(await answer.isVisible(), false);
      await page.click('details >> nth=0 >> summary');
      assert.equal(await answer.isVisible(), true);
    } finally {
      await context.close();
    }
  });

  test('with JavaScript the hero loads CSS only and the accordion is enhanced', async () => {
    const { context, page, requests } = await openPage(browser);
    try {
      await page.goto(`${app.origin}/`, { waitUntil: 'networkidle' });
      await page.waitForSelector('[data-component="hero"][data-component-status="ready"]');
      const paths = requests.map((url) => new URL(url).pathname);
      assert.ok(paths.includes('/components/hero/hero.css'), paths.join(', '));
      assert.ok(!paths.includes('/components/hero/hero.js'), 'no hero.js request');

      await page.goto(`${app.origin}/questions`, { waitUntil: 'networkidle' });
      await page.waitForSelector('[data-component="accordion"][data-component-status="ready"]');
      const button = page.locator('.accordion-toggle-all');
      assert.equal(await button.textContent(), 'Expand all');
      await button.click();
      assert.equal(await page.locator('details[open]').count(), 2);
      assert.equal(await button.textContent(), 'Collapse all');
    } finally {
      await context.close();
    }
  });

  test('a JavaScript edit is picked up after a refresh', async () => {
    await workspace.replace('components/accordion/accordion.js', "const LABEL_EXPAND = 'Expand all';", "const LABEL_EXPAND = 'Open everything';");
    const { context, page } = await openPage(browser);
    try {
      await page.goto(`${app.origin}/questions`, { waitUntil: 'networkidle' });
      await page.waitForSelector('[data-component="accordion"][data-component-status="ready"]');
      assert.equal(await page.textContent('.accordion-toggle-all'), 'Open everything');
    } finally {
      await context.close();
      await workspace.replace('components/accordion/accordion.js', "const LABEL_EXPAND = 'Open everything';", "const LABEL_EXPAND = 'Expand all';");
    }
  });

  test('the multi-component help page initializes each root independently', async () => {
    const { context, page, requests } = await openPage(browser);
    try {
      await page.goto(`${app.origin}/help`, { waitUntil: 'networkidle' });
      await page.waitForFunction(() =>
        [...document.querySelectorAll('[data-component]')].every((root) => root.dataset.componentStatus === 'ready'));
      assert.equal(await page.locator('[data-component]').count(), 3);
      assert.equal(requests.filter((url) => url.endsWith('/components/accordion/accordion.js')).length, 1);
      await page.locator('.accordion-toggle-all').first().click();
      const openPerRoot = await page.$$eval('[data-component="accordion"]', (roots) =>
        roots.map((root) => root.querySelectorAll('details[open]').length));
      assert.deepEqual(openPerRoot, [1, 0]);
    } finally {
      await context.close();
    }
  });
});
