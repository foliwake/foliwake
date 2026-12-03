import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useBrowser } from './setup.js';
import { shell, F02_BODY, waitForSettled, statuses } from './harness.js';

const ctx = useBrowser();

async function load(body) {
  const url = ctx.server.setPage('/page', shell(body));
  const opened = await ctx.open();
  await opened.page.goto(url);
  await waitForSettled(opened.page);
  return opened;
}

test('button is inserted immediately before the items container with type="button"', async () => {
  const { page } = await load(F02_BODY);
  const info = await page.$eval('[data-component="accordion"]', (root) => {
    const button = root.querySelector(':scope > button.accordion-toggle-all');
    return {
      type: button.type,
      label: button.textContent,
      nextIsItems: button.nextElementSibling === root.querySelector(':scope > [data-field="items"]'),
      details: root.querySelectorAll('details[data-item]').length,
    };
  });
  assert.deepEqual(info, { type: 'button', label: 'Expand all', nextIsItems: true, details: 2 });
});

test('label switches between Expand all and Collapse all, tracking individual toggles', async () => {
  const { page } = await load(F02_BODY);
  const button = page.locator('button.accordion-toggle-all');
  const summaries = page.locator('summary[data-field="title"]');
  const openStates = () => page.$$eval('details[data-item]', (ds) => ds.map((d) => d.open));

  await button.click();
  assert.deepEqual(await openStates(), [true, true]);
  assert.equal(await button.textContent(), 'Collapse all');

  await button.click();
  assert.deepEqual(await openStates(), [false, false]);
  assert.equal(await button.textContent(), 'Expand all');

  // User opens items one by one: label follows the toggle events.
  await summaries.nth(0).click();
  await page.waitForFunction(() => document.querySelectorAll('details[open]').length === 1);
  assert.equal(await button.textContent(), 'Expand all');
  await summaries.nth(1).click();
  await page.waitForFunction(() => document.querySelector('.accordion-toggle-all').textContent === 'Collapse all');

  // User closes one item: label goes back.
  await summaries.nth(0).click();
  await page.waitForFunction(() => document.querySelector('.accordion-toggle-all').textContent === 'Expand all');

  // Expand all from a partially open state opens everything.
  await button.click();
  assert.deepEqual(await openStates(), [true, true]);
  assert.equal(await button.textContent(), 'Collapse all');
});

test('init throws when items container or items are missing; content is preserved', async () => {
  const body = `
<h1>Broken</h1>
<div data-component="accordion" class="accordion"><p>No items container here.</p></div>
<div data-component="accordion" class="accordion"><div data-field="items"><p>Not an item.</p></div></div>`;
  const { page, consoleMessages } = await load(body);
  assert.deepEqual(await statuses(page), ['error', 'error']);
  assert.equal(await page.locator('button.accordion-toggle-all').count(), 0);
  assert.equal(await page.locator('p[data-component-error="accordion"]').count(), 2);
  const text = await page.locator('main').textContent();
  assert.match(text, /No items container here\./);
  assert.match(text, /Not an item\./);
  const errors = consoleMessages.filter((m) => m.type === 'error' && m.text.includes('[components]'));
  assert.equal(errors.length, 2);
  assert.ok(errors.every((m) => m.text.includes('LOADER_INIT_FAILED')));
});

test('named-field selection ignores a nested items container outside :scope', async () => {
  const body = `
<h1>Nested</h1>
<div data-component="accordion" class="accordion">
  <div><div data-field="items"><details data-item><summary>x</summary></details></div></div>
</div>`;
  const { page } = await load(body);
  assert.deepEqual(await statuses(page), ['error']);
});
