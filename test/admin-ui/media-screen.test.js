// The Media screen in Chrome against a real `foliwake admin` and a real site on local folders: the first upload, copies
// told before a byte is sent, folders, tags and search, the words of a picture, rename, replace, restore, answers that
// are lost or refused, the phone and the keyboard. FOLIWAKE_SHOTS=<folder> keeps screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';

import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { openStore } from '../../dist/store/index.js';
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
  const choose = (files) => page.getByLabel('Files to upload').setInputFiles(files);
  const catalogItem = (at) => t.author.media.get({ site: 'a', item: at });
  /** Answers the question before unsaved work is left. */
  const leave = async (answer) => {
    const dialog = page.getByTestId('leave-dialog');
    await dialog.getByRole('button', { name: answer, exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
  };
  const hash = () => page.evaluate(() => window.location.hash);
  /** Answers one core procedure in the browser's place of the server. */
  const answering = async (procedure, handler, act) => {
    const url = new RegExp(`/api/rpc/${procedure.replace('.', '[.]')}([?]|$)`);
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
  /** A test that failed leaves its dialogs open: the next one starts from a page of its own. */
  afterEach(async (t) => {
    if (t.passed) return;
    await shot(`failed-${t.name.slice(0, 40).replaceAll(' ', '-')}`).catch(() => {});
    await page.context().close();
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
    await empty.getByRole('button', { name: 'Upload files' }).click();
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
    await verdict('notes.txt', 'send');
    await uploadRow('notes.txt').getByRole('button', { name: 'Leave out notes.txt' }).click();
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
    assert.equal(sent.length, 3, 'the copy and the file that was left out were never sent');
  });

  test('a copy of a picture in the catalog is told before it is sent, and kept only on purpose', async () => {
    const before = sent.length;
    await page.getByRole('button', { name: 'Upload files' }).click();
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
    await folders.getByRole('button', { name: /All files/ }).click();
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
    await leave('Leave');
    await drawer().waitFor({ state: 'detached' });
  });

  test('two people add an alt text at once: both stay; the same words are decided by the person', async () => {
    const night = await catalogItem('other/night');
    const theirs = async (change) => {
      const { path: name, rev } = await catalogItem('other/night');
      await t.author.media.edit({ site: 'a', request: newRequest(), item: name, rev, ...change });
    };
    await openItem('other/night');
    await drawer().getByLabel('Alt text (en)', { exact: true }).fill('A full moon');
    await drawer().getByRole('button', { name: 'Remove tag dark' }).click();
    await theirs({ alt: { ...night.alt, de: 'Ein Mond' }, tags: [...night.tags, 'moon'] });
    await saveWords().click();
    await drawer().getByRole('button', { name: 'Read the newest and keep what I typed' }).click();
    await drawer().getByLabel('Alt text (de)', { exact: true }).waitFor();
    await saveWords().click();
    await drawer().getByText('Saved', { exact: true }).waitFor();
    const merged = await catalogItem('other/night');
    assert.deepEqual(merged.alt, { en: 'A full moon', ka: 'მთვარე', de: 'Ein Mond' });
    assert.deepEqual(merged.tags, ['moon', 'sky']);

    await drawer().getByLabel('Alt text (en)', { exact: true }).fill('Mine');
    await theirs({ alt: { ...merged.alt, en: 'Theirs' } });
    await saveWords().click();
    await drawer().getByRole('button', { name: 'Read the newest and keep what I typed' }).click();
    const conflicts = drawer().getByTestId('word-conflicts');
    await conflicts.getByText('“Theirs”').waitFor();
    assert.equal(await saveWords().isDisabled(), true, 'nothing is written over before it is decided');
    await shot('12-conflict-light');
    await conflicts.getByRole('button', { name: 'Use theirs' }).click();
    await drawer().getByLabel('Alt text (en)', { exact: true }).fill('Theirs and mine');
    await saveWords().click();
    await drawer().getByText('Saved', { exact: true }).waitFor();
    assert.equal((await catalogItem('other/night')).alt.en, 'Theirs and mine');
    await closeDrawer();
  });

  test('every way out asks before typed words are lost', async () => {
    await openItem('other/night');
    const opened = await hash();
    await drawer().getByLabel('Title').fill('Not saved');
    const ways = {
      Back: () => page.goBack(),
      'a link': () => page.evaluate(() => (window.location.hash = '#/sites/a/settings')),
      Escape: () => page.keyboard.press('Escape'),
      'the close button': () => drawer().getByRole('button', { name: 'Close', exact: true }).click(),
    };
    for (const [name, go] of Object.entries(ways)) {
      await go();
      await page.getByTestId('leave-dialog').waitFor();
      if (name === 'Back') await shot('13-leave-light');
      await leave('Stay here');
      assert.equal(await hash(), opened, name);
      assert.equal(await drawer().getByLabel('Title').inputValue(), 'Not saved', name);
    }
    const asked = page.waitForEvent('dialog');
    const reloaded = page.reload();
    const dialog = await asked;
    assert.equal(dialog.type(), 'beforeunload', 'closing or reloading the tab');
    await dialog.accept();
    await reloaded;
    await drawer().getByTestId('media-path').waitFor();
    assert.equal(await drawer().getByLabel('Title').inputValue(), 'dunes', 'read from the server');
    await drawer().getByLabel('Title').fill('Not saved');
    await page.evaluate(() => (window.location.hash = '#/sites/a/settings'));
    await leave('Leave');
    await page.getByRole('heading', { level: 1, name: 'Settings' }).waitFor();
    await page.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await item('other/night').waitFor();
  });

  test('leaving by Back keeps the history: Forward opens the picture, and Back is one step', async () => {
    const list = await hash();
    await openItem('other/night');
    const opened = await hash();
    await drawer().getByLabel('Title').fill('Not saved');
    await page.goBack();
    await leave('Leave');
    await page.waitForFunction((to) => window.location.hash === to, list);
    await drawer().waitFor({ state: 'detached' });
    await page.goForward();
    await drawer().getByTestId('media-path').waitFor();
    assert.equal(await hash(), opened);
    await page.goBack();
    await drawer().waitFor({ state: 'detached' });
    assert.equal(await hash(), list);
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
    await dialog.getByRole('button', { name: 'store it again' }).click();
    await dialog.getByText('The storage has the file of this picture.').waitFor();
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

  test('a picture whose file the storage lost gets it back, under its version', async () => {
    const before = await catalogItem('trips/desert/dunes');
    const { sha256, ext } = before.versions.at(-1);
    const { store: config } = await t.runtime.siteSettings('a');
    const store = openStore(config);
    const key = `private/${sha256}.${ext}`;
    await bucketAdmin(config).remove([key]);
    await openItem('trips/desert/dunes');
    await drawer().getByRole('button', { name: 'Replace…' }).click();
    const dialog = page.getByTestId('media-replace');
    const dunes = fileFor('dunes.jpg', await picture('dunes', { format: 'jpeg' }));
    await dialog.getByLabel('New picture', { exact: true }).setInputFiles(dunes);
    const again = dialog.getByRole('button', { name: 'store it again' });
    const onceAnswered = (handler) => page.route('**/api/sites/a/files/**', handler, { times: 1 });
    await onceAnswered((route) => route.fulfill({ status: 413, json: { error: { message: 'It is too large.' } } }));
    await again.click();
    await dialog.getByText('The file was not stored.').waitFor();
    await onceAnswered((route) => route.abort());
    await dialog.getByRole('button', { name: 'Try again' }).click();
    await dialog.getByText('It is not known whether the file was stored.').waitFor();
    assert.equal((await store.get(key)).status, 'missing');
    await dialog.getByRole('button', { name: 'Look again' }).click();
    await dialog.getByText('The file was brought back.').waitFor();
    assert.equal((await store.get(key)).status, 'ok');
    assert.deepEqual(await catalogItem('trips/desert/dunes'), before, 'the item and its versions are as they were');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    await closeDrawer();
  });

  for (const [name, answer] of [
    ['is cut off', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"crea' })],
    ['is lost', (route) => route.abort()],
    ['is a failure of a server between', (route) => route.fulfill({ status: 502, body: 'Bad gateway' })],
  ]) {
    test(`the file is stored, its answer ${name}: not known, and looking again shows the picture`, async () => {
      const { versions, current } = await catalogItem('trips/desert/dunes');
      const { sha256, ext } = versions.at(-1);
      const { store: config } = await t.runtime.siteSettings('a');
      const key = `private/${sha256}.${ext}`;
      await bucketAdmin(config).remove([key]);
      await openItem('trips/desert/dunes');
      await drawer().getByRole('button', { name: 'Replace…' }).click();
      const dialog = page.getByTestId('media-replace');
      const dunes = fileFor('dunes.jpg', await picture('dunes', { format: 'jpeg' }));
      await dialog.getByLabel('New picture', { exact: true }).setInputFiles(dunes);
      const storedThen = async (route) => (await route.fetch(), answer(route));
      await page.route('**/api/sites/a/files/**', storedThen, { times: 1 });
      await dialog.getByRole('button', { name: 'store it again' }).click();
      await dialog.getByText('It is not known whether the file was stored.').waitFor();
      assert.equal((await openStore(config).get(key)).status, 'ok');
      const refused = { status: 429, json: { error: { message: 'Too many requests.' } } };
      await page.route('**/api/sites/a/files/**', (route) => route.fulfill(refused), { times: 1 });
      await dialog.getByRole('button', { name: 'Look again' }).click();
      await dialog.getByText('Too many requests.').waitFor();
      await dialog.getByText('It is not known whether the file was stored.').waitFor();
      const isThumbnail = (response) => response.url().includes(`/versions/${current}/`) && response.ok();
      const shownAgain = page.waitForResponse(isThumbnail);
      await dialog.getByRole('button', { name: 'Look again' }).click();
      await dialog.getByText('The storage has the file of this picture.').waitFor();
      await shownAgain;
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await dialog.waitFor({ state: 'detached' });
      await closeDrawer();
    });
  }

  test('a replacement cancelled while its file is on the way changes nothing', async () => {
    const before = await catalogItem('trips/desert/dunes');
    await openItem('trips/desert/dunes');
    await drawer().getByRole('button', { name: 'Replace…' }).click();
    const dialog = page.getByTestId('media-replace');
    const night = await picture('night', { format: 'webp' });
    await dialog.getByLabel('New picture', { exact: true }).setInputFiles(fileFor('night.webp', night));
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await page.route('**/api/sites/a/files/**', async (route) => {
      await held;
      await route.continue().catch(() => {});
    });
    const added = [];
    page.on('request', (r) => r.url().includes('media.addVersion') && added.push(r.url()));
    await dialog.getByRole('button', { name: /^Replace with version/ }).click();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await leave('Leave');
    await dialog.waitFor({ state: 'detached' });
    release();
    await page.waitForTimeout(500);
    await page.unroute('**/api/sites/a/files/**');
    assert.deepEqual(added, []);
    assert.equal((await catalogItem('trips/desert/dunes')).rev, before.rev);
    await closeDrawer();
  });

  test('a replacement left by Back while its file is on the way changes nothing', async () => {
    const before = await catalogItem('trips/desert/dunes');
    await openItem('trips/desert/dunes');
    await drawer().getByRole('button', { name: 'Replace…' }).click();
    const dialog = page.getByTestId('media-replace');
    const night = await picture('night', { format: 'webp' });
    await dialog.getByLabel('New picture', { exact: true }).setInputFiles(fileFor('night.webp', night));
    const files = '**/api/sites/a/files/**';
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await page.route(files, async (route) => {
      await held;
      await route.continue().catch(() => {});
    });
    await dialog.getByRole('button', { name: /^Replace with version/ }).click();
    await page.goBack();
    await page.getByTestId('leave-dialog').getByText('The new picture you chose is not sent.').waitFor();
    await leave('Leave');
    await dialog.waitFor({ state: 'detached' });
    release();
    await page.waitForTimeout(500);
    await page.unroute(files);
    assert.equal((await catalogItem('trips/desert/dunes')).rev, before.rev);
  });

  test('a replacement that was sent: one question, which says that it can no longer be stopped', async () => {
    await openItem('trips/desert/dunes');
    await drawer().getByRole('button', { name: 'Replace…' }).click();
    const dialog = page.getByTestId('media-replace');
    const night = await picture('night', { format: 'webp' });
    await dialog.getByLabel('New picture', { exact: true }).setInputFiles(fileFor('night.webp', night));
    const question = page.getByTestId('leave-dialog');
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const drop = async (route) => {
      await held;
      await route.abort();
    };
    await answering('media.addVersion', drop, async () => {
      await dialog.getByRole('button', { name: /^Replace with version/ }).click();
      await dialog.getByText('Sent: it can no longer be stopped.').waitFor();
      await page.goBack();
      await question.getByText(/can no longer be stopped/).waitFor();
      assert.equal(await question.getByText(/is not sent/).count(), 0);
      await leave('Stay here');
      release();
      await dialog.getByText('It is not known yet whether this was saved.').waitFor();
    });
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    await question.getByText(/It is not known yet/).waitFor();
    await leave('Leave');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await question.count(), 0);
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

  test('a change nobody answered for is unknown, and the very same request sent again saves it once', async () => {
    const before = await catalogItem('other/forest');
    const requests = [];
    const drop = async (route) => {
      requests.push(route.request().postDataJSON());
      await route.abort();
    };
    await drawer().getByLabel('Title').fill('A loud forest');
    await answering('media.edit', drop, async () => {
      await saveWords().click();
      await drawer().getByText('It is not known yet whether this was saved.').waitFor();
    });
    await shot('10-unknown-light');
    await drawer().getByLabel('Title').fill('Typed later');
    assert.equal(await saveWords().isDisabled(), true, 'nothing else is sent in its place');
    const pass = async (route) => {
      requests.push(route.request().postDataJSON());
      await route.continue();
    };
    await answering('media.edit', pass, async () => {
      await drawer().getByRole('button', { name: 'Send it again' }).click();
      await drawer().getByRole('heading', { name: 'A loud forest' }).waitFor();
    });
    assert.deepEqual(requests[1], requests[0], 'the same request id and the same words');
    assert.equal(requests[0].title, 'A loud forest');
    assert.equal((await catalogItem('other/forest')).rev, before.rev + 1);
    assert.equal(await drawer().getByLabel('Title').inputValue(), 'Typed later', 'what was typed since is kept');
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
    await drawer().getByLabel('Title').fill('Second forest');
    await answering(
      'media.edit',
      (route) => route.fulfill(locked),
      async () => {
        await saveWords().click();
        await drawer().getByRole('button', { name: 'Try again' }).waitFor();
      },
    );
    await drawer().getByLabel('Title').fill('Third forest');
    assert.equal(
      await drawer().getByRole('button', { name: 'Try again' }).count(),
      0,
      'it would save the words before',
    );
    await saveWords().click();
    await drawer().getByRole('heading', { name: 'Third forest', exact: true }).waitFor();
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const lateRefusal = async (route) => {
      await held;
      await route.fulfill(locked);
    };
    await drawer().getByLabel('Title').fill('Fourth forest');
    await answering('media.edit', lateRefusal, async () => {
      await saveWords().click();
      await drawer().getByLabel('Title').fill('Fifth forest');
      release();
      await drawer()
        .getByText(/holds this site. Nothing was changed/)
        .waitFor();
    });
    assert.equal(await drawer().getByRole('button', { name: 'Try again' }).count(), 0, 'typed while it was on its way');
    await saveWords().click();
    await drawer().getByRole('heading', { name: 'Fifth forest', exact: true }).waitFor();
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

  test('clearing a search that found nothing never calls the site empty', async () => {
    await page.getByLabel('Search pictures').fill('nothing has this');
    await page.getByTestId('media-no-match').waitFor();
    const down = coreError(503, 'STORE_UNAVAILABLE', 'The storage does not answer.');
    await answering(
      'media.list',
      (route) => route.fulfill(down),
      async () => {
        await page.getByRole('button', { name: 'Show all pictures' }).click();
        await page.getByTestId('media-stale').waitFor();
        assert.equal(await page.getByTestId('media-empty').count(), 0);
      },
    );
    await page.getByTestId('media-stale').getByRole('button', { name: 'Try again' }).click();
    await item('other/night').waitFor();
  });

  test('a folder that could not be read is read again, not the top', async () => {
    const folders = page.getByTestId('media-folders');
    const down = coreError(503, 'STORE_UNAVAILABLE', 'The storage does not answer.');
    await answering(
      'media.tree',
      (route) => route.fulfill(down),
      async () => {
        await folders.getByRole('button', { name: 'Folders in trips' }).click();
        await folders.getByText('The folders could not be read.').waitFor();
      },
    );
    await folders.getByRole('button', { name: 'Try again' }).click();
    await folders.getByRole('button', { name: /^desert/ }).waitFor();
    assert.equal(await folders.getByText('The folders could not be read.').count(), 0);
  });

  test('files dropped over the most an upload takes are told; a stopped upload can go on', async () => {
    const names = Array.from({ length: 101 }, (_, i) => `drop-${i}.png`);
    const market = await picture('market', { format: 'webp' });
    const dropped = await page.evaluateHandle(
      ([all, bytes]) => {
        const transfer = new DataTransfer();
        for (const name of all) transfer.items.add(new File([new Uint8Array(bytes), name], name));
        return transfer;
      },
      [names, [...market.subarray(0, 64)]],
    );
    await page.getByTestId('media-screen').dispatchEvent('drop', { dataTransfer: dropped });
    const dialog = page.getByTestId('media-upload');
    await dialog.getByText('1 file was left out.').waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await leave('Leave');

    await page.getByRole('button', { name: 'Upload files' }).click();
    await choose([fileFor('first.webp', market)]);
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await page.route('**/api/sites/a/files/**', async (route) => {
      await held;
      await route.continue().catch(() => {});
    });
    await dialog.getByRole('button', { name: 'Upload 1 picture' }).click();
    await uploadRow('first.webp').getByText('Sending the file…').waitFor();
    await choose([fileFor('second.webp', await picture('harbour', { format: 'webp' }))]);
    await dialog.getByRole('button', { name: 'Stop' }).click();
    release();
    await page.unroute('**/api/sites/a/files/**');
    await dialog.getByRole('button', { name: 'Upload 2 pictures' }).click();
    await uploadRow('first.webp').getByText('Saved as first').waitFor();
    await uploadRow('second.webp').getByText('Saved as second').waitFor();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  });

  test('an upload nobody answered for keeps its path when the folder changes', async () => {
    await page.getByRole('button', { name: 'Upload files' }).click();
    const dialog = page.getByTestId('media-upload');
    await choose([fileFor('lost.webp', await picture('night', { format: 'webp' }))]);
    await dialog.getByLabel('Folder').fill('one');
    const requests = [];
    const note = (end) => async (route) => {
      requests.push(route.request().postDataJSON());
      await end(route);
    };
    await answering(
      'media.create',
      note((route) => route.abort()),
      async () => {
        await dialog.getByRole('button', { name: 'Upload 1 picture' }).click();
        await uploadRow('lost.webp')
          .getByText(/Not known yet whether it was saved as one\/lost/)
          .waitFor();
      },
    );
    await dialog.getByLabel('Folder').fill('two');
    await answering(
      'media.create',
      note((route) => route.continue()),
      async () => {
        await dialog.getByRole('button', { name: 'Upload 1 picture' }).click();
        await uploadRow('lost.webp').getByText('Saved as one/lost').waitFor();
      },
    );
    assert.deepEqual(requests[1], requests[0]);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await item('one/lost').waitFor();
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
    await phone.getByTestId('action-bar').getByRole('button', { name: 'Upload files' }).click();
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
