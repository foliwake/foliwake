// Drawings (SVG), text and PDFs of Media in Chrome against a real `foliwake admin`, under its real
// Content-Security-Policy: nothing in a file runs, nothing it names is fetched, no more of it is read than is shown,
// and a file that is not shown says why while the rest of the details goes on. FOLIWAKE_SHOTS=<folder> keeps
// screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { mediaSites, newRequest, placed } from '../core/media-site.js';
import { launchBrowser } from '../helpers/browser.js';
import { hasFrame } from '../helpers/frames.js';
import { bombSvg, hostileSvg, pdfOf } from '../helpers/documents.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
const SVG = 'xmlns="http://www.w3.org/2000/svg"';
const svg = (attributes, body) => Buffer.from(`<svg ${SVG} ${attributes}>${body}</svg>`);
const line = (colour, y) => `<path d="M10 ${y}H110" stroke="${colour}" stroke-width="3"/>`;
const RED_SQUARE = '<rect width="100" height="100" fill="#ff0000"/>';
const LINES = ['black', 'white', '#1a6b3c'].map((colour, i) => line(colour, 15 + 15 * i)).join('');
const readerRow = (_, i) => `"Reader ${i}",თბილისი,"a, b\nand c"`;
const ROWS = ['name,town,note', ...Array.from({ length: 70 }, readerRow)];

describe('Media, documents', { timeout: 300_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  let problems;
  let requests;

  const drawer = () => page.getByTestId('media-drawer');
  const versions = () => drawer().getByTestId('media-versions');
  const button = (within, name) => within.getByRole('button', { name, exact: true });
  const picture = () => drawer().getByTestId('media-drawing');
  const contents = () => drawer().getByTestId('media-text');
  const frame = () => drawer().getByTestId('media-pdf');
  const look = (what) => drawer().getByRole('button', { name: new RegExp(`^Look at the ${what}`) });
  const said = () => drawer().getByRole('alert').filter({ hasText: 'Version 1 is not shown.' });
  const settled = () => page.waitForTimeout(400);
  const ofFile = () => requests.filter(({ url }) => /\/versions\/\d+$/.test(url));
  const isFocused = (locator) => locator.evaluate((element) => element === document.activeElement);

  async function open(at) {
    await page.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await page.locator(`[data-item="${at}"]`).getByRole('link').click();
    await versions().waitFor();
  }

  async function shot(name) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await settled();
    await page.screenshot({ path: path.join(SHOTS, `media-docs-${name}.png`) });
  }

  /** The colour in the middle of an element. */
  async function middleOf(locator) {
    const { x, y, width, height } = await locator.boundingBox();
    const clip = { x: x + width / 2 - 2, y: y + height / 2 - 2, width: 4, height: 4 };
    const { channels } = await sharp(await page.screenshot({ clip })).stats();
    return channels.slice(0, 3).map(({ mean }) => Math.round(mean));
  }

  before(async () => {
    t = await mediaSites({ ids: ['a'] });
    const file = (at, bytes, original, more) => placed(t, at, Buffer.from(bytes), { original, ...more });
    const data = (at, text, ext) => placed(t, at, Buffer.from(text), { ext });
    const { id } = await file('drawings/sign', svg('viewBox="0 0 100 100"', RED_SQUARE), 'svg');
    const change = { site: 'a', request: newRequest(), item: `~${id}`, rev: 1 };
    const second = await t.upload('a', svg('viewBox="0 0 100 100"', `<!-- 2 -->${RED_SQUARE}`), 'fwdl', 'media/files');
    await t.author.media.addVersion({ ...change, file: { ...second, original: 'svg' } });
    await file('drawings/hostile', hostileSvg(), 'svg');
    await file('drawings/bare', svg('', RED_SQUARE.replaceAll('100', '4000')), 'svg');
    await file('drawings/lines', svg('viewBox="0 0 120 60"', LINES), 'svg');
    await file('drawings/bomb', bombSvg(), 'svg');
    await file('drawings/circle', svg('viewBox="0 0 100 100"', `<g id="a">${RED_SQUARE}<use href="#a"/></g>`), 'svg');
    await file('drawings/broken', '<html><script>window.ran = true</script></html>', 'svg');
    await file('drawings/large', svg('viewBox="0 0 100 100"', `<!--${'x'.repeat(600_000)}-->${RED_SQUARE}`), 'svg');
    await data('text/table', ROWS.join('\n'), 'csv');
    await data('text/long', `${'მ'.repeat(33_000)}`, 'txt');
    await data('text/line', JSON.stringify(Array.from({ length: 40_000 }, (_, i) => i)), 'json');
    await data('text/settings', '{"name":"foliwake","id":12345678901234567890,"list":[1,2]}', 'json');
    await file('text/page', '<img src="https://example.com/x.png" onerror="window.ran = true"><b>bold</b>', 'html');
    await file('text/other', Buffer.from([0xcf, 0xf0, 0xe8]), 'md');
    const manual = await file('pdf/manual', pdfOf(2), 'pdf');
    const next = await t.upload('a', pdfOf(3), 'fwdl', 'media/files');
    const newer = { site: 'a', request: newRequest(), item: `~${manual.id}`, rev: 1 };
    await t.author.media.addVersion({ ...newer, file: { ...next, original: 'pdf' } });
    await file('pdf/page', '<html><script>parent.ran = true</script></html>', 'pdf');
    await file('pdf/lost', pdfOf(1), 'pdf', { stored: null });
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
    requests = [];
    page.on('console', (m) => ['error', 'warning'].includes(m.type()) && problems.push(m.text()));
    page.on('pageerror', (error) => problems.push(String(error)));
    page.on('request', (request) => requests.push({ url: request.url(), range: request.headers().range }));
    // Keeps every blob: address that is made, and of what type, until it is given back.
    await page.addInitScript(() => {
      window.addresses = new Map();
      const { createObjectURL, revokeObjectURL } = URL;
      URL.createObjectURL = (blob) => {
        const address = createObjectURL.call(URL, blob);
        window.addresses.set(address, blob.type);
        return address;
      };
      URL.revokeObjectURL = (address) => {
        window.addresses.delete(address);
        revokeObjectURL.call(URL, address);
      };
    });
    await signInBrowser(page, admin);
  });

  const openAddresses = () => page.evaluate(() => window.addresses.size);
  const ran = () => page.evaluate(() => window.ran === true);
  const fromElsewhere = () =>
    requests.map(({ url }) => url).filter((url) => !url.replace('blob:', '').startsWith(admin.origin));

  describe('drawings', () => {
    test('a small one is shown at once, and its address is gone when it is drawn', async () => {
      await open('drawings/sign');
      await picture().waitFor();
      await settled();
      assert.equal(await picture().evaluate((img) => img.localName), 'img');
      assert.deepEqual(await middleOf(picture()), [255, 0, 0]);
      assert.equal(await openAddresses(), 0, 'nobody can open it as a page');
      assert.equal(ofFile().length, 1, 'the versions wait for a click');
      await look('drawing of version 1').click();
      await picture().nth(1).waitFor();
      await shot('svg');
      await picture().nth(1).scrollIntoViewIfNeeded();
      await settled();
      const [red, green] = await middleOf(picture().nth(1));
      assert.ok(red > 245 && green < 20);
      await versions()
        .getByRole('button', { name: /^Close the drawing/ })
        .click();
      assert.ok(await isFocused(look('drawing of version 1')), 'the focus is back');
      assert.deepEqual(problems, []);
    });

    test('a hostile one runs nothing and fetches nothing', async () => {
      await open('drawings/hostile');
      await picture().waitFor();
      await settled();
      await page.mouse.move(1200, 300);
      await picture().click();
      await settled();
      assert.equal(await ran(), false);
      assert.deepEqual(fromElsewhere(), []);
      assert.equal(await page.locator('svg [data-hostile], foreignObject').count(), 0, 'it is no part of the page');
      assert.deepEqual(problems, []);
      await shot('svg-hostile');
    });

    test('one without a size is seen', async () => {
      await open('drawings/bare');
      await picture().waitFor();
      await settled();
      assert.deepEqual(await middleOf(picture()), [255, 0, 0]);
    });

    test('black and white lines are both seen, in the light and in the dark', async () => {
      for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme });
        await open('drawings/lines');
        await picture().waitFor();
        await settled();
        const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
        assert.equal(isDark, colorScheme === 'dark');
        const { data, info } = await sharp(await picture().screenshot())
          .raw()
          .toBuffer({ resolveWithObject: true });
        const has = (from, to) =>
          Array.from({ length: info.width * info.height }, (_, i) => data[i * info.channels]).some(
            (red) => red >= from && red <= to,
          );
        assert.ok(has(0, 5) && has(250, 255) && has(160, 190), 'black, white, and the grey behind both');
        await shot(`svg-lines-${colorScheme}`);
        await button(drawer(), 'Close').click();
      }
    });

    test('one that would stop the page is not drawn; one that names itself is', async () => {
      await open('drawings/bomb');
      await said().waitFor();
      assert.match(await said().innerText(), /so many parts/);
      assert.equal(await picture().count(), 0);
      await shot('svg-refused');
      await open('drawings/circle');
      await picture().waitFor();
    });

    test('what is no SVG says so, and the rest goes on', async () => {
      await open('drawings/broken');
      await said().waitFor();
      assert.match(await said().innerText(), /damaged, or it is no SVG/);
      assert.equal(await ran(), false);
      await drawer().getByLabel('Title').fill('Another title');
      await button(drawer(), 'Save description').click();
      await drawer().getByText('Saved', { exact: true }).waitFor();
      assert.equal(ofFile().length, 1, 'saving its words does not read it again');
    });

    test('a larger one waits for a click', async () => {
      await open('drawings/large');
      await settled();
      assert.deepEqual(ofFile(), []);
      await look('drawing').first().click();
      await picture().waitFor();
      assert.deepEqual(problems, []);
    });
  });

  describe('text', () => {
    test('the first rows of a table, which scrolls by itself', async () => {
      await open('text/table');
      await contents().waitFor();
      assert.equal(await contents().locator('tbody tr').count(), 50);
      assert.equal(await contents().getByRole('columnheader').count(), 3);
      assert.equal(await contents().getByRole('cell').nth(2).innerText(), 'a, b\nand c');
      await drawer().getByText('The first 50 of 70 rows · 3 columns').waitFor();
      await shot('csv');
      await page.setViewportSize({ width: 375, height: 800 });
      const wide = () => drawer().evaluate((el) => el.querySelector('[data-slot="drawer-body"]').scrollWidth);
      assert.ok((await wide()) <= 375, 'the page itself does not scroll sideways');
      await shot('csv-375');
    });

    test('of a long file only the start is asked for, and no half letter is shown', async () => {
      await open('text/long');
      await contents().waitFor();
      assert.deepEqual(
        ofFile().map(({ range }) => range),
        ['bytes=0-63999'],
      );
      assert.equal(await contents().innerText(), 'მ'.repeat(21_333));
      await drawer().getByText('The first 64 KB of 99 KB').waitFor();
    });

    test('JSON has its lines and its numbers; one long line does not widen the details', async () => {
      await open('text/settings');
      await contents().waitFor();
      assert.match(await contents().innerText(), /^ {2}"id": 12345678901234567890,$/m);
      await shot('json');
      await page.emulateMedia({ colorScheme: 'dark' });
      await shot('json-dark');
      await open('text/line');
      await contents().waitFor();
      const isWider = await contents().evaluate((el) => el.scrollWidth > el.clientWidth);
      assert.equal(isWider, false);
      await shot('json-line');
    });

    test('a page is shown as its text', async () => {
      await open('text/page');
      await contents().waitFor();
      assert.match(await contents().innerText(), /<img src="https:\/\/example.com\/x.png" onerror=/);
      assert.equal(await contents().locator('img, b').count(), 0);
      assert.equal(await ran(), false);
      assert.deepEqual(fromElsewhere(), []);
      assert.deepEqual(problems, []);
    });

    test('text in another encoding is said, not shown', async () => {
      await open('text/other');
      await said().waitFor();
      assert.match(await said().innerText(), /not text in UTF-8/);
      assert.equal(await button(said(), 'Try again').count(), 0, 'it would be the same again');
      await shot('text-refused');
    });

    test('closing the details ends what is on its way', async () => {
      let asked;
      const isAsked = new Promise((resolve) => (asked = resolve));
      await page.route(/\/versions\/1$/, asked);
      const ended = page.waitForEvent('requestfailed', (request) => /\/versions\/1$/.test(request.url()));
      await open('text/table');
      await isAsked;
      await drawer().getByRole('status').filter({ hasText: 'Loading the text' }).waitFor();
      await button(drawer(), 'Close').click();
      assert.match((await ended).failure().errorText, /ABORTED/);
    });

    test('when the network fails, another try helps', async () => {
      await page.route(/\/versions\/1$/, (route) => route.abort(), { times: 1 });
      await open('text/table');
      await button(said(), 'Try again').click();
      await contents().waitFor();
    });
  });

  describe('PDFs', () => {
    /** The document in the frame: Chrome's own viewer has a frame in it. */
    const isShown = async () => {
      await frame().waitFor();
      const inner = () => page.frames().some((one) => one.url().startsWith('chrome-extension://'));
      for (let i = 0; i < 50 && !inner(); i += 1) await page.waitForTimeout(100);
      assert.ok(inner(), 'the browser opened its viewer');
    };

    test('nothing is read before a click, and then it is in the frame', async () => {
      await open('pdf/manual');
      await settled();
      assert.deepEqual(ofFile(), []);
      assert.equal(page.frames().length, 1);
      assert.equal(await drawer().getByText('A link in a PDF can open in place of this dashboard.').count(), 3);
      await shot('pdf-closed');
      await look('PDF').first().click();
      await isShown();
      const [address] = await page.evaluate(() => [...window.addresses]);
      assert.ok((await frame().getAttribute('src')).startsWith(`${address[0]}#`));
      assert.equal(address[1], 'application/pdf');
      await page.waitForTimeout(1500);
      await shot('pdf');
      assert.deepEqual(problems, []);
    });

    test('one is open at a time, and closing gives its address back', async () => {
      await open('pdf/manual');
      await look('PDF').first().click();
      await isShown();
      assert.equal(await openAddresses(), 1);
      await look('PDF of version 1').click();
      await versions().getByTestId('media-pdf').waitFor();
      assert.equal(await frame().count(), 1);
      assert.equal(await openAddresses(), 1);
      await button(drawer(), 'Close the PDF').click();
      assert.equal(await openAddresses(), 0);
      assert.ok(await isFocused(look('PDF of version 1')), 'the focus is back');
      await look('PDF').first().click();
      await isShown();
      await button(drawer(), 'Close').click();
      await drawer().waitFor({ state: 'detached' });
      assert.equal(await openAddresses(), 0);
    });

    test('a page that is called a PDF is not opened', async () => {
      await open('pdf/page');
      await look('PDF').first().click();
      await said().waitFor();
      assert.match(await said().innerText(), /damaged, or it is no PDF/);
      assert.equal(await frame().count(), 0);
      assert.equal(await ran(), false);
      assert.equal(await openAddresses(), 0);
    });

    test('one that is not in the storage says so', async () => {
      await open('pdf/lost');
      await look('PDF').first().click();
      await said().waitFor();
      assert.match(await said().innerText(), /storage/);
    });

    test('a browser without a viewer offers the download', async () => {
      await page.evaluate(() => Object.defineProperty(navigator, 'pdfViewerEnabled', { value: false }));
      await open('pdf/manual');
      await drawer().getByText('This browser shows no PDF in a page.').first().waitFor();
      assert.equal(await look('PDF').count(), 0);
      const started = page.waitForEvent('download');
      await button(drawer(), 'Download the file').click();
      assert.equal((await started).suggestedFilename(), 'manual-v2.pdf');
    });

    test('on a narrow screen', async () => {
      await page.setViewportSize({ width: 375, height: 800 });
      await page.emulateMedia({ colorScheme: 'dark' });
      await open('pdf/manual');
      await look('PDF').first().click();
      await isShown();
      const { x, width } = await frame().boundingBox();
      assert.ok(x >= 0 && width > 300 && x + width <= 375, `${x}, ${width}`);
      const body = drawer().locator('[data-slot="drawer-body"]');
      assert.ok((await body.evaluate((el) => el.scrollWidth)) <= 375, 'nothing scrolls sideways');
      await page.waitForTimeout(1500);
      await shot('pdf-375-dark');
    });
  });

  for (const [at, bytes, words] of [
    ['drawings/sign', 5_000_001, 'Drawings up to 5 MB are shown here.'],
    ['pdf/manual', 50_000_001, 'PDFs up to 50 MB are shown here.'],
  ]) {
    test(`one that is too large is only downloaded, and nothing is asked (${at})`, async () => {
      await page.route(/\/api\/rpc\/media\.get/, async (route) => {
        // Sent from here it lacks the browser's Sec-Fetch-Site, which the dashboard's listener asks for.
        const response = await route.fetch({ headers: { ...route.request().headers(), origin: admin.origin } });
        const body = (await response.text()).replaceAll(/"bytes":\d+/g, `"bytes":${bytes}`);
        await route.fulfill({ response, body });
      });
      await open(at);
      assert.equal(await drawer().getByText(words).count(), 3);
      assert.equal(
        await drawer()
          .getByRole('button', { name: /^Look at/ })
          .count(),
        0,
      );
      assert.equal(await button(drawer(), 'Download the file').count(), 1);
      assert.deepEqual(ofFile(), []);
    });
  }
});

const FRAMES = {
  'an element': 'const a = <iframe src={at} />;',
  'an element right after a text': 'const a = <div>Preview<object data={at} /></div>;',
  'an element with an end': 'const a = <p>Look at<embed src={at}></embed></p>;',
  'one a script makes': "document.createElement('object');",
  'one of a namespace': "document.createElementNS(HTML, 'embed');",
  'one React makes': "createElement('object', { data: at });",
  'a name for later': "const tag = 'iframe';",
  'a text of HTML': 'const html = `<b>${title}</b><iframe src="${at}">`;',
  'a name chosen in the call': "document.createElement(isShown ? 'object' : 'div')",
};
const NO_FRAMES = {
  'a type argument': 'const known = new WeakMap<object, string>();',
  'the only type argument': 'const all = new Set<object>();',
  'a question about a type': "const is = typeof it === 'object';",
  'a comment': '// Never an <iframe>.\nconst a = 1;',
  'a typeof beside an element': "document.createElement(typeof a === 'object' ? 'p' : 'div')",
};
for (const [what, source] of Object.entries(FRAMES)) {
  test(`a frame is found: ${what}`, () => assert.equal(hasFrame(source), true));
}
for (const [what, source] of Object.entries(NO_FRAMES)) {
  test(`no frame: ${what}`, () => assert.equal(hasFrame(source), false));
}

test('only the PDF viewer has a frame, and no file is opened as a page', async () => {
  const root = fileURLToPath(new URL('../../admin-ui/src/', import.meta.url));
  const files = (await readdir(root, { recursive: true })).filter((file) => /\.tsx?$/.test(file));
  const texts = await Promise.all(files.map(async (file) => [file, await readFile(path.join(root, file), 'utf8')]));
  const having = (isThere) => texts.filter(([file, text]) => isThere(text, file)).map(([file]) => file);
  assert.deepEqual(having(hasFrame), ['screens/media/viewers/pdf.tsx']);
  const isPage = (text) => /dangerouslySetInnerHTML|innerHTML|srcDoc/.test(text);
  assert.deepEqual(having(isPage), []);
});
