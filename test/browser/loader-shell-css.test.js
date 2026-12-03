// The loader reuses component stylesheet links the page shell already has
// (link[rel=stylesheet][data-component-css]) instead of adding its own.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useBrowser } from './setup.js';
import { shell, F11_BODY, requestedPaths, waitForSettled, statuses } from './harness.js';

const ctx = useBrowser();
const ACCORDION_CSS = '/components/accordion/accordion.css';
const HERO_CSS = '/components/hero/hero.css';
const SHELL_LINKS = [
  `<link rel="stylesheet" href="${ACCORDION_CSS}" data-component-css="accordion">`,
  `<link rel="stylesheet" href="${HERO_CSS}" data-component-css="hero">`,
].join('\n');

async function load(head, { settle = true } = {}) {
  const url = ctx.server.setPage('/page', shell(F11_BODY, { head }));
  const opened = await ctx.open();
  await opened.page.goto(url, { waitUntil: settle ? 'load' : 'commit' });
  if (settle) await waitForSettled(opened.page);
  return { ...opened, url };
}

const loaderErrors = (consoleMessages) => consoleMessages.filter((m) => m.type === 'error' && m.text.startsWith('[components]'));
const count = (requests, url, pathname) => requestedPaths(requests, url).filter((p) => p === pathname).length;

test('shell links loaded: reused, one request each, no extra link, all ready', async () => {
  const { page, requests, url, consoleMessages } = await load(SHELL_LINKS);
  assert.deepEqual(await statuses(page), ['ready', 'ready', 'ready']);
  assert.equal(count(requests, url, ACCORDION_CSS), 1);
  assert.equal(count(requests, url, HERO_CSS), 1);
  assert.equal(await page.locator('link[data-component-css="accordion"]').count(), 1);
  assert.equal(await page.locator('link[data-component-css="hero"]').count(), 1);
  assert.equal(loaderErrors(consoleMessages).length, 0);
});

test('shell link failed before the loader ran: LOADER_CSS_FAILED, not requested again', async () => {
  ctx.server.override(HERO_CSS, { status: 500, body: 'boom', type: 'text/plain' });
  const { page, requests, url, consoleMessages } = await load(SHELL_LINKS);
  assert.deepEqual(await statuses(page), ['error', 'ready', 'ready']);
  assert.equal(count(requests, url, HERO_CSS), 1);
  assert.equal(await page.locator('link[data-component-css="hero"]').count(), 1);
  const errors = loaderErrors(consoleMessages);
  assert.equal(errors.length, 1);
  assert.match(errors[0].text, /LOADER_CSS_FAILED/);
});

test('shell link redirected to another origin and loaded: hidden status 0 is unknown, fresh link, all ready', async () => {
  // localhost is another origin than 127.0.0.1: no Timing-Allow-Origin, so the timing status is 0.
  const elsewhere = ctx.server.origin.replace('127.0.0.1', 'localhost') + HERO_CSS + '?moved'; // the query avoids this override
  ctx.server.override(HERO_CSS, { status: 302, location: elsewhere, type: 'text/plain' });
  const { page, consoleMessages } = await load(SHELL_LINKS);
  assert.deepEqual(await statuses(page), ['ready', 'ready', 'ready']);
  assert.equal(loaderErrors(consoleMessages).length, 0);
});

// A link added by a script before the loader does not hold the loader back, so
// it can still be loading when the loader starts: its outcome is not known, and
// the loader adds and tracks a link of its own (one more request).
const SCRIPT_LINK = `<script>
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '${ACCORDION_CSS}';
  link.setAttribute('data-component-css', 'accordion');
  document.head.append(link);
</script>`;

for (const outcome of ['load', 'fail']) {
  test(`existing link still loading, then ${outcome}: the loader tracks a link of its own`, async () => {
    const release = ctx.server.hold(ACCORDION_CSS);
    const { page, requests, url, consoleMessages } = await load(SCRIPT_LINK, { settle: false });
    await page.waitForFunction(() => document.querySelectorAll('button.accordion-toggle-all').length === 2);
    await page.waitForFunction(() => document.querySelector('.hero').dataset.componentStatus === 'ready');
    assert.deepEqual(await statuses(page), ['ready', 'loading', 'loading']);
    await release(outcome === 'load' ? {} : { status: 500, body: 'boom' });
    await waitForSettled(page);
    if (outcome === 'load') {
      assert.deepEqual(await statuses(page), ['ready', 'ready', 'ready']);
      assert.equal(loaderErrors(consoleMessages).length, 0);
    } else {
      assert.deepEqual(await statuses(page), ['ready', 'error', 'error']);
      const errors = loaderErrors(consoleMessages);
      assert.equal(errors.length, 2);
      assert.ok(errors.every((m) => m.text.includes('LOADER_CSS_FAILED')));
    }
    // The browser may share the request still in flight with the loader's link.
    assert.ok([1, 2].includes(count(requests, url, ACCORDION_CSS)));
    assert.equal(await page.locator('link[data-component-css="accordion"]').count(), 2);
  });
}

// Resource timings cleared after the shell links finished and before the loader
// starts (an inline script between them runs once the stylesheets are done).
const CLEARED_BEFORE = `${SHELL_LINKS}\n<script>performance.clearResourceTimings();</script>`;

test('timings cleared before the loader, shell CSS 500: not trusted, a fresh link fails with LOADER_CSS_FAILED', async () => {
  ctx.server.override(HERO_CSS, { status: 500, body: 'boom', type: 'text/plain' });
  const { page, requests, url, consoleMessages } = await load(CLEARED_BEFORE);
  assert.deepEqual(await statuses(page), ['error', 'ready', 'ready']);
  const errors = loaderErrors(consoleMessages);
  assert.equal(errors.length, 1);
  assert.match(errors[0].text, /LOADER_CSS_FAILED/);
  assert.equal(count(requests, url, HERO_CSS), 2, 'the unknown outcome costs one more request');
});

test('timings cleared before the loader, shell CSS loaded: a fresh link loads, all ready', async () => {
  const { page, requests, url, consoleMessages } = await load(CLEARED_BEFORE);
  assert.deepEqual(await statuses(page), ['ready', 'ready', 'ready']);
  assert.equal(loaderErrors(consoleMessages).length, 0);
  assert.equal(count(requests, url, HERO_CSS), 2);
  assert.equal(count(requests, url, ACCORDION_CSS), 2);
});

test('timings cleared while the descriptor is pending, shell CSS 500: the outcome taken at start still fails it', async () => {
  ctx.server.override(HERO_CSS, { status: 500, body: 'boom', type: 'text/plain' });
  const release = ctx.server.hold('/components/components.json');
  const { page, requests, url, consoleMessages } = await load(SHELL_LINKS, { settle: false });
  await page.waitForFunction(() => document.querySelector('.hero')?.dataset.componentStatus === 'loading');
  await page.evaluate(() => performance.clearResourceTimings());
  await release();
  await waitForSettled(page);
  assert.deepEqual(await statuses(page), ['error', 'ready', 'ready']);
  const errors = loaderErrors(consoleMessages);
  assert.equal(errors.length, 1);
  assert.match(errors[0].text, /LOADER_CSS_FAILED/);
  assert.equal(count(requests, url, HERO_CSS), 1, 'not requested again');
});
