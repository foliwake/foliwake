// `foliwake dev --watch` in a headless browser: the page reloads by itself
// after CSS and JavaScript edits, shows an overlay for a broken file and
// clears it after the fix (no dev restart).
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { launchBrowser, openPage } from '../helpers/browser.js';
import { startDevServer } from '../../dist/server/server.js';
import { createWorkspace } from './helpers.js';

const OVERLAY = '[data-foliwake-dev-overlay]';

describe('dev --watch in the browser', () => {
  let workspace;
  let server;
  let origin;
  let browser;

  before(async () => {
    workspace = await createWorkspace();
    server = await startDevServer({ cwd: workspace.cwd, port: 0, log: () => {}, rescanIntervalMs: 200, liveReload: { debounceMs: 250, codePollingIntervalMs: 100 } });
    origin = `http://127.0.0.1:${server.address().port}`;
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await server?.stopped;
    await workspace?.remove();
  });

  // Opens a page and waits until its dev client is connected.
  // `ownStream`: a browser without shared workers, where each page follows a stream of its own.
  async function open(pathname, { ownStream = false } = {}) {
    const opened = await openPage(browser);
    if (ownStream) await opened.page.addInitScript(() => delete window.SharedWorker);
    await opened.page.goto(`${origin}${pathname}`, { waitUntil: 'load' });
    await opened.page.waitForFunction(() => window.__foliwakeDevConnected === true);
    await opened.page.evaluate(() => {
      window.__beforeReload = true;
    });
    return opened;
  }

  // Runs `edit` and waits for the page to reload and reconnect.
  async function editAndReload(page, edit) {
    const loaded = page.waitForEvent('load', { timeout: 10000 });
    await edit();
    await loaded;
    await page.waitForFunction(() => window.__foliwakeDevConnected === true);
    assert.equal(await page.evaluate(() => window.__beforeReload), undefined, 'the page was reloaded');
    await page.evaluate(() => {
      window.__beforeReload = true;
    });
  }

  // The change generation in a freshly rendered page (observable server state).
  async function pageGeneration() {
    const html = await (await fetch(`${origin}/`)).text();
    const match = /data-generation="(\d+)"/.exec(html);
    assert.ok(match, 'the dev client tag carries the page generation');
    return Number(match[1]);
  }

  // Waits until the server has flushed a change (generation increased).
  async function waitForGenerationAbove(previous) {
    const deadline = Date.now() + 10000;
    for (;;) {
      if ((await pageGeneration()) > previous) return;
      assert.ok(Date.now() < deadline, 'the server flushed the change');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  // Cuts the page's own event stream while the dev server keeps running: new
  // stream requests are refused (as if the network were down) and every open
  // socket is closed. The client notices and starts its reconnect backoff.
  // (The requests of a shared worker cannot be refused from here: dev-many-tabs-browser.test.js restarts the server.)
  async function disconnect(page) {
    await page.route('**/_dev/events', (route) => route.abort('internetdisconnected'));
    server.closeAllConnections();
    await page.waitForFunction(() => window.__foliwakeDevConnected === false, null, { timeout: 10000 });
  }

  async function reconnect(page) {
    await page.unroute('**/_dev/events');
  }

  test('disconnected, then a CSS edit, then reconnect: the new style appears without a manual refresh', async () => {
    const { context, page } = await open('/', { ownStream: true });
    try {
      await disconnect(page);
      const before = await pageGeneration();
      await workspace.write('styles/styles.css', `${'body { background-color: rgb(9, 8, 7); }'}\n`);
      await waitForGenerationAbove(before);
      assert.notEqual(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(9, 8, 7)', 'not applied while disconnected');
      const loaded = page.waitForEvent('load', { timeout: 20000 });
      await reconnect(page); // the client reconnects by itself (backoff); no page.reload()
      await loaded;
      await page.waitForFunction(() => window.__foliwakeDevConnected === true);
      assert.equal(await page.evaluate(() => window.__beforeReload), undefined, 'the page was reloaded by the client');
      assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(9, 8, 7)');
    } finally {
      await context.close();
    }
  });

  test('an error fixed while disconnected: after reconnecting the page reloads and the overlay is gone', async () => {
    const original = await workspace.read('components/components.json');
    const { context, page } = await open('/questions', { ownStream: true });
    try {
      await editAndReload(page, () => workspace.write('components/components.json', original.replace('"htmlContract"', '"htmlContract",')));
      await page.waitForSelector(OVERLAY);
      await disconnect(page);
      const before = await pageGeneration();
      await workspace.write('components/components.json', original);
      await waitForGenerationAbove(before);
      assert.ok(await page.$(OVERLAY), 'the overlay is still shown while disconnected');
      const loaded = page.waitForEvent('load', { timeout: 20000 });
      await reconnect(page);
      await loaded;
      await page.waitForFunction(() => window.__foliwakeDevConnected === true);
      assert.equal(await page.evaluate(() => window.__beforeReload), undefined, 'the page was reloaded by the client');
      assert.equal(await page.$(OVERLAY), null);
      await page.waitForSelector('[data-component="accordion"][data-component-status="ready"]');
    } finally {
      await workspace.write('components/components.json', original);
      await context.close();
    }
  });

  test('a CSS edit reloads the page with the new style', async () => {
    const { context, page } = await open('/');
    try {
      await editAndReload(page, () => workspace.write('styles/styles.css', `${'body { background-color: rgb(1, 2, 3); }'}\n`));
      assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(1, 2, 3)');
      assert.equal(await page.$(OVERLAY), null);
    } finally {
      await context.close();
    }
  });

  test('a JavaScript edit reloads the page with the new behaviour', async () => {
    const { context, page } = await open('/questions');
    try {
      await page.waitForSelector('[data-component="accordion"][data-component-status="ready"]');
      await editAndReload(page, () => workspace.replace('components/accordion/accordion.js', "const LABEL_EXPAND = 'Expand all';", "const LABEL_EXPAND = 'Open everything';"));
      await page.waitForSelector('[data-component="accordion"][data-component-status="ready"]');
      assert.equal(await page.textContent('.accordion-toggle-all'), 'Open everything');
    } finally {
      await context.close();
    }
  });

  test('a broken components.json shows the overlay; the fix clears it', async () => {
    const original = await workspace.read('components/components.json');
    const { context, page } = await open('/questions');
    try {
      await editAndReload(page, () => workspace.write('components/components.json', original.replace('"htmlContract": 2,', '"htmlContract": 2')));
      await page.waitForSelector(OVERLAY);
      const text = await page.textContent(OVERLAY);
      assert.match(text, /components\/components\.json/);
      assert.match(text, /Fix/);
      await editAndReload(page, () => workspace.write('components/components.json', original));
      await page.waitForSelector('[data-component="accordion"][data-component-status="ready"]');
      assert.equal(await page.$(OVERLAY), null);
    } finally {
      await context.close();
    }
  });

  test('a JavaScript syntax error shows the file and line; the fix clears it', async () => {
    const file = 'components/accordion/accordion.js';
    const original = await workspace.read(file);
    const { context, page } = await open('/questions');
    try {
      await editAndReload(page, () => workspace.write(file, `${original}\nexport const broken = ;\n`));
      await page.waitForSelector(`${OVERLAY} li[data-file="${file}"]`);
      assert.match(await page.textContent(OVERLAY), /accordion\.js:\d+:\d+ DEV_MODULE_SYNTAX: SyntaxError/);
      // The loader's own failure is listed too.
      await page.waitForSelector(`${OVERLAY} li[data-file="components/accordion"]`);
      await editAndReload(page, () => workspace.write(file, original));
      await page.waitForSelector('[data-component="accordion"][data-component-status="ready"]');
      assert.equal(await page.$(OVERLAY), null);
    } finally {
      await context.close();
    }
  });
});
