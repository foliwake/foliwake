import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useBrowser, stubAccordion } from './setup.js';
import { shell, F02_BODY, F11_BODY, requestedPaths, waitForSettled, statuses } from './harness.js';

const ctx = useBrowser();
const ACCORDION_JS = '/components/accordion/accordion.js';
const ACCORDION_CSS = '/components/accordion/accordion.css';

async function load(body, options, { settle = true, javaScriptEnabled = true } = {}) {
  const url = ctx.server.setPage('/page', shell(body, options));
  const opened = await ctx.open({ javaScriptEnabled });
  await opened.page.goto(url, { waitUntil: settle ? 'load' : 'commit' });
  if (settle && javaScriptEnabled) await waitForSettled(opened.page);
  return { ...opened, url };
}

const loaderErrors = (consoleMessages) =>
  consoleMessages.filter((m) => m.type === 'error' && m.text.startsWith('[components]'));

async function noticesBefore(page) {
  return page.$$eval('[data-component]', (roots) => roots.map((root) => {
    const prev = root.previousElementSibling;
    if (!prev || !prev.matches('p.component-error[role="alert"][data-component-error]')) return null;
    return { name: prev.getAttribute('data-component-error'), text: prev.textContent, style: prev.getAttribute('style') };
  }));
}

async function assertF11ContentIntact(page) {
  const text = await page.locator('main').textContent();
  for (const s of ['We are here to help', 'Can I study offline?', 'Yes.', 'Who can see drafts?',
    'Only you, on your computer.', 'Prose between components stays prose.']) {
    assert.ok(text.includes(s), `content "${s}" preserved`);
  }
  assert.equal(await page.locator('details[data-item]').count(), 2);
  // Native details still work.
  await page.locator('summary[data-field="title"]').first().click();
  assert.equal(await page.locator('details[data-item]').first().evaluate((d) => d.open), true);
}

for (const [label, override] of [
  ['404', { status: 404, body: 'not found', type: 'text/plain' }],
  ['syntax error', { body: 'export default function init(root {' }],
]) {
  test(`accordion.js ${label}: both accordions error with notices, hero ready, content intact`, async () => {
    ctx.server.override(ACCORDION_JS, override);
    const { page, consoleMessages } = await load(F11_BODY);
    assert.deepEqual(await statuses(page), ['ready', 'error', 'error']);
    const notices = await noticesBefore(page);
    assert.equal(notices[0], null);
    for (const n of notices.slice(1)) {
      assert.equal(n.name, 'accordion');
      assert.equal(n.text, 'Component "accordion" failed (LOADER_JS_FAILED). See the browser console.');
      assert.match(n.style, /outline/);
    }
    assert.equal(await page.locator('button.accordion-toggle-all').count(), 0);
    const errors = loaderErrors(consoleMessages);
    assert.equal(errors.length, 2);
    assert.ok(errors.every((m) => m.text.includes('LOADER_JS_FAILED') && m.text.includes('accordion')));
    await assertF11ContentIntact(page);
  });
}

test('init throws on the first accordion: first error, second ready', async () => {
  await stubAccordion(ctx.server, { throwFirst: true });
  const { page, consoleMessages } = await load(F11_BODY);
  assert.deepEqual(await statuses(page), ['ready', 'error', 'ready']);
  const notices = await noticesBefore(page);
  assert.equal(notices[0], null);
  assert.match(notices[1].text, /LOADER_INIT_FAILED/);
  assert.equal(notices[2], null);
  const accordions = page.locator('[data-component="accordion"]');
  assert.equal(await accordions.nth(0).locator('button.accordion-toggle-all').count(), 0);
  assert.equal(await accordions.nth(1).locator('button.accordion-toggle-all').count(), 1);
  const errors = loaderErrors(consoleMessages);
  assert.equal(errors.length, 1);
  assert.match(errors[0].text, /LOADER_INIT_FAILED/);
  await assertF11ContentIntact(page);
});

test('module without a default export function: LOADER_INIT_INVALID', async () => {
  ctx.server.override(ACCORDION_JS, { body: 'export default 42;' });
  const { page, consoleMessages } = await load(F11_BODY);
  assert.deepEqual(await statuses(page), ['ready', 'error', 'error']);
  const errors = loaderErrors(consoleMessages);
  assert.equal(errors.length, 2);
  assert.ok(errors.every((m) => m.text.includes('LOADER_INIT_INVALID')));
});

test('a module that declares another major of the blocks contract: LOADER_BLOCK_CONTRACT', async () => {
  const otherMajor = 'const init = () => {};\ninit.contract = 3;\nexport default init;\n';
  ctx.server.override(ACCORDION_JS, { body: otherMajor });
  const { page, consoleMessages } = await load(F11_BODY);
  assert.deepEqual(await statuses(page), ['ready', 'error', 'error']);
  const errors = loaderErrors(consoleMessages);
  assert.equal(errors.length, 2);
  assert.ok(errors.every((m) => m.text.includes('LOADER_BLOCK_CONTRACT')));
});

test('hero.css fails: hero visible but error, accordions unaffected', async () => {
  ctx.server.override('/components/hero/hero.css', { status: 500, body: 'boom', type: 'text/plain' });
  const { page, consoleMessages } = await load(F11_BODY);
  assert.deepEqual(await statuses(page), ['error', 'ready', 'ready']);
  const notices = await noticesBefore(page);
  assert.match(notices[0].text, /Component "hero" failed \(LOADER_CSS_FAILED\)/);
  assert.equal(notices[1], null);
  assert.equal(await page.locator('.hero h2').isVisible(), true);
  const errors = loaderErrors(consoleMessages);
  assert.equal(errors.length, 1);
  assert.match(errors[0].text, /LOADER_CSS_FAILED/);
});

for (const outcome of ['load', 'fail']) {
  test(`accordion.css delayed then ${outcome}: roots stay loading after init, one shared request`, async () => {
    const release = ctx.server.hold(ACCORDION_CSS);
    const { page, requests, url, consoleMessages } = await load(F11_BODY, undefined, { settle: false });
    // init has run for both roots while CSS is still pending.
    await page.waitForFunction(() => document.querySelectorAll('button.accordion-toggle-all').length === 2);
    await page.waitForFunction(() => document.querySelector('.hero').dataset.componentStatus === 'ready');
    assert.deepEqual(await statuses(page), ['ready', 'loading', 'loading']);
    assert.equal(requestedPaths(requests, url).filter((p) => p === ACCORDION_CSS).length, 1);
    assert.equal(await page.locator('link[data-component-css="accordion"]').count(), 1);

    if (outcome === 'load') {
      await release();
      await waitForSettled(page);
      assert.deepEqual(await statuses(page), ['ready', 'ready', 'ready']);
      assert.equal(loaderErrors(consoleMessages).length, 0);
    } else {
      await release({ status: 500, body: 'boom' });
      await waitForSettled(page);
      assert.deepEqual(await statuses(page), ['ready', 'error', 'error']);
      const errors = loaderErrors(consoleMessages);
      assert.equal(errors.length, 2);
      assert.ok(errors.every((m) => m.text.includes('LOADER_CSS_FAILED')));
      // JS still ran.
      assert.equal(await page.locator('button.accordion-toggle-all').count(), 2);
    }
    assert.equal(requestedPaths(requests, url).filter((p) => p === ACCORDION_CSS).length, 1);
    await assertF11ContentIntact(page);
  });
}

test('descriptor missing: all roots error, no component assets, global CSS applies', async () => {
  ctx.server.override('/components/components.json', { status: 404, body: 'nope', type: 'text/plain' });
  const { page, requests, url, consoleMessages } = await load(F11_BODY);
  await page.waitForLoadState('networkidle');
  assert.deepEqual(await statuses(page), ['error', 'error', 'error']);
  const notices = await noticesBefore(page);
  assert.ok(notices.every((n) => n && /LOADER_DESCRIPTOR_FAILED/.test(n.text)));
  const paths = requestedPaths(requests, url);
  assert.ok(!paths.some((p) => p.startsWith('/components/') && p !== '/components/components.json'));
  assert.equal(await page.locator('link[data-component-css]').count(), 0);
  assert.notEqual(await page.$eval('main', (m) => getComputedStyle(m).maxWidth), 'none');
  const errors = loaderErrors(consoleMessages);
  assert.equal(errors.length, 3);
  assert.ok(errors.every((m) => m.text.includes('LOADER_DESCRIPTOR_FAILED')));
  await assertF11ContentIntact(page);
});

test('invalid descriptor JSON: LOADER_DESCRIPTOR_FAILED', async () => {
  ctx.server.override('/components/components.json', { body: '{ not json' });
  const { page, consoleMessages } = await load(F02_BODY);
  assert.deepEqual(await statuses(page), ['error']);
  assert.match(loaderErrors(consoleMessages)[0].text, /LOADER_DESCRIPTOR_FAILED/);
});

test('contract mismatch: all roots error, no component initialized', async () => {
  const { page, requests, url, consoleMessages } = await load(F11_BODY, { contract: '1' });
  await page.waitForLoadState('networkidle');
  assert.deepEqual(await statuses(page), ['error', 'error', 'error']);
  const paths = requestedPaths(requests, url);
  assert.ok(!paths.some((p) => p.startsWith('/components/') && p !== '/components/components.json'));
  assert.equal(await page.locator('button.accordion-toggle-all').count(), 0);
  const errors = loaderErrors(consoleMessages);
  assert.equal(errors.length, 3);
  assert.ok(errors.every((m) => m.text.includes('LOADER_CONTRACT_MISMATCH')));
  await assertF11ContentIntact(page);
});

test('unknown component: error, no requests for it, others unaffected', async () => {
  const body = `${F02_BODY}
<div data-component="carousel" class="carousel"><p>Slide one</p></div>`;
  const { page, requests, url, consoleMessages } = await load(body);
  await page.waitForLoadState('networkidle');
  assert.deepEqual(await statuses(page), ['ready', 'error']);
  assert.ok(!requestedPaths(requests, url).some((p) => p.includes('carousel')));
  const notices = await noticesBefore(page);
  assert.equal(notices[0], null);
  assert.equal(notices[1].text, 'Component "carousel" failed (LOADER_UNKNOWN_COMPONENT). See the browser console.');
  assert.match(await page.locator('main').textContent(), /Slide one/);
  const errors = loaderErrors(consoleMessages);
  assert.equal(errors.length, 1);
  assert.match(errors[0].text, /LOADER_UNKNOWN_COMPONENT carousel/);
});

test('data-env="live": failures are console-only, no notices', async () => {
  ctx.server.override(ACCORDION_JS, { status: 404, body: 'x', type: 'text/plain' });
  const { page, consoleMessages } = await load(F11_BODY, { env: 'live' });
  assert.deepEqual(await statuses(page), ['ready', 'error', 'error']);
  assert.equal(await page.locator('[data-component-error]').count(), 0);
  assert.equal(loaderErrors(consoleMessages).length, 2);
  await assertF11ContentIntact(page);
});

test('data-env="preview": notices are shown', async () => {
  ctx.server.override(ACCORDION_JS, { status: 404, body: 'x', type: 'text/plain' });
  const { page } = await load(F11_BODY, { env: 'preview' });
  assert.equal(await page.locator('p.component-error[data-component-error="accordion"]').count(), 2);
});

test('JavaScript disabled: native details work, no status attributes, no toggle button', async () => {
  const { page } = await load(F11_BODY, undefined, { javaScriptEnabled: false });
  assert.equal(await page.locator('[data-component-status]').count(), 0);
  assert.equal(await page.locator('button.accordion-toggle-all').count(), 0);
  assert.equal(await page.locator('[data-component-error]').count(), 0);
  await assertF11ContentIntact(page);
});
