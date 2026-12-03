// The block catalog navigator (release-formats/catalog-nav.ts) in a real browser
// on /_dev/blocks of `foliwake dev`: one block at a time in the canvas frame,
// switching blocks ends the previous frame's document (its blocks' timers and
// listeners stop, its stylesheets go) and mounts the next with only its own
// stylesheets; deep links (also the older #<name>--<example> anchors), the
// filter, keyboard navigation, the width and colour toggles and the mobile menu.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { startDevServer } from '../../dist/server/server.js';
import { launchBrowser, openPage } from '../helpers/browser.js';
import { starterSite } from './helpers.js';

let site;
let server;
let browser;
let origin;
const contexts = [];
before(async () => {
  site = await starterSite({ react: true });
  // A probe block that reports to the navigator: inits, a timer and its page being hidden.
  await site.write('components/probe/probe.json', JSON.stringify({ label: { en: 'Probe' }, fields: [{ name: 'text', type: 'text' }] }));
  await site.write('components/probe/probe.css', '[data-component="probe"] { outline: 1px solid red; }\n');
  await site.write('components/probe/probe.js', `export default function init(root) {
  const nav = window.parent === window ? {} : window.parent;
  nav.probe ??= { inits: 0, ticks: 0, hidden: 0 };
  nav.probe.inits++;
  setInterval(() => { nav.probe.ticks++; }, 10);
  window.addEventListener('pagehide', () => { nav.probe.hidden++; });
}\n`);
  await site.write('components/probe/probe.example.md', '<!-- example: Probe -->\n\n:::probe\n\nHello.\n\n:::\n');
  server = await startDevServer({ cwd: site.cwd, port: 0, log: () => {} });
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchBrowser();
});
after(async () => {
  await Promise.all(contexts.map((context) => context.close()));
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await site?.remove();
});

async function open(pathname) {
  const opened = await openPage(browser);
  contexts.push(opened.context);
  const errors = [];
  opened.page.on('pageerror', (error) => errors.push(error.message));
  await opened.page.goto(origin + pathname);
  await opened.page.waitForSelector('[data-catalog-nav][data-ready]');
  return { ...opened, errors };
}

/** The canvas frame of `name`, once its blocks are ready. */
async function canvas(page, name) {
  const handle = await page.waitForSelector(`iframe[data-block="${name}"]`);
  const frame = await handle.contentFrame();
  await frame.waitForSelector(`[data-component="${name}"][data-component-status="ready"]`);
  return frame;
}

const stylesheets = (frame) => frame.evaluate(() => [...document.querySelectorAll('link[data-component-css]')].map((link) => link.dataset.componentCss).sort());
const current = (page) => page.evaluate(() => [...document.querySelectorAll('#fwn-list [aria-current]')].map((a) => a.getAttribute('href')));

test('switching blocks: the previous frame document ends (timers, listeners, stylesheets), the next mounts alone', async () => {
  const { page, consoleMessages, errors } = await open('/_dev/blocks');
  assert.equal(await page.locator('iframe').count(), 0, 'the overview mounts nothing');
  assert.equal(await page.isVisible('#fwn-overview'), true);

  await page.click('#fwn-list a[href="#block-probe"]');
  const probe = await canvas(page, 'probe');
  assert.equal(page.url(), `${origin}/_dev/blocks#block-probe`);
  assert.deepEqual(await stylesheets(probe), ['probe']);
  assert.deepEqual(await current(page), ['#block-probe']);
  await page.waitForFunction(() => window.probe?.ticks > 3);
  assert.deepEqual(await page.evaluate(() => ({ inits: window.probe.inits, hidden: window.probe.hidden })), { inits: 1, hidden: 0 });

  await page.click('#fwn-list a[href="#block-quiz"]');
  const quiz = await canvas(page, 'quiz');
  assert.equal(await page.locator('iframe').count(), 1, 'one canvas at a time');
  assert.deepEqual(await stylesheets(quiz), ['quiz'], 'only the stylesheets of the shown block');
  assert.equal(await page.evaluate(() => window.probe.hidden), 1, 'the probe page was ended');
  const ticks = await page.evaluate(() => window.probe.ticks);
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => window.probe.ticks), ticks, 'the probe timer stopped with its document');
  assert.equal(await page.evaluate(() => document.querySelectorAll('link[data-component-css], script[src*="components.js"]').length), 0, 'the navigator itself loads no block');

  // the quiz still works inside the canvas
  await quiz.locator('[data-component="quiz"] button[data-answer]').nth(1).click();
  assert.equal(await quiz.locator('[data-component="quiz"] button[data-answer]').nth(1).getAttribute('data-result'), 'right');

  await page.goBack();
  await canvas(page, 'probe');
  assert.equal(await page.evaluate(() => window.probe.inits), 2, 'back mounts the probe afresh');
  assert.deepEqual(await current(page), ['#block-probe']);

  await page.click('#fwn-list a[data-overview]');
  await page.waitForSelector('iframe', { state: 'detached' });
  assert.equal(await page.evaluate(() => window.probe.hidden), 2);
  assert.deepEqual(consoleMessages.filter((m) => m.type === 'error'), []);
  assert.deepEqual(errors, []);
});

test('deep links, filter, keyboard, width and colour toggles, mobile menu', async () => {
  // a deep link to an example: the frame shows it at its one-page anchor
  const { page, consoleMessages, errors } = await open('/_dev/blocks#block-quiz/one-right-answer');
  const frame = await canvas(page, 'quiz');
  assert.equal(new URL(page.url()).hash, '#block-quiz/one-right-answer');
  assert.deepEqual(await current(page), ['#block-quiz/one-right-answer']);
  assert.equal(new URL(frame.url()).hash, '#quiz--one-right-answer');
  assert.match(await page.textContent('#fwn-current'), /Quiz :::quiz › One right answer/);
  assert.equal(await page.getAttribute('#fwn-list li[data-block="quiz"] .fwn-twisty', 'aria-expanded'), 'true');

  // another example of the same block: the same document, scrolled to it
  await frame.evaluate(() => { window.marker = 1; });
  await page.click('#fwn-list a[href="#block-quiz/explained"]');
  await page.waitForFunction(() => document.querySelector('iframe').contentWindow.location.hash === '#quiz--explained');
  assert.equal(await frame.evaluate(() => window.marker), 1, 'not reloaded');

  // an unknown example: the block, with a notice
  await page.evaluate(() => { location.hash = '#block-poll/nope'; });
  await canvas(page, 'poll');
  assert.match(await page.textContent('#fwn-notice'), /no example "nope"/);
  assert.deepEqual(await current(page), ['#block-poll']);

  // "/" focuses the filter; it filters blocks and examples; Esc clears it
  await page.locator('body').click({ position: { x: 600, y: 20 } });
  await page.keyboard.press('/');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'fwn-filter');
  await page.keyboard.type('explanation');
  const visible = () => page.evaluate(() => [...document.querySelectorAll('#fwn-list a')].filter((a) => a.getClientRects().length > 0).map((a) => a.getAttribute('href')));
  assert.deepEqual(await visible(), ['#', '#block-quiz', '#block-quiz/explained']);
  assert.equal(await page.textContent('#fwn-count'), '1 of 5 block(s)');
  await page.fill('#fwn-filter', 'zzz');
  assert.equal(await page.isVisible('#fwn-empty'), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.inputValue('#fwn-filter'), '');
  assert.equal((await visible()).filter((href) => /^#block-[a-z]+$/.test(href)).length, 5);

  // keyboard in the list: ArrowDown from the filter, arrows between links, Right expands, Enter selects
  await page.focus('#fwn-filter');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('href')), '#');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('href')), '#block-note');
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.getAttribute('#fwn-list li[data-block="note"] .fwn-twisty', 'aria-expanded'), 'true');
  await page.keyboard.press('ArrowRight');
  const example = await page.evaluate(() => document.activeElement.getAttribute('href'));
  assert.match(example, /^#block-note\//);
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('href')), '#block-note');
  await page.keyboard.press('Enter');
  await canvas(page, 'note');
  assert.deepEqual(await current(page), ['#block-note']);

  // width presets size the canvas; the colour toggle remounts it with the scheme
  await page.click('[data-width="375"]');
  assert.equal(await page.evaluate(() => Math.round(document.getElementById('fwn-box').getBoundingClientRect().width)), 375);
  assert.equal(await page.getAttribute('[data-width="375"]', 'aria-pressed'), 'true');
  await page.click('[data-theme-choice="dark"]');
  await page.waitForSelector('iframe[src$="?theme=dark"]');
  const dark = await canvas(page, 'note');
  assert.deepEqual(await dark.evaluate(() => ({ theme: document.documentElement.dataset.theme, framed: document.documentElement.hasAttribute('data-catalog-framed'), page: getComputedStyle(document.body).backgroundColor })), { theme: 'dark', framed: true, page: 'rgb(24, 24, 27)' });
  await page.click('[data-theme-choice="light"]');
  await page.waitForSelector('iframe[src$="?theme=light"]');
  assert.equal(await (await canvas(page, 'note')).evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(255, 255, 255)');
  await page.click('[data-width=""]');
  await page.click('[data-theme-choice=""]');

  // mobile: the sidebar is behind the menu button, and closes after a choice
  await page.setViewportSize({ width: 390, height: 800 });
  assert.equal(await page.isVisible('#fwn-side'), false);
  await page.click('#fwn-menu');
  assert.equal(await page.isVisible('#fwn-side'), true);
  assert.equal(await page.getAttribute('#fwn-menu', 'aria-expanded'), 'true');
  await page.click('#fwn-list a[href="#block-steps"]');
  await canvas(page, 'steps');
  assert.equal(await page.isVisible('#fwn-side'), false);

  assert.deepEqual(consoleMessages.filter((m) => m.type === 'error'), []);
  assert.deepEqual(errors, []);
});

test('the author navigator on /_foliwake/blocks shows the author view of one block', async () => {
  const { page, consoleMessages } = await open('/_foliwake/blocks#block-quiz');
  const frame = await canvas(page, 'quiz');
  assert.equal(new URL(frame.url()).pathname, '/_foliwake/blocks/quiz');
  assert.equal(await frame.locator('.fw-catalog-caption').first().textContent(), 'Write');
  assert.equal(await frame.locator('details').count(), 0, 'no developer panels');
  assert.equal(await page.locator('.fwn-badge.error').count(), 0);
  assert.deepEqual(consoleMessages.filter((m) => m.type === 'error'), []);
});
