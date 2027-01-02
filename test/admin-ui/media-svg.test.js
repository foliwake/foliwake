// SVG pictures in Media, in Chrome against a real `foliwake admin` and a real site: several chosen at once become
// pictures that are seen in the list and looked at closely; one with a script is refused with its line and nothing of it
// runs; and an item goes from a JPEG to an SVG and back, is compared with itself and restored. FOLIWAKE_SHOTS=<folder> keeps screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import sharp from 'sharp';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { mediaSites, newRequest } from '../core/media-site.js';
import { launchBrowser } from '../helpers/browser.js';
import { svgSign } from '../helpers/svg.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
const fileFor = (name, buffer, mimeType = 'image/svg+xml') => ({ name, mimeType, buffer });
const photo = (background) =>
  sharp({ create: { width: 120, height: 80, channels: 3, background } })
    .jpeg()
    .toBuffer();

describe('Media, SVG pictures', { timeout: 120_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  const problems = [];

  before(async () => {
    t = await mediaSites({ ids: ['a'] });
    const file = await t.upload('a', await photo('#335577'), 'jpg');
    await t.author.media.create({ site: 'a', request: newRequest(), path: 'go', file });
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
    page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    page.on('pageerror', (error) => problems.push(String(error)));
    page.on('console', (m) => m.type() === 'error' && !/status of 4\d\d/.test(m.text()) && problems.push(m.text()));
    page.on('dialog', (dialog) => {
      problems.push('a script of a picture ran');
      void dialog.dismiss();
    });
    await signInBrowser(page, admin);
    await page.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
    await page.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await page.getByRole('heading', { level: 1, name: 'Media' }).waitFor();
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
  });

  const shot = async (name) => {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `svg-${name}.png`) });
  };
  const dialog = () => page.getByTestId('media-upload');
  const button = (name, of = dialog()) => of.getByRole('button', { name, exact: true });
  const row = (file) => dialog().locator(`[data-file="${file}"]`);

  test('several are added at once; one with a script is refused with its line', async () => {
    await page.getByRole('button', { name: 'Upload files' }).first().click();
    const hostile = svgSign('#000', { inside: '<script>alert(1)</script>' });
    await page
      .getByLabel('Files to upload')
      .setInputFiles([
        fileFor('Stop.svg', svgSign('#c1121f')),
        fileFor('Yield.svg', svgSign('#f4d35e')),
        fileFor('Hostile.svg', hostile),
      ]);
    await button('Upload 3 pictures').click();
    await row('Stop.svg').getByText('Saved as stop').waitFor();
    await row('Yield.svg').getByText('Saved as yield').waitFor();
    await row('Hostile.svg').getByText('it has a script (line 4)').waitFor();
    await shot('upload');
    await button('Leave out Hostile.svg').click();
    await button('Close').click();
    const { items } = await t.author.media.list({ site: 'a', kind: 'image' });
    assert.deepEqual(items.map(({ path: at }) => at).sort(), ['go', 'stop', 'yield']);
  });

  test('the list shows them, and the viewer as large as any picture', async () => {
    const drawn = () => page.evaluate(() => document.querySelectorAll('[data-thumb="done"] img').length);
    await page.waitForFunction(() => document.querySelectorAll('[data-thumb="done"] img').length >= 3);
    const widths = await page.evaluate(async () => {
      const images = [...document.querySelectorAll('[data-thumb="done"] img')];
      await Promise.all(images.map((image) => image.decode()));
      return images.map((image) => image.naturalWidth);
    });
    assert.ok((await drawn()) >= 3 && widths.every((width) => width > 0), String(widths));
    await shot('list');
    await page.locator('[data-item="stop"]').getByRole('link').click();
    await page.getByTestId('media-look').click();
    const picture = page.getByTestId('viewer-picture');
    await picture.waitFor();
    await page.getByText('SVG · 60 × 40 · 153 bytes · shown as it is').waitFor();
    const { width, height } = await picture.boundingBox();
    assert.ok(width > 400, `${width} px across, of a drawing of 60`);
    assert.ok(Math.abs(width / height - 1.5) < 0.01, 'in its own shape');
    await shot('viewer');
  });

  const drawer = () => page.getByTestId('media-drawer');
  const viewer = () => page.getByTestId('media-viewer');
  const goItem = () => t.author.media.get({ site: 'a', item: 'go' });
  async function replaceWith(file, version) {
    await button('Replace…', drawer()).click();
    const replace = page.getByTestId('media-replace');
    await replace.getByLabel('New picture', { exact: true }).setInputFiles(file);
    await button(`Replace with version ${version}`, replace).click();
    await replace.waitFor({ state: 'detached' });
  }
  /** The sizes of the files that are drawn in the viewer, from the left. */
  const drawnInViewer = () =>
    page.evaluate(async () => {
      const images = [...document.querySelectorAll('[data-testid=viewer-picture]')];
      await Promise.all(images.map((image) => image.decode()));
      return images.map(({ naturalWidth, naturalHeight }) => [naturalWidth, naturalHeight]);
    });

  test('a JPEG is replaced by an SVG and by a JPEG again; two are compared, and the SVG is restored', async () => {
    await button('Close', viewer()).click();
    await button('Close', drawer()).click();
    await drawer().waitFor({ state: 'detached' });
    await page.locator('[data-item="go"]').getByRole('link').click();
    const drawing = svgSign('#0a9396', { size: 'width="90" height="60" viewBox="0 0 60 40"' });
    await replaceWith(fileFor('go.svg', drawing), 2);
    await replaceWith(fileFor('go.jpg', await photo('#ee9b00'), 'image/jpeg'), 3);
    await page.getByTestId('media-look').click();
    await viewer().getByRole('button', { name: 'Compare versions' }).click();
    await viewer().getByLabel('Version on the left').waitFor();
    const sides = [];
    for (const side of ['left', 'right']) sides.push(await viewer().getByLabel(`Version on the ${side}`).inputValue());
    assert.deepEqual(sides, ['2', '3']);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid=viewer-picture]').length === 2);
    assert.deepEqual(
      await drawnInViewer(),
      [
        [90, 60],
        [120, 80],
      ],
      'each version as the file it is',
    );
    await shot('compare');
    await button('Close', viewer()).click();
    await button('Restore version 2', drawer()).click();
    await button('Restore as version 4', page.getByTestId('media-restore')).click();
    await page.getByTestId('media-restore').waitFor({ state: 'detached' });
    const { versions, current } = await goItem();
    assert.deepEqual([current, versions.map(({ ext }) => ext)], [4, ['jpg', 'svg', 'jpg', 'svg']]);
    const at = `${t.api.base}/api/sites/a/media/items/${(await goItem()).id}/versions/4`;
    const kept = await fetch(at, { headers: { authorization: `Bearer ${t.key}` } });
    assert.ok(Buffer.from(await kept.arrayBuffer()).equals(drawing), 'the very file of version 2');
  });

  test('nothing ran, and no page breaks the content policy', () => {
    assert.deepEqual(problems, []);
  });
});
