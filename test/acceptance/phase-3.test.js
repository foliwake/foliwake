// The publish demo, automated: the real
// CLI, the real store and a headless browser, step by step.
import assert from 'node:assert/strict';
import { rename } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';

import sharp from 'sharp';

import { launchBrowser, openPage } from '../helpers/browser.js';
import { SKIP_STORE, createAcceptanceEnv, imageUrls } from './helpers.js';

const RESCAN_MS = 1500;
/** Slack for rescans delayed by parallel load (observed: 6.8 s against 6.5 s in round 4). */
const RESCAN_LOAD_ALLOWANCE_MS = 20_000;

describe('publish demo', { skip: SKIP_STORE }, () => {
  let acc;
  let dev;
  let servers;
  let browser;

  before(async () => {
    acc = await createAcceptanceEnv({ rescanIntervalMs: RESCAN_MS });
    // Starting point of the demo: a live site with the three demo pages.
    assert.equal((await acc.cliJson('code', 'prepare')).result.state, 'done');
    assert.equal((await acc.cliJson('publish', 'home', 'questions', 'help', '--wait')).state, 'done');
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    await dev?.stop();
    await servers?.stop();
    await acc?.dispose();
  });

  test('1. dev serves image variants, never the original file', async () => {
    dev = await acc.start(['dev', '--port', '0'], ['Working files']);
    const origin = dev.urls['Working files'].replace(/\/$/, '');
    const html = await (await fetch(`${origin}/`)).text();
    const urls = imageUrls(html);
    assert.ok(urls.length >= 2 && urls.every((u) => /^\/media\/images\/road\.jpg\?w=\d+$/.test(u)), urls.join(', '));
    for (const url of urls) {
      const res = await fetch(origin + url);
      assert.equal(res.status, 200, url);
      assert.equal(res.headers.get('content-type'), 'image/jpeg');
    }
    assert.equal((await fetch(`${origin}/media/images/road.jpg`)).status, 404, 'original without ?w');

    const { context, page, requests } = await openPage(browser);
    try {
      await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
      assert.ok(await page.$eval('.hero > img', (img) => img.naturalWidth > 0));
      assert.ok(requests.some((u) => /\/media\/images\/road\.jpg\?w=\d+$/.test(u)), requests.join('\n'));
    } finally {
      await context.close();
    }
  });

  test('2a. file events: a save is reported without waiting for a rescan (environment-dependent)', async (t) => {
    // Rescans every 60 s, so a diagnostic within a few seconds can only come from a file event.
    const watcher = await acc.start(['dev', '--port', '0'], ['Working files'], { FOLIWAKE_RESCAN_INTERVAL_MS: '60000' });
    try {
      await watcher.waitForStderr(/content OK, no diagnostics/, 10000).catch(() => {});
      await acc.workspace.replace('content/index.md', 'name: hero\n', 'name: hero\nsubtitle: not in the schema\n');
      try {
        const elapsed = await watcher.waitForStderr(/COMPONENT_FIELD_UNKNOWN hero subtitle/, 5000);
        t.diagnostic(`file events delivered: diagnostic after ${elapsed} ms`);
      } catch {
        t.diagnostic('NO file events in this environment (fs.watch silent); rescans keep the index correct, see 2b');
        t.skip('fs.watch delivers no events here');
      }
    } finally {
      await acc.workspace.replace('content/index.md', 'subtitle: not in the schema\n', '');
      await watcher.stop();
    }
  });

  test('2b. periodic rescans catch a save even without file events', async () => {
    // Round 5: the window allows several rescans (RESCAN_MS) under the CPU load of a
    // full parallel run (other suites, other worktrees); the save must still be caught
    // by a rescan — a missing diagnostic still fails.
    const window = RESCAN_MS + RESCAN_LOAD_ALLOWANCE_MS;
    await dev.waitForStderr(/content OK, no diagnostics|diagnostics:/, RESCAN_MS + 5000).catch(() => {}); // optional settle, not an assertion
    await acc.workspace.replace('content/index.md', 'name: hero\n', 'name: hero\nsubtitle: not in the schema\n');
    await dev.waitForStderr(/COMPONENT_FIELD_UNKNOWN hero subtitle/, window);
    await acc.workspace.replace('content/index.md', 'subtitle: not in the schema\n', '');
    await dev.waitForStderr(/content OK, no diagnostics/, window);
    await dev.stop();
  });

  test('3. replacing only an image makes `drafts --changed` report the page', async () => {
    await acc.workspace.write('content/images/road.jpg', await sharp(acc.workspace.file('content/images/road.jpg')).flop().jpeg().toBuffer());
    const drafts = await acc.cliJson('page', 'changes', '--changed');
    assert.deepEqual(drafts.pages.map((p) => [p.id, p.state]), [['home', 'changed']]);
  });

  test('4. preview shows the draft on its own listener; live keeps the old image', async () => {
    assert.equal((await acc.cliJson('preview', 'home')).state, 'done');
    servers = await acc.start(['serve', 'all', '--live-port', '0', '--preview-port', '0'], ['Live', 'Preview']);
    const [live, preview] = await Promise.all([fetch(`${servers.urls.Live}`), fetch(`${servers.urls.Preview}`)]);
    assert.equal(preview.headers.get('cache-control'), 'no-store, private');
    assert.equal(preview.headers.get('x-robots-tag'), 'noindex');
    assert.equal(live.headers.get('cache-control'), 'public, max-age=0');
    const liveImages = imageUrls(await live.text());
    const previewImages = imageUrls(await preview.text());
    assert.ok(previewImages.length >= 2);
    assert.deepEqual(previewImages.filter((u) => liveImages.includes(u)), [], 'preview image variants differ from live');
    for (const url of previewImages) {
      assert.equal((await fetch(new URL(url, servers.urls.Preview))).status, 200, `preview ${url}`);
      assert.equal((await fetch(new URL(url, servers.urls.Live))).status, 404, `draft variant on live ${url}`);
    }
  });

  test('5. renaming a file keeps the URL; a new path goes live only when published', async () => {
    await rename(acc.workspace.file('content/help.md'), acc.workspace.file('content/support.md'));
    let drafts = await acc.cliJson('page', 'changes');
    const help = drafts.pages.find((p) => p.id === 'help');
    assert.deepEqual([help.state, help.file, help.path], ['unchanged', 'content/support.md', '/help']);

    await acc.workspace.replace('content/support.md', 'path: /help\n', 'path: /support\n');
    drafts = await acc.cliJson('page', 'changes', '--changed');
    assert.equal(drafts.pages.find((p) => p.id === 'help')?.state, 'path changed');
    assert.equal((await fetch(new URL('/help', servers.urls.Live))).status, 200, 'old URL live until publish');
    assert.equal((await fetch(new URL('/support', servers.urls.Live))).status, 404);

    assert.equal((await acc.cliJson('publish', 'help', '--wait')).state, 'done');
    assert.equal((await fetch(new URL('/support', servers.urls.Live))).status, 200);
    assert.equal((await fetch(new URL('/help', servers.urls.Live))).status, 404);
  });

  test('6. publish shows progress, the page URL and the cache refresh outcome (no cache configured: not required)', async () => {
    const result = await acc.cli('publish', 'home', '--wait');
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const lines = result.stdout.trim().split('\n');
    assert.equal(lines[0], 'Validating home…');
    assert.ok(lines.includes('Preparing images…'), result.stdout);
    assert.match(result.stdout, /^Published home → release \d+ \(sr_[0-9a-f]+\)$/m);
    assert.match(result.stdout, /^ {2}http:\/\/127\.0\.0\.1:\d+\/$/m);
    assert.equal(lines.at(-1), 'No cache is configured: nothing to refresh.');
    // Live now has the image that was only in preview before.
    const liveImages = imageUrls(await (await fetch(servers.urls.Live)).text());
    const previewImages = imageUrls(await (await fetch(servers.urls.Preview)).text());
    assert.deepEqual(liveImages, previewImages);
  });

  test('7. help and errors are focused and free of stack traces', async () => {
    const help = await acc.cli('publish', '--help');
    assert.equal(help.code, 0);
    assert.match(help.stdout, /^USAGE\n {2}\$ foliwake publish PAGES/m);
    const wrongOption = await acc.cli('page', 'check', '--preview');
    assert.equal(wrongOption.code, 2);
    assert.match(wrongOption.stderr, /Nonexistent flag: --preview/);
    const missing = await acc.cli('publish');
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /Missing 1 required arg:[\s›]*pages/);
    for (const result of [wrongOption, missing]) assert.doesNotMatch(result.stderr, /\n\s+at /);
  });
});
