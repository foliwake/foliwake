// Videos of Media in Chrome against a real `foliwake admin`: the details and every version have the browser's own
// player in a frame that is there from the start, nothing is fetched before a person starts one, a place far in the
// file is reached, one plays at a time, and one that cannot be read says why. What players share
// is held in media-player.test.js. FOLIWAKE_SHOTS=<folder> keeps screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { mediaSites, newRequest, placed } from '../core/media-site.js';
import { launchBrowser } from '../helpers/browser.js';
import { smallVideo, stretched } from '../helpers/video.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
/** Of the fixture, in seconds and pixels. */
const LENGTH = 30;
const SIZE = [320, 180];
const MIB = 1024 * 1024;
const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 900 };

describe('Media, videos', { timeout: 200_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  const problems = [];
  /** What was asked of the server for the bytes of a version, by the player or for its failure. */
  const reads = [];

  const drawer = () => page.getByTestId('media-drawer');
  const versions = () => drawer().getByTestId('media-versions');
  const player = (within, n) => within.getByLabel(`Play turn, version ${n}`, { exact: true });
  const stateOf = (video) =>
    video.evaluate(({ paused, seeking, currentTime, duration }) => ({ paused, seeking, currentTime, duration }));

  /** Waits until `video` plays: its time moves on by itself from a place it has reached. */
  async function isPlaying(video) {
    let from = null;
    for (let i = 0; i < 200; i += 1) {
      const { paused, seeking, currentTime } = await stateOf(video);
      const isMoving = !paused && !seeking;
      if (isMoving && from !== null && currentTime > from + 0.2) return;
      from = isMoving ? (from ?? currentTime) : null;
      await page.waitForTimeout(50);
    }
    assert.fail(`it does not play: ${JSON.stringify(await stateOf(video))}`);
  }

  async function open(at) {
    await page.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await page.locator(`[data-item="${at}"]`).getByRole('link').click();
    await versions().waitFor();
  }

  async function shot(name) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `media-video-${name}.png`) });
  }

  before(async () => {
    t = await mediaSites({ ids: ['a'], files: { a: { allow: ['video'] } } });
    const { id } = await placed(t, 'films/turn', stretched(3 * MIB, 'first'), { ext: 'mp4' });
    const file = await t.upload('a', stretched(3 * MIB, 'second'), 'mp4', 'media/files');
    await t.author.media.addVersion({ site: 'a', request: newRequest(), item: `~${id}`, rev: 1, file });
    await placed(t, 'films/lost', smallVideo('lost'), { ext: 'mp4', stored: null });
    await placed(t, 'films/empty', smallVideo('no pictures'), { ext: 'mp4' });
    await placed(t, 'films/old', smallVideo('old'), { original: 'mp4' });
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
    page = await browser.newPage({ viewport: DESKTOP });
    page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    page.on('pageerror', (error) => problems.push(String(error)));
    const isRead = (request) => /\/media\/items\/[^/]+\/versions\/\d+$/.test(new URL(request.url()).pathname);
    page.on('response', (response) => isRead(response) && reads.push(response));
    await signInBrowser(page, admin);
    await open('films/turn');
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
  });

  test('the current file and each version have a player, and nothing is fetched for them', async () => {
    assert.equal(await player(drawer(), 2).count(), 2);
    assert.equal(await player(versions(), 1).count(), 1);
    for (const video of await drawer().locator('video').all()) {
      const facts = await video.evaluate((el) => [el.controls, el.preload, el.playsInline, el.networkState]);
      assert.deepEqual(facts, [true, 'none', true, 1]);
    }
    await shot('details');
    assert.deepEqual(reads, []);
  });

  test('it plays from the keyboard in the frame it had, and a place far in it is reached', async () => {
    const current = player(drawer(), 2).first();
    const frame = await current.boundingBox();
    await current.focus();
    await page.keyboard.press('Space');
    await isPlaying(current);
    assert.deepEqual(await current.boundingBox(), frame, 'nothing moved when its size was known');
    const facts = await current.evaluate((el) => [el.videoWidth, el.videoHeight, Math.round(el.duration)]);
    assert.deepEqual(facts, [...SIZE, LENGTH]);
    await current.evaluate((el) => (el.currentTime = 20));
    await isPlaying(current);
    assert.ok((await stateOf(current)).currentTime > 20);
    await shot('playing');
    assert.deepEqual([...new Set(reads.map((response) => response.status()))], [206]);
    assert.deepEqual([...new Set(reads.map((response) => response.headers()['content-type']))], ['video/mp4']);
    const starts = reads.map((response) => Number(/^bytes (\d+)-/.exec(response.headers()['content-range'])[1]));
    assert.ok(Math.max(...starts) > MIB, `its index at the end was asked for by its place: ${starts}`);
  });

  test('starting another version pauses the first where it is', async () => {
    const [newer, older] = [player(drawer(), 2).first(), player(versions(), 1)];
    await older.evaluate((el) => el.play());
    await isPlaying(older);
    await older.scrollIntoViewIfNeeded();
    await shot('versions');
    const { paused, currentTime } = await stateOf(newer);
    assert.equal(paused, true);
    assert.ok(currentTime > 20);
    await older.evaluate((el) => el.pause());
    assert.deepEqual(problems, []);
  });

  test('on a phone the players fit the screen', async () => {
    await page.setViewportSize(PHONE);
    for (const video of await drawer().locator('video').all()) {
      await video.scrollIntoViewIfNeeded();
      const { x, width, height } = await video.boundingBox();
      assert.ok(x >= 0 && x + width <= PHONE.width && width > 250, `${x} ${width}`);
      assert.ok(Math.abs(width / height - 16 / 9) < 0.02, `${width} × ${height}`);
    }
    await player(drawer(), 2).first().scrollIntoViewIfNeeded();
    await shot('phone');
    await page.setViewportSize(DESKTOP);
  });

  test('one the storage lost says so in words, and can be tried again', async () => {
    await open('films/lost');
    const video = drawer().getByLabel('Play lost, version 1').first();
    await video.evaluate((el) => el.play().catch(() => {}));
    const alert = drawer().getByRole('alert').filter({ hasText: 'Version 1 does not play.' });
    await alert.getByText(/The file cannot be read: the storage of this site no longer holds its file/).waitFor();
    await shot('lost');
    const before = reads.length;
    await alert.getByRole('button', { name: 'Try again' }).click();
    await page.waitForTimeout(300);
    assert.ok(reads.length > before);
    await alert.waitFor();
  });

  test('one that the browser cannot play is said to be so', async () => {
    await open('films/empty');
    const video = drawer().getByLabel('Play empty, version 1').first();
    await video.evaluate((el) => el.play().catch(() => {}));
    await drawer()
      .getByText(/Version 1 does not play\. The browser could not play it, and the server gives no reason\./)
      .waitFor();
  });

  test('an mp4 that is a file to download has no player', async () => {
    await open('films/old');
    assert.equal(await drawer().locator('audio, video').count(), 0);
  });
});
