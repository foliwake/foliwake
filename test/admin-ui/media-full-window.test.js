// "Full window" of Media in Chrome against a real `foliwake admin`, under its real Content-Security-Policy: a PDF, a
// text, a table, a drawing and a model grow over the whole window and go back, each as one element that keeps what it
// had; Escape ends the full window only, and nothing behind it can be reached. FOLIWAKE_SHOTS=<folder> keeps
// screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { mediaSites, placed } from '../core/media-site.js';
import { launchBrowser } from '../helpers/browser.js';
import { looksSame } from '../helpers/looks.js';
import { pdfOf } from '../helpers/documents.js';
import { boxModel } from '../helpers/model.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
const words = (count) => ' and some more words'.repeat(count);
const LINES = Array.from({ length: 300 }, (_, i) => `[${i}]${words(i % 12)}`).join('\n');
const ROWS = ['name,note,town', ...Array.from({ length: 60 }, (_, i) => `Reader ${i},note${words(9)},Tbilisi`)];
const SIGN = '<circle cx="50" cy="50" r="40" fill="#1a6b3c"/>';

/** Runs in the page before its own code: keeps every drawing context and counts the blob: addresses. */
function watch() {
  window.contexts = new Set();
  const { getContext } = HTMLCanvasElement.prototype;
  HTMLCanvasElement.prototype.getContext = function (...asked) {
    const context = getContext.apply(this, asked);
    if (context instanceof WebGL2RenderingContext) window.contexts.add(context);
    return context;
  };
  window.addresses = new Set();
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = (blob) => {
    const address = createObjectURL.call(URL, blob);
    window.addresses.add(address);
    return address;
  };
  URL.revokeObjectURL = (address) => {
    window.addresses.delete(address);
    revokeObjectURL.call(URL, address);
  };
}

describe('Media, full window', { timeout: 300_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  let problems;
  let reads;

  const drawer = () => page.getByTestId('media-drawer');
  const full = () => page.locator('dialog[data-full]');
  const grow = () => drawer().getByRole('button', { name: /^Full window/ });
  const back = () => full().getByRole('button', { name: 'Back to the details', exact: true });
  const look = (what) => drawer().getByRole('button', { name: new RegExp(`^Look at the ${what}`) });
  const settled = () => page.waitForTimeout(400);
  const isFocused = (locator) => locator.evaluate((element) => element === document.activeElement);

  async function open(at) {
    await page.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await page.locator(`[data-item="${at}"]`).getByRole('link').click();
    await drawer().getByTestId('media-versions').waitFor();
  }

  async function shot(name) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await settled();
    await page.screenshot({ path: path.join(SHOTS, `media-docs-full-${name}.png`) });
  }

  /** Remembers the very element, to be asked for later. */
  const keep = (locator) => locator.evaluate((element) => void (window.kept = element));
  const isKept = (locator) => locator.evaluate((element) => window.kept === element);

  before(async () => {
    t = await mediaSites({ ids: ['a'] });
    const file = (at, bytes, original) => placed(t, at, Buffer.from(bytes), { original });
    await file('files/manual', pdfOf(12), 'pdf');
    await file('files/model', boxModel(), 'glb');
    await file('files/cube', boxModel([2, 2, 2]), 'glb');
    await file('files/sign', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${SIGN}</svg>`, 'svg');
    await placed(t, 'files/notes', Buffer.from(LINES), { ext: 'txt' });
    await placed(t, 'files/short', Buffer.from(LINES.split('\n').slice(0, 24).join('\n')), { ext: 'txt' });
    await placed(t, 'files/table', Buffer.from(ROWS.join('\n')), { ext: 'csv' });
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
  });
  beforeEach(async () => {
    await page?.close();
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    problems = [];
    reads = 0;
    page.on('console', (m) => ['error', 'warning'].includes(m.type()) && problems.push(m.text()));
    page.on('pageerror', (error) => problems.push(String(error)));
    page.on('request', (request) => /\/versions\/\d+$/.test(request.url()) && (reads += 1));
    await page.addInitScript(watch);
    await signInBrowser(page, admin);
  });

  /** The page Chrome's viewer is on; its frame is one of the browser's own. */
  async function pdfPage() {
    const viewer = page.frames().find((one) => one.url().startsWith('chrome-extension://'));
    return viewer.evaluate(() => document.querySelector('pdf-viewer').viewport.getMostVisiblePage() + 1);
  }

  async function openModel(at) {
    await open(at);
    await look('model').first().click();
    await drawer().getByTestId('media-model-contents').filter({ hasText: /./ }).waitFor();
    await settled();
  }

  /** What is seen of the model, without its edge, where the focus is marked. */
  async function seenModel() {
    const stage = drawer().getByTestId('media-model').filter({ visible: true });
    const { x, y, width, height } = await stage.boundingBox();
    return page.screenshot({ clip: { x: x + 10, y: y + 10, width: width - 20, height: height - 20 } });
  }

  test('a PDF is not loaded again, and stays on its page', async () => {
    const pdf = () => drawer().getByTestId('media-pdf');
    await open('files/manual');
    await look('PDF').first().click();
    await pdf().waitFor();
    await page.waitForTimeout(1500);
    await keep(pdf());
    await pdf().evaluate((el) => {
      window.loads = 0;
      el.addEventListener('load', () => (window.loads += 1));
    });
    const { x, y } = await pdf().boundingBox();
    await page.mouse.move(x + 250, y + 300);
    for (let i = 0; i < 10; i += 1) await page.mouse.wheel(0, 400);
    await settled();
    const at = await pdfPage();
    assert.ok(at > 2, `page ${at}`);

    await grow().click();
    await settled();
    const box = await pdf().boundingBox();
    assert.ok(box.width > 1350 && box.height > 750, JSON.stringify(box));
    assert.equal(await pdfPage(), at);
    assert.match(await full().innerText(), /manual\s+Version 1/);
    await page.waitForTimeout(800);
    await shot('pdf');
    // The browser's viewer takes the keys; the way back is above it.
    await pdf().click({ position: { x: 600, y: 300 } });
    await page.keyboard.press('Escape');
    if (await full().count()) await back().click();
    await full().waitFor({ state: 'detached' });
    await settled();
    assert.equal(await pdfPage(), at);
    assert.ok(await isKept(pdf()));
    assert.equal(await page.evaluate(() => window.loads), 0);
    assert.equal(reads, 1);
    assert.ok(await isFocused(grow()));
    await drawer().getByRole('button', { name: 'Close', exact: true }).click();
    await drawer().waitFor({ state: 'detached' });
    await settled();
    assert.equal(await page.evaluate(() => window.addresses.size), 0);
    assert.deepEqual(problems, []);
  });

  test('a PDF is reached by keyboard, and left again', async () => {
    const pdf = () => drawer().getByTestId('media-pdf');
    const press = async (key) => {
      await page.keyboard.press(key);
      await page.waitForTimeout(100);
    };
    await open('files/manual');
    await look('PDF').first().click();
    await pdf().waitFor();
    await page.waitForTimeout(1500);
    await grow().focus();
    await press('Enter');
    await full().waitFor();
    assert.ok(await isFocused(back()));
    await press('Tab');
    assert.ok(await isFocused(pdf()), 'the keys go into the PDF');
    // The browser's viewer has a toolbar before the pages.
    for (let i = 0; i < 30 && (await pdfPage()) === 1; i += 1) {
      for (let n = 0; n < 3; n += 1) await press('PageDown');
      if ((await pdfPage()) === 1) await press('Tab');
    }
    assert.ok((await pdfPage()) > 1, 'its pages are read by keyboard');
    assert.ok(await isFocused(pdf()));
    for (let i = 0; i < 30 && !(await isFocused(back())); i += 1) await press('Tab');
    assert.ok(await isFocused(back()), 'Tab leads out of it at its end');
    await press('Shift+Tab');
    assert.ok(await isFocused(pdf()), 'Shift and Tab lead into it too');
    for (let i = 0; i < 30 && !(await isFocused(back())); i += 1) await press('Shift+Tab');
    assert.ok(await isFocused(back()), 'and out at its start');
    await press('Enter');
    await full().waitFor({ state: 'detached' });
  });

  test('Escape ends the full window, then the details', async () => {
    await open('files/notes');
    await grow().focus();
    await page.keyboard.press('Enter');
    await full().waitFor();
    assert.ok(await isFocused(back()));
    await page.keyboard.press('Escape');
    await full().waitFor({ state: 'detached' });
    assert.ok(await drawer().isVisible());
    assert.ok(await isFocused(grow()), 'the focus is where it was');
    await page.keyboard.press('Escape');
    await drawer().waitFor({ state: 'detached' });
  });

  test('nothing behind it is reached', async () => {
    await open('files/notes');
    await grow().click();
    await full().waitFor();
    for (const key of ['Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab']) {
      await page.keyboard.press(key);
      assert.ok(await full().evaluate((el) => el.contains(document.activeElement)), key);
    }
    await drawer()
      .locator('input')
      .first()
      .evaluate((el) => el.focus());
    assert.ok(await full().evaluate((el) => el.contains(document.activeElement)), 'a field of the details');
    const isCovered = await full().evaluate((el) =>
      [
        [2, 2],
        [1438, 898],
        [1438, 2],
      ].every(([x, y]) => el.contains(document.elementFromPoint(x, y))),
    );
    assert.ok(isCovered);
  });

  for (const [at, width] of [
    ['files/notes', 1440],
    ['files/table', 1440],
    ['files/notes', 375],
  ]) {
    test(`the place in a text stays (${at}, ${width} pixels wide)`, async () => {
      await page.setViewportSize({ width, height: 800 });
      await open(at);
      const text = drawer().getByTestId('media-text');
      await text.waitFor();
      await keep(text);
      /** Around the first letter that is seen. */
      const reading = () =>
        text.evaluate((el) => {
          const { left, top } = el.getBoundingClientRect();
          const head = el.querySelector('thead')?.offsetHeight ?? 0;
          const { offsetNode, offset } = document.caretPositionFromPoint(left + 16, top + head + 16);
          return { offset, start: offsetNode.data.slice(0, 20) };
        });
      await text.evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
      const before = await reading();
      const isNear = (now) => now.start === before.start && Math.abs(now.offset - before.offset) < 160;
      await grow().click();
      await settled();
      const large = await reading();
      assert.ok(isNear(large), JSON.stringify({ before, large }));
      await shot(`${at.slice(6)}-${width}`);
      const box = await text.boundingBox();
      assert.ok(box.width > width - 60 && box.height > 600, JSON.stringify(box));
      const letters = await text.evaluate((el) => (el.querySelector('pre') ?? el).clientWidth);
      if (at === 'files/notes') assert.ok(letters < 850, 'its lines stay readable');
      await page.keyboard.press('Escape');
      await settled();
      const again = await reading();
      assert.ok(isNear(again), JSON.stringify({ before, again }));
      assert.ok(await isKept(text));
      assert.equal(reads, 1);
    });
  }

  test('a text that is seen whole in the full window comes back at the line that was read', async () => {
    await open('files/short');
    const text = drawer().getByTestId('media-text');
    await text.waitFor();
    await text.evaluate((el) => (el.scrollTop = 150));
    await grow().click();
    await settled();
    assert.ok(await text.evaluate((el) => el.scrollHeight <= el.clientHeight), 'nothing to scroll');
    await back().click();
    await full().waitFor({ state: 'detached' });
    await settled();
    assert.equal(await text.evaluate((el) => el.scrollTop), 150);
  });

  test('the details stay where they were scrolled to', async () => {
    await open('files/notes');
    await look('text of version 1').click();
    const second = grow().nth(1);
    await second.waitFor();
    await second.scrollIntoViewIfNeeded();
    const body = drawer().locator('[data-slot="drawer-body"]');
    const placeOf = () => body.evaluate((el) => el.scrollTop);
    const before = await placeOf();
    assert.ok(before > 0);
    await second.click();
    await full().waitFor();
    await page.keyboard.press('Escape');
    await full().waitFor({ state: 'detached' });
    assert.equal(await placeOf(), before);
  });

  test('a drawing fills it, after its address is gone', async () => {
    await open('files/sign');
    const drawing = drawer().getByTestId('media-drawing');
    await drawing.waitFor();
    await settled();
    assert.equal(await page.evaluate(() => window.addresses.size), 0);
    await grow().click();
    await settled();
    assert.ok((await drawing.boundingBox()).height > 700);
    await shot('svg');
    await back().click();
    await full().waitFor({ state: 'detached' });
    assert.ok((await drawing.boundingBox()).height < 260);
    assert.deepEqual(problems, []);
  });

  for (const [width, colorScheme] of [
    [1440, 'light'],
    [375, 'dark'],
  ]) {
    test(`a model keeps its turn and is drawn at every size (${width} pixels wide)`, async () => {
      await page.setViewportSize({ width, height: 800 });
      await page.emulateMedia({ colorScheme });
      await openModel('files/model');
      const stage = drawer().getByTestId('media-model').filter({ visible: true });
      for (let i = 0; i < 3; i += 1) await page.keyboard.press('ArrowRight');
      await settled();
      await keep(stage.locator('canvas'));
      const inDrawer = await seenModel();
      // After every paint: whether the drawing has the size of its place.
      await stage.evaluate((host) => {
        window.misfits = 0;
        const canvas = host.querySelector('canvas');
        const isFit = () => canvas.clientWidth === host.clientWidth && canvas.clientHeight === host.clientHeight;
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = () => (window.misfits += isFit() ? 0 : 1);
        const look = () => {
          port2.postMessage(null);
          requestAnimationFrame(look);
        };
        look();
      });
      await grow().click();
      await settled();
      const box = await stage.boundingBox();
      assert.ok(box.width > width - 40 && box.height > 550, JSON.stringify(box));
      await shot(`model-${width}-${colorScheme}`);
      await back().click();
      await settled();
      assert.ok(await looksSame(inDrawer, await seenModel()), 'looked at from the same side');
      assert.equal(await page.evaluate(() => window.misfits), 0);
      assert.ok(await isKept(stage.locator('canvas')));
      await grow().click();
      await page.mouse.move(width / 2, 400);
      const before = await stage.locator('canvas').screenshot();
      await page.mouse.wheel(0, -200);
      await settled();
      const nearer = await stage.locator('canvas').screenshot();
      assert.ok(!(await looksSame(before, nearer)), 'the wheel zooms without a click');
      await page.keyboard.press('Escape');
      await full().waitFor({ state: 'detached' });
      await drawer().getByRole('button', { name: 'Close', exact: true }).click();
      await drawer().waitFor({ state: 'detached' });
      assert.equal(await openContexts(), 0);
      assert.deepEqual(problems, []);
    });
  }

  for (const viewport of [
    { width: 1900, height: 700 },
    { width: 375, height: 800 },
  ]) {
    test(`a view that was reset in the full window fits the details too (${viewport.width} pixels wide)`, async () => {
      await page.setViewportSize(viewport);
      await openModel('files/cube');
      const first = await seenModel();
      await page.keyboard.press('ArrowRight');
      await grow().click();
      await full().getByRole('button', { name: 'Reset view', exact: true }).click();
      await settled();
      await back().click();
      await settled();
      assert.ok(await looksSame(first, await seenModel()));
    });
  }

  const openContexts = () =>
    page.evaluate(() => [...window.contexts].filter((context) => !context.isContextLost()).length);

  for (const [what, breakIt, reason, isLarge] of [
    [
      'a size the browser cannot give',
      () => {
        const refuse = () => {
          throw new Error('broken on purpose');
        };
        Object.defineProperty(document.querySelector('canvas'), 'width', { get: () => 1, set: refuse });
      },
      'This browser could not draw it.',
      false,
    ],
    [
      'graphics memory that is taken away',
      () => [...window.contexts].at(-1).getExtension('WEBGL_lose_context').loseContext(),
      'The browser took the graphics memory away from it.',
      true,
    ],
  ]) {
    test(`${what} ends the model with a message, and the focus goes to another try`, async () => {
      await openModel('files/model');
      if (isLarge) await grow().click();
      await page.evaluate(breakIt);
      if (!isLarge) await grow().click();
      await full().getByRole('alert').filter({ hasText: reason }).waitFor();
      assert.equal(await page.locator('canvas').count(), 0);
      assert.equal(await openContexts(), 0);
      await page.keyboard.press('Escape');
      await full().waitFor({ state: 'detached' });
      const again = drawer().getByRole('button', { name: 'Try again', exact: true });
      assert.ok(await isFocused(again));
      await page.keyboard.press('Enter');
      await drawer().getByTestId('media-model-contents').filter({ hasText: /./ }).waitFor();
      assert.equal(await openContexts(), 1);
    });
  }

  test('a PDF on a phone, in the dark', async () => {
    await page.setViewportSize({ width: 375, height: 800 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await open('files/manual');
    await look('PDF').first().click();
    await drawer().getByTestId('media-pdf').waitFor();
    await grow().click();
    await page.waitForTimeout(1500);
    const { x, width } = await back().boundingBox();
    assert.ok(x > 0 && x + width <= 375);
    await shot('pdf-375-dark');
  });
});
