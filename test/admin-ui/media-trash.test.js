// The trash of Media in Chrome against a real `foliwake admin` and a real site on local folders: a picture that a page
// shows stays, one that no page shows goes there and comes back, what is typed is not lost on the way, and nothing is
// said of the trash that the server did not tell. FOLIWAKE_SHOTS=<folder> keeps screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { newRequest } from '../core/media-site.js';
import { launchBrowser } from '../helpers/browser.js';
import { catalogOf, pagesOf, sign, signSite } from './media-signs.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
const WIDE = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const TEXTS = { 'signs/shown': 'A round sign.', 'signs/spare': 'Another round sign.', 'signs/late': 'A third one.' };
const COLOURS = ['#b3201f', '#1f8a3f', '#1f4fb3'];

describe('Media, the trash', { timeout: 280_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  let pages;
  const problems = [];

  async function open(viewport) {
    const isPhone = viewport === PHONE;
    const context = await browser.newContext({ viewport, hasTouch: isPhone, isMobile: isPhone });
    const opened = await context.newPage();
    const isExpected = (m) => /status of (4\d\d|5\d\d)|net::ERR_/.test(m.text());
    opened.on('console', (m) => m.type() === 'error' && !isExpected(m) && problems.push(m.text()));
    opened.on('pageerror', (error) => problems.push(String(error)));
    await signInBrowser(opened, admin);
    await opened.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
    await opened.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await row('signs/shown', opened).waitFor();
    return opened;
  }

  async function shot(name, of = page) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await of.waitForLoadState('networkidle');
    await of.waitForTimeout(400);
    await of.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }

  const drawer = (of = page) => of.getByTestId('media-drawer');
  const row = (at, of = page) => of.locator(`[data-item="${at}"]`);
  const trashEntry = (of = page) => of.getByTestId('media-trash').getByRole('button', { name: /^Trash/ });
  const allPictures = (of = page) => of.getByTestId('media-folders').getByRole('button', { name: /^All pictures/ });
  const button = (within, name) => within.getByRole('button', { name, exact: true });
  const dialog = (of = page) => of.getByTestId('media-trash-dialog');
  const mayMove = (of = page) => button(dialog(of), 'Move to trash');
  const itemOf = (at) => t.author.media.get({ site: 'a', item: at });
  const changeOf = ({ id, rev }) => ({ site: 'a', request: newRequest(), item: `~${id}`, rev });
  const putInTrash = async (at) => t.operator.media.trash(changeOf(await itemOf(at)));
  const takeOut = async (at) => t.operator.media.restore(changeOf(await itemOf(at)));

  async function openItem(at, of = page) {
    await row(at, of).getByRole('link').click();
    await drawer(of).getByTestId('media-path').waitFor();
  }
  async function closeDrawer(of = page) {
    await button(drawer(of), 'Close').click();
    await drawer(of).waitFor({ state: 'detached' });
  }
  async function closeDrawerLeaving() {
    await button(drawer(), 'Close').click();
    await button(page.getByTestId('leave-dialog'), 'Leave').click();
    await drawer().waitFor({ state: 'detached' });
  }
  /** Opens the question; its button is on once the pages were asked for and none shows the picture. */
  async function askForTrash(of = page) {
    await button(drawer(of), 'Move to trash…').click();
    await dialog(of).waitFor();
  }
  async function enabled(of = page) {
    await dialog(of)
      .getByText(/No page of the live site or the preview shows it/)
      .waitFor();
    assert.equal(await mayMove(of).isEnabled(), true);
  }

  /** Answers calls of one core procedure whose input `fits` in place of the server while `act` runs. */
  async function answering(procedure, handler, act, { fits = () => true, of = page } = {}) {
    const url = new RegExp(`/api/rpc/${procedure.replace('.', '[.]')}([?]|$)`);
    const inputOf = (route) => {
      const asked = new URL(route.request().url()).searchParams.get('input') ?? route.request().postData();
      return JSON.parse(asked);
    };
    await of.route(url, (route) => (fits(inputOf(route)) ? handler(route) : route.fallback()));
    try {
      return await act();
    } finally {
      await of.unroute(url);
    }
  }
  const failing = (route) => {
    const coreError = { code: 'STORE_UNAVAILABLE', message: 'The storage of this site cannot be reached.' };
    const body = { error: { message: coreError.message, code: -32000, data: { code: coreError.code, coreError } } };
    return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify(body) });
  };
  const isCount = (input) => input.trashed === true && input.limit === 1;
  const isListOf = (isTrash) => (input) => (input.trashed === true) === isTrash && !isCount(input);

  before(async () => {
    t = await signSite();
    const catalog = catalogOf(t);
    for (const [at, alt] of Object.entries(TEXTS)) await catalog.create(at, await sign('40', COLOURS.shift()), alt);
    pages = pagesOf(t.operator);
    await pages.push({ speed: '![](asset:signs/shown)' });
    await pages.preview();
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
    page = await open(WIDE);
  });
  /** A test that failed leaves its dialogs open: the next one starts from a page and a catalog of its own. */
  afterEach(async (context) => {
    if (context.passed) return;
    await shot(`failed-${context.name.slice(0, 40).replaceAll(' ', '-')}`).catch(() => {});
    await page.context().close();
    for (const at of Object.keys(TEXTS)) await takeOut(at);
    page = await open(WIDE);
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
  });

  test('a picture that a page shows stays, and the page is named', async () => {
    await openItem('signs/shown');
    await askForTrash();
    await dialog()
      .getByText(/1 page shows it, so it cannot go to the trash now/)
      .waitFor();
    await dialog().locator('[data-page="speed"]').waitFor();
    assert.equal(await mayMove().isDisabled(), true);
    await shot('in-use-1440');
    await button(dialog(), 'Cancel').click();
    await closeDrawer();
  });

  test('one that no page shows goes there: out of the list, only to be looked at and restored', async () => {
    await openItem('signs/spare');
    await askForTrash();
    await enabled();
    await shot('confirm-1440');
    await mayMove().click();
    await drawer().getByTestId('media-in-trash').waitFor();
    assert.equal((await itemOf('signs/spare')).state, 'trashed');
    for (const name of ['Replace…', 'Rename or move…', 'Move to trash…', 'Save description']) {
      assert.equal(await button(drawer(), name).count(), 0, name);
    }
    await shot('trashed-drawer-1440');
    await closeDrawer();
    await row('signs/spare').waitFor({ state: 'detached' });
    await trashEntry().click();
    await row('signs/spare').waitFor();
    assert.equal(await row('signs/shown').count(), 0);
    await page.getByText('In the trash since', { exact: true }).waitFor();
    await shot('trash-list-1440');
  });

  test('it comes back, and the trash is empty', async () => {
    await openItem('signs/spare');
    await button(drawer(), 'Restore from the trash…').click();
    await button(page.getByTestId('media-restore-item'), 'Restore').click();
    await button(drawer(), 'Replace…').waitFor();
    assert.equal((await itemOf('signs/spare')).state, 'active');
    await closeDrawer();
    const empty = page.getByTestId('media-no-match');
    await empty.getByText('The trash is empty.').waitFor();
    await shot('trash-empty-1440');
    await button(empty, 'Show all pictures').click();
    await row('signs/spare').waitFor();
  });

  test('typed words are kept or left on purpose before the trash, and never lost with it', async () => {
    await openItem('signs/spare');
    const title = drawer().getByLabel('Title');
    const before = await title.inputValue();
    await title.fill('Typed and not saved');
    await button(drawer(), 'Move to trash…').click();
    const question = page.getByTestId('leave-dialog');
    await question.getByText(/you changed are not saved/).waitFor();
    assert.equal(await dialog().count(), 0, 'nothing can be moved before the answer');
    await button(question, 'Stay here').click();
    assert.equal(await title.inputValue(), 'Typed and not saved');
    await button(drawer(), 'Move to trash…').click();
    await button(question, 'Leave').click();
    await enabled();
    await button(dialog(), 'Cancel').click();
    assert.equal(await title.inputValue(), before, 'left on purpose');
    await closeDrawer();
  });

  test('words nobody answered for are settled first', async () => {
    await openItem('signs/spare');
    await drawer().getByLabel('Title').fill('Sent into the dark');
    const isOff = (off) =>
      page.waitForFunction(
        (wanted) =>
          [...document.querySelectorAll('button')].find((b) => b.textContent === 'Move to trash…')?.disabled === wanted,
        off,
      );
    await answering('media.request', failing, () =>
      answering('media.edit', failing, async () => {
        await button(drawer(), 'Save description').click();
        await drawer().getByText('It is not known yet whether this was saved.').waitFor();
        await isOff(true);
      }),
    );
    await button(drawer(), 'Send it again').click();
    await drawer().getByText('Saved', { exact: true }).waitFor();
    await isOff(false);
    await closeDrawer();
  });

  test('words typed while a save was in doubt stay when somebody put the picture in the trash', async () => {
    await openItem('signs/late');
    const title = drawer().getByLabel('Title');
    const alt = drawer().getByRole('textbox', { name: 'Alt text' }).first();
    await title.fill('Saved without an answer');
    const sentAndLost = async (route) => {
      await route.fetch();
      await failing(route);
    };
    await answering('media.request', failing, () =>
      answering('media.edit', sentAndLost, async () => {
        await button(drawer(), 'Save description').click();
        await drawer().getByText('It is not known yet whether this was saved.').waitFor();
      }),
    );
    await alt.fill('A translation nobody has yet.');
    await putInTrash('signs/late');
    await button(drawer(), 'Send it again').click();
    await drawer().getByTestId('media-in-trash').waitFor();
    await drawer().getByText('Your words are not saved.').waitFor();
    assert.equal(await alt.inputValue(), 'A translation nobody has yet.');
    assert.equal(await button(drawer(), 'Save description').isDisabled(), true);
    await button(drawer(), 'Restore from the trash…').click();
    await button(page.getByTestId('media-restore-item'), 'Restore').click();
    await button(drawer(), 'Replace…').waitFor();
    assert.equal(await alt.inputValue(), 'A translation nobody has yet.', 'and after it is back');
    await putInTrash('signs/late');
    await button(drawer(), 'Save description').click(); // refused: it is in the trash again
    await drawer().getByText('Not saved.', { exact: true }).waitFor();
    assert.equal(await alt.inputValue(), 'A translation nobody has yet.');
    await closeDrawerLeaving();
    await takeOut('signs/late');
    await openItem('signs/late');
    await title.fill('Typed again');
    await answering('media.request', failing, () =>
      answering('media.edit', sentAndLost, async () => {
        await button(drawer(), 'Save description').click();
        await drawer().getByText('It is not known yet whether this was saved.').waitFor();
      }),
    );
    await alt.fill('Not needed.');
    await putInTrash('signs/late');
    await button(drawer(), 'Send it again').click();
    await button(drawer(), 'discard them').click();
    await alt.waitFor({ state: 'detached' });
    await closeDrawer();
    await takeOut('signs/late');
    await page.reload(); // the list does not know of it yet
    await row('signs/late').waitFor();
  });

  test('a page that begins to show the picture meanwhile: refused, named, and nothing more can be sent', async () => {
    await openItem('signs/late');
    await askForTrash();
    await enabled();
    const previewFirst = async (route) => {
      await pages.push({ speed: '![](asset:signs/shown)', new: '![](asset:signs/late)' });
      await pages.preview();
      await route.continue();
    };
    await answering('media.trash', previewFirst, async () => {
      await mayMove().click();
      await dialog()
        .getByText(/cannot go to the trash now\. A page shows it: \/new \(preview\)/)
        .waitFor();
    });
    await dialog().locator('[data-page="new"]').waitFor();
    assert.equal(
      await dialog()
        .getByText(/No page of the live site/)
        .count(),
      0,
      'the count of before is gone',
    );
    assert.equal(await mayMove().isDisabled(), true);
    await shot('refused-1440');
    await button(dialog(), 'Cancel').click();
    await closeDrawer();
    await pages.push({ speed: '![](asset:signs/shown)', new: 'No picture.' });
    await pages.preview();
  });

  test('a request nobody answered for is unknown; sent again, the details show the picture as it is now', async () => {
    await openItem('signs/late');
    await askForTrash();
    await enabled();
    const sentAndLost = async (route) => {
      await route.fetch();
      await failing(route);
    };
    await answering('media.request', failing, () =>
      answering('media.trash', sentAndLost, async () => {
        await mayMove().click();
        await dialog().getByText('It is not known yet whether this was saved.').waitFor();
      }),
    );
    await dialog()
      .getByTestId('media-standing')
      .getByText(/No page/)
      .waitFor();
    await shot('trash-failed-1440');
    await takeOut('signs/late'); // somebody else, before the same request is sent again
    await button(dialog(), 'Send it again').click();
    await dialog().waitFor({ state: 'detached' });
    await button(drawer(), 'Move to trash…').waitFor();
    assert.equal(await drawer().getByTestId('media-in-trash').count(), 0);
    await closeDrawer();
  });

  test('the list of the other place is never shown, slow or refused, whichever way', async () => {
    await putInTrash('signs/spare');
    const ways = [
      [trashEntry, true, 'signs/shown', 'signs/spare'],
      [allPictures, false, 'signs/spare', 'signs/shown'],
    ];
    for (const [pick, isTrash, gone, here] of ways) {
      const later = Promise.withResolvers();
      const fits = isListOf(isTrash);
      const slow = async (route) => {
        await later.promise;
        await failing(route);
      };
      await answering(
        'media.list',
        slow,
        async () => {
          await pick().click();
          await page.getByTestId('media-loading').waitFor();
          assert.equal(await row(gone).count(), 0, 'nothing of the other list while it is slow');
          assert.equal(await page.getByTestId('media-said').innerText(), '');
          later.resolve();
          await page.getByTestId('media-failed').waitFor();
          assert.equal(await row(gone).count(), 0, 'nor after it failed');
        },
        { fits },
      );
      await button(page.getByTestId('media-failed'), 'Try again').click();
      await row(here).waitFor();
      assert.equal(await row(gone).count(), 0);
    }
    await takeOut('signs/spare');
  });

  test('with every picture in the trash a failed count is no zero, and the way back stays', async () => {
    await pages.push({ speed: 'No picture.', new: 'No picture.' });
    await pages.preview();
    for (const at of Object.keys(TEXTS)) await putInTrash(at);
    await page.reload();
    await page.getByTestId('media-no-match').waitFor();
    assert.equal(await page.getByTestId('media-empty').count(), 0);
    await answering(
      'media.list',
      failing,
      async () => {
        await page.reload();
        await page
          .getByTestId('media-trash')
          .getByText(/could not be counted/)
          .waitFor();
        assert.equal(await page.getByTestId('media-empty').count(), 0, 'no first upload is offered');
        await trashEntry().click();
        await row('signs/shown').waitFor();
      },
      { fits: isCount },
    );
    await button(page.getByTestId('media-trash'), 'Try again').click();
    await trashEntry().getByText('3').waitFor();
    // The last one comes back, and the list of the catalog cannot be read: no old list and no count make a new site.
    for (const at of ['signs/spare', 'signs/late']) await takeOut(at);
    await answering(
      'media.list',
      failing,
      async () => {
        await openItem('signs/shown');
        await button(drawer(), 'Restore from the trash…').click();
        await button(page.getByTestId('media-restore-item'), 'Restore').click();
        await button(drawer(), 'Replace…').waitFor();
        await closeDrawer();
        await trashEntry().getByText('0').waitFor();
        await allPictures().click();
        await page.getByTestId('media-failed').waitFor();
        assert.equal(await page.getByTestId('media-empty').count(), 0);
      },
      { fits: isListOf(false) },
    );
    await page.reload();
    await row('signs/shown').waitFor();
    await pages.push({ speed: '![](asset:signs/shown)' });
    await pages.preview();
  });

  test('on a phone: the same from the drawer of the folders', async () => {
    const phone = await open(PHONE);
    const pickTrash = async () => {
      await button(phone, 'Folders').click();
      await trashEntry(phone).click();
    };
    const fits = () => phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    await pickTrash();
    await phone.getByTestId('media-no-match').waitFor();
    await shot('trash-empty-390', phone);
    await button(phone.getByTestId('media-no-match'), 'Show all pictures').click();
    await openItem('signs/shown', phone);
    await askForTrash(phone);
    await dialog(phone).locator('[data-page="speed"]').waitFor();
    await shot('in-use-390', phone);
    await button(dialog(phone), 'Cancel').click();
    await closeDrawer(phone);
    await openItem('signs/spare', phone);
    await askForTrash(phone);
    await enabled(phone);
    await shot('confirm-390', phone);
    const both = { of: phone };
    const act = async () => {
      await mayMove(phone).click();
      await dialog(phone).getByText('It is not known yet whether this was saved.').waitFor();
    };
    await answering('media.request', failing, () => answering('media.trash', failing, act, both), both);
    await enabled(phone).catch(() => {});
    await shot('trash-failed-390', phone);
    await button(dialog(phone), 'Send it again').click();
    await drawer(phone).getByTestId('media-in-trash').waitFor();
    await shot('trashed-drawer-390', phone);
    await closeDrawer(phone);
    await pickTrash();
    await row('signs/spare', phone).waitFor();
    await shot('trash-list-390', phone);
    assert.ok(await fits());
    await phone.context().close();
    await takeOut('signs/spare');
  });

  test('no console error, and no page breaks the content policy', () => assert.deepEqual(problems, []));
});
