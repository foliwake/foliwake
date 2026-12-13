// The `embed` component in a browser (content-components.md §4.9), with bodies from the real generator and the
// repository's components/embed: no request to the video service until the reader asks; then the player of the
// engine-built address, titled, in the shape of `data-ratio`, from the keyboard as from the mouse. Without
// JavaScript, and on a page whose policy refuses the player's frame, the link opens the video on its service.
// Requests to other hosts never leave the test: they are answered by a stub and recorded.
import '../isolate-ledger.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSite } from '../../dist/content/index.js';
import { useBrowser } from './setup.js';
import { shell, statuses, waitForSettled } from './harness.js';

const ctx = useBrowser();
let body;
let dir;

const fence = (url, title, extra = []) => [
  '```component',
  'name: embed',
  `url: ${url}`,
  `title: ${title}`,
  ...extra,
  '```',
];
const PAGE = [
  '---',
  'id: video',
  'path: /video',
  'title: Video',
  '---',
  '# Video',
  '',
  ...fence('https://youtu.be/dQw4w9WgXcQ?t=30', 'How to water a bed'),
  '',
  ...fence('https://vimeo.com/76979871', 'The same, on Vimeo', ['ratio: 4/3']),
  '',
].join('\n');

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'fw-embed-browser-'));
  await mkdir(path.join(dir, 'content'), { recursive: true });
  await writeFile(path.join(dir, 'content', 'video.md'), PAGE);
  const site = await buildSite({ cwd: dir });
  const [built] = site.pages;
  assert.deepEqual(
    built.diagnostics.filter((d) => d.severity === 'error'),
    [],
  );
  body = built.body;
});

after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** Opens the page; every request to another host gets a stub page and is listed in `external`. */
async function load({ javaScriptEnabled = true, csp = null } = {}) {
  const url = ctx.server.setPage('/video', shell(body));
  const opened = await ctx.open({ javaScriptEnabled });
  const external = [];
  await opened.page.route(/^https:\/\//, (route) => {
    external.push(route.request().url());
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>stub</title>' });
  });
  if (csp !== null) {
    await opened.page.route(url, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } });
    });
  }
  await opened.page.goto(url);
  if (javaScriptEnabled) await waitForSettled(opened.page);
  return { ...opened, external };
}

const ratioOf = (box) => Math.round((box.width / box.height) * 100) / 100;

test('nothing is requested from the services until the reader asks; both embeds are ready', async () => {
  const { page, external } = await load();
  assert.deepEqual(await statuses(page), ['ready', 'ready']);
  assert.equal(await page.locator('iframe').count(), 0);
  assert.deepEqual(external, []);
  const links = page.locator('[data-component="embed"] > a[data-field="url"]');
  assert.deepEqual(await links.allTextContents(), ['How to water a bed', 'The same, on Vimeo']);
  const shapes = await Promise.all([0, 1].map(async (i) => ratioOf(await links.nth(i).boundingBox())));
  assert.deepEqual(shapes, [1.78, 1.33]);
});

test('keyboard: Enter on the link puts the titled player of the built address in its place, focused', async () => {
  const { page, external } = await load();
  const root = page.locator('[data-provider="youtube"]');
  await root.locator('a[data-field="url"]').focus();
  await page.keyboard.press('Enter');
  const frame = root.locator('iframe[data-field="player"]');
  await frame.waitFor();
  const player = 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&start=30';
  assert.equal(await frame.getAttribute('src'), player);
  assert.equal(await frame.getAttribute('title'), 'How to water a bed');
  assert.equal(await frame.getAttribute('referrerpolicy'), 'strict-origin-when-cross-origin');
  assert.match(await frame.getAttribute('allow'), /autoplay/);
  assert.match(await frame.getAttribute('sandbox'), /allow-scripts/);
  assert.equal(await root.locator('a[data-field="url"]').isHidden(), true);
  assert.equal(await root.getAttribute('data-embed-state'), 'playing');
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'IFRAME');
  assert.equal(ratioOf(await frame.boundingBox()), 1.78);
  assert.deepEqual(
    external.map((url) => new URL(url).origin),
    ['https://www.youtube-nocookie.com'],
  );
  assert.equal(await page.locator('[data-provider="vimeo"] iframe').count(), 0, 'the other embed is untouched');
});

test('mouse: a click loads the Vimeo player with dnt=1 in the 4/3 shape', async () => {
  const { page, external } = await load();
  const root = page.locator('[data-provider="vimeo"]');
  await root.locator('a[data-field="url"]').click();
  const frame = root.locator('iframe');
  await frame.waitFor();
  assert.equal(await frame.getAttribute('src'), 'https://player.vimeo.com/video/76979871?dnt=1&autoplay=1');
  assert.equal(ratioOf(await frame.boundingBox()), 1.33);
  assert.deepEqual(
    external.map((url) => new URL(url).origin),
    ['https://player.vimeo.com'],
  );
});

test('without JavaScript the link opens the video on the service', async () => {
  const { page, external } = await load({ javaScriptEnabled: false });
  assert.deepEqual(external, []);
  await page.locator('[data-provider="youtube"] a').click();
  await page.waitForURL(/youtube\.com\/watch/);
  assert.equal(page.url(), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30s');
});

test("a policy that refuses the player's frame: the link comes back, then opens the video", async () => {
  const { page } = await load({ csp: "frame-src 'none'" });
  const root = page.locator('[data-provider="youtube"]');
  const link = root.locator('a[data-field="url"]');
  await link.click();
  const refused = () => document.querySelector('[data-provider="youtube"]')?.dataset.embedState === 'refused';
  await page.waitForFunction(refused);
  assert.equal(await root.locator('iframe').count(), 0);
  assert.equal(await link.isVisible(), true);
  await link.click();
  await page.waitForURL(/youtube\.com\/watch/);
});
