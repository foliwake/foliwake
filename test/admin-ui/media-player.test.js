// Recordings of Media in Chrome against a real `foliwake admin`: the details and every version have the browser's own
// player, nothing is fetched before a person starts one, a place far in the file is reached by its bytes alone, one
// plays at a time and goes on whatever is done with its item, and one that cannot be read says why.
// FOLIWAKE_SHOTS=<folder> keeps screenshots.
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
/** So long that a browser does not fetch all of it at once. */
const LENGTH = 15 * MINUTES;

describe('Media, recordings', { timeout: 200_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  const problems = [];
  /** What was asked of the server for the bytes of a version, by the player or for its failure. */
  const reads = [];
  /** Of these, the ones whose answer is not over. */
  const running = new Set();

  const drawer = () => page.getByTestId('media-drawer');
  const versions = () => drawer().getByTestId('media-versions');
  const player = (within, n) => within.getByLabel(`Play greeting, version ${n}`, { exact: true });
  const stateOf = (audio) =>
    audio.evaluate(({ paused, seeking, currentTime, duration }) => ({ paused, seeking, currentTime, duration }));

  /** Waits until `audio` plays: its time moves on by itself from a place it has reached. */
  async function isPlaying(audio) {
    let from = null;
    for (let i = 0; i < 200; i += 1) {
      const { paused, seeking, currentTime } = await stateOf(audio);
      const isMoving = !paused && !seeking;
      if (isMoving && from !== null && currentTime > from + 0.2) return;
      from = isMoving ? (from ?? currentTime) : null;
      await page.waitForTimeout(50);
    }
    assert.fail(`it does not play: ${JSON.stringify(await stateOf(audio))}`);
  }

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
    const file = await t.upload('a', recording(LENGTH, 'second'), 'mp3', 'media/files');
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
    const isRead = (request) => /\/media\/items\/[^/]+\/versions\/\d+$/.test(new URL(request.url()).pathname);
    page.on('request', (request) => isRead(request) && running.add(request));
    page.on('response', (response) => isRead(response) && reads.push(response));
    for (const end of ['requestfinished', 'requestfailed']) page.on(end, (request) => running.delete(request));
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
    // The browser reckons the length from the size of the file and its bit rate.
    assert.ok(Math.abs((await stateOf(current)).duration - LENGTH) < 0.01 * LENGTH);
    assert.equal(reads[0].status(), 206);
    assert.equal(reads[0].headers()['content-type'], 'audio/mpeg');
    const far = LENGTH - 100;
    const fetched = await current.evaluate((el) => el.buffered.end(el.buffered.length - 1));
    assert.ok(fetched < far, `${fetched} s are there already`);
    const before = reads.length;
    await current.evaluate((el, place) => {
      el.currentTime = place;
    }, far);
    await isPlaying(current);
    assert.ok((await stateOf(current)).currentTime > far);
    const parts = reads.slice(before).map((response) => response.headers()['content-range']);
    const starts = parts.map((part) => Number(/^bytes (\d+)-/.exec(part)[1]));
    assert.ok(
      starts.some((start) => start > 0),
      `it was asked for ${parts}`,
    );
    for (const response of reads) assert.equal(response.status(), 206);
  });

  test('starting another version pauses the first where it is', async () => {
    const [newer, older] = [player(drawer(), 2).first(), player(versions(), 1)];
    await older.evaluate((el) => el.play());
    await isPlaying(older);
    const { paused, currentTime } = await stateOf(newer);
    assert.equal(paused, true);
    assert.ok(currentTime > LENGTH - 100);
    await shot('player-playing');
    await newer.evaluate((el) => el.play());
    await isPlaying(newer);
    assert.equal((await stateOf(older)).paused, true);
    assert.deepEqual(problems, []);
  });

  test('one plays on while the item is replaced, put in the trash and restored', async () => {
    const second = player(versions(), 2);
    await second.evaluate((el) => el.play());
    await isPlaying(second);
    const { id, rev } = await t.author.media.get({ site: 'a', item: 'voice/greeting' });
    const file = await t.upload('a', recording(1 * MINUTES, 'third'), 'mp3', 'media/files');
    await t.author.media.addVersion({ site: 'a', request: newRequest(), item: `~${id}`, rev, file });

    // The question of the trash asks where the item stands, and so the page hears of the new version.
    await drawer().getByRole('button', { name: 'Move to trash…' }).click();
    const question = page.getByTestId('media-trash-dialog');
    await question.getByRole('button', { name: 'Move to trash' }).waitFor();
    await question.getByRole('button', { name: 'Cancel' }).click();
    await player(versions(), 3).waitFor();
    assert.equal(await player(drawer(), 3).count(), 2, 'the current file is the new one');
    await isPlaying(second);

    await drawer().getByRole('button', { name: 'Move to trash…' }).click();
    await question.getByRole('button', { name: 'Move to trash' }).click();
    await drawer().getByTestId('media-in-trash').waitFor();
    await isPlaying(second);

    await drawer().getByRole('button', { name: 'Restore from the trash…' }).click();
    await page.getByTestId('media-restore-item').getByRole('button', { name: 'Restore' }).click();
    await drawer().getByTestId('media-in-trash').waitFor({ state: 'detached' });
    await isPlaying(second);
    await second.evaluate((el) => el.pause());
    assert.deepEqual(problems, []);
  });

  test('closing the details ends the player, and the answers it was reading', async () => {
    const first = player(versions(), 1);
    await first.evaluate((el) => el.play());
    await isPlaying(first);
    const element = await first.elementHandle();
    await drawer().getByRole('button', { name: 'Close', exact: true }).click();
    await drawer().waitFor({ state: 'detached' });
    const left = await element.evaluate((el) => [el.paused, el.getAttribute('src'), el.networkState]);
    assert.deepEqual(left, [true, null, 0]);
    for (let i = 0; i < 40 && running.size > 0; i += 1) await page.waitForTimeout(50);
    assert.equal(running.size, 0, 'nothing is fetched any more');
    assert.deepEqual(problems, []);
    await open('voice/greeting');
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
      .getByText(/Version 1 does not play\. The browser could not play it, and the server gives no reason\./)
      .waitFor();
  });

  test('one refused because too many play says that, and plays from the button once there is room', async () => {
    await open('voice/greeting');
    const isPlayed = /\/versions\/1$/;
    const error = {
      code: 'PLAYERS_BUSY',
      message: 'The server sends as many recordings to players as it can at once.',
    };
    /** What the element asked, and the dashboard after it: the range, and whether it asks as a player. */
    const questions = [];
    await page.route(isPlayed, (route) => {
      const { range, 'x-foliwake-player': asPlayer = null } = route.request().headers();
      questions.push({ type: route.request().resourceType(), range, asPlayer });
      return route.fulfill({ status: 503, json: { error } });
    });
    const audio = player(versions(), 1);
    await audio.evaluate((el) => el.play().catch(() => {}));
    const alert = versions().getByRole('alert').filter({ hasText: error.message });
    await alert.waitFor();
    assert.deepEqual(questions, [
      { type: 'media', range: 'bytes=0-', asPlayer: null },
      { type: 'fetch', range: 'bytes=0-0', asPlayer: '1' },
    ]);
    await page.unroute(isPlayed);
    await alert.getByRole('button', { name: 'Try again' }).click();
    await isPlaying(audio);
    assert.equal(await alert.count(), 0);
  });

  test('a file that is only downloaded has no player, also a film', async () => {
    await open('files/film');
    assert.equal(await drawer().locator('audio, video').count(), 0);
  });
});
