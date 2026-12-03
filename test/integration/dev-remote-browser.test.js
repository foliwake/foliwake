// `foliwake dev --remote --watch` in a headless browser: remote list and
// article pages render with remote images and the LOCAL CSS and JavaScript;
// deployed code is never requested; a local CSS edit reloads the page.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { launchBrowser, openPage } from '../helpers/browser.js';
import { startDevServer } from '../../dist/server/server.js';
import { extractRemotePage, startRemoteDevServer } from '../../dist/server/remote-dev.js';
import { readRemoteCredential, redactor } from '../../dist/server/remote-config.js';
import { createWorkspace } from './helpers.js';
import { PASSWORD, PNG, PNG_HASH, USERNAME, startFakeRemote } from './remote-helpers.js';

const ENV = 'FOLIWAKE_TEST_REMOTE_PASSWORD';

describe('dev --remote --watch in the browser', () => {
  let workspace;
  let remote;
  let dev;
  let origin;
  let browser;

  before(async () => {
    workspace = await createWorkspace();
    await workspace.write('styles/styles.css', `${await workspace.read('styles/styles.css')}\nhtml { --remote-test: local-css; }\n`);
    // A realistic body: the engine's own rendering of a page with an accordion.
    const local = await startDevServer({ cwd: workspace.cwd, port: 0, log: () => {} });
    const questions = extractRemotePage(await (await fetch(`http://127.0.0.1:${local.address().port}/questions`)).text());
    await new Promise((resolve) => local.close(resolve));
    assert.ok(questions.components.includes('accordion'));

    remote = await startFakeRemote();
    remote.page('/articles', {
      title: 'Articles',
      body: `<h1>Articles</h1><ul class="cards"><li class="card"><a href="/articles/one"><img src="/media/${PNG_HASH}.png" alt="Dish" width="40" height="40"> One</a></li></ul>`,
    });
    remote.page('/articles/one', { title: 'One', body: `<article><h1>One</h1><img src="/media/${PNG_HASH}.png" alt="Dish" width="40" height="40">${questions.body}</article>` });
    remote.route(`/media/${PNG_HASH}.png`, { status: 200, headers: { 'Content-Type': 'image/png' }, body: PNG });
    remote.route('/code/', { status: 200, headers: { 'Content-Type': 'text/css' }, body: 'html { --remote-test: deployed; }' });

    const target = { channel: 'preview', origin: remote.origin, auth: { type: 'basic', username: USERNAME, passwordEnv: ENV }, from: 'test' };
    const credential = readRemoteCredential(target, { [ENV]: PASSWORD });
    dev = await startRemoteDevServer({ cwd: workspace.cwd, port: 0, target, authorization: credential.authorization, redact: redactor(credential.secrets), log: () => {}, liveReload: { debounceMs: 250, codePollingIntervalMs: 100 } });
    origin = `http://127.0.0.1:${dev.address().port}`;
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    if (dev) await new Promise((resolve) => dev.close(resolve));
    await dev?.stopped;
    await remote?.close();
    await workspace?.remove();
  });

  async function open(pathname) {
    const opened = await openPage(browser);
    await opened.page.goto(`${origin}${pathname}`, { waitUntil: 'load' });
    await opened.page.waitForFunction(() => window.__foliwakeDevConnected === true);
    return opened;
  }

  test('list and article: remote images, local CSS and JS, no deployed code', async () => {
    const { context, page, requests } = await open('/articles');
    try {
      assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--remote-test').trim()), 'local-css');
      assert.equal(await page.evaluate(() => document.querySelector('.card img').naturalWidth), 1);
      await page.click('.card a');
      await page.waitForURL(`${origin}/articles/one`);
      await page.waitForSelector('[data-component="accordion"][data-component-status="ready"]');
      assert.equal(await page.evaluate(() => document.querySelector('article > img').naturalWidth), 1);
      assert.equal(await page.$('[data-foliwake-dev-overlay]'), null);
      assert.equal(requests.filter((url) => new URL(url).pathname.startsWith('/code/')).length, 0);
      assert.equal(remote.seen('/code').length, 0);
      assert.ok(requests.some((url) => url === `${origin}/styles/styles.css`));
      assert.ok(requests.some((url) => url === `${origin}/scripts/components.js`));
    } finally {
      await context.close();
    }
  });

  test('a local CSS edit reloads the page and shows the change', async () => {
    const { context, page } = await open('/articles/one');
    try {
      await page.evaluate(() => {
        window.__beforeReload = true;
      });
      const before = remote.seen('/articles/one').length;
      const loaded = page.waitForEvent('load', { timeout: 10000 });
      await workspace.write('styles/styles.css', 'body { background-color: rgb(4, 5, 6); }\n');
      await loaded;
      await page.waitForFunction(() => window.__foliwakeDevConnected === true);
      assert.equal(await page.evaluate(() => window.__beforeReload), undefined);
      assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(4, 5, 6)');
      assert.equal(remote.seen('/articles/one').length, before + 1, 'the reload fetched the remote page again');
    } finally {
      await context.close();
    }
  });

  test('an undeclared remote component shows in the overlay', async () => {
    remote.page('/odd', { body: '<div data-component="carousel"><p>Slide</p></div>' });
    const { context, page } = await open('/odd');
    try {
      await page.waitForSelector('[data-foliwake-dev-overlay]');
      assert.match(await page.textContent('[data-foliwake-dev-overlay]'), /CODE_COMPONENT_NOT_DECLARED/);
      assert.match(await page.textContent('main'), /Slide/);
    } finally {
      await context.close();
    }
  });
});
