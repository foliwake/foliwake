// What the details of an item show of its file (admin-ui/src/screens/media/viewers) in Chrome against a real
// `foliwake admin`: a kind the dashboard has no viewer for gets the mark with its type, and a viewer that breaks says
// so in its place while everything else in the details goes on working. FOLIWAKE_SHOTS=<folder> keeps a screenshot.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { mediaSites, newRequest, placed } from '../core/media-site.js';
import { launchBrowser } from '../helpers/browser.js';
import { picture } from './media-pictures.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;

describe('Media, viewers', { timeout: 120_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;

  const drawer = () => page.getByTestId('media-drawer');
  const versions = () => drawer().getByTestId('media-versions');

  /** The list of the site in a page of its own, before any item is opened. */
  async function openList() {
    await page?.close();
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await signInBrowser(page, admin);
    await page.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await page.locator('[data-item="files/model"]').waitFor();
  }
  const openItem = (at) => page.locator(`[data-item="${at}"]`).getByRole('link').click();

  before(async () => {
    t = await mediaSites({ ids: ['a'] });
    await placed(t, 'files/model', Buffer.from('a model'), { original: 'glb' });
    const file = await t.upload('a', await picture('harbour'));
    await t.author.media.create({ site: 'a', request: newRequest(), path: 'files/harbour', file });
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
  });

  for (const kind of ['hologram', 'toString']) {
    test(`a kind the dashboard does not know (${kind}) has the mark with its type`, async () => {
      await openList();
      await page.route(/\/api\/rpc\/media\.get/, async (route) => {
        // Sent from here it lacks the browser's Sec-Fetch-Site, which the dashboard's listener asks for.
        const response = await route.fetch({ headers: { ...route.request().headers(), origin: admin.origin } });
        const body = await response.text();
        assert.match(body, /"kind":"file"/);
        await route.fulfill({ response, body: body.replaceAll('"kind":"file"', `"kind":"${kind}"`) });
      });
      await openItem('files/model');
      await versions().waitFor();
      const marks = drawer().locator('[data-thumb="none"]');
      assert.deepEqual(await marks.allInnerTexts(), ['GLB', 'GLB'], 'at the top and beside the version');
      assert.equal(await drawer().locator('audio, img').count(), 0);
      assert.equal(await drawer().getByRole('alert').filter({ hasText: /./ }).count(), 0);
    });
  }

  test('a viewer that breaks leaves a message, and the rest of the details works', async () => {
    await openList();
    // The small pictures of the list are watched already; those of the details break when they are to be.
    await page.evaluate(() => {
      window.whole = window.IntersectionObserver;
      window.IntersectionObserver = class {
        constructor() {
          throw new Error('broken on purpose');
        }
      };
    });
    await openItem('files/harbour');
    const said = drawer().getByText('Version 1 cannot be shown here.');
    await said.first().waitFor();
    assert.equal(await said.count(), 2, 'at the top and beside the version');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/viewer-broken.png` });
    await drawer().getByLabel('Title').fill('The harbour');
    await drawer().getByRole('button', { name: 'Save description', exact: true }).click();
    await drawer().getByText('Saved', { exact: true }).waitFor();
    const started = page.waitForEvent('download');
    await versions().getByRole('button', { name: 'Download the original of version 1' }).click();
    assert.equal((await started).suggestedFilename(), 'harbour-v1.png');

    await page.evaluate(() => (window.IntersectionObserver = window.whole));
    await drawer().getByRole('button', { name: 'Try again' }).first().click();
    await drawer().getByTestId('media-look').waitFor();
    assert.equal(await said.count(), 1, 'the other one is as it was');
  });
});
