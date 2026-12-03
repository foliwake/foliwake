// The starter blocks in a real browser on /_dev/blocks of `foliwake dev`: the quiz
// (block-kit: fields, ctx.list, ctx.state, ctx.emit, ctx.t) and the React block poll (block-kit
// ctx.mount with scripts/react-view.js and the vendored scripts/vendor/react.js of `create --react`) mount and emit the
// blocks-contract events {key, block, ...detail}; the loader gives every block the
// core page host (foliwake-blocks/2 §2) as init(root, host).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { startDevServer } from '../../dist/server/server.js';
import { launchBrowser, openPage } from '../helpers/browser.js';
import { png, starterSite } from './helpers.js';

let site;
let server;
let browser;
let origin;
const contexts = [];
before(async () => {
  site = await starterSite({ react: true });
  // A probe block that reports the host the loader passes.
  await site.write('components/probe/probe.json', JSON.stringify({ label: { en: 'Probe' }, fields: [{ name: 'text', type: 'text' }] }));
  await site.write('components/probe/probe.js', `export default function init(root, host) {
  root.dataset.host = JSON.stringify({ shell: host.shell, contract: host.contract, channel: host.channel, env: host.env, mode: host.mode ?? null, lang: host.lang, htmlContract: host.htmlContract, key: host.keyOf(root), aborted: host.signal.aborted, has: ['signal', 'mode', 'saved', 'react'].map((f) => host.has(f)), react: 'react' in host, policy: 'policy' in host, frozen: Object.isFrozen(host) });
}\n`);
  await site.write('components/probe/probe.example.md', '<!-- example: Probe -->\n\n:::probe\n\nHello.\n\n:::\n');
  // A quiz without answer ids (they are optional): the events name the answers o1, o2, … by position.
  await site.write('content/noids.md', '---\nid: noids\npath: /noids\ntitle: No ids\n---\n\n# No ids\n\n:::quiz\n\n### Which one?\n\n- [ ] First\n- [x] Second\n\n:::\n');
  // A page that starts with an ordinary image, next to the welcome page that starts with the logo.
  await site.write('content/images/photo.png', await png());
  await site.write('content/photo.md', '---\nid: photo\npath: /photo\ntitle: Photo\n---\n\n![A photo](./images/photo.png)\n\n# A photo first\n');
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
  const { page } = opened;
  await page.addInitScript(() => {
    window.events = [];
    for (const type of ['block:answer', 'block:complete']) document.addEventListener(type, (event) => window.events.push({ type: event.type, block: event.target.dataset.component, detail: event.detail }));
  });
  await page.goto(origin + pathname);
  return opened;
}

test('the loader passes the core page host to init(root, host)', async () => {
  const { page } = await open('/_dev/blocks/probe');
  await page.waitForSelector('[data-component="probe"][data-component-status="ready"]');
  assert.deepEqual(JSON.parse(await page.getAttribute('[data-component="probe"]', 'data-host')), {
    shell: 'foliwake',
    contract: { major: 2, minor: 0 },
    channel: 'preview',
    env: 'local',
    mode: null,
    lang: 'en',
    htmlContract: '2',
    key: '',
    aborted: false,
    has: [true, false, false, false],
    react: false,
    policy: false,
    frozen: true,
  });
});

test('quiz (block-kit): buttons from the fields; an answer emits block:answer, the first right one block:complete', async () => {
  const { page, consoleMessages } = await open('/_dev/blocks/quiz');
  const quiz = '[data-component="quiz"]:not([data-variant])';
  await page.waitForSelector(`${quiz}[data-component-status="ready"][data-quiz="ready"]`);
  const first = page.locator(quiz).first();
  await first.locator('button[data-answer]').nth(0).click();
  await first.locator('button[data-answer]').nth(1).click();
  await first.locator('button[data-answer]').nth(1).click();
  assert.deepEqual(await first.locator('button[data-answer]').evaluateAll((buttons) => buttons.map((b) => b.dataset.result ?? null)), ['wrong', 'right', null]);
  assert.equal(await first.getAttribute('data-quiz'), 'answered');
  assert.equal(await first.locator('button[data-answer]').nth(1).getAttribute('aria-label'), 'components/<name>/<name>.json: right');
  assert.deepEqual(await page.evaluate(() => window.events), [
    { type: 'block:answer', block: 'quiz', detail: { key: '', block: 'quiz', selected: ['styles'], correct: false, graded: 'local' } },
    { type: 'block:answer', block: 'quiz', detail: { key: '', block: 'quiz', selected: ['definition'], correct: true, graded: 'local' } },
    { type: 'block:complete', block: 'quiz', detail: { key: '', block: 'quiz' } },
    { type: 'block:answer', block: 'quiz', detail: { key: '', block: 'quiz', selected: ['definition'], correct: true, graded: 'local' } },
  ]);
  assert.deepEqual(consoleMessages.filter((m) => m.type === 'error'), []);
});

test('poll (React through ctx.mount and scripts/react-view.js, the vendored React): renders over the hidden list, a vote emits block:answer and block:complete', async () => {
  const { page, requests, consoleMessages } = await open('/_dev/blocks/poll');
  await page.waitForSelector('[data-component="poll"][data-component-status="ready"] [data-island] button[data-option-id="gallery"]');
  const poll = page.locator('[data-component="poll"]').first();
  assert.equal(await poll.locator('[data-field="options"]').isHidden(), true, 'the authored list is hidden while React renders');
  assert.deepEqual(await poll.locator('[data-island] button').allTextContents(), ['A callout', 'A gallery', 'A rating']);
  await poll.locator('[data-island] button[data-option-id="gallery"]').click();
  await poll.locator('[role="status"]').waitFor();
  assert.equal(await poll.locator('[role="status"]').textContent(), 'Thank you! You chose “A gallery”.');
  assert.equal(await poll.locator('button[data-option-id="gallery"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await poll.locator('button[data-option-id="callout"]').isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.events), [
    { type: 'block:answer', block: 'poll', detail: { key: '', block: 'poll', selected: ['gallery'], correct: null, graded: 'local' } },
    { type: 'block:complete', block: 'poll', detail: { key: '', block: 'poll' } },
  ]);
  assert.equal(requests.filter((url) => new URL(url).pathname === '/scripts/vendor/react.js').length, 1, 'the vendored React, loaded once for both polls');
  assert.deepEqual(consoleMessages.filter((m) => m.type === 'error'), []);
});

test('quiz answers without ids are o1, o2, … in the events', async () => {
  const { page } = await open('/noids');
  await page.waitForSelector('[data-component="quiz"][data-quiz="ready"]');
  await page.locator('[data-component="quiz"] button[data-answer]').nth(0).click();
  await page.locator('[data-component="quiz"] button[data-answer]').nth(1).click();
  assert.deepEqual(await page.evaluate(() => window.events.filter((e) => e.type === 'block:answer').map((e) => e.detail.selected)), [['o1'], ['o2']]);
});

test('poll with a host that gives React (has("react")): renders with it and never loads the vendored React', async () => {
  const { page, requests } = await open('/noids');
  await page.waitForSelector('[data-component="quiz"][data-component-status="ready"]');
  const result = await page.evaluate(async () => {
    const { default: init } = await import('/components/poll/poll.js');
    const root = document.createElement('div');
    root.dataset.component = 'poll';
    root.innerHTML = '<h3 data-field="question">Q?</h3><ul data-field="options" data-select="multiple"><li data-item data-option-id="a" data-correct="false">A</li></ul>';
    document.body.append(root);
    const calls = { createElement: 0, render: 0 };
    const react = {
      createElement: (...args) => (calls.createElement++, { args }),
      createRoot: () => ({ render: () => calls.render++, unmount: () => {} }),
    };
    await init(root, { has: (feature) => feature === 'react', react });
    return calls;
  });
  assert.ok(result.createElement > 0 && result.render === 1, JSON.stringify(result));
  assert.equal(requests.some((url) => new URL(url).pathname === '/scripts/vendor/react.js'), false);
});

test('the welcome logo style applies only to the logo: a page that starts with another image is unaffected', async () => {
  const look = (page) => page.evaluate(() => {
    const img = document.querySelector('main img');
    const style = getComputedStyle(img);
    return { width: img.getBoundingClientRect().width, background: style.backgroundColor, padding: style.paddingLeft, margin: style.marginLeft, display: style.display };
  });
  const welcome = await open('/');
  await welcome.page.waitForSelector('main img[alt="Foliwake"]');
  const rem = await welcome.page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
  assert.deepEqual(await look(welcome.page), { width: 13 * rem, background: 'rgb(255, 255, 255)', padding: `${0.5 * rem}px`, margin: `${-0.5 * rem}px`, display: 'block' });
  const photo = await open('/photo');
  await photo.page.waitForSelector('main img[alt="A photo"]');
  assert.deepEqual(await look(photo.page), { width: 40, background: 'rgba(0, 0, 0, 0)', padding: '0px', margin: '0px', display: 'inline' });
});
