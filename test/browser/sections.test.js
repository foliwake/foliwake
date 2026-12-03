// The loader finds a block inside a section wrapper, with the contract 1 and the contract 2 root,
// and with a wrapper a site decorator added: selection is by attribute, never by tag or position.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useBrowser } from './setup.js';
import { shell, waitForSettled } from './harness.js';

const ctx = useBrowser();

const HERO = (tag) => `<${tag} data-component="hero" class="hero"><h2 data-field="title">Hi</h2></${tag}>`;
const BODIES = {
  'contract 1 root in a section': `<section data-section data-section-style="a"><h1>T</h1>${HERO('section')}</section>`,
  'contract 2 root in a section': `<section data-section data-section-style="a"><h1>T</h1>${HERO('div')}</section><section data-section><p>Next</p></section>`,
  'inside a decorator wrapper': `<section data-section><div class="group"><h1>T</h1>${HERO('div')}</div></section>`,
};

for (const [name, body] of Object.entries(BODIES)) {
  test(`the loader initializes a block: ${name}`, async () => {
    const url = ctx.server.setPage('/page', shell(body));
    const { page } = await ctx.open();
    await page.goto(url, { waitUntil: 'load' });
    await waitForSettled(page);
    assert.equal(await page.locator('[data-component="hero"]').getAttribute('data-component-status'), 'ready');
    assert.equal(await page.locator('[data-section]').count() > 0, true);
  });
}
