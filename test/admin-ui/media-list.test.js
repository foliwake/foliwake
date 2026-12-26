// The list of pictures in Chrome against a real `foliwake admin` and a real site: newest first, those without an alt
// text, and a file dropped on the open details. FOLIWAKE_SHOTS=<folder> keeps screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { newRequestId, requestTime } from '../../dist/catalog/index.js';
import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { mediaSites, newRequest } from '../core/media-site.js';
import { launchBrowser } from '../helpers/browser.js';
import { sign } from './media-signs.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
const WIDE = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const RED = '#b3201f';
/** More than one page of the list. */
const MANY = 60;

describe('The list of pictures', { timeout: 280_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  const problems = [];

  async function open(viewport, colorScheme = 'light') {
    const isPhone = viewport === PHONE;
    const context = await browser.newContext({ viewport, colorScheme, hasTouch: isPhone, isMobile: isPhone });
    const opened = await context.newPage();
    opened.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    opened.on('pageerror', (error) => problems.push(String(error)));
    await signInBrowser(opened, admin);
    await opened.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
    await opened.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await opened.locator('[data-item]').first().waitFor();
    return opened;
  }
  async function shot(name, of = page) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await of.waitForLoadState('networkidle');
    await of.waitForTimeout(400);
    await of.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }

  const base = Date.now() - 3_600_000;
  const requestAt = (second) => newRequestId(requestTime(new Date(base + second * 1000)));
  async function create(at, text, second, more = {}) {
    const file = await t.upload('a', await sign(text, RED, 300));
    const input = { site: 'a', request: requestAt(second), path: at, file, ...more };
    return (await t.author.media.create(input)).item;
  }

  const shown = (of = page) => of.locator('[data-item]').evaluateAll((rows) => rows.map((row) => row.dataset.item));
  /** Waits until the first rows of the list are these. */
  const startsWith = (first, of = page) =>
    of.waitForFunction(
      (names) => names.every((name, i) => document.querySelectorAll('[data-item]')[i]?.dataset.item === name),
      first,
    );
  const drawer = (of = page) => of.getByTestId('media-drawer');
  const openItem = async (at, of = page) => {
    await of.locator(`[data-item="${at}"]`).getByRole('link').click();
    await drawer(of).getByTestId('media-path').waitFor();
  };
  const closeDrawer = async (of = page) => {
    await drawer(of).getByRole('button', { name: 'Close', exact: true }).click();
    await drawer(of).waitFor({ state: 'detached' });
  };

  /** Files as a person drags them from the computer. */
  const dragged = async (names, of = page) => {
    const files = [];
    for (const name of names) files.push([name, [...(await sign(name, RED, 300))]]);
    return of.evaluateHandle((all) => {
      const transfer = new DataTransfer();
      for (const [name, bytes] of all) transfer.items.add(new File([new Uint8Array(bytes)], `${name}.png`));
      return transfer;
    }, files);
  };
  const send = async (target, type, dataTransfer) => {
    const box = await target.boundingBox();
    const at = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
    await target.dispatchEvent(type, { dataTransfer, ...at });
  };
  const versionsOf = async (at) => (await t.author.media.get({ site: 'a', item: at })).versions.length;

  before(async () => {
    t = await mediaSites({ ids: ['a'] });
    for (let i = 0; i < MANY; i += 1)
      await create(`signs/s${String(i).padStart(2, '0')}`, `${i}`, i, { alt: `Sign ${i}` });
    await create('signs/z-new', 'new', MANY, { tags: ['fresh'] });
    await create('scenes/road', 'road', MANY + 1, { alt: '' });
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
    page = await open(WIDE);
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
  });

  test('newest first goes on over the pages, with a folder, and stays when details are opened and closed', async () => {
    await startsWith(['scenes/road', 'signs/s00', 'signs/s01']);
    await page.getByLabel('Order').selectOption('newest');
    await startsWith(['scenes/road', 'signs/z-new', 'signs/s59', 'signs/s58']);
    await shot('newest-1440-light');
    await page.getByRole('button', { name: 'Show more' }).click();
    await page
      .getByTestId('media-results')
      .getByText(`${MANY + 2} pictures`, { exact: true })
      .waitFor();
    const all = await shown();
    assert.deepEqual([all.length, new Set(all).size, all.at(-1)], [MANY + 2, MANY + 2, 'signs/s00']);
    await page
      .getByTestId('media-folders')
      .getByRole('button', { name: /^signs/ })
      .click();
    await startsWith(['signs/z-new', 'signs/s59']);
    await openItem('signs/s59');
    await closeDrawer();
    assert.equal(await page.getByLabel('Order').inputValue(), 'newest');
    assert.deepEqual((await shown()).slice(0, 2), ['signs/z-new', 'signs/s59']);
  });

  test('a new version brings a picture to the top; new words do not', async () => {
    const old = await t.author.media.get({ site: 'a', item: 'signs/s05' });
    const change = (item) => ({ site: 'a', request: newRequest(), item: `~${item.id}`, rev: item.rev });
    const { item } = await t.author.media.edit({ ...change(old), title: 'Five' });
    await page.reload();
    await page.getByLabel('Order').selectOption('newest');
    await startsWith(['scenes/road', 'signs/z-new']);
    const file = await t.upload('a', await sign('5!', RED, 300));
    await t.author.media.addVersion({ ...change(item), file });
    await page.reload();
    await page.getByLabel('Order').selectOption('newest');
    await startsWith(['signs/s05', 'scenes/road']);
  });

  test('without an alt text: only those nobody described; the last one done, the list says so', async () => {
    const toggle = page.getByRole('button', { name: 'No alt text' });
    await toggle.focus();
    await page.keyboard.press('Enter');
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    await page.getByTestId('media-results').getByText('1 picture', { exact: true }).waitFor();
    assert.deepEqual(await shown(), ['signs/z-new'], 'decoration is not missing a text');
    await shot('without-alt-1440-light');
    await openItem('signs/z-new');
    await closeDrawer();
    assert.deepEqual(await shown(), ['signs/z-new'], 'the filter stays');
    await openItem('signs/z-new');
    await drawer().getByLabel('Alt text', { exact: true }).fill('A new sign');
    await drawer().getByRole('button', { name: 'Save description' }).click();
    await drawer().getByText('Saved', { exact: true }).waitFor();
    await closeDrawer();
    const empty = page.getByTestId('media-no-match');
    await empty
      .getByText('Nothing left to describe: every picture has an alt text or is marked as decoration.')
      .waitFor();
    await shot('without-alt-empty-1440-light');
    await page.getByLabel('Search pictures').fill('road');
    await empty.getByText('None of the pictures that fit is without an alt text.').waitFor();
    await empty.getByRole('button', { name: 'Show all pictures' }).click();
    await startsWith(['signs/s05', 'scenes/road']);
    assert.equal(await page.getByLabel('Order').inputValue(), 'newest', 'the order is no filter');
  });

  test('a file over the open details shows where it goes, and opens the replacement with both pictures', async () => {
    await openItem('signs/s05');
    const files = await dragged(['55']);
    assert.equal(await drawer().getByTestId('drop-zone').count(), 0);
    await send(drawer(), 'dragover', files);
    await drawer().getByTestId('drop-zone').getByText('Drop here to replace Five').waitFor();
    await shot('drop-zone-1440-light');
    await drawer().dispatchEvent('dragleave', { dataTransfer: files });
    await drawer().getByTestId('drop-zone').waitFor({ state: 'detached' });
    await send(drawer(), 'dragover', files);
    await send(drawer(), 'drop', files);
    const replace = page.getByTestId('media-replace');
    await replace.getByText(/^55[.]png/).waitFor();
    await replace.getByAltText('The current picture').waitFor();
    await replace.getByAltText('The new picture').waitFor();
    assert.equal(await page.getByTestId('media-upload').count(), 0);
    assert.equal(await versionsOf('signs/s05'), 2, 'nothing is saved yet');
    await shot('drop-replace-1440-light');
    await send(replace, 'drop', await dragged(['56']));
    await replace.getByText(/^56[.]png/).waitFor();
    await replace.getByRole('button', { name: 'Replace with version 3' }).click();
    await replace.waitFor({ state: 'detached' });
    await drawer().getByTestId('media-versions').getByText('Version 3').waitFor();
    assert.equal(await versionsOf('signs/s05'), 3);
  });

  test('several files at once replace nothing, and it is said why', async () => {
    const files = await dragged(['1', '2', '3']);
    await send(drawer(), 'dragover', files);
    await drawer().getByTestId('drop-zone').getByText('Only one file can replace a picture').waitFor();
    await shot('drop-many-1440-light');
    await send(drawer(), 'drop', files);
    await drawer()
      .getByRole('alert')
      .getByText(/You dropped 3, and nothing was changed/)
      .waitFor();
    assert.equal(await page.getByTestId('media-replace').count(), 0);
    assert.equal(await page.getByTestId('media-upload').count(), 0);
    await shot('drop-many-said-1440-light');
    await drawer().getByRole('button', { name: 'Replace…' }).click();
    const replace = page.getByTestId('media-replace');
    await send(replace, 'drop', files);
    await replace
      .getByRole('alert')
      .getByText(/You dropped 3/)
      .waitFor();
    await replace.getByRole('button', { name: 'Cancel' }).click();
  });

  test('a file dropped on another dialog of the details does nothing', async () => {
    await drawer().getByRole('button', { name: 'Rename or move…' }).click();
    const move = page.getByTestId('media-move');
    await send(move, 'drop', await dragged(['1']));
    assert.equal(await page.getByTestId('media-replace').count(), 0);
    assert.equal(await page.getByTestId('media-upload').count(), 0);
    await move.getByRole('button', { name: 'Cancel' }).click();
    await closeDrawer();
  });

  test('a file dropped on the list is a new picture, as before', async () => {
    await send(page.getByTestId('media-screen'), 'drop', await dragged(['1']));
    const upload = page.getByTestId('media-upload');
    await upload.locator('[data-file="1.png"]').waitFor();
    await upload.getByRole('button', { name: 'Cancel' }).click();
    await page.getByTestId('leave-dialog').getByRole('button', { name: 'Leave', exact: true }).click();
    await upload.waitFor({ state: 'detached' });
  });

  test('on a phone the order and the filter fit the window', async () => {
    const phone = await open(PHONE);
    await phone.getByLabel('Order').selectOption('newest');
    await startsWith(['signs/s05'], phone);
    for (const control of [phone.getByLabel('Order'), phone.getByRole('button', { name: 'No alt text' })]) {
      const box = await control.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= PHONE.width);
      assert.ok(box.height >= 44, 'large enough for a finger');
    }
    const order = await phone.getByLabel('Order').boundingBox();
    const view = await phone.getByRole('button', { name: 'Grid' }).boundingBox();
    assert.ok(Math.abs(order.y - view.y) < 10, 'the view has no row of its own');
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await shot('newest-390-light', phone);
    await phone.context().close();
  });

  test('dark, and on a phone', { skip: !SHOTS }, async () => {
    for (const [width, viewport] of Object.entries({ 1440: WIDE, 390: PHONE })) {
      for (const scheme of ['light', 'dark']) {
        const looked = await open(viewport, scheme);
        await looked.getByLabel('Order').selectOption('newest');
        await startsWith(['signs/s05'], looked);
        await shot(`newest-${width}-${scheme}`, looked);
        await openItem('signs/s05', looked);
        for (const [name, files] of Object.entries({ zone: ['1'], many: ['1', '2'] })) {
          await send(drawer(looked), 'dragover', await dragged(files, looked));
          await drawer(looked).getByTestId('drop-zone').waitFor();
          await shot(`drop-${name}-${width}-${scheme}`, looked);
        }
        await drawer(looked).dispatchEvent('dragleave', {});
        await closeDrawer(looked);
        await looked.getByRole('button', { name: 'No alt text' }).click();
        await looked.getByTestId('media-no-match').waitFor();
        await shot(`without-alt-empty-${width}-${scheme}`, looked);
        await looked.context().close();
      }
    }
  });

  test('no console error, and no page breaks the content policy', () => {
    assert.deepEqual(problems, []);
  });
});
