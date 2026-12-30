// The lesson demo, automated: the example lesson from examples/lesson/content
// with the real CLI, the real store (own bucket and state directory) and a
// headless browser.
//
// The example's raster images are not tracked. When PNG files of the same
// names are present in content/images they are used; otherwise placeholder
// PNGs are generated, and the test says so.
import assert from 'node:assert/strict';
import { cp, mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import sharp from 'sharp';

import { launchBrowser, openPage } from '../helpers/browser.js';
import { PROJECT_ROOT } from '../integration/helpers.js';
import { createS3Store } from '../../dist/store/index.js';
import { SKIP_STORE, createAcceptanceEnv, imageUrls } from './helpers.js';

const CONTENT = 'examples/lesson/content';
const LESSON = `${CONTENT}/plant-care.md`;
const IMAGES = ['bright-window.png', 'watering-can.png'];
const STEP_IDS = ['S-watering', 'S-light', 'S-soil', 'S-pests'];
const TEXT_A = 'Лишняя вода вредит сильнее, чем недостаток.';
const TEXT_B = 'Лишняя вода вредит сильнее, чем недостаток. Черновик B: проверка предпросмотра.';

describe('lesson pilot demo', { skip: SKIP_STORE }, () => {
  let acc;
  let servers;
  let browser;
  let realImages = true;
  let codeRelease;
  const releases = {};

  const lessonUrl = (base) => new URL('/lessons/plant-care', base).href;
  const text = async (url) => (await fetch(url)).text();

  before(async () => {
    acc = await createAcceptanceEnv();
    // The pilot content, as in the repository (including prepared images if any).
    await cp(path.join(PROJECT_ROOT, CONTENT), acc.workspace.file(CONTENT), { recursive: true });
    await mkdir(acc.workspace.file(`${CONTENT}/images`), { recursive: true });
    for (const name of IMAGES) {
      const file = acc.workspace.file(`${CONTENT}/images/${name}`);
      const present = await stat(file).then(() => true, () => false);
      if (!present) {
        realImages = false;
        await sharp({ create: { width: 1376, height: 768, channels: 3, background: name.includes('window') ? '#8fb3d9' : '#d9b38f' } })
          .png()
          .toFile(file);
      }
    }
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    await servers?.stop();
    await acc?.dispose();
  });

  test('0. images: real pinned files or placeholders', (t) => {
    t.diagnostic(realImages ? 'using the PNG files found in content/images' : 'example images not tracked; using generated placeholders of the same names');
  });

  test('1. check passes; init creates the site with a code release that declares lesson', async () => {
    const check = await acc.cli('page', 'check', '--content', CONTENT);
    assert.equal(check.code, 0, check.stdout + check.stderr);
    assert.match(check.stdout, /2 page\(s\) checked: 0 error\(s\), 0 warning\(s\)\./);
    assert.equal((await acc.cliJson('code', 'prepare')).result.state, 'done');
    codeRelease = (await acc.cliJson('site', 'status')).live.code_release;
    const store = createS3Store(acc.config.store);
    const descriptor = JSON.parse((await store.get(`code/${codeRelease}/components/components.json`)).body.toString('utf8'));
    assert.deepEqual(descriptor.components.lesson, { css: true, js: true });
  });

  test('2. baseline A: publish only the lesson; the other page stays a draft', async () => {
    const result = await acc.cliJson('publish', 'plant-care', '--content', CONTENT, '--wait');
    assert.equal(result.state, 'done');
    releases.A = result.siteRelease;
    const drafts = await acc.cliJson('page', 'changes', '--content', CONTENT);
    assert.deepEqual(drafts.pages.map((p) => [p.id, p.state]), [['example-about', 'new'], ['plant-care', 'unchanged']]);

    servers = await acc.start(['serve', 'all', '--live-port', '0', '--preview-port', '0'], ['Live', 'Preview']);
    const res = await fetch(lessonUrl(servers.urls.Live));
    assert.equal(res.status, 200);
    const html = await res.text();
    for (const id of STEP_IDS) assert.match(html, new RegExp(`data-step-id="${id}"`));
    assert.match(html, /data-lesson-id="plant-care"/);
    assert.match(html, /<html lang="ru" /, 'the Russian lesson is marked lang="ru"');
    assert.match(html, /data-question-id="watering-choice" data-correct="o3"/);
    assert.match(html, new RegExp(TEXT_A));
    assert.doesNotMatch(html, /media\.example\.com/);
    const urls = imageUrls(html);
    assert.ok(urls.length >= 6, urls.join(', '));
    for (const url of urls) assert.equal((await fetch(new URL(url, servers.urls.Live))).status, 200, url);
    assert.equal((await fetch(new URL('/about', servers.urls.Live))).status, 404, 'draft page is not live');
  });

  test('3. live lesson in a browser: steps, feedback, retry; without JS all steps are readable', async () => {
    const { context, page } = await openPage(browser);
    try {
      await page.goto(lessonUrl(servers.urls.Live), { waitUntil: 'networkidle' });
      await page.waitForSelector('[data-component="lesson"][data-component-status="ready"]');
      const root = page.locator('[data-component="lesson"]');
      assert.equal(await root.locator('.lesson-progress').textContent(), 'Шаг 1 из 4');
      await root.locator('label[data-option-id="o2"]').click();
      await root.locator('.lesson-check').click();
      const feedback = await root.locator('.lesson-feedback p').allTextContents();
      assert.equal(feedback[0], 'Разберёмся');
      assert.match(feedback[1], /^Опрыскивание не решает проблему с корнями/);
      assert.match(feedback[2], /^Подождать\./);
      await root.locator('.lesson-retry').click();
      await root.locator('label[data-option-id="o3"]').click();
      await root.locator('.lesson-check').click();
      assert.equal(await root.locator('.lesson-feedback p').first().textContent(), 'Верно');
      for (let i = 0; i < 3; i += 1) await root.locator('.lesson-next').click();
      assert.equal(await root.locator('.lesson-progress').textContent(), 'Шаг 4 из 4');
      // A lazy image (media.loading, later step) loads once its step is shown.
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-step-id="S-pests"] > img');
        return img !== null && img.complete && img.naturalWidth > 0;
      });
      await root.locator('.lesson-previous').click();
      await root.locator('.lesson-previous').click();
      await root.locator('.lesson-previous').click();
      assert.equal(await root.locator('.lesson-feedback p').first().textContent(), 'Верно', 'attempt kept');
    } finally {
      await context.close();
    }
    const noJs = await openPage(browser, { javaScriptEnabled: false });
    try {
      await noJs.page.goto(lessonUrl(servers.urls.Live));
      for (const id of STEP_IDS) assert.equal(await noJs.page.locator(`[data-step-id="${id}"]`).isVisible(), true, id);
      assert.equal(await noJs.page.locator('details[data-field="explanation"]').isVisible(), true);
    } finally {
      await noJs.context.close();
    }
  });

  test('4. preview B shows changed text and image with no-store; live keeps A; draft variants are not on live', async () => {
    await acc.workspace.replace(LESSON, TEXT_A, TEXT_B);
    const imageFile = acc.workspace.file(`${CONTENT}/images/${IMAGES[0]}`);
    await acc.workspace.write(`${CONTENT}/images/${IMAGES[0]}`, await sharp(imageFile).flop().modulate({ brightness: 0.85 }).png().toBuffer());
    const drafts = await acc.cliJson('page', 'changes', '--changed', '--content', CONTENT);
    assert.deepEqual(drafts.pages.map((p) => [p.id, p.state]), [['example-about', 'new'], ['plant-care', 'changed']]);

    assert.equal((await acc.cliJson('preview', 'plant-care', '--content', CONTENT)).state, 'done');
    const [live, preview] = await Promise.all([fetch(lessonUrl(servers.urls.Live)), fetch(lessonUrl(servers.urls.Preview))]);
    assert.equal(preview.headers.get('cache-control'), 'no-store, private');
    const liveHtml = await live.text();
    const previewHtml = await preview.text();
    assert.match(previewHtml, /Черновик B/);
    assert.doesNotMatch(liveHtml, /Черновик B/);
    const liveUrls = imageUrls(liveHtml);
    const draftOnly = imageUrls(previewHtml).filter((u) => !liveUrls.includes(u));
    assert.equal(draftOnly.length, 3, `changed image variants: ${draftOnly.join(', ')}`);
    for (const url of draftOnly) {
      assert.equal((await fetch(new URL(url, servers.urls.Preview))).status, 200, `preview ${url}`);
      assert.equal((await fetch(new URL(url, servers.urls.Live))).status, 404, `draft variant on live ${url}`);
    }
  });

  test('5. an invalid lesson cannot change live', async () => {
    await acc.workspace.replace(LESSON, 'correct: o3', 'correct: o9');
    const result = await acc.cli('publish', 'plant-care', '--content', CONTENT, '--json');
    assert.notEqual(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.code, 'PUBLISH_CONTENT_INVALID');
    assert.ok(body.diagnostics.some((d) => d.code === 'COMPONENT_REFERENCE_UNKNOWN' && d.field === 'steps[0].question.correct'));
    assert.equal((await acc.cliJson('site', 'status')).live.site_release, releases.A);
    await acc.workspace.replace(LESSON, 'correct: o9', 'correct: o3');
  });

  test('6. publish B: only the lesson changes, same code release, the other page stays out', async () => {
    const result = await acc.cliJson('publish', 'plant-care', '--content', CONTENT, '--wait');
    assert.equal(result.state, 'done');
    releases.B = result.siteRelease;
    const status = await acc.cliJson('site', 'status');
    assert.equal(status.live.code_release, codeRelease, 'no new code release');
    const html = await text(lessonUrl(servers.urls.Live));
    assert.match(html, /Черновик B/);
    assert.equal((await fetch(new URL('/about', servers.urls.Live))).status, 404);
    const drafts = await acc.cliJson('page', 'changes', '--content', CONTENT);
    assert.deepEqual(drafts.pages.map((p) => [p.id, p.state]), [['example-about', 'new'], ['plant-care', 'unchanged']]);
  });

  test('7. rollback to A restores the old text, image and question; A media is still served', async () => {
    const result = await acc.cliJson('release', 'rollback', releases.A, '--expect', (await acc.cliJson('site', 'status')).live.site_release, '--yes');
    assert.equal(result.state, 'succeeded');
    assert.equal(result.result.state, 'done');
    const html = await text(lessonUrl(servers.urls.Live));
    assert.doesNotMatch(html, /Черновик B/);
    assert.match(html, new RegExp(TEXT_A));
    assert.match(html, /data-correct="o3"/);
    for (const url of imageUrls(html)) assert.equal((await fetch(new URL(url, servers.urls.Live))).status, 200, url);
    const { context, page } = await openPage(browser);
    try {
      await page.goto(lessonUrl(servers.urls.Live));
      await page.waitForSelector('[data-component="lesson"][data-component-status="ready"]');
      await page.locator('label[data-option-id="o1"]').click();
      await page.locator('.lesson-check').click();
      assert.match(await page.locator('.lesson-feedback').textContent(), /Поникшие листья при влажной земле/);
    } finally {
      await context.close();
    }
  });

  test('8. rename keeps the lesson identity and URL; deleting the file does not unpublish; unpublish does', async () => {
    await rename(acc.workspace.file(LESSON), acc.workspace.file(`${CONTENT}/plant-care-renamed.md`));
    let drafts = await acc.cliJson('page', 'changes', '--content', CONTENT);
    const row = drafts.pages.find((p) => p.id === 'plant-care');
    assert.deepEqual([row.file, row.path, row.state], [`${CONTENT}/plant-care-renamed.md`, '/lessons/plant-care', 'changed']);
    assert.equal((await acc.cliJson('publish', 'plant-care', '--content', CONTENT, '--wait')).state, 'done');
    assert.match(await text(lessonUrl(servers.urls.Live)), /data-lesson-id="plant-care"[\s\S]*Черновик B/);

    await rm(acc.workspace.file(`${CONTENT}/plant-care-renamed.md`));
    drafts = await acc.cliJson('page', 'changes', '--content', CONTENT);
    assert.deepEqual(drafts.pages.find((p) => p.id === 'plant-care')?.state, 'live only');
    assert.equal((await fetch(lessonUrl(servers.urls.Live))).status, 200, 'still live after deleting the source');

    assert.equal((await acc.cliJson('page', 'unpublish', '--latest-live', '--yes', 'plant-care')).state, 'succeeded');
    assert.equal((await fetch(lessonUrl(servers.urls.Live))).status, 404);
  });
});
