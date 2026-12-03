// The lesson component through the real local server and CLI —
// working files → validated HTML → local shell → plain JS/CSS player, and
// the diagnostics path for an invalid lesson. Uses the tracked lesson
// fixture (no Gadget art needed).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

import { launchBrowser, openPage } from '../helpers/browser.js';
import { writeSiteConfig } from '../helpers/site-config.js';
import { PROJECT_ROOT, createWorkspace, get, startServer } from './helpers.js';

const FIXTURE = path.join(PROJECT_ROOT, 'test/fixtures/content/lesson/content');
const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');

describe('lesson through the local server', () => {
  let workspace;
  let app;
  let browser;

  before(async () => {
    workspace = await createWorkspace();
    await workspace.write('content/lesson.md', await readFile(path.join(FIXTURE, 'lesson.md'), 'utf8'));
    await workspace.write('content/other.md', await readFile(path.join(FIXTURE, 'other.md'), 'utf8'));
    await copyFile(path.join(FIXTURE, 'images/road.jpg'), workspace.file('content/images/road.jpg'));
    app = await startServer(workspace);
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    await app?.close();
    await workspace?.remove();
  });

  const check = async () => {
    const { file } = await writeSiteConfig(workspace.cwd);
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [CLI, 'page', 'check', '--config', file], { cwd: workspace.cwd, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
      return { code: 0, stdout };
    } catch (error) {
      return { code: error.code, stdout: error.stdout };
    }
  };

  test('check accepts the lesson pages and the descriptor that declares lesson', async () => {
    const result = await check();
    assert.equal(result.code, 0, result.stdout);
    assert.match(result.stdout, /5 page\(s\) checked: 0 error\(s\)/);
  });

  test('the local page has the lesson HTML and the player loads lesson.js and lesson.css once', async () => {
    const response = await get(app.origin, '/lesson');
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /<html lang="ru" data-env="local" data-html-contract="2">/, 'front matter lang');
    assert.match(await (await get(app.origin, '/other')).text(), /<html lang="en" /, 'pages without lang keep the default');
    assert.match(html, /<div data-component="lesson" class="lesson" data-lesson-id="demo-lesson">/);
    // The shell links the lesson stylesheet; the module still comes from the loader.
    assert.match(html, /<link rel="stylesheet" href="\/components\/lesson\/lesson\.css" data-component-css="lesson">/);
    assert.doesNotMatch(html, /lesson\.js/, 'the component module comes from the loader, not the shell');

    const { context, page, requests } = await openPage(browser);
    try {
      await page.goto(`${app.origin}/lesson`, { waitUntil: 'networkidle' });
      await page.waitForSelector('[data-component="lesson"][data-component-status="ready"]');
      const assets = requests.map((u) => new URL(u).pathname).filter((p) => p.startsWith('/components/lesson/'));
      assert.deepEqual(assets.sort(), ['/components/lesson/lesson.css', '/components/lesson/lesson.js']);
      assert.equal(await page.locator('.lesson-progress').textContent(), 'Шаг 1 из 2');
      assert.ok(await page.$eval('[data-step-id="S-intro"] > img', (img) => img.naturalWidth > 0));
      await page.locator('.lesson-next').click();
      await page.locator('label[data-option-id="a"]').click();
      await page.locator('.lesson-check').click();
      assert.deepEqual(await page.locator('.lesson-feedback p').allTextContents(), ['Разберёмся', 'Why it is wrong.', 'Shared explanation.']);
    } finally {
      await context.close();
    }
  });

  test('an invalid lesson shows the diagnostics page, and check fails', async () => {
    await workspace.replace('content/lesson.md', 'correct: b', 'correct: c');
    try {
      const response = await get(app.origin, '/lesson');
      assert.equal(response.status, 500);
      const html = await response.text();
      assert.match(html, /COMPONENT_REFERENCE_UNKNOWN/);
      assert.match(html, /steps\[1\]\.question\.correct/);
      const result = await check();
      assert.equal(result.code, 1);
      assert.match(result.stdout, /content\/lesson\.md:\d+:\d+ error COMPONENT_REFERENCE_UNKNOWN lesson steps\[1\]\.question\.correct/);
      // Other pages are unaffected.
      assert.equal((await get(app.origin, '/other')).status, 200);
    } finally {
      await workspace.replace('content/lesson.md', 'correct: c', 'correct: b');
    }
  });
});
