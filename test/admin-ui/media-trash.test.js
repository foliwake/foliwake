// The trash of Media in Chrome against a real `foliwake admin` and a real site on local folders: a picture that a page
// shows stays, one that no page shows goes there and comes back, and what one in the trash can be used for.
// FOLIWAKE_SHOTS=<folder> keeps screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { launchBrowser } from '../helpers/browser.js';
import { catalogOf, pagesOf, sign, signSite } from './media-signs.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;

describe('Media, the trash', { timeout: 280_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  const problems = [];

  async function shot(name) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }

  const drawer = () => page.getByTestId('media-drawer');
  const row = (at) => page.locator(`[data-item="${at}"]`);
  const trash = () => page.getByTestId('media-trash').getByRole('button');
  const button = (within, name) => within.getByRole('button', { name, exact: true });
  const stateOf = async (at) => (await t.author.media.get({ site: 'a', item: at })).state;
  async function openItem(at) {
    await row(at).getByRole('link').click();
    await drawer().getByTestId('media-path').waitFor();
  }
  async function closeDrawer() {
    await button(drawer(), 'Close').click();
    await drawer().waitFor({ state: 'detached' });
  }

  before(async () => {
    t = await signSite();
    const catalog = catalogOf(t);
    await catalog.create('signs/shown', await sign('40', '#b3201f'), 'A round sign.');
    await catalog.create('signs/spare', await sign('50', '#1f8a3f'), 'Another round sign.');
    const pages = pagesOf(t.operator);
    await pages.push({ speed: '![](asset:signs/shown)' });
    await pages.preview();
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
    page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    page.on('pageerror', (error) => problems.push(String(error)));
    await signInBrowser(page, admin);
    await page.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
    await page.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await row('signs/spare').waitFor();
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
  });

  test('a picture that a page shows stays, and the page is named', async () => {
    assert.equal(await page.getByTestId('media-trash').count(), 0, 'no trash while it is empty');
    await openItem('signs/shown');
    await button(drawer(), 'Move to trash…').click();
    const dialog = page.getByTestId('media-trash-dialog');
    await dialog.getByText(/1 page shows it, so it cannot go to the trash now/).waitFor();
    await dialog.locator('[data-page="speed"]').waitFor();
    assert.equal(await button(dialog, 'Move to trash').isDisabled(), true);
    await shot('trash-01-in-use');
    await button(dialog, 'Cancel').click();
    await closeDrawer();
  });

  test('one that no page shows goes there: out of the list, only to be looked at and restored', async () => {
    await openItem('signs/spare');
    await button(drawer(), 'Move to trash…').click();
    const dialog = page.getByTestId('media-trash-dialog');
    await dialog.getByText(/No page of the live site or the preview shows it/).waitFor();
    await button(dialog, 'Move to trash').click();
    await drawer().getByTestId('media-in-trash').waitFor();
    assert.equal(await stateOf('signs/spare'), 'trashed');
    for (const name of ['Replace…', 'Rename or move…', 'Move to trash…', 'Save description']) {
      assert.equal(await button(drawer(), name).count(), 0, name);
    }
    await shot('trash-02-details');
    await closeDrawer();
    await row('signs/spare').waitFor({ state: 'detached' });
    await trash().click();
    await row('signs/spare').waitFor();
    assert.equal(await row('signs/shown').count(), 0);
    await page.getByText('In the trash since', { exact: true }).waitFor();
    await shot('trash-03-list');
  });

  test('it comes back, and the trash is empty', async () => {
    await openItem('signs/spare');
    await button(drawer(), 'Restore from the trash…').click();
    await button(page.getByTestId('media-restore-item'), 'Restore').click();
    await button(drawer(), 'Replace…').waitFor();
    assert.equal(await stateOf('signs/spare'), 'active');
    await closeDrawer();
    const empty = page.getByTestId('media-no-match');
    await empty.getByText('The trash is empty.').waitFor();
    await button(empty, 'Show all pictures').click();
    await row('signs/spare').waitFor();
    await page.getByTestId('media-trash').waitFor({ state: 'detached' });
  });

  test('no page error', () => assert.deepEqual(problems, []));
});
