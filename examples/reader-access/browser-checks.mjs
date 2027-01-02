// The member's page in a real browser (the system's Chrome): how often it asks the server, and that the closed blocks
// open without a script.
import assert from 'node:assert/strict';

import { chromium } from 'playwright-core';

import { COOKIE } from './readers/shared.mjs';

/** How long a request that a click might cause has to show itself. */
const QUIET_MS = 1000;

async function openPage(browser, { origin, page, session, javaScriptEnabled }) {
  const context = await browser.newContext({ javaScriptEnabled });
  await context.addCookies([{ name: COOKIE, value: session, url: origin, httpOnly: true, sameSite: 'Lax' }]);
  const tab = await context.newPage();
  const requests = [];
  tab.on('request', (request) => requests.push(request));
  await tab.goto(`${origin}${page}`, { waitUntil: 'networkidle' });
  return { tab, context, requests };
}

export async function browserChecks({ origin }, { page, member, closed }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    for (const javaScriptEnabled of [true, false]) {
      const opened = await openPage(browser, { origin, page, session: member, javaScriptEnabled });
      const { tab, context, requests } = opened;
      const documents = requests.filter((request) => request.resourceType() === 'document');
      assert.equal(documents.length, 1);
      const before = requests.length;
      const blocks = tab.locator('details[data-component="explanation"]');
      assert.equal(await blocks.count(), closed.length);
      for (const [n, phrase] of closed.entries()) {
        const text = tab.getByText(phrase);
        assert.equal(await text.isVisible(), false);
        await blocks.nth(n).locator('summary').click();
        assert.equal(await text.isVisible(), true);
      }
      await tab.waitForTimeout(QUIET_MS);
      assert.equal(requests.length, before, 'opening a block asks the server for nothing');
      assert.equal(await tab.evaluate(() => document.cookie).catch(() => ''), '', 'no script can read the session');
      await context.close();
    }
  } finally {
    await browser.close();
  }
}
