// Media, the filter "On no page", in Chrome against a real `foliwake admin` and a real site whose pages are previewed
// and published: which files it shows, in which order and with which words, its address, what it combines with, when it is
// asked for anew, and that nothing is listed when a release was not read. FOLIWAKE_SHOTS=<folder> keeps screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';

import { newRequestId, requestTime } from '../../dist/catalog/index.js';
import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { page as pageFile } from '../catalog/asset-site.js';
import { mediaSites, newRequest, placed } from '../core/media-site.js';
import { launchBrowser } from '../helpers/browser.js';
import { picture } from './media-pictures.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
const WIDE = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const HOUR = 60 * 60 * 1000;
const SOURCE = {
  id: 'content',
  plugin: 'cli-push',
  owns: ['/'],
  settings: { root: './state/a/pushed/content/current' },
};
const UNUSED = /[/]api[/]rpc[/]media[.]unused/;
/** A request is a day old at most; the clock of the browser goes ahead, so that such a file is a week old there. */
const AHEAD_MS = 6.5 * 24 * HOUR;

describe('Media, the files on no page', { timeout: 280_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  const problems = [];

  async function open(viewport, { colorScheme = 'light', hash = '#/sites/a/media' } = {}) {
    const isPhone = viewport === PHONE;
    const context = await browser.newContext({ viewport, colorScheme, hasTouch: isPhone, isMobile: isPhone });
    await context.clock.setFixedTime(new Date(Date.now() + AHEAD_MS));
    const opened = await context.newPage();
    opened.setDefaultTimeout(10_000);
    const isExpected = (m) => /status of (4\d\d|5\d\d)|net::ERR_/.test(m.text());
    opened.on('console', (m) => m.type() === 'error' && !isExpected(m) && problems.push(m.text()));
    opened.on('pageerror', (error) => problems.push(String(error)));
    await signInBrowser(opened, admin);
    await opened.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
    await opened.evaluate((to) => (window.location.hash = to), hash);
    await opened.getByRole('heading', { level: 1, name: 'Media' }).waitFor();
    return opened;
  }
  async function shot(name, of = page) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await of.waitForLoadState('networkidle');
    await of.waitForTimeout(400);
    await of.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
  }

  const results = (of = page) => of.getByTestId('media-no-page');
  const toggle = (of = page) => of.getByRole('button', { name: 'On no page' });
  const hash = () => page.evaluate(() => window.location.hash);
  const rowsOf = (within) => within.locator('[data-item]').evaluateAll((rows) => rows.map((row) => row.dataset.item));
  /** Waits until the list on no page has exactly these rows, in this order. */
  const listed = (paths, of = page) =>
    of.waitForFunction((expected) => {
      const list = document.querySelector('[data-testid="media-no-page"]');
      const rows = [...(list?.querySelectorAll('[data-item]') ?? [])].map((row) => row.dataset.item);
      return list !== null && rows.join() === expected;
    }, paths.join());
  const drawer = () => page.getByTestId('media-drawer');
  const openItem = async (at) => {
    await page.locator(`[data-item="${at}"]`).getByRole('link').click();
    await drawer().getByTestId('media-path').waitFor();
  };
  const closeDrawer = async () => {
    await drawer().getByRole('button', { name: 'Close', exact: true }).click();
    await drawer().waitFor({ state: 'detached' });
  };

  /** Answers a procedure in place of the server, given its real answer, while `act` runs. */
  async function answering(url, change, act) {
    await page.route(url, async (route) => {
      // The server asks a browser where a request comes from; one that is sent on from here has to say it too.
      const headers = { ...route.request().headers(), 'sec-fetch-site': 'same-origin' };
      const response = await route.fetch({ headers });
      const body = await response.json();
      await route.fulfill({ response, json: { result: { data: change(body.result.data) } } });
    });
    try {
      return await act();
    } finally {
      await page.unroute(url);
    }
  }

  const old = (hours) => newRequestId(requestTime(new Date(Date.now() - hours * HOUR)));
  const upload = async (scene, width) =>
    t.upload('a', await picture(scene, { width, height: Math.round(width / 1.5) }));
  async function create(at, scene, width, more = {}) {
    const input = { site: 'a', request: newRequest(), path: at, file: await upload(scene, width), alt: at, ...more };
    return (await t.author.media.create(input)).item;
  }

  const done = async (operation) => {
    const input = { site: 'a', id: operation.id, until: 'commit', timeoutMs: 60_000 };
    const ended = await t.operator.operations.wait(input);
    assert.equal(ended.state, 'succeeded', JSON.stringify([ended.error, ended.result]));
  };
  async function push(pages) {
    const files = Object.entries(pages).map(([id, body]) => ({
      path: `${id}.md`,
      data: Buffer.from(pageFile(id, body)).toString('base64'),
    }));
    const selected = (await t.operator.sources.list({ site: 'a' })).sources[0].selected?.snapshot ?? null;
    await done(await t.operator.sources.push({ site: 'a', source: 'content', files, expect: { selected } }));
  }
  const previewNow = async () => (await t.operator.sites.status({ site: 'a' })).preview?.site_release ?? null;
  const preview = async () =>
    done(await t.operator.channels.preview({ site: 'a', pages: null, expect: { preview: await previewNow() } }));
  const publish = async (pages) =>
    done(await t.operator.channels.publish({ site: 'a', pages, expect: { preview: await previewNow() } }));

  const PAGES = { home: '![Harbour](asset:scenes/harbour)', about: '![Dunes](asset:scenes/dunes)' };
  const OLDER = ['scenes/market', 'scenes/forest', 'papers/rules', 'sounds/hello'];
  const NEWER = ['scenes/night'];
  const ALL = [...OLDER, ...NEWER];

  before(async () => {
    t = await mediaSites({ ids: ['a', 'b'], sources: [SOURCE] });
    await create('scenes/forest', 'forest', 600, { request: old(23), tags: ['green'] });
    await create('scenes/market', 'market', 1500, { request: old(22) });
    await placed(t, 'papers/rules', Buffer.from('a paper of rules'), { original: 'pdf', request: old(21) });
    await placed(t, 'sounds/hello', Buffer.from('ID3 a greeting'), { ext: 'mp3', request: old(20) });
    await placed(t, 'other/plan', Buffer.from('a plan'), { original: 'pdf', site: 'b' });
    await create('scenes/harbour', 'harbour', 900);
    await create('scenes/dunes', 'dunes', 900);
    await create('scenes/night', 'night', 2400);
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
    page = await open(WIDE);
  });
  /** A test that failed leaves its dialogs open: the next one starts from a page of its own. */
  afterEach(async (context) => {
    if (context.passed) return;
    await shot(`failed-${context.name.slice(0, 40).replaceAll(' ', '-')}`).catch(() => {});
    await page.context().close();
    page = await open(WIDE, { hash: '#/sites/a/media?pages=none' });
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
  });

  test('a site without a page has no list, and it is said why', async () => {
    assert.equal(await toggle().getAttribute('aria-pressed'), 'false', 'off by default');
    assert.equal(await hash(), '#/sites/a/media');
    await toggle().click();
    await results()
      .getByText(/^No list: the site has no page yet/)
      .waitFor();
    assert.deepEqual(await rowsOf(results()), []);
    await shot('no-page-yet-1280-light');
    await toggle().click();
    await page.getByTestId('media-results').waitFor();
    assert.equal(await hash(), '#/sites/a/media');
  });

  test('the files no page shows, the largest first, the new ones apart, with what was looked at', async () => {
    await push(PAGES);
    await preview();
    await publish(['home']);
    await toggle().focus();
    await page.keyboard.press('Enter');
    await listed(ALL);
    assert.equal(await toggle().getAttribute('aria-pressed'), 'true');
    assert.equal(await toggle().evaluate((button) => button === document.activeElement), true, 'the focus stays');
    assert.deepEqual(await rowsOf(page.getByTestId('media-new')), NEWER);
    const found =
      'Looked at 1 page of the live site and 2 pages of the preview: no reference to these 5 files was found.';
    await results().getByText(found, { exact: true }).waitFor();
    assert.equal(await page.getByTestId('media-said').innerText(), found, 'a screen reader hears it');
    const { total, bytes } = await t.author.media.unused({ site: 'a' });
    assert.equal(total, 5);
    const text = await results().innerText();
    assert.match(
      text,
      new RegExp(`current versions together: ${Math.round(bytes / 1000)} KB[.] That is not the space`, 'i'),
    );
    assert.match(await page.locator('[data-item="papers/rules"]').innerText(), /PDF[\s\S]*16 bytes/);
    assert.doesNotMatch(text, /unused|delete/i);
    assert.equal(
      await results()
        .getByRole('button', { name: /trash|delete/i })
        .count(),
      0,
    );
  });

  test('what was not looked at is told on demand', async () => {
    const places = page.getByTestId('media-not-looked-at');
    const code = places.getByText('the code of the site');
    assert.equal(await code.isVisible(), false);
    await places.locator('summary').click();
    await code.waitFor();
    const text = await places.innerText();
    for (const place of [/data fields/, /narration/, /branch previews/, /drafts/, /former releases/, /by hand/])
      assert.match(text, place);
    await places.locator('summary').click();
  });

  test('the details open as ever and lead back to the same list', async () => {
    await openItem('scenes/market');
    assert.match(await hash(), /^#\/sites\/a\/media\/as_\w+[?]pages=none$/);
    await drawer().getByText('No page of the live site or the preview shows it.').waitFor();
    await page.goBack();
    await drawer().waitFor({ state: 'detached' });
    await listed(ALL);
    await openItem('scenes/market');
    await closeDrawer();
    assert.equal(await hash(), '#/sites/a/media?pages=none');
    const link = page.locator('[data-item="scenes/market"]').getByRole('link');
    assert.equal(await link.evaluate((each) => each === document.activeElement), true, 'the focus is back on the file');
  });

  test('it goes with folder, kind and tag, all in the address, not with search, alt text and trash', async () => {
    assert.equal(await page.getByLabel('Search pictures').isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: 'No alt text' }).isDisabled(), true);
    assert.equal(await page.getByLabel('Order').isDisabled(), true);
    await page.getByText(/goes together with a folder, a kind and a tag, not with the search/).waitFor();
    const folders = page.getByTestId('media-folders');
    await folders.getByRole('button', { name: /^scenes/ }).click();
    await listed(['scenes/market', 'scenes/forest', 'scenes/night']);
    await page.getByLabel('Kind').selectOption('image');
    await page.getByLabel('Tag').selectOption('green');
    await listed(['scenes/forest']);
    assert.equal(await hash(), '#/sites/a/media?pages=none&folder=scenes&kind=image&tag=green');
    await page.reload();
    await listed(['scenes/forest']);
    assert.equal(await page.getByLabel('Tag').inputValue(), 'green');
    await page.getByLabel('Kind').selectOption('video');
    const none = page.getByTestId('media-no-match');
    await none.getByText('No video fits.').waitFor();
    await none.getByRole('button', { name: 'Show all files' }).waitFor();
    await shot('no-video-fits-1280-light');
    assert.doesNotMatch(await results().innerText(), /Looked at/, 'nothing is said of the pages of no file');
    assert.equal(await page.getByTestId('media-said').innerText(), 'No video fits.');
    await page.evaluate(() => (window.location.hash = '#/sites/a/media?pages=none&kind=file'));
    await listed(['papers/rules']);
    assert.equal(await page.getByLabel('Kind').inputValue(), 'file', 'another address is followed');
    await page
      .getByTestId('media-trash')
      .getByRole('button', { name: /^Trash/ })
      .click();
    await page.getByText('The trash is empty.').first().waitFor();
    assert.equal(await toggle().getAttribute('aria-pressed'), 'false');
    assert.equal(await hash(), '#/sites/a/media');
    await folders.getByRole('button', { name: /^All files/ }).click();
    await page.getByLabel('Search pictures').fill('harbour');
    await toggle().click();
    await listed(ALL);
    assert.equal(await page.getByLabel('Search pictures').inputValue(), '', 'a search is not kept as if it counted');
  });

  test('the plain list is narrowed by kind too, with words of that kind', async () => {
    await toggle().click();
    await page.getByLabel('Kind').selectOption('file');
    const list = page.getByTestId('media-results');
    await list.getByText('1 file', { exact: true }).waitFor();
    assert.deepEqual(await rowsOf(list), ['papers/rules']);
    await page.getByLabel('Kind').selectOption('audio');
    await page.waitForFunction(() => document.querySelector('[data-item]')?.dataset.item === 'sounds/hello');
    assert.deepEqual(await rowsOf(list), ['sounds/hello']);
    await page.getByLabel('Kind').selectOption('video');
    const none = page.getByTestId('media-no-match');
    await none.getByText('No video fits.').waitFor();
    await none.getByRole('button', { name: 'Show all files' }).click();
    await list.waitFor();
    assert.equal(await page.getByLabel('Kind').inputValue(), '');
  });

  test('Back shows what was there, and no older address is written over', async () => {
    assert.equal(await toggle().getAttribute('aria-pressed'), 'false');
    await openItem('scenes/harbour');
    const itemHash = await hash();
    assert.match(itemHash, /as_\w+$/);
    await closeDrawer();
    await toggle().click();
    await listed(ALL);
    await page.goBack();
    await drawer().getByTestId('media-path').waitFor();
    await page.getByTestId('media-results').waitFor();
    assert.equal(await hash(), itemHash);
    assert.equal(await page.locator('button[aria-pressed="true"]', { hasText: 'On no page' }).count(), 0);
    await page.goForward();
    await listed(ALL);
    assert.equal(await hash(), '#/sites/a/media?pages=none');
  });

  test('a grid names the kind of each file, as the table does', async () => {
    await page.getByRole('button', { name: 'Grid' }).click();
    for (const [at, kind] of Object.entries({
      'sounds/hello': /Recording/,
      'papers/rules': /PDF/,
      'scenes/night': /Picture/,
    }))
      assert.match(await results().locator(`[data-item="${at}"]`).innerText(), kind);
    await page.getByRole('button', { name: 'Table' }).click();
  });

  test('Read again reads how many files there are too', async () => {
    const move = async (from, to) => {
      const { id, rev } = await t.author.media.get({ site: 'a', item: from });
      await t.author.media.move({ site: 'a', request: newRequest(), item: `~${id}`, rev, to });
    };
    const folder = (name) => page.getByTestId('media-folders').getByRole('button', { name });
    await folder(/^papers/).click();
    await listed(['papers/rules']);
    await move('papers/rules', 'rules');
    await results().getByRole('button', { name: 'Read again' }).click();
    await page.getByTestId('media-no-match').getByText('No file fits.').waitFor();
    assert.doesNotMatch(await results().innerText(), /every file/i, 'the folder has none');
    await move('rules', 'papers/rules');
    await results().getByRole('button', { name: 'Read again' }).click();
    await listed(['papers/rules']);
    await folder(/^All files/).click();
    await listed(ALL);
  });

  test('an answer that comes late, for another folder or another site, is not shown', async () => {
    let late;
    const held = new Promise((resolve) => (late = resolve));
    const given = [];
    await page.route(UNUSED, async (route) => {
      if (!route.request().url().includes('scenes')) return route.continue();
      const headers = { ...route.request().headers(), 'sec-fetch-site': 'same-origin' };
      const response = await route.fetch({ headers });
      await held;
      await route.fulfill({ response });
      given.push(response.status());
    });
    const folder = (name) => page.getByTestId('media-folders').getByRole('button', { name });
    await folder(/^scenes/).click();
    await folder(/^papers/).click();
    await listed(['papers/rules']);
    await folder(/^scenes/).click();
    await page.evaluate(() => (window.location.hash = '#/sites/b/media?pages=none'));
    await results()
      .getByText(/^No list: the site has no page yet/)
      .waitFor();
    late();
    while (given.length < 2) await page.waitForTimeout(20);
    await page.waitForTimeout(100);
    assert.deepEqual(await rowsOf(page), [], 'of the other site');
    await results()
      .getByText(/^No list: the site has no page yet/)
      .waitFor();
    assert.deepEqual(given, [200, 200]);
    await page.unroute(UNUSED);
    await page.evaluate(() => (window.location.hash = '#/sites/a/media?pages=none'));
    await listed(ALL);
  });

  test('a late answer for the folder before does not take the place of the newer one', async () => {
    let late;
    const held = new Promise((resolve) => (late = resolve));
    let isGiven = false;
    await page.route(UNUSED, async (route) => {
      if (!route.request().url().includes('scenes')) return route.continue();
      await held;
      await route.continue();
      isGiven = true;
    });
    const folder = (name) => page.getByTestId('media-folders').getByRole('button', { name });
    await folder(/^scenes/).click();
    const old = page.waitForResponse((response) => UNUSED.test(response.url()) && response.url().includes('scenes'));
    await folder(/^papers/).click();
    await listed(['papers/rules']);
    late();
    await (await old).finished();
    await page.waitForTimeout(100);
    assert.equal(isGiven, true);
    assert.deepEqual(await rowsOf(results()), ['papers/rules']);
    await page.unroute(UNUSED);
    await folder(/^All files/).click();
    await listed(ALL);
  });

  test('a selection whose files all stand on a page says that', async () => {
    await answering(
      UNUSED,
      (data) => ({ ...data, total: 0, bytes: 0, items: [] }),
      async () => {
        await page.evaluate(() => (window.location.hash = '#/sites/a/media?pages=none&folder=scenes'));
        await results()
          .getByText(/: every file of this selection is on at least one of them[.]$/)
          .waitFor();
        await shot('every-file-stands-1280-light');
      },
    );
    await page.evaluate(() => (window.location.hash = '#/sites/a/media?pages=none'));
    await listed(ALL);
  });

  test('while another answer is on its way, the old one is gone', async () => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await page.route(UNUSED, async (route) => {
      await held;
      await route.continue();
    });
    await page
      .getByTestId('media-folders')
      .getByRole('button', { name: /^papers/ })
      .click();
    await page
      .getByTestId('media-said')
      .filter({ hasText: 'Looking through the pages' })
      .waitFor({ state: 'attached' });
    assert.deepEqual(await rowsOf(results()), []);
    assert.doesNotMatch(await results().innerText(), /Looked at/);
    release();
    await listed(['papers/rules']);
    await page.unroute(UNUSED);
    await page
      .getByTestId('media-folders')
      .getByRole('button', { name: /^All files/ })
      .click();
    await listed(ALL);
  });

  test('a release that cannot be read leaves no list, whatever else was told', async () => {
    const unread = (data) => ({ ...data, live: { state: 'unread', release: 'sr_x', pages: null }, complete: false });
    await answering(UNUSED, unread, async () => {
      await results().getByRole('button', { name: 'Read again' }).click();
      await results().getByText('No list: the live site could not be read, and any file may stand there.').waitFor();
      assert.deepEqual(await rowsOf(results()), []);
      await shot('unread-1280-light');
    });
    await results().getByRole('button', { name: 'Read again' }).click();
    await listed(ALL);
  });

  test('a list that is cut says how much is missing, and draws a part at a time', async () => {
    const many = ({ items, ...data }) => {
      const row = (_, i) => ({ ...items[0], id: `${items[0].id.slice(0, -4)}${1000 + i}`, path: `many/n${i}` });
      return { ...data, items: Array.from({ length: 120 }, row), total: 6010, complete: false };
    };
    await answering(UNUSED, many, async () => {
      await results().getByRole('button', { name: 'Read again' }).click();
      await results()
        .getByText(/the server names the 120 with the oldest current version of 6,010[.] Narrow it/)
        .waitFor();
      assert.equal((await rowsOf(results())).length, 50);
      await results().getByRole('button', { name: 'Show more' }).click();
      assert.equal((await rowsOf(results())).length, 100);
      const added = page.getByTestId('media-added');
      assert.equal(await added.innerText(), '50 more files, 100 of 120');
      await page.keyboard.press('Enter');
      await added.filter({ hasText: '20 more files, 120 of 120' }).waitFor({ state: 'attached' });
      const focused = () => document.activeElement?.closest('[data-item]')?.dataset.item;
      const all = await rowsOf(results());
      assert.deepEqual([all.length, await page.evaluate(focused)], [120, all[100]], 'the first of the last files');
      await page.evaluate(() => window.scrollTo(0, 0));
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'cut-1280-light.png') });
    });
    await results().getByRole('button', { name: 'Read again' }).click();
    await listed(ALL);
  });

  test('a failed request shows no list, and Try again asks once more', async () => {
    const coreError = { code: 'MEDIA_SITE_CHANGING', message: 'The site is changing. Try again.' };
    const body = JSON.stringify({ error: { message: '', data: { coreError } } });
    await page.route(UNUSED, (route) => route.fulfill({ status: 503, contentType: 'application/json', body }));
    const again = results().getByRole('button', { name: /^(Read|Try) again$/ });
    const isFocused = () => again.evaluate((button) => button === document.activeElement);
    await again.focus();
    await page.keyboard.press('Enter');
    const failed = page.getByTestId('media-failed');
    await failed.getByText('The site is changing. Try again.').waitFor();
    assert.equal(await page.locator('[data-item]').count(), 0);
    await shot('failed-1280-light');
    await page.unroute(UNUSED);
    assert.deepEqual([await again.innerText(), await isFocused()], ['Try again', true]);
    await page.keyboard.press('Enter');
    await listed(ALL);
    assert.deepEqual([await again.innerText(), await isFocused()], ['Read again', true], 'the focus never left it');
    await page.keyboard.press('Enter');
    await listed(ALL);
    assert.equal(await isFocused(), true);
  });

  test('it is asked for anew when a preview ends, and after a change in Media', async () => {
    const job = { id: 'job-1', kind: 'preview', site: 'a', stage: null, steps: [], sources: ['content'], pages: null };
    const times = { startedAt: new Date().toISOString(), finishedAt: null };
    const more = { code: null, message: '', result: null, state: 'running' };
    let operations = [{ ...job, ...times, ...more }];
    const url = /[/]api[/]sites[/]a[/]operations$/;
    await page.route(url, (route) => route.fulfill({ json: { operations } }));
    await page.reload();
    await listed(ALL);
    await page.getByTestId('running-strip').waitFor();
    await push({ ...PAGES, more: '![Night](asset:scenes/night)' });
    await preview();
    assert.deepEqual(await rowsOf(results()), ALL, 'one reading at one moment');
    await openItem('scenes/night');
    // The pages of before, as an open drawer has them when the preview ends.
    const uses = drawer().getByTestId('media-uses');
    await uses.getByText('1 page, version 1').waitFor();
    await push({ ...PAGES, more: '![Night](asset:scenes/night)', last: '![Night](asset:scenes/night)' });
    await preview();
    operations = [{ ...operations[0], state: 'succeeded', finishedAt: new Date().toISOString() }];
    await listed(OLDER);
    await uses.getByText('2 pages, version 1').waitFor();
    await closeDrawer();
    await page.unroute(url);
    // The server refuses a change whose request comes from a clock that is ahead.
    await page.clock.setFixedTime(new Date());
    await openItem('scenes/forest');
    await drawer().getByRole('button', { name: 'Move to trash…' }).click();
    await page.getByTestId('media-trash-dialog').getByRole('button', { name: 'Move to trash', exact: true }).click();
    await listed(OLDER.filter((at) => at !== 'scenes/forest'));
    await closeDrawer();
    const isBack = () => document.activeElement?.getAttribute('aria-label') === 'Pictures';
    await page.waitForFunction(isBack);
    const { id, rev } = await t.author.media.get({ site: 'a', item: 'scenes/forest' });
    await t.author.media.restore({ site: 'a', request: newRequest(), item: `~${id}`, rev });
    await page.clock.setFixedTime(new Date(Date.now() + AHEAD_MS));
    await page.reload();
    await listed(OLDER);
  });

  test('whoever may not see the pages gets no filter, and from its address the plain list', async () => {
    const refused = (data) => ({ ...data, actions: { ...data.actions, read: false } });
    const asked = [];
    const note = (request) => UNUSED.test(request.url()) && asked.push(request.url());
    page.on('request', note);
    await answering(/[/]api[/]rpc[/]sites[.]access/, refused, async () => {
      await page.reload();
      await page.getByTestId('media-results').waitFor();
      await toggle().waitFor({ state: 'detached' });
      assert.equal(await hash(), '#/sites/a/media');
    });
    assert.deepEqual(asked, [], 'the server is not asked what it would refuse');
    page.off('request', note);
  });

  test('on a phone it fits, with the size and the time of each file', async () => {
    const phone = await open(PHONE, { hash: '#/sites/a/media?pages=none' });
    await listed(OLDER, phone);
    const box = await toggle(phone).boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= PHONE.width);
    assert.ok(box.height >= 44, 'large enough for a finger');
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await phone
      .locator('[data-item="papers/rules"]')
      .getByText(/^16 bytes · /)
      .waitFor();
    await phone.context().close();
  });

  test('light and dark, wide and on a phone', { skip: !SHOTS }, async () => {
    await create('scenes/dawn', 'night', 1800);
    for (const [width, viewport] of Object.entries({ 1280: WIDE, 390: PHONE })) {
      for (const colorScheme of ['light', 'dark']) {
        const looked = await open(viewport, { colorScheme, hash: '#/sites/a/media?pages=none' });
        await listed([...OLDER, 'scenes/dawn'], looked);
        await shot(`table-${width}-${colorScheme}`, looked);
        await looked.getByTestId('media-not-looked-at').locator('summary').click();
        await shot(`not-looked-at-${width}-${colorScheme}`, looked);
        await looked.getByTestId('media-not-looked-at').locator('summary').click();
        await looked.getByRole('button', { name: 'Grid' }).click();
        await shot(`grid-${width}-${colorScheme}`, looked);
        await looked.context().close();
      }
    }
  });

  test('no console error, and no page breaks the content policy', () => {
    assert.deepEqual(problems, []);
  });
});
