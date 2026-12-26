// Looking closely at a picture, where it stands and its original, in Chrome against a real `foliwake admin` and a real
// site on local folders whose pages show the pictures. FOLIWAKE_SHOTS=<folder> keeps screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import sharp from 'sharp';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { fileOf } from '../core/media-site.js';
import { launchBrowser } from '../helpers/browser.js';
import { fileFor } from './media-pictures.js';
import { catalogOf, pagesOf, sign, signSite } from './media-signs.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
const WIDE = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const RED = '#b3201f';
const BLUE = '#1f4fb3';
const GREEN = '#1f8a3f';

describe('Media, looked at closely', { timeout: 280_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  let items;
  let pages;
  const bytes = {};
  const problems = [];

  async function open(viewport, colorScheme = 'light') {
    const isPhone = viewport === PHONE;
    const context = await browser.newContext({ viewport, colorScheme, hasTouch: isPhone, isMobile: isPhone });
    const opened = await context.newPage();
    const isExpected = (m) => /status of (4\d\d|5\d\d)|net::ERR_/.test(m.text());
    opened.on('console', (m) => m.type() === 'error' && !isExpected(m) && problems.push(m.text()));
    opened.on('pageerror', (error) => problems.push(String(error)));
    await signInBrowser(opened, admin);
    await opened.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
    return opened;
  }

  async function shot(name, of = page) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await of.waitForLoadState('networkidle');
    await of.waitForTimeout(500);
    await of.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }

  const drawer = (of = page) => of.getByTestId('media-drawer');
  const viewer = (of = page) => of.getByTestId('media-viewer');
  const picture = (of = page) => viewer(of).getByTestId('viewer-picture');
  const zoom = (of = page) => viewer(of).getByTestId('viewer-zoom').innerText();
  const press = (key) => page.keyboard.press(key);
  const showsVersion = (text, of = page) => viewer(of).locator('header').getByText(text).waitFor();
  /** Waits until a screen reader is told a text. */
  const told = (text) => viewer().getByTestId('viewer-said').filter({ hasText: text }).waitFor({ state: 'attached' });
  const boxOf = (of = page) => picture(of).first().boundingBox();
  const focused = (of = page) => of.evaluate(() => document.activeElement?.getAttribute('aria-label'));

  /** The box of an element once it stays where it is: a window that was divided is measured again. */
  async function settledBox(element) {
    for (let before = await element.boundingBox(); ;) {
      await page.waitForTimeout(100);
      const now = await element.boundingBox();
      if (JSON.stringify(now) === JSON.stringify(before)) return now;
      before = now;
    }
  }

  /** The colour of the rim that a pane really shows, from a picture of the screen. */
  async function rimIn(pane, of = page) {
    const stage = viewer(of).getByTestId('viewer-stage').nth(pane);
    await of.waitForFunction((n) => document.querySelectorAll('[data-testid=viewer-picture]').length > n, pane);
    const box = await settledBox(picture(of).nth(pane));
    const frame = await stage.boundingBox();
    const { data, info } = await sharp(await stage.screenshot())
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const scale = info.width / frame.width;
    const [x, y] = [box.x - frame.x + box.width * (320 / 1200), box.y - frame.y + box.height * (370 / 800)];
    const at = (Math.round(y * scale) * info.width + Math.round(x * scale)) * info.channels;
    const [red, green, blue] = data.subarray(at, at + 3);
    if (Math.max(red, green, blue) - Math.min(red, green, blue) < 40) return 'no colour';
    return red > green && red > blue ? 'red' : green > blue ? 'green' : 'blue';
  }

  async function openItem(item, of = page) {
    await of.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await of.locator(`[data-item="${item.path}"]`).getByRole('link').click();
    await drawer(of).getByTestId('media-pages').or(drawer(of).getByText('No page of the live site')).first().waitFor();
  }
  async function look(item, of = page) {
    await openItem(item, of);
    await drawer(of).getByTestId('media-look').click();
    await picture(of).first().waitFor();
  }
  async function closeAll(of = page) {
    if (await viewer(of).count()) await viewer(of).getByRole('button', { name: 'Close', exact: true }).click();
    await drawer(of).getByRole('button', { name: 'Close', exact: true }).click();
    await drawer(of).waitFor({ state: 'detached' });
  }

  before(async () => {
    t = await signSite();
    const catalog = catalogOf(t);
    pages = pagesOf(t.operator);
    bytes.first = await sign('40', RED);
    bytes.second = await sign('50', GREEN);
    items = {
      limit: await catalog.create('signs/speed-limit', bytes.first, 'A round sign with a red rim: at most 40.'),
      large: await catalog.create('signs/tunnel', await sign('4,5 m', BLUE, 3000), 'A blue sign with a height.'),
      unused: await catalog.create('signs/way', await sign('7', BLUE, 600), 'A blue sign.'),
    };
    const shows = '![](asset:signs/speed-limit)';
    await pages.push({ speed: shows, town: `Text.\n\n${shows}`, home: '![](asset:signs/tunnel)' });
    await pages.preview();
    await pages.publish(['speed', 'home']);
    items.limit = await catalog.replace('signs/speed-limit', bytes.second);
    await pages.preview(['town']);
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
    page = await open(WIDE);
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
  });

  test('the details say where a picture stands and what each place shows', async () => {
    await openItem(items.limit);
    const uses = drawer().getByTestId('media-uses');
    await uses.getByText('1 page, version 1', { exact: true }).waitFor();
    await uses.getByText('2 pages: version 2 on 1, version 1 on 1').waitFor();
    await uses
      .getByText(/Version 2 is the current one.* The live site and the preview still have an earlier one/)
      .waitFor();
    await uses.getByText(/Preview and publish the pages that use it/).waitFor();
    assert.match(await uses.getByRole('link', { name: 'Open Pages' }).getAttribute('href'), /#\/sites\/a\/pages$/);
    const row = uses.locator('[data-page="speed"]');
    assert.match(await row.getByRole('link', { name: 'speed', exact: true }).getAttribute('href'), /\/pages\/speed$/);
    assert.match(
      await row.innerText(),
      /\/speed[\s\S]*Live: version 1 \(earlier\)[\s\S]*Preview: version 1 \(earlier\)/,
    );
    assert.match(await uses.locator('[data-page="town"]').innerText(), /Live: not shown[\s\S]*Preview: version 2/);
    await uses.getByText(/pages that were never previewed, and drafts/).waitFor();
    const versions = drawer().getByTestId('media-versions').locator('li');
    assert.match(await versions.nth(0).innerText(), /Version 2[\s\S]*Current in the catalog[\s\S]*In the preview/);
    assert.doesNotMatch(await versions.nth(0).innerText(), /On the live site/);
    assert.match(await versions.nth(1).innerText(), /Version 1[\s\S]*On the live site[\s\S]*In the preview/);
  });

  test('a picture opens over the whole window, and Escape gives the focus back', async () => {
    const opener = drawer().getByTestId('media-look');
    await opener.focus();
    await press('Enter');
    await picture().waitFor();
    assert.equal(await focused(), 'Close');
    const box = await viewer().boundingBox();
    assert.deepEqual([box.width, box.height], [WIDE.width, WIDE.height]);
    assert.equal(await picture().getAttribute('alt'), 'A round sign with a red rim: at most 40.');
    await told('speed-limit, picture 1 of 3, version 2, fits the window');
    assert.equal(await rimIn(0), 'green');
    assert.equal(await viewer().getByTestId('viewer-notes').count(), 0, 'not reduced');
    await shot('viewer-1440-light');
    await press('Escape');
    await viewer().waitFor({ state: 'detached' });
    assert.equal(await opener.evaluate((element) => element === document.activeElement), true);
    assert.equal(await drawer().count(), 1, 'only the viewer is closed');
  });

  test('keys zoom and move; another version keeps the place and the size', async () => {
    await drawer().getByTestId('media-look').click();
    await picture().waitFor();
    await press('1');
    assert.equal(await zoom(), '100%');
    assert.equal((await boxOf()).width, 1200, 'one pixel of the picture is one of the screen');
    await press('ArrowDown');
    await showsVersion(/^Version 1 ·/);
    assert.equal(await rimIn(0), 'red', 'the other version is really there');
    await press('ArrowUp');
    await showsVersion(/^Version 2 ·/);
    assert.equal(await rimIn(0), 'green');
    for (let i = 0; i < 2; i += 1) await press('+');
    assert.equal(await zoom(), '225%');
    const before = await boxOf();
    await press('Shift+ArrowRight');
    await press('Shift+ArrowDown');
    const moved = await boxOf();
    assert.deepEqual([Math.round(before.x - moved.x), Math.round(before.y - moved.y)], [80, 80]);
    await press('ArrowDown');
    await showsVersion(/^Version 1 ·/);
    await picture().waitFor();
    assert.deepEqual(await boxOf(), moved);
    await told('version 1, zoom 225%');
    await press('ArrowUp');
    await showsVersion(/^Version 2 ·/);
    await press('0');
    assert.equal(await viewer().getByRole('button', { name: 'Fit' }).getAttribute('aria-pressed'), 'true');
    for (let i = 0; i < 12; i += 1) await press('+');
    assert.equal(await zoom(), '800%');
    await press('0');
  });

  test('the wheel zooms at the pointer with Ctrl, moves without it, and the mouse drags', async () => {
    // Wider than the window, so that no side of it is held in the middle.
    for (let i = 0; i < 3; i += 1) await press('+');
    const stage = await viewer().getByTestId('viewer-stage').boundingBox();
    const at = { x: stage.x + stage.width / 4, y: stage.y + stage.height / 2 };
    const placeUnder = async () => {
      const box = await boxOf();
      return (at.x - box.x) / box.width;
    };
    await page.mouse.move(at.x, at.y);
    const before = await placeUnder();
    await page.keyboard.down('Control');
    for (let i = 0; i < 5; i += 1) await page.mouse.wheel(0, -40);
    await page.keyboard.up('Control');
    await page.waitForFunction(() => document.querySelector('[data-testid=viewer-picture]').offsetWidth > 9000);
    assert.ok(Math.abs((await placeUnder()) - before) < 0.01, 'what is under the pointer stays there');
    const zoomed = await boxOf();
    await page.mouse.wheel(30, 0);
    await page.waitForFunction(
      (x) => document.querySelector('[data-testid=viewer-picture]').offsetLeft < x,
      zoomed.x - 20,
    );
    const wheeled = await boxOf();
    assert.equal(Math.round(zoomed.x - wheeled.x), 30);
    await page.mouse.down();
    await page.mouse.move(at.x + 50, at.y + 20);
    await page.mouse.up();
    const dragged = await boxOf();
    assert.deepEqual([dragged.x - wheeled.x, dragged.y - wheeled.y].map(Math.round), [50, 20]);
    await page.mouse.dblclick(at.x, at.y);
    assert.equal(await viewer().getByRole('button', { name: 'Fit' }).getAttribute('aria-pressed'), 'true');
    await page.mouse.click(at.x, at.y);
    await press('1');
    assert.equal(await zoom(), '100%', 'the keys work after a click on the picture');
    await press('0');
  });

  test('two versions side by side: the current and the one before, at one zoom and place', async () => {
    await viewer().getByRole('button', { name: 'Compare versions' }).click();
    await viewer().getByLabel('Version on the left').waitFor();
    const values = [];
    for (const side of ['left', 'right']) values.push(await viewer().getByLabel(`Version on the ${side}`).inputValue());
    assert.deepEqual(values, ['1', '2']);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid=viewer-picture]').length === 2);
    assert.deepEqual([await rimIn(0), await rimIn(1)], ['red', 'green'], 'each pane shows its own version');
    await viewer().getByLabel('Version on the left').selectOption('2');
    await viewer().getByLabel('Version on the right').selectOption('1');
    await showsVersion(/^Version 1 ·/);
    assert.deepEqual([await rimIn(0), await rimIn(1)], ['green', 'red']);
    await viewer().getByRole('button', { name: 'Download the original of version 1' }).waitFor();
    await viewer().getByLabel('Version on the left').selectOption('1');
    await viewer().getByLabel('Version on the right').selectOption('2');
    await press('1');
    await press('Shift+ArrowLeft');
    const inStage = (index) =>
      viewer()
        .getByTestId('viewer-picture')
        .nth(index)
        .evaluate((image) => [image.style.width, image.style.left, image.style.top]);
    assert.deepEqual(await inStage(0), await inStage(1));
    assert.deepEqual(await viewer().getByTestId('pane-zoom').allInnerTexts(), ['100%', '100%']);
    await told('versions 1 and 2 compared');
    await viewer().getByRole('button', { name: 'Compare versions' }).click();
    assert.equal(await viewer().getByTestId('viewer-stage').count(), 1);
  });

  test('left and right walk through the list; a reduced copy says so; closing opens the details of the last', async () => {
    await press('ArrowRight');
    await viewer().getByRole('heading', { name: 'tunnel' }).waitFor();
    await showsVersion(/3000 × 2000/);
    const notes = viewer().getByTestId('viewer-notes');
    await notes.getByText(/reduced to 1600 × 1067; the original has 3000 × 2000/).waitFor();
    assert.equal(await viewer().getByRole('button', { name: 'Compare versions' }).count(), 0, 'it has one version');
    assert.equal(
      await viewer().getByRole('button', { name: '1:1, every pixel of the reduced copy of version 1' }).count(),
      1,
    );
    await shot('viewer-reduced-1440-light');
    await press('ArrowRight');
    await viewer().getByRole('heading', { name: 'way' }).waitFor();
    const next = viewer().getByRole('button', { name: 'Next picture' });
    assert.equal(await next.getAttribute('aria-disabled'), 'true');
    await press('ArrowRight');
    await picture().waitFor();
    assert.equal(await zoom(), '100%', 'a small picture is not enlarged to fit');
    await press('Escape');
    await viewer().waitFor({ state: 'detached' });
    await drawer().getByRole('heading', { name: 'way' }).waitFor();
    await drawer().getByText('No page of the live site or the preview shows it.').waitFor();
    await closeAll();
  });

  test('Tab stays in the viewer, and the list of versions keeps its own arrows', async () => {
    await look(items.limit);
    for (let i = 0; i < 14; i += 1) {
      await press('Tab');
      assert.ok(await viewer().evaluate((dialog) => dialog.contains(document.activeElement)));
    }
    await viewer().getByLabel('Version', { exact: true }).selectOption('1');
    await showsVersion(/^Version 1 ·/);
    await viewer().getByLabel('Version', { exact: true }).press('ArrowRight');
    assert.equal(await viewer().getByRole('heading').innerText(), 'speed-limit');
    await closeAll();
  });

  test('the original of each version is downloaded as it was uploaded; a refusal is said', async () => {
    await openItem(items.limit);
    const versions = drawer().getByTestId('media-versions');
    for (const [n, expected] of [bytes.first, bytes.second].entries()) {
      const waiting = page.waitForEvent('download');
      await versions.getByRole('button', { name: `Download the original of version ${n + 1}` }).click();
      const download = await waiting;
      assert.equal(download.suggestedFilename(), `speed-limit-v${n + 1}.png`);
      assert.equal(fileOf(await readFile(await download.path())).sha256, fileOf(expected).sha256);
    }
    const message = 'The picture cannot be read: the storage of this site holds other bytes in its place.';
    const url = /\/versions\/1$/;
    const body = JSON.stringify({ error: { code: 'MEDIA_ORIGINAL_MISSING', message } });
    await page.route(url, (route) => route.fulfill({ status: 404, contentType: 'application/json', body }));
    await versions.getByRole('button', { name: 'Download the original of version 1' }).click();
    await drawer().getByTestId('download-problem').getByText(`Version 1 was not downloaded. ${message}`).waitFor();
    await page.unroute(url);
    await closeAll();
  });

  test('pages that could not be read are asked for again, and the rest of the details works', async () => {
    const url = /\/api\/rpc\/media[.]uses/;
    await page.route(url, (route) => route.abort());
    await page.evaluate((hash) => (window.location.hash = hash), `#/sites/a/media/${items.limit.id}`);
    await drawer()
      .getByText(/The pages that show it could not be read/)
      .waitFor();
    await page.unroute(url);
    await drawer().getByRole('button', { name: 'Try again' }).click();
    await drawer().getByTestId('media-pages').waitFor();
    await closeAll();
  });

  test('versions of different sizes: 1:1 is that of the version it names, and each pane tells its own zoom', async () => {
    const at = 'signs/two-sizes';
    const item = await catalogOf(t).create(at, await sign('1', RED, 100), 'Two sizes.');
    await catalogOf(t).replace(at, await sign('2', GREEN, 1500));
    await page.reload();
    await look(item);
    await viewer().getByRole('button', { name: 'Compare versions' }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid=viewer-picture]').length === 2);
    await viewer().getByRole('button', { name: '1:1, the real size of version 2' }).click();
    assert.equal(await zoom(), '100%');
    assert.deepEqual(await viewer().getByTestId('pane-zoom').allInnerTexts(), ['1500%', '100%']);
    assert.equal((await settledBox(picture().nth(1))).width, 1500);
    await closeAll();
  });

  test('a picture that cannot be loaded is told once, and never as loading', async () => {
    const url = /\/versions\/2\/thumb\/detail$/;
    const body = JSON.stringify({ error: { code: 'MEDIA_ORIGINAL_MISSING', message: 'The picture cannot be read.' } });
    await page.route(url, (route) => route.fulfill({ status: 404, contentType: 'application/json', body }));
    await openItem(items.limit);
    await drawer().getByTestId('media-look').click();
    await viewer().getByRole('alert').getByText('The picture cannot be read.').waitFor();
    await told('version 2, could not be loaded');
    await page.unroute(url);
    await closeAll();
  });

  test('a version made meanwhile by somebody else is shown everywhere at once', async () => {
    const url = /\/api\/rpc\/media[.]uses/;
    let other = null;
    await page.route(url, async (route) => {
      other ??= catalogOf(t).replace('signs/way', await sign('8', RED, 600));
      await other;
      await route.continue();
    });
    await openItem(items.unused);
    await drawer().getByTestId('media-versions').getByText('Version 2').waitFor();
    assert.match(await drawer().getByTestId('media-versions').locator('li').first().innerText(), /Current/);
    await page.unroute(url);
    await closeAll();
  });

  test('a site that is being changed says so and is asked again', async () => {
    const url = /\/api\/rpc\/media[.]uses/;
    const coreError = { code: 'MEDIA_SITE_CHANGING', message: 'The site is being previewed or published right now.' };
    const body = JSON.stringify({ error: { message: '', code: -32000, data: { code: '', coreError } } });
    await page.route(url, (route) => route.fulfill({ status: 429, contentType: 'application/json', body }));
    await page.evaluate((hash) => (window.location.hash = hash), `#/sites/a/media/${items.limit.id}`);
    await drawer().getByText('The site is being previewed or published right now.').waitFor();
    await page.unroute(url);
    await drawer().getByRole('button', { name: 'Check again' }).click();
    await drawer().getByTestId('media-pages').waitFor();
    await closeAll();
  });

  test('replacing and restoring say before how many pages they reach, and after what is left to do', async () => {
    await openItem(items.limit);
    await drawer().getByRole('button', { name: 'Replace…' }).click();
    const replace = page.getByTestId('media-replace');
    await replace.getByLabel('New picture', { exact: true }).setInputFiles(fileFor('60.png', await sign('60', RED)));
    await replace.getByText(/^2 pages in the preview show it and are still in the source[.]/).waitFor();
    await shot('replace-1440-light');
    await replace.getByRole('button', { name: 'Replace with version 3' }).click();
    await replace.waitFor({ state: 'detached' });
    const uses = drawer().getByTestId('media-uses');
    await uses.getByText(/Version 3 is the current one/).waitFor();
    await drawer().getByRole('button', { name: 'Restore version 1' }).click();
    const restore = page.getByTestId('media-restore');
    await restore.getByText(/^2 pages in the preview show it and are still in the source[.]/).waitFor();
    await restore.getByRole('button', { name: 'Cancel' }).click();
    await pages.preview();
    await closeAll();
    await openItem(items.limit);
    await uses.getByText(/The live site still has an earlier one/).waitFor();
    await pages.publish(['speed', 'town']);
    await closeAll();
    await openItem(items.limit);
    await uses.getByText('2 pages, version 3').first().waitFor();
    assert.equal(await uses.getByRole('link', { name: 'Open Pages' }).count(), 0);
    await closeAll();
  });

  test('on a phone: the picture fits, two versions take turns in one place, and fingers zoom', async () => {
    const phone = await open(PHONE);
    await openItem(items.limit, phone);
    const isWide = () => phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(await isWide(), false);
    await shot('uses-390-light', phone);
    await drawer(phone).getByTestId('media-look').tap();
    await picture(phone).waitFor();
    assert.equal(await isWide(), false);
    await shot('viewer-390-light', phone);
    const dialog = viewer(phone);
    for (const button of await dialog.getByRole('button').all()) {
      const box = await button.boundingBox();
      assert.ok(
        box.x >= 0 && box.x + box.width <= PHONE.width,
        `${await button.getAttribute('aria-label')} is cut off`,
      );
      assert.ok(box.height >= 44, `${await button.innerText()} is too small for a finger`);
    }
    await dialog.getByRole('button', { name: 'Compare versions' }).tap();
    assert.equal(await dialog.getByTestId('viewer-stage').count(), 1);
    await dialog.getByRole('button', { name: /^1:1, the real size of version/ }).tap();
    const place = await boxOf(phone);
    await dialog.getByRole('button', { name: 'Version 2', exact: true }).tap();
    await showsVersion(/^Version 2 ·/, phone);
    await picture(phone).waitFor();
    assert.deepEqual(await boxOf(phone), place);
    await dialog.getByRole('button', { name: 'Version 2', exact: true }).tap();
    await phone.setViewportSize({ width: 900, height: 844 });
    await phone.getByLabel('Version on the right').waitFor();
    await showsVersion(/^Version 3 ·/, phone);
    await dialog.getByRole('button', { name: 'Download the original of version 3' }).waitFor();
    await phone.setViewportSize(PHONE);
    await showsVersion(/^Version 2 ·/, phone);
    await shot('compare-390-light', phone);
    await dialog.getByRole('button', { name: 'Fit' }).tap();
    const fits = await boxOf(phone);
    const client = await phone.context().newCDPSession(phone);
    const touch = (type, points) => client.send('Input.dispatchTouchEvent', { type, touchPoints: points });
    const apart = (gap) => [
      { x: 195 - gap, y: 350, id: 1 },
      { x: 195 + gap, y: 350, id: 2 },
    ];
    await touch('touchStart', apart(30));
    for (const gap of [45, 60, 75, 90]) await touch('touchMove', apart(gap));
    await touch('touchEnd', []);
    await phone.waitForFunction(
      (width) => document.querySelector('[data-testid=viewer-picture]').offsetWidth > width,
      fits.width * 2,
    );
    await phone.context().close();
  });

  test('dark, and the replacement on a phone', { skip: !SHOTS }, async () => {
    await catalogOf(t).replace('signs/speed-limit', bytes.first);
    await pages.preview(['town']);
    for (const [width, viewport] of Object.entries({ 1440: WIDE, 390: PHONE })) {
      for (const scheme of ['light', 'dark']) {
        const shown = await open(viewport, scheme);
        await openItem(items.limit, shown);
        await shot(`uses-${width}-${scheme}`, shown);
        await drawer(shown).getByTestId('media-versions').locator('li').last().scrollIntoViewIfNeeded();
        await shot(`versions-${width}-${scheme}`, shown);
        await drawer(shown).getByRole('button', { name: 'Replace…' }).click();
        const file = fileFor('70.png', await sign('70', RED));
        const replace = shown.getByTestId('media-replace');
        await replace.getByLabel('New picture', { exact: true }).setInputFiles(file);
        await replace.getByText(/^2 pages in the preview show it/).waitFor();
        await shot(`replace-${width}-${scheme}`, shown);
        await shown.context().close();
        const looking = await open(viewport, scheme);
        await look(items.limit, looking);
        await shot(`viewer-${width}-${scheme}`, looking);
        await viewer(looking).getByRole('button', { name: 'Compare versions' }).click();
        await shot(`compare-${width}-${scheme}`, looking);
        await closeAll(looking);
        await look(items.large, looking);
        await shot(`viewer-reduced-${width}-${scheme}`, looking);
        await looking.context().close();
      }
    }
  });

  test('no console error, and no page breaks the content policy', () => {
    assert.deepEqual(problems, []);
  });
});
