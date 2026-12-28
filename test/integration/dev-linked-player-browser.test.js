// The recordings of a page in `foliwake dev`, played in a browser (docs/contracts/media-catalog.md §6.2): 16 links to
// items of the media catalog, and a player that sets the address of a link as its source and asks for ranges.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { launchBrowser, openPage } from '../helpers/browser.js';
import { itemOf, linkedFolder, recording } from '../server/linked-site.js';

const T = { timeout: 90_000 };
const COUNT = 16;
const FRAME_SECONDS = 1152 / 44_100;

const names = Array.from({ length: COUNT }, (_, n) => `voice/part-${n + 1}`);
const items = names.map((name, n) => itemOf(name, 'mp3', recording(400 + n * 10)));

let folder;
let browser;
before(async () => {
  folder = await linkedFolder();
  await folder.write(names);
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close();
  await folder?.close();
});

/** Runs in the page: each link's address as the source of one player, played and then moved near its end. */
async function playAll() {
  const heard = [];
  for (const link of document.querySelectorAll('a[data-file="audio"]')) {
    const audio = new Audio();
    const happens = (event) =>
      new Promise((resolve, reject) => {
        audio.addEventListener(event, resolve, { once: true });
        audio.addEventListener('error', () => reject(new Error(`${link.href}: ${audio.error.message}`)), {
          once: true,
        });
      });
    const loaded = happens('loadedmetadata');
    audio.src = link.href;
    await loaded;
    const { duration } = audio;
    const moved = happens('seeked');
    audio.currentTime = duration - 0.2;
    await moved;
    const ended = happens('ended');
    audio.muted = true;
    await audio.play();
    await ended;
    heard.push({ name: link.dataset.fileName, duration });
  }
  return heard;
}

test('a page with 16 recordings: each plays, can be moved in, and is fetched once', T, async () => {
  const state = { items, reads: [] };
  const { origin, log } = await folder.start(state, { keepSite: true });
  const { context, page } = await openPage(browser);
  const answers = [];
  page.on('response', (response) => {
    if (response.url().endsWith('.mp3')) answers.push([response.status(), response.request().headers().range]);
  });
  for (const visit of ['first', 'second']) {
    await page.goto(`${origin}/a`, { waitUntil: 'load' });
    const heard = await page.evaluate(playAll);
    assert.deepEqual(
      heard.map(({ name }) => name),
      names.map((name) => `${name.split('/').at(-1)}.mp3`),
      visit,
    );
    for (const [n, { duration }] of heard.entries()) {
      assert.ok(Math.abs(duration - (400 + n * 10) * FRAME_SECONDS) < 0.2, `${visit}: part ${n + 1}, ${duration} s`);
    }
  }
  assert.ok(answers.length >= 2 * COUNT);
  assert.ok(answers.some(([, range]) => range?.startsWith('bytes=')));
  assert.deepEqual([...new Set(answers.map(([status]) => status))], [206], JSON.stringify(answers));
  assert.deepEqual(state.reads, names, 'one fetch of each, none for the second visit');
  assert.doesNotMatch(log.join('\n'), /cannot be sent|internal error/);
  await context.close();
});
