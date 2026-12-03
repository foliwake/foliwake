// Site blocks end to end in a real browser: a site with no
// hand-written components/components.json defines a block with CSS and JS; the
// code release generates the descriptor and blocks.json, a page using the block
// is published, the origin composes it, and the browser loads the block's CSS
// (shell link) and JS (loader) from the release and initializes it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { launchBrowser, openPage } from '../helpers/browser.js';
import { cleanupAll, commitCode, setup, writeContent } from '../publish/helpers.js';

after(cleanupAll);

const TIP = { label: { ru: 'Совет' }, fields: [{ name: 'title', type: 'heading', level: 3 }, { name: 'body', type: 'text', max: null }] };
const TIP_PAGE = `---
id: tip-page
path: /tip
title: Tip
lang: ru
authoring: blocks-v2
---
# Tip

:::tip

### Смотрите на листья

Перед поливом.

:::
`;

test('generated descriptor: the block CSS and JS load from the code release and the block initializes', async () => {
  const { ws, store, publisher } = await setup();
  let server = null;
  let browser = null;
  try {
    await rm(path.join(ws, 'components', 'components.json'));
    await mkdir(path.join(ws, 'components', 'tip'), { recursive: true });
    await writeFile(path.join(ws, 'components', 'tip', 'tip.json'), JSON.stringify(TIP));
    await writeFile(path.join(ws, 'components', 'tip', 'tip.css'), '[data-component="tip"] { outline: 3px solid rgb(1, 2, 3); }\n');
    await writeFile(path.join(ws, 'components', 'tip', 'tip.js'), 'export default function init(root) {\n  root.dataset.tipReady = root.querySelector(\'[data-field="title"]\').textContent;\n}\n');
    commitCode(ws, 'tip block, generated descriptor');
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(prepared.state, 'done', JSON.stringify(prepared));
    const cd = prepared.codeRelease;
    assert.equal((await publisher.promoteCode({ codeRelease: cd, requestedBy: 'test' })).state, 'committed');
    await writeContent(ws, 'tip.md', TIP_PAGE);
    assert.equal((await publisher.publish({ pages: ['tip-page'], requestedBy: 'test' })).state, 'committed');

    server = await startOrigin({ store, site: 'test', port: 0, log() {} });
    const url = `http://127.0.0.1:${server.address().port}/tip`;
    browser = await launchBrowser();
    const { page, requests, consoleMessages } = await openPage(browser);
    const failed = [];
    page.on('response', (response) => {
      if (response.status() >= 400) failed.push(`${response.status()} ${new URL(response.url()).pathname}`);
    });
    await page.goto(url, { waitUntil: 'load' });
    const root = page.locator('[data-component="tip"]');
    await page.waitForFunction(() => document.querySelector('[data-component="tip"]')?.getAttribute('data-component-status') === 'ready', null, { timeout: 10_000 });
    assert.equal(await root.getAttribute('data-tip-ready'), 'Смотрите на листья', 'tip.js init ran on the block');
    assert.equal(await root.evaluate((el) => getComputedStyle(el).outlineColor), 'rgb(1, 2, 3)', 'tip.css applied');
    const paths = requests.map((r) => new URL(r).pathname);
    assert.ok(paths.includes(`/code/${cd}/components/tip/tip.css`), paths.join('\n'));
    assert.ok(paths.includes(`/code/${cd}/components/tip/tip.js`), paths.join('\n'));
    assert.deepEqual(failed.filter((f) => !f.endsWith('/favicon.ico')), [], 'every page resource loaded');
    assert.deepEqual(consoleMessages.filter((m) => m.text.startsWith('[components]')), [], 'no loader error');
  } finally {
    await browser?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    publisher.close();
  }
});
