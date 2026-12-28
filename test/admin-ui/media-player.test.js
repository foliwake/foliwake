// Recordings of Media in Chrome against a real `foliwake admin`: the details and every version have the browser's own
// player, nothing is fetched before a person starts one, a place far in the file is reached by its bytes alone, one
// plays at a time, and one that cannot be read says why. FOLIWAKE_SHOTS=<folder> keeps screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { mediaSites, newRequest, placed } from '../core/media-site.js';
import { launchBrowser } from '../helpers/browser.js';
import { recording } from '../helpers/recording.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
const MINUTES = 60;

describe('Media, recordings', { timeout: 200_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  const problems = [];
  /** What was asked of the server for the bytes of a version, by the player or for its failure. */
  const reads = [];

  const drawer = () => page.getByTestId('media-drawer');
  const versions = () => drawer().getByTestId('media-versions');
  const player = (within, n) => within.getByLabel(`Play greeting, version ${n}`, { exact: true });
  const stateOf = (audio) => audio.evaluate(({ paused, currentTime, duration }) => ({ paused, currentTime, duration }));
  const isPlaying = async (audio) => {
    for (let i = 0; i < 100; i += 1) {
      const { paused, currentTime } = await stateOf(audio);
      if (!paused && currentTime > 0) return;
      await page.waitForTimeout(50);
    }
    assert.fail(`it does not play: ${JSON.stringify(await stateOf(audio))}`);
  };

  async function open(at) {
    await page.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await page.locator(`[data-item="${at}"]`).getByRole('link').click();
    await versions().waitFor();
  }

  async function shot(name) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }

  before(async () => {
    t = await mediaSites({ ids: ['a'] });
    const { id } = await placed(t, 'voice/greeting', recording(10 * MINUTES), { ext: 'mp3' });
    const file = await t.upload('a', recording(5 * MINUTES, 'second'), 'mp3', 'media/files');
    const change = { site: 'a', request: newRequest(), item: `~${id}`, rev: 1 };
    await t.author.media.addVersion({ ...change, file });
    await placed(t, 'voice/lost', recording(1, 'lost'), { ext: 'mp3', stored: null });
    await placed(t, 'voice/noise', Buffer.from('ID3 no recording at all'), { ext: 'mp3' });
    await placed(t, 'files/film', Buffer.from('a film'), { original: 'mp4' });
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    page.on('pageerror', (error) => problems.push(String(error)));
    page.on('response', (response) => {
      const { pathname } = new URL(response.url());
      if (/\/media\/items\/[^/]+\/versions\/\d+$/.test(pathname)) reads.push(response);
    });
    await signInBrowser(page, admin);
    await open('voice/greeting');
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
  });

  test('the current file and each version have a player, and nothing is fetched for them', async () => {
    assert.equal(await player(drawer(), 2).count(), 2);
    assert.equal(await player(versions(), 1).count(), 1);
    for (const audio of await drawer().locator('audio').all()) {
      assert.deepEqual(await audio.evaluate((el) => [el.controls, el.preload, el.networkState]), [true, 'none', 1]);
    }
    await shot('player-details');
    assert.deepEqual(reads, []);
  });

  test('it plays from the keyboard, and a place far in the file is had by its part', async () => {
    const current = player(drawer(), 2).first();
    await current.focus();
    await page.keyboard.press('Space');
    await isPlaying(current);
    assert.ok(Math.abs((await stateOf(current)).duration - 5 * MINUTES) < 2);
    assert.equal(reads[0].status(), 206);
    assert.equal(reads[0].headers()['content-type'], 'audio/mpeg');
    await current.evaluate((el) => {
      el.currentTime = 280;
    });
    await isPlaying(current);
    assert.ok((await stateOf(current)).currentTime >= 280);
    for (const response of reads) assert.equal(response.status(), 206);
  });

  test('starting another version pauses the first where it is', async () => {
    const [newer, older] = [player(drawer(), 2).first(), player(versions(), 1)];
    await older.evaluate((el) => el.play());
    await isPlaying(older);
    const { paused, currentTime } = await stateOf(newer);
    assert.equal(paused, true);
    assert.ok(currentTime >= 280);
    await shot('player-playing');
    await newer.evaluate((el) => el.play());
    await isPlaying(newer);
    assert.equal((await stateOf(older)).paused, true);
    assert.deepEqual(problems, []);
  });

  test('on a phone the players fit the screen', async () => {
    await page.setViewportSize({ width: 375, height: 812 });
    for (const audio of await drawer().locator('audio').all()) {
      await audio.scrollIntoViewIfNeeded();
      const { x, width } = await audio.boundingBox();
      assert.ok(x >= 0 && x + width <= 375 && width > 250, `${x} ${width}`);
    }
    await shot('player-phone');
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  test('one the storage lost says so in words, and can be tried again', async () => {
    await open('voice/lost');
    const audio = drawer().getByLabel('Play lost, version 1').first();
    await audio.evaluate((el) => el.play().catch(() => {}));
    const alert = drawer().getByRole('alert').filter({ hasText: 'Version 1 does not play.' });
    await alert.getByText(/The file cannot be read: the storage of this site no longer holds its file/).waitFor();
    await shot('player-lost');
    const before = reads.length;
    await alert.getByRole('button', { name: 'Try again' }).click();
    await page.waitForTimeout(300);
    assert.ok(reads.length > before);
    await alert.waitFor();
  });

  test('bytes that are no recording are said to be unplayable', async () => {
    await open('voice/noise');
    const audio = drawer().getByLabel('Play noise, version 1').first();
    await audio.evaluate((el) => el.play().catch(() => {}));
    await drawer()
      .getByText(/The browser cannot play this file/)
      .waitFor();
  });

  test('a file that is only downloaded has no player, also a film', async () => {
    await open('files/film');
    assert.equal(await drawer().locator('audio, video').count(), 0);
  });
});
