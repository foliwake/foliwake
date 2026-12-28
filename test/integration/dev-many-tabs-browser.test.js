// Many tabs of one browser on `foliwake dev --watch`. A browser opens at most six HTTP/1.1 connections to an origin, so a
// stream for each tab left the later ones without a connection to load anything. All tabs share one stream now.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import { startDevServer } from '../../dist/server/server.js';
import { launchBrowser } from '../helpers/browser.js';
import { createWorkspace } from './helpers.js';

const TABS = 15;
const OVERLAY = '[data-foliwake-dev-overlay]';
const isConnected = () => window.__foliwakeDevConnected === true;
const isNew = () => window.__foliwakeDevConnected === true && window.__seen === undefined;

describe('dev --watch with many tabs', () => {
  let workspace;
  let server;
  let browser;
  let context;
  let tabs;

  const start = (port) => {
    const liveReload = { debounceMs: 250, codePollingIntervalMs: 100 };
    return startDevServer({ cwd: workspace.cwd, port, log: () => {}, rescanIntervalMs: 200, liveReload });
  };
  async function stop() {
    await new Promise((resolve) => server.close(resolve));
    await server.stopped;
  }
  const inAll = (work) => Promise.all(tabs.map(work));
  const mark = () => inAll((tab) => tab.evaluate(() => (window.__seen = true)));
  const allReloaded = () => inAll((tab) => tab.waitForFunction(isNew, null, { timeout: 20_000 }));

  before(async () => {
    workspace = await createWorkspace();
    server = await start(0);
    browser = await launchBrowser();
    context = await browser.newContext();
  });
  after(async () => {
    await browser?.close();
    if (server) await stop();
    await workspace?.remove();
  });

  test('a restart before the page followed the first server, with no edit ever sent: it reloads', async () => {
    const { port } = server.address();
    const page = await context.newPage();
    const held = new Promise((resolve) => page.route('**/_dev/reload.js', resolve, { times: 1 }));
    await page.goto(`http://127.0.0.1:${port}/questions`, { waitUntil: 'commit' });
    const client = await held;
    await page.evaluate(() => (window.__seen = true));
    await stop();
    await workspace.write('styles/styles.css', 'body { background-color: rgb(3, 2, 1); }\n');
    server = await start(port);
    assert.equal(server.reload.generation(), 0);
    await client.continue();
    await page.waitForFunction(isNew, null, { timeout: 20_000 });
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(3, 2, 1)');
    await page.close();
  });

  test('the address of the worker changes with its content', async () => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const textOf = async (address) => (await fetch(`${origin}${address}`)).text();
    const [, address] = /new SharedWorker\('([^']+)'\)/.exec(await textOf('/_dev/reload.js'));
    const digest = createHash('sha256').update(await textOf(address));
    assert.equal(address, `/_dev/reload-worker.js?v=${digest.digest('hex').slice(0, 16)}`);
  });

  test('every tab loads, and all of them hold one stream', async () => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    tabs = [];
    for (let n = 0; n < TABS; n += 1) {
      const tab = await context.newPage();
      tabs.push(tab);
      await tab.goto(`${origin}/questions`, { waitUntil: 'load', timeout: 10_000 });
      await tab.waitForFunction(isConnected, null, { timeout: 10_000 });
    }
    assert.equal(server.reload.clientCount(), 1);
  });

  test('an edit reloads all of them, also after the first tab is closed', async () => {
    await tabs.shift().close();
    await mark();
    await workspace.write('styles/styles.css', 'body { background-color: rgb(1, 2, 3); }\n');
    await allReloaded();
    const colours = await inAll((tab) => tab.evaluate(() => getComputedStyle(document.body).backgroundColor));
    assert.deepEqual(new Set(colours), new Set(['rgb(1, 2, 3)']));
    assert.equal(server.reload.clientCount(), 1);
  });

  test('a broken file shows its problem in all of them, in a tab opened later too; the fix clears it', async () => {
    const file = 'components/components.json';
    const original = await workspace.read(file);
    await mark();
    await workspace.write(file, original.replace('"htmlContract"', '"htmlContract",'));
    await inAll((tab) => tab.waitForSelector(OVERLAY, { timeout: 20_000 }));
    const later = await context.newPage();
    await later.goto(tabs[0].url());
    await later.waitForSelector(OVERLAY);
    tabs.push(later);
    await inAll((tab) => tab.waitForFunction(isConnected));
    await mark();
    await workspace.write(file, original);
    await allReloaded();
    assert.deepEqual(new Set(await inAll((tab) => tab.locator(OVERLAY).count())), new Set([0]));
  });

  test('a restarted server is found again, and what changed meanwhile is shown', async () => {
    const { port } = server.address();
    await mark();
    await stop();
    await inAll((tab) => tab.waitForFunction(() => window.__foliwakeDevConnected === false, null, { timeout: 10_000 }));
    await workspace.write('styles/styles.css', 'body { background-color: rgb(4, 5, 6); }\n');
    server = await start(port);
    await allReloaded();
    const colours = await inAll((tab) => tab.evaluate(() => getComputedStyle(document.body).backgroundColor));
    assert.deepEqual(new Set(colours), new Set(['rgb(4, 5, 6)']));
    assert.equal(server.reload.clientCount(), 1);
  });
});
