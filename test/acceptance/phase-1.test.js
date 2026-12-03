// The first end-to-end demo, automated: the real
// `foliwake dev` server on working files and a headless browser. No store needed.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { launchBrowser, openPage } from '../helpers/browser.js';
import { createAcceptanceEnv } from './helpers.js';

describe('dev server demo', () => {
  let acc;
  let dev;
  let origin;
  let browser;

  before(async () => {
    acc = await createAcceptanceEnv({ store: false });
    dev = await acc.start(['dev', '--port', '0'], ['Working files']);
    origin = dev.urls['Working files'].replace(/\/$/, '');
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    await dev?.stop();
    await acc?.dispose();
  });

  test('1. / and /questions open', async () => {
    for (const pathname of ['/', '/questions']) {
      const res = await fetch(origin + pathname);
      assert.equal(res.status, 200, pathname);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
  });

  test('2. a Markdown edit shows after refresh', async () => {
    await acc.workspace.replace('content/index.md', 'title: Learn at your own pace', 'title: Edited by the owner demo');
    assert.match(await (await fetch(`${origin}/`)).text(), /<h2 data-field="title">Edited by the owner demo<\/h2>/);
  });

  test('3. a CSS edit shows after refresh; the hero never requests hero.js', async () => {
    await acc.workspace.write('components/hero/hero.css', '.hero { outline: 3px solid rgb(255, 0, 0); }\n');
    const { context, page, requests } = await openPage(browser);
    try {
      await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
      await page.waitForSelector('.hero[data-component-status="ready"]');
      assert.equal(await page.$eval('.hero', (el) => getComputedStyle(el).outlineColor), 'rgb(255, 0, 0)');
      assert.ok(!requests.some((url) => url.endsWith('/hero.js')), requests.join('\n'));
    } finally {
      await context.close();
    }
  });

  test('4. a JS edit changes the accordion button after refresh', async () => {
    await acc.workspace.replace('components/accordion/accordion.js', "const LABEL_EXPAND = 'Expand all';", "const LABEL_EXPAND = 'Open every answer';");
    const { context, page } = await openPage(browser);
    try {
      await page.goto(`${origin}/questions`, { waitUntil: 'networkidle' });
      await page.waitForSelector('.accordion[data-component-status="ready"]');
      assert.equal(await page.textContent('.accordion-toggle-all'), 'Open every answer');
    } finally {
      await context.close();
    }
  });

  test('5. without JavaScript: text, link, image and native accordion work; no button', async () => {
    const { context, page } = await openPage(browser, { javaScriptEnabled: false });
    try {
      await page.goto(`${origin}/`, { waitUntil: 'load' });
      assert.equal(await page.textContent('h1'), 'Welcome');
      assert.equal(await page.getAttribute('main p a', 'href'), '/questions');
      assert.ok(await page.$eval('.hero > img', (img) => img.complete && img.naturalWidth > 0));
      await page.goto(`${origin}/questions`, { waitUntil: 'load' });
      assert.equal(await page.$('.accordion-toggle-all'), null);
      const answer = page.locator('details >> nth=0').locator('[data-field="answer"]');
      assert.equal(await answer.isVisible(), false);
      await page.click('details >> nth=0 >> summary');
      assert.equal(await answer.isVisible(), true);
    } finally {
      await context.close();
    }
  });

  test('6. an unknown hero field gives a diagnostics page, and `check` exits 1', async () => {
    await acc.workspace.replace('content/index.md', 'name: hero\n', 'name: hero\nsubtitle: x\n');
    try {
      const res = await fetch(`${origin}/`);
      assert.equal(res.status, 500);
      const html = await res.text();
      assert.match(html, /content\/index\.md:13:1/);
      assert.match(html, /COMPONENT_FIELD_UNKNOWN/);
      assert.match(html, /Fix: /);
      const check = await acc.cli('page', 'check');
      assert.equal(check.code, 1);
      assert.match(check.stdout, /^content\/index\.md:13:1 error COMPONENT_FIELD_UNKNOWN hero subtitle/m);
    } finally {
      await acc.workspace.replace('content/index.md', 'subtitle: x\n', '');
    }
  });

  test('7. /help has two accordions with independent buttons', async () => {
    const { context, page } = await openPage(browser);
    try {
      await page.goto(`${origin}/help`, { waitUntil: 'networkidle' });
      await page.waitForFunction(() => [...document.querySelectorAll('[data-component]')].every((r) => r.dataset.componentStatus === 'ready'));
      assert.equal(await page.locator('.accordion-toggle-all').count(), 2);
      await page.locator('.accordion-toggle-all').nth(1).click();
      const openPerRoot = await page.$$eval('.accordion', (roots) => roots.map((root) => root.querySelectorAll('details[open]').length));
      assert.deepEqual(openPerRoot, [0, 1]);
    } finally {
      await context.close();
    }
  });
});
