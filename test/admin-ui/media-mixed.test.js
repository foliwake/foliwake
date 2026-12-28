// Media in Chrome against a real `foliwake admin` whose catalog holds other files beside pictures: they are listed with
// their name, type and size, opened, downloaded and renamed, no small picture is asked for them, and what only pictures
// have is not offered. FOLIWAKE_SHOTS=<folder> keeps screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { mediaSites, newRequest, placed } from '../core/media-site.js';
import { launchBrowser } from '../helpers/browser.js';
import { picture } from './media-pictures.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
const PDF = Buffer.from('%PDF-1.7 the manual of an engine');

describe('Media, files beside pictures', { timeout: 200_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  const problems = [];
  const thumbnails = [];

  const row = (at) => page.locator(`[data-item="${at}"]`);
  const drawer = () => page.getByTestId('media-drawer');
  const button = (within, name) => within.getByRole('button', { name, exact: true });

  async function shot(name) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await page.waitForLoadState('networkidle');
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }

  before(async () => {
    t = await mediaSites({ ids: ['a'] });
    await placed(t, 'files/engine', PDF, { original: 'pdf' });
    await placed(t, 'files/greeting', Buffer.from('ID3 a recording'), { ext: 'mp3' });
    const file = await t.upload('a', await picture('harbour'));
    await t.author.media.create({ site: 'a', request: newRequest(), path: 'files/harbour', file });
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    page.on('pageerror', (error) => problems.push(String(error)));
    page.on('request', (request) => request.url().includes('/thumb/') && thumbnails.push(request.url()));
    await signInBrowser(page, admin);
    await page.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await row('files/engine').waitFor();
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
  });

  test('a list and a grid show each with its name and type; only the picture lacks an alt text', async () => {
    for (const view of ['Table', 'Grid']) {
      if (view === 'Grid') await page.getByRole('button', { name: /grid/i }).click();
      assert.match(await row('files/engine').innerText(), /PDF/, view);
      assert.match(await row('files/greeting').innerText(), /MP3/, view);
      assert.doesNotMatch(await row('files/engine').innerText(), /No alt text|Missing/, view);
      assert.match(await row('files/harbour').innerText(), /No alt text|Missing/, view);
      await shot(`mixed-${view.toLowerCase()}`);
    }
    await page.getByText('3 files', { exact: true }).first().waitFor();
  });

  test('the details of a file offer what a file has, and its download', async () => {
    await row('files/engine').getByRole('link').click();
    await drawer().getByText('Link it in a page: [text](asset:…).').waitFor();
    assert.equal(await drawer().getByTestId('media-path').innerText(), 'asset:files/engine');
    await drawer().getByTestId('media-item-form').waitFor();
    await shot('mixed-details');
    const text = await drawer().innerText();
    assert.match(text, /PDF · 32 bytes/);
    assert.doesNotMatch(text, /Alt text|Look closely|private original/);
    assert.equal(await button(drawer(), 'Replace…').count(), 0);
    assert.equal(await button(drawer(), 'Rename or move…').count(), 1);
    const started = page.waitForEvent('download');
    await button(drawer(), 'Download the original of version 1').click();
    const download = await started;
    assert.equal(download.suggestedFilename(), 'engine-v1.pdf');
    assert.deepEqual(await readFile(await download.path()), PDF);
  });

  test('its title is changed there', async () => {
    await drawer().getByLabel('Title').fill('The engine');
    await button(drawer(), 'Save description').click();
    await drawer().getByText('Saved', { exact: true }).waitFor();
    assert.equal((await t.author.media.get({ site: 'a', item: 'files/engine' })).title, 'The engine');
    await button(drawer(), 'Close').click();
  });

  test('the viewer walks through the pictures only, and no small picture was asked of a file', async () => {
    await row('files/harbour').getByRole('link').click();
    await drawer().getByTestId('media-look').click();
    await page.getByText('picture 1 of 1').first().waitFor();
    const { id } = await t.author.media.get({ site: 'a', item: 'files/harbour' });
    assert.ok(thumbnails.length > 0);
    for (const url of thumbnails) assert.ok(url.includes(id), url);
    assert.deepEqual(problems, []);
  });

  test('the viewer reaches a picture behind whole pages of other files', async () => {
    const file = await t.upload('a', await picture('dunes'));
    await t.author.media.create({ site: 'a', request: newRequest(), path: 'files/zebra', file });
    for (let n = 100; n < 220; n += 1)
      await placed(t, `files/part-${n}`, Buffer.from(`part ${n}`), { original: 'pdf' });
    await page.reload(); // the address names the item, so its details open again
    await drawer().getByTestId('media-look').click();
    await page.getByText('picture 1 of 2').first().waitFor();
    await page.keyboard.press('ArrowRight');
    await page.getByText('picture 2 of 2').first().waitFor();
    assert.deepEqual(problems, []);
  });
});
