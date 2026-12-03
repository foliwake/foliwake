// `foliwake dev --remote` with a zero-config site in a headless browser: the loader reads the
// generated descriptor and enhances the block (no LOADER_DESCRIPTOR_FAILED), and the page template's
// stylesheet and script apply. Against a fake remote origin on loopback.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { launchBrowser, openPage } from '../helpers/browser.js';
import { startRemoteDevServer } from '../../dist/server/remote-dev.js';
import { startFakeRemote } from './remote-helpers.js';
import { LESSON_BODY, createZeroConfigSite } from './zero-config-site.js';

describe('dev --remote with a zero-config site in the browser', () => {
  let site;
  let remote;
  let server;
  let origin;
  let browser;

  before(async () => {
    site = await createZeroConfigSite();
    remote = await startFakeRemote({ auth: null });
    remote.page('/lessons/one', { title: 'One', body: LESSON_BODY, template: 'lesson' });
    const target = { channel: 'preview', origin: remote.origin, auth: null, from: 'test' };
    server = await startRemoteDevServer({ cwd: site.cwd, port: 0, target, authorization: null, log: () => {} });
    origin = `http://127.0.0.1:${server.address().port}`;
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await server?.stopped;
    await remote?.close();
    await site?.remove();
  });

  test('the block is enhanced and the template applies', async () => {
    const { context, page, requests, consoleMessages } = await openPage(browser);
    try {
      await page.goto(`${origin}/lessons/one`, { waitUntil: 'load' });
      await page.waitForSelector('[data-component="goals"][data-component-status="ready"]');
      assert.equal(await page.getAttribute('[data-component="goals"]', 'data-goals-init'), 'yes');
      const style = (at) => getComputedStyle(document.querySelector(at.selector)).getPropertyValue(at.property).trim();
      const blockCss = await page.evaluate(style, { selector: '[data-component="goals"]', property: '--goals-test' });
      assert.equal(blockCss, 'local-block-css');
      const templateCss = await page.evaluate(style, { selector: 'html', property: '--template-test' });
      assert.equal(templateCss, 'local-template-css');
      await page.waitForFunction(() => document.documentElement.dataset.templateScript === 'ran');
      assert.equal(await page.$('[data-component-status="error"]'), null);
      const failures = consoleMessages.filter((message) => /LOADER_[A-Z_]+_FAILED/.test(message.text));
      assert.deepEqual(failures, []);
      assert.ok(requests.includes(`${origin}/components/components.json`), 'the loader read the descriptor');
      for (const prefix of ['/code', '/components', '/templates']) assert.equal(remote.seen(prefix).length, 0, prefix);
    } finally {
      await context.close();
    }
  });
});
