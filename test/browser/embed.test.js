// The `embed` component in a browser (content-components.md §4.9), with bodies from the real generator and the
// repository's components/embed: no request to the video service until the reader asks; then the player of the
// engine-built address, titled, in the shape of `data-ratio`, from the keyboard as from the mouse. Without
// JavaScript, and on a page whose policy refuses the player's frame, the link opens the video on its service.
// Requests to other hosts never leave the test: they are answered by a stub and recorded.
import '../isolate-ledger.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { livePageCsp } from '@foliwake/release-formats/page-csp';
import { buildSite } from '../../dist/content/index.js';
import { useBrowser } from './setup.js';
import { shell, statuses, waitForSettled } from './harness.js';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const ctx = useBrowser();
let body;
let verticalBody;
let longTitleBody;
let posterBody;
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

const VERTICAL_PAGE = ['---', 'id: short', 'path: /short', 'title: Short', '---', '# Short', '']
  .concat(fence('https://www.youtube.com/shorts/dQw4w9WgXcQ', 'A short', ['ratio: 9/16']), [''])
  .join('\n');

const LONG_TITLE = `How to water a bed ${'without drowning the seedlings '.repeat(6)}Supercalifragilistic`;

/** The generated body of one page text (checked: no errors). */
async function bodyOf(text) {
  await writeFile(path.join(dir, 'content', 'page.md'), text);
  const [built] = (await buildSite({ cwd: dir })).pages;
  assert.deepEqual(
    built.diagnostics.filter((d) => d.severity === 'error'),
    [],
  );
  return built.body;
}

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'fw-embed-browser-'));
  await mkdir(path.join(dir, 'content'), { recursive: true });
  body = await bodyOf(PAGE);
  verticalBody = await bodyOf(VERTICAL_PAGE);
  longTitleBody = await bodyOf(PAGE.replace('How to water a bed', LONG_TITLE));
  await cp(path.join(REPO, 'content', 'images'), path.join(dir, 'content', 'images'), { recursive: true });
  posterBody = await bodyOf(
    PAGE.replace('title: How to water a bed', 'title: How to water a bed\nposter: ./images/road.jpg'),
  );
});

after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** Opens the page; every request to another host gets a stub page and is listed in `external`. */
async function load({ javaScriptEnabled = true, headers = null, page = body } = {}) {
  const url = ctx.server.setPage('/video', shell(page));
  const opened = await ctx.open({ javaScriptEnabled });
  const external = [];
  await opened.page.route(/^https:\/\//, (route) => {
    external.push(route.request().url());
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>stub</title>' });
  });
  if (headers !== null) {
    await opened.page.route(url, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), ...headers } });
    });
  }
  await opened.page.goto(url);
  if (javaScriptEnabled) await waitForSettled(opened.page);
  return { ...opened, external };
}

// The player's permissions as reviewed: exactly these, so a wider frame fails here.
const PLAYER_ALLOW = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
const PLAYER_SANDBOX = [
  'allow-popups',
  'allow-popups-to-escape-sandbox',
  'allow-presentation',
  'allow-same-origin',
  'allow-scripts',
];

/** Clicks `link` with `modifier` held; whether the block left the browser's own action alone. */
function modifiedClickKeepsDefault(link, modifier) {
  return link.evaluate((anchor, key) => {
    let kept = null;
    const observe = (event) => {
      kept = !event.defaultPrevented;
      event.preventDefault(); // the test page does not leave
    };
    window.addEventListener('click', observe, { once: true });
    const init = { bubbles: true, cancelable: true, button: 0, [key]: true };
    anchor.dispatchEvent(new MouseEvent('click', init));
    return kept;
  }, modifier);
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
  assert.equal(await frame.getAttribute('allow'), PLAYER_ALLOW);
  const sandbox = (await frame.getAttribute('sandbox')).split(/\s+/).sort();
  assert.deepEqual(sandbox, PLAYER_SANDBOX);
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

test("a modified click (Ctrl, Meta, Shift, Alt) is the link's own: no player; a plain click still plays", async () => {
  const { page, external } = await load();
  const root = page.locator('[data-provider="youtube"]');
  const link = root.locator('a[data-field="url"]');
  for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) {
    assert.equal(await modifiedClickKeepsDefault(link, modifier), true, modifier);
  }
  assert.equal(await root.locator('iframe').count(), 0);
  assert.equal(await root.getAttribute('data-embed-state'), null, 'not playing, not refused');
  assert.deepEqual(external, []);
  await link.click();
  await root.locator('iframe[data-field="player"]').waitFor();
  assert.equal(await root.getAttribute('data-embed-state'), 'playing');
});

test('without JavaScript the link opens the video on the service', async () => {
  const { page, external } = await load({ javaScriptEnabled: false });
  assert.deepEqual(external, []);
  await page.locator('[data-provider="youtube"] a').click();
  await page.waitForURL(/youtube\.com\/watch/);
  assert.equal(page.url(), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30s');
});

test("a policy that refuses the player's frame: the link is back, focused; Enter opens the video", async () => {
  const { page } = await load({ headers: { 'content-security-policy': "frame-src 'none'" } });
  const root = page.locator('[data-provider="youtube"]');
  const link = root.locator('a[data-field="url"]');
  await link.focus();
  await page.keyboard.press('Enter');
  const refused = () => document.querySelector('[data-provider="youtube"]')?.dataset.embedState === 'refused';
  await page.waitForFunction(refused);
  assert.equal(await root.locator('iframe').count(), 0);
  assert.equal(await link.isVisible(), true);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.field), 'url', 'focus is back on the link');
  assert.equal(await page.locator('[data-provider="vimeo"]').getAttribute('data-embed-state'), null);
  await page.keyboard.press('Enter');
  await page.waitForURL(/youtube\.com\/watch/);
});

test('a report-only policy refuses nothing: the player stays', async () => {
  const { page } = await load({ headers: { 'content-security-policy-report-only': "frame-src 'none'" } });
  const root = page.locator('[data-provider="youtube"]');
  await root.locator('a[data-field="url"]').click();
  await root.locator('iframe').waitFor();
  await page.waitForTimeout(300);
  assert.equal(await root.getAttribute('data-embed-state'), 'playing');
  assert.equal(await root.locator('iframe').count(), 1);
});

test('strict live policy of a YouTube-only page: YouTube plays, Vimeo is refused and stays a link', async () => {
  const policy = livePageCsp('/code/cd_1/', [], ['https://www.youtube-nocookie.com']);
  const { page, external } = await load({ headers: { 'content-security-policy': policy } });
  const youtube = page.locator('[data-provider="youtube"]');
  await youtube.locator('a').click();
  await youtube.locator('iframe').waitFor();
  const vimeo = page.locator('[data-provider="vimeo"]');
  await vimeo.locator('a').click();
  const refused = () => document.querySelector('[data-provider="vimeo"]')?.dataset.embedState === 'refused';
  await page.waitForFunction(refused);
  assert.equal(await youtube.getAttribute('data-embed-state'), 'playing');
  assert.equal(await youtube.locator('iframe').count(), 1);
  assert.deepEqual(
    external.map((url) => new URL(url).origin),
    ['https://www.youtube-nocookie.com'],
  );
});

for (const viewport of [
  { width: 375, height: 700 },
  { width: 1280, height: 800 },
]) {
  test(`vertical (9/16) at ${viewport.width}px: the player keeps the link's size`, async () => {
    const { page } = await load({ page: verticalBody });
    await page.setViewportSize(viewport);
    const root = page.locator('[data-component="embed"]');
    const before = await root.locator('a').boundingBox();
    await root.locator('a').click();
    const after = await root.locator('iframe').boundingBox();
    assert.equal(ratioOf(before), 0.56);
    assert.deepEqual(
      [Math.round(after.width), Math.round(after.height)],
      [Math.round(before.width), Math.round(before.height)],
    );
    assert.ok(before.height <= viewport.height * 0.8 + 1, 'fits the screen');
  });
}

test('a long title on a narrow screen wraps below the play button and is not cut', async () => {
  const { page } = await load({ page: longTitleBody });
  await page.setViewportSize({ width: 320, height: 640 });
  const link = page.locator('[data-provider="youtube"] > a');
  const box = await link.boundingBox();
  const title = await link.locator('[data-field="title"]').boundingBox();
  assert.ok(title.height > 60, 'the title wraps to several lines');
  assert.ok(title.y >= box.y + 64, 'the play button (4rem) is above the title');
  assert.ok(title.y + title.height <= box.y + box.height + 0.5, 'the title is inside the link');
  assert.ok(title.x >= box.x && title.x + title.width <= box.x + box.width + 0.5, 'no horizontal overflow');
});

test('with a poster: the play button and the title stay above it, the title on a dark background', async () => {
  const { page, external } = await load({ page: posterBody });
  const link = page.locator('[data-provider="youtube"] > a');
  assert.equal(await link.locator('img[data-field="poster"]').count(), 1);
  const box = await link.boundingBox();
  const hit = (x, y) => page.evaluate(([px, py]) => document.elementFromPoint(px, py)?.tagName, [x, y]);
  assert.equal(await hit(box.x + box.width / 2, box.y + box.height / 2), 'A', 'the play button, not the poster');
  const title = link.locator('[data-field="title"]');
  const titleBox = await title.boundingBox();
  assert.equal(await hit(titleBox.x + 4, titleBox.y + 4), 'SPAN', 'the title, not the poster');
  const icon = await link.evaluate((node) => getComputedStyle(node, '::before').backgroundImage);
  assert.match(icon, /^url\("data:image\/svg\+xml,/, 'the play icon is an inline image: no request at all');
  const background = await title.evaluate((node) => getComputedStyle(node).backgroundColor);
  assert.equal(background, 'rgba(0, 0, 0, 0.75)');
  assert.deepEqual(external, []);
});

test("when the host aborts its signal, the block's listeners are gone: the link is a plain link again", async () => {
  const { page } = await load();
  const added = await page.evaluate(async () => {
    const root = document.querySelector('[data-provider="youtube"]').cloneNode(true);
    root.removeAttribute('data-component-status');
    root.dataset.copy = 'yes';
    document.querySelector('main').append(root);
    const { default: init } = await import('/components/embed/embed.js');
    const controller = new AbortController();
    init(root, { signal: controller.signal });
    controller.abort();
    return root.dataset.copy;
  });
  assert.equal(added, 'yes');
  await page.locator('[data-copy="yes"] > a').click();
  await page.waitForURL(/youtube\.com\/watch/);
});

test('a refusal of another origin (a look-alike host) leaves the player alone', async () => {
  const { page } = await load();
  const root = page.locator('[data-provider="vimeo"]');
  await root.locator('a').click();
  await root.locator('iframe').waitFor();
  await page.evaluate(() => {
    const report = (blockedURI) =>
      new SecurityPolicyViolationEvent('securitypolicyviolation', {
        blockedURI,
        disposition: 'enforce',
        effectiveDirective: 'frame-src',
        violatedDirective: 'frame-src',
        originalPolicy: "frame-src 'none'",
        statusCode: 200,
        bubbles: true,
        composed: true,
      });
    document.dispatchEvent(report('https://player.vimeo.com.example.org/video/1'));
    document.dispatchEvent(report('inline'));
  });
  assert.equal(await root.getAttribute('data-embed-state'), 'playing');
  assert.equal(await root.locator('iframe').count(), 1);
});
