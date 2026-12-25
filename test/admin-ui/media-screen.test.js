// The Media screen in Chrome against a real `foliwake admin` and a real site on local folders: the first upload, copies
// told before a byte is sent, folders, tags and search, the words of a picture, rename, replace, restore, answers that
// are lost or refused, the phone and the keyboard. FOLIWAKE_SHOTS=<folder> keeps screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { mediaSites, newRequest } from '../core/media-site.js';
import { launchBrowser } from '../helpers/browser.js';
import { fileFor, picture } from './media-pictures.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
const WIDE = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };

describe('Media', { timeout: 280_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  const problems = [];
  const sent = [];

  async function open(viewport, colorScheme = 'light') {
    const context = await browser.newContext({ viewport, colorScheme, hasTouch: viewport === PHONE });
    const opened = await context.newPage();
    // Refusals a test provokes are logged by the browser as failed loads.
    const isExpected = (m) => /status of (4\d\d|5\d\d)|net::ERR_/.test(m.text());
    opened.on('console', (m) => m.type() === 'error' && !isExpected(m) && problems.push(m.text()));
    opened.on('pageerror', (error) => problems.push(String(error)));
    opened.on('request', (r) => r.method() === 'PUT' && sent.push(new URL(r.url()).pathname));
    await signInBrowser(opened, admin);
    await opened.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
    await opened.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await opened.getByRole('heading', { level: 1, name: 'Media' }).waitFor();
    return opened;
  }

  /** Keeps a screenshot once the small pictures have come. */
  async function shot(name, of = page) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await of.waitForLoadState('networkidle');
    await of.waitForTimeout(400);
    await of.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }

  const item = (at, of = page) => of.locator(`[data-item="${at}"]`);
  const drawer = (of = page) => of.getByTestId('media-drawer');
  const uploadRow = (file) => page.getByTestId('media-upload').locator(`[data-file="${file}"]`);
  const verdict = (file, kind) => page.locator(`[data-file="${file}"][data-verdict="${kind}"]`).waitFor();
  /** Waits until the list says it shows `text`. */
  const counted = (text, of = page) => of.getByTestId('media-results').getByText(text, { exact: true }).waitFor();
  const openItem = async (at) => {
    await item(at).getByRole('link').click();
    await drawer().getByTestId('media-path').waitFor();
  };
  const closeDrawer = async () => {
    await drawer().getByRole('button', { name: 'Close', exact: true }).click();
    await drawer().waitFor({ state: 'detached' });
  };
  const saveWords = () => drawer().getByRole('button', { name: 'Save description' });
  const choose = (files) => page.getByLabel('Pictures to upload').setInputFiles(files);
  const catalogItem = (at) => t.author.media.get({ site: 'a', item: at });
  /** Answers one core procedure in the browser's place of the server. */
  const answering = async (procedure, handler, act) => {
    const url = `**/api/rpc/${procedure}**`;
    await page.route(url, handler);
    try {
      return await act();
    } finally {
      await page.unroute(url);
    }
  };
  const coreError = (status, code, message) => ({
    status,
    contentType: 'application/json',
    body: JSON.stringify({ error: { message, code: -32000, data: { code, coreError: { code, message } } } }),
  });

  before(async () => {
    t = await mediaSites({ ids: ['a'] });
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
    page = await open(WIDE);
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
  });

  test('a site without pictures offers the first upload, and says what it decides', async () => {
    const empty = page.getByTestId('media-empty');
    await empty.waitFor();
    assert.match(await empty.innerText(), /cannot be reset yet/);
    await shot('01-empty-light');
    await empty.getByRole('button', { name: 'Upload pictures' }).click();
    const dialog = page.getByTestId('media-upload');
    assert.match(await dialog.innerText(), /cannot be reset yet/, 'the warning is beside the button that decides');
    const harbour = await picture('harbour');
    await choose([
      fileFor('Old Harbour é.png', harbour),
      fileFor('harbour copy.png', harbour),
      fileFor('Dunes.jpg', await picture('dunes', { format: 'jpeg' })),
      fileFor('notes.txt', Buffer.from('text')),
      fileFor('broken.png', Buffer.from('not a picture')),
    ]);
    await dialog.getByLabel('Folder').fill('trips/coast');
    await verdict('Old Harbour é.png', 'send');
    await verdict('harbour copy.png', 'twin');
    await verdict('notes.txt', 'refused');
    assert.equal(await dialog.getByLabel('Name of Old Harbour é.png').inputValue(), 'old-harbour-e');
    await dialog.getByRole('button', { name: 'Upload 3 pictures' }).waitFor();
    await shot('02-upload-light');
    await dialog.getByRole('button', { name: 'Upload 3 pictures' }).click();
    await uploadRow('Old Harbour é.png').getByText('Saved as trips/coast/old-harbour-e').waitFor();
    await uploadRow('broken.png')
      .getByText(/Not saved: /)
      .waitFor();
    assert.equal((await catalogItem('trips/coast/old-harbour-e')).title, 'Old Harbour é');
    await uploadRow('broken.png').getByRole('button', { name: 'Leave out broken.png' }).click();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await item('trips/coast/dunes').waitFor();
    assert.equal(sent.length, 3, 'the copy and the text file were never sent');
  });

  test('a copy of a picture in the catalog is told before it is sent, and kept only on purpose', async () => {
    const before = sent.length;
    await page.getByRole('button', { name: 'Upload pictures' }).click();
    const dialog = page.getByTestId('media-upload');
    await choose([
      fileFor('again.png', await picture('harbour')),
      fileFor('dunes.png', await picture('night')),
      fileFor('forest.webp', await picture('forest', { format: 'webp' })),
    ]);
    await verdict('again.png', 'copy');
    await uploadRow('again.png')
      .getByText(/The same picture as trips\/coast\/old-harbour-e/)
      .waitFor();
    await dialog.getByLabel('Folder').fill('trips/coast');
    await verdict('dunes.png', 'name');
    await uploadRow('dunes.png').getByText('Another picture has this path.').waitFor();
    await shot('03-upload-copies-light');
    await dialog.getByLabel('Name of dunes.png').fill('night');
    await verdict('dunes.png', 'send');
    await dialog.getByLabel('Folder').fill('other');
    await uploadRow('again.png').getByLabel('Keep it as a separate picture').check();
    await verdict('again.png', 'send');
    await dialog.getByRole('button', { name: 'Upload 3 pictures' }).click();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await item('other/again').waitFor();
    assert.equal(sent.length - before, 3);
    assert.equal((await catalogItem('other/again')).versions.length, 1);
  });

  test('folders, tags and search narrow the list', async () => {
    const night = await catalogItem('other/night');
    const change = { site: 'a', request: newRequest(), item: night.path, rev: night.rev };
    await t.author.media.edit({ ...change, tags: ['dark', 'sky'], alt: { en: 'A moon', ka: 'მთვარე' } });
    await page.reload();
    await item('other/night').waitFor();
    const count = () => page.locator('[data-item]').count();
    const folders = page.getByTestId('media-folders');
    await folders.getByRole('button', { name: /^other/ }).click();
    await counted('3 pictures');
    assert.equal(await count(), 3);
    await page.getByLabel('Tag', { exact: true }).selectOption('sky');
    await counted('1 picture');
    await folders.getByRole('button', { name: /All pictures/ }).click();
    await page.getByLabel('Tag', { exact: true }).selectOption('');
    await page.getByLabel('Search pictures').fill('მთვარე');
    await counted('1 picture');
    await page.getByLabel('Search pictures').fill('nothing has this');
    await page.getByTestId('media-no-match').getByRole('button', { name: 'Show all pictures' }).click();
    await counted('5 pictures');
    await shot('04-table-light');
    await page.getByRole('button', { name: 'Grid' }).click();
    await shot('05-grid-light');
    await page.getByRole('button', { name: 'Table' }).click();
  });

  test('words are saved, and another person’s change of the same picture is not lost', async () => {
    await openItem('trips/coast/dunes');
    const form = drawer();
    await form.getByLabel('Alt text', { exact: true }).fill('Sand dunes at sunset');
    await form.getByLabel('Tags').fill('sand');
    await form.getByLabel('Tags').press('Enter');
    const now = await catalogItem('trips/coast/dunes');
    const other = { site: 'a', request: newRequest(), item: now.path, rev: now.rev };
    await t.author.media.edit({ ...other, title: 'Dunes in the evening' });
    await saveWords().click();
    await form.getByRole('button', { name: 'Read the newest and keep what I typed' }).click();
    await page.waitForFunction(() => document.querySelector('input[name="title"]').value === 'Dunes in the evening');
    assert.equal(await form.getByLabel('Alt text', { exact: true }).inputValue(), 'Sand dunes at sunset');
    await saveWords().click();
    await form.getByText('Saved', { exact: true }).waitFor();
    const saved = await catalogItem('trips/coast/dunes');
    assert.deepEqual([saved.title, saved.alt, saved.tags], ['Dunes in the evening', 'Sand dunes at sunset', ['sand']]);
    await shot('06-details-light');
    await form.getByLabel('Title').fill('Typed and left');
    await form.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByTestId('media-discard').getByRole('button', { name: 'Close without saving' }).click();
    await drawer().waitFor({ state: 'detached' });
  });

  test('a picture is renamed; a taken path is said at the field, and the old path keeps naming it', async () => {
    await openItem('trips/coast/dunes');
    await drawer().getByRole('button', { name: 'Rename or move…' }).click();
    const dialog = page.getByTestId('media-move');
    const move = dialog.getByRole('button', { name: 'Move', exact: true });
    await dialog.getByLabel('New path').fill('Trips/Dunes');
    await dialog.getByText(/Use lower-case letters/).waitFor();
    assert.equal(await move.isDisabled(), true);
    await dialog.getByLabel('New path').fill('other/night');
    await move.click();
    await dialog.getByText(/Another picture has this path/).waitFor();
    await shot('07-move-taken-light');
    await dialog.getByLabel('New path').fill('trips/desert/dunes');
    await move.click();
    await dialog.waitFor({ state: 'detached' });
    await drawer().getByText('trips/coast/dunes').waitFor();
    assert.equal((await catalogItem('trips/coast/dunes')).path, 'trips/desert/dunes');
    await closeDrawer();
    await item('trips/desert/dunes').waitFor();
  });

  test('a new file is the next version, the same file is none, and restoring adds a version', async () => {
    await openItem('trips/desert/dunes');
    await drawer().getByRole('button', { name: 'Replace…' }).click();
    const dialog = page.getByTestId('media-replace');
    const file = dialog.getByLabel('New picture', { exact: true });
    await file.setInputFiles(fileFor('same.jpg', await picture('dunes', { format: 'jpeg' })));
    await dialog.getByText('This is the current picture.').waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Replace with version 2' }).isDisabled(), true);
    await file.setInputFiles(fileFor('market.png', await picture('market')));
    await dialog.getByText(/market.png/).waitFor();
    await shot('08-replace-light');
    await dialog.getByRole('button', { name: 'Replace with version 2' }).click();
    await dialog.waitFor({ state: 'detached' });
    const versions = drawer().getByTestId('media-versions');
    await versions.getByText('Version 2').waitFor();
    await versions.getByRole('button', { name: 'Restore version 1' }).click();
    const restore = page.getByTestId('media-restore');
    await shot('09-restore-light');
    await restore.getByRole('button', { name: 'Restore as version 3' }).click();
    await versions.getByText('Version 3').waitFor();
    const { versions: kept, current } = await catalogItem('trips/desert/dunes');
    assert.deepEqual([kept.length, current, kept[2].sha256], [3, 3, kept[0].sha256]);
    await closeDrawer();
  });

  test('an answer lost after the change was saved is found out', async () => {
    await openItem('other/forest');
    await drawer().getByLabel('Title').fill('A quiet forest');
    const cut = async (route) => {
      await route.fetch();
      await route.abort();
    };
    await answering('media.edit', cut, async () => {
      await saveWords().click();
      await drawer().getByText('Saved', { exact: true }).waitFor();
    });
    await drawer().getByRole('heading', { name: 'A quiet forest' }).waitFor();
    assert.equal(await drawer().getByTestId('change-problem').count(), 0);
  });

  test('a change nobody answered for is unknown, and the same request sent again saves it once', async () => {
    const before = await catalogItem('other/forest');
    await drawer().getByLabel('Title').fill('A loud forest');
    await answering(
      'media.edit',
      (route) => route.abort(),
      async () => {
        await saveWords().click();
        await drawer().getByText('It is not known yet whether this was saved.').waitFor();
      },
    );
    await shot('10-unknown-light');
    await drawer().getByRole('button', { name: 'Send it again' }).click();
    await drawer().getByRole('heading', { name: 'A loud forest' }).waitFor();
    assert.equal((await catalogItem('other/forest')).rev, before.rev + 1);
  });

  test('a busy site says so, and Try again saves', async () => {
    await drawer().getByLabel('Title').fill('Forest');
    const locked = coreError(429, 'STATE_LOCKED', 'Another command holds this state directory');
    await answering(
      'media.edit',
      (route) => route.fulfill(locked),
      async () => {
        await saveWords().click();
        await drawer()
          .getByText(/holds this site. Nothing was changed/)
          .waitFor();
      },
    );
    await drawer().getByRole('button', { name: 'Try again' }).click();
    await drawer().getByRole('heading', { name: 'Forest', exact: true }).waitFor();
    await closeDrawer();
  });

  test('a catalog that cannot be read says why', async () => {
    const rows = [
      [403, 'ROLE_FORBIDS', 'This account cannot open Media', false],
      [500, 'CATALOG_INTEGRITY', 'Media is stopped to protect your data', false],
      [503, 'STORE_UNAVAILABLE', 'Media cannot be read right now', true],
    ];
    for (const [status, code, title, isRetried] of rows) {
      await answering(
        'media.list',
        (route) => route.fulfill(coreError(status, code, 'Why.')),
        async () => {
          await page.reload();
          await page.getByRole('heading', { name: title }).waitFor();
          await shot(`11-failed-${code.toLowerCase()}-light`);
        },
      );
      const again = page.getByTestId('media-failed').getByRole('button', { name: 'Try again' });
      assert.equal(await again.count(), isRetried ? 1 : 0);
    }
    await page.getByRole('button', { name: 'Try again' }).click();
    await item('other/night').waitFor();
  });

  test('the keyboard opens a picture and comes back to it', async () => {
    const link = item('other/night').getByRole('link');
    await link.focus();
    await page.keyboard.press('Enter');
    await drawer().getByTestId('media-path').waitFor();
    assert.match(await page.evaluate(() => window.location.hash), /\/media\/as_/);
    await page.keyboard.press('Escape');
    await drawer().waitFor({ state: 'detached' });
    assert.equal(await link.evaluate((element) => element === document.activeElement), true);
  });

  test('on a phone everything fits, folders open in a drawer, and the upload is at the bottom', async () => {
    const phone = await open(PHONE);
    await item('other/night', phone).waitFor();
    const isWide = () => phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(await isWide(), false);
    await shot('20-phone-list-light', phone);
    await phone.getByRole('button', { name: 'Folders' }).click();
    await phone
      .getByRole('dialog')
      .getByRole('button', { name: /^trips/ })
      .click();
    await counted('2 pictures', phone);
    await phone.getByTestId('action-bar').getByRole('button', { name: 'Upload pictures' }).click();
    await phone.getByTestId('media-upload').waitFor();
    await shot('21-phone-upload-light', phone);
    await phone.getByRole('button', { name: 'Cancel' }).click();
    await item('trips/desert/dunes', phone).getByRole('link').click();
    await drawer(phone).getByTestId('media-path').waitFor();
    assert.equal(await isWide(), false);
    await shot('22-phone-details-light', phone);
    await phone.context().close();
  });

  test('dark, wide and on a phone', { skip: !SHOTS }, async () => {
    for (const [name, viewport] of [
      ['wide', WIDE],
      ['phone', PHONE],
    ]) {
      const dark = await open(viewport, 'dark');
      await item('other/night', dark).waitFor();
      await shot(`30-${name}-table-dark`, dark);
      await dark.getByRole('button', { name: 'Grid' }).click();
      await shot(`31-${name}-grid-dark`, dark);
      await item('other/night', dark).getByRole('link').click();
      await drawer(dark).getByTestId('media-path').waitFor();
      await shot(`32-${name}-details-dark`, dark);
      await dark.context().close();
    }
  });

  test('the older address of the image settings opens Settings › Images', async () => {
    await page.evaluate(() => (window.location.hash = '#/sites/a/settings/media'));
    await page.getByTestId('media-images').waitFor();
    assert.match(await page.evaluate(() => window.location.hash), /settings\/images$/);
    await shot('40-settings-images-light');
  });

  test('no console error, and no page breaks the content policy', () => {
    assert.deepEqual(problems, []);
  });
});
