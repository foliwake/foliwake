// The origin serves only committed releases from the store
// (releases contract §2.1, §7, §8). Uses the memory store and the real publisher.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import sharp from 'sharp';

import { createPublishMediaProvider } from '../../dist/media/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { launchBrowser, openPage } from '../helpers/browser.js';
import { createWorkspace } from './helpers.js';

async function startTestOrigin(store) {
  const logs = [];
  const server = await startOrigin({ store, site: 'test', port: 0, log: (line) => logs.push(line) });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    logs,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const get = (origin, pathname, headers = {}) => fetch(origin + pathname, { headers, redirect: 'manual' });

describe('origin', () => {
  let workspace;
  let store;
  let publisher;
  let app;

  async function openPublisher(hooks = {}) {
    return createPublisher({
      store,
      dbPath: path.join(workspace.cwd, '.foliwake', 'publisher.sqlite'),
      cwd: workspace.cwd,
      site: 'test',
      settleDelayMs: 5,
      hooks,
    });
  }

  // Store keys of every published variant of a working-directory image
  // (deterministic, so they match what publication uploads).
  async function mediaKeysOf(relative) {
    const provider = createPublishMediaProvider({ contentRoot: workspace.file('content') });
    const described = await provider.describe(relative);
    assert.ok(described.ok, JSON.stringify(described));
    return described.srcset.map(({ url }) => provider.keyForUrl(url));
  }

  before(async () => {
    workspace = await createWorkspace();
    store = createMemoryStore();
    publisher = await openPublisher();
    app = await startTestOrigin(store);
  });

  after(async () => {
    publisher?.close();
    await app?.close();
    await workspace?.remove();
  });

  test('before init there is no live site', async () => {
    const res = await get(app.origin, '/');
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  test('after init the site exists but has no pages', async () => {
    const result = await publisher.init({ requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
    const res = await get(app.origin, '/');
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=0');
    assert.equal(res.headers.get('cdn-cache-control'), 'max-age=60');
  });

  test('a published page is composed with the live shell and contract headers', async () => {
    const result = await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
    const res = await get(app.origin, '/');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=0');
    assert.equal(res.headers.get('cdn-cache-control'), 'max-age=300, stale-if-error=86400');
    assert.match(res.headers.get('etag'), /^"h1-[0-9a-f]{64}"$/);
    assert.match(res.headers.get('cache-tag'), /^fw:test:mutable,fw:test:p:[0-9a-f]{40},fw:test:page:home$/);
    assert.ok(Number(res.headers.get('x-site-generation')) >= 2);
    const html = await res.text();
    assert.match(html, /<html lang="en" data-env="live" data-html-contract="2">/);
    assert.match(html, /<link rel="stylesheet" href="\/code\/cd_[0-9a-f]{64}\/styles\/styles.css">/);
    assert.match(html, /<script type="module" src="\/code\/cd_[0-9a-f]{64}\/scripts\/components.js"><\/script>/);
    assert.match(html, /<img data-field="image" src="\/media\/[0-9a-f]{64}\.jpg" srcset="\/media\/[0-9a-f]{64}\.jpg 480w, \/media\/[0-9a-f]{64}\.jpg 960w" sizes="[^"]+" width="960" height="400" alt="A road through the countryside" fetchpriority="high">/);
    // The hero stylesheet is linked by the shell (descriptor "css": true), between styles.css and the loader.
    assert.match(html, /styles\.css">\n<link rel="stylesheet" href="\/code\/cd_[0-9a-f]{64}\/components\/hero\/hero\.css" data-component-css="hero">\n<script type="module"/);
  });

  test('If-None-Match with the current ETag returns 304', async () => {
    const etag = (await get(app.origin, '/questions')).headers.get('etag');
    const res = await get(app.origin, '/questions', { 'If-None-Match': etag });
    assert.equal(res.status, 304);
    assert.equal(res.headers.get('etag'), etag);
  });

  test('committed code and media are immutable; other keys are not served', async () => {
    const html = await (await get(app.origin, '/')).text();
    const css = html.match(/href="(\/code\/[^"]+)"/)[1];
    const media = html.match(/src="(\/media\/[^"]+)"/)[1];
    for (const url of [css, media]) {
      const res = await get(app.origin, url);
      assert.equal(res.status, 200, url);
      assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    }
    const codeRoot = css.replace('styles/styles.css', '');
    assert.equal((await get(app.origin, `${codeRoot}components/hero/hero.js`)).status, 404, 'undeclared code file');
    assert.equal((await get(app.origin, '/refs/live.json')).status, 404);
    assert.equal((await get(app.origin, '/content-releases/x.json')).status, 404);
  });

  test('publishing one page keeps other pages\' ETags (AC3) and drafts private (6.1)', async () => {
    const homeBefore = await get(app.origin, '/');
    const homeEtag = homeBefore.headers.get('etag');
    const homeHtml = await homeBefore.text();
    const questionsEtag = (await get(app.origin, '/questions')).headers.get('etag');

    // Draft B: a new hero image on the home page, not published.
    // Different pixels, so every variant differs from the published road image.
    await workspace.write('content/images/bridge.jpg', await sharp(workspace.file('content/images/road.jpg')).flop().jpeg().toBuffer());
    await workspace.replace('content/index.md', 'src: ./images/road.jpg', 'src: ./images/bridge.jpg');
    // Draft A: edit questions and publish only that page.
    await workspace.replace('content/questions.md', 'Can I study offline?', 'Can I study without internet?');

    const result = await publisher.publish({ pages: ['questions'], requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));

    const home = await get(app.origin, '/');
    assert.equal(home.headers.get('etag'), homeEtag);
    assert.equal(await home.text(), homeHtml);
    const questions = await get(app.origin, '/questions');
    assert.notEqual(questions.headers.get('etag'), questionsEtag);
    assert.match(await questions.text(), /Can I study without internet\?/);

    for (const key of await mediaKeysOf('images/bridge.jpg')) {
      assert.ok(!store.keys().includes(key), `${key} was never uploaded`);
      const res = await get(app.origin, `/${key}`);
      assert.equal(res.status, 404);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
  });

  test('prepared media stays private when the commit fails, and is served after a successful commit', async () => {
    const draftKeys = await mediaKeysOf('images/bridge.jpg');
    store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'unavailable', times: 5 });
    const failed = await publisher.publish({ pages: ['home'], requestedBy: 'test' }).catch((error) => ({ state: 'threw', error }));
    store.clearFaults();
    assert.ok(!['committed', 'done'].includes(failed.state), 'the publish must not report success');
    for (const key of draftKeys) {
      assert.ok(store.keys().includes(key), `${key} was uploaded during preparation`);
      assert.equal((await get(app.origin, `/${key}`)).status, 404, 'uploaded but uncommitted media is not public');
    }
    assert.match(await (await get(app.origin, '/')).text(), /road|[0-9a-f]{64}\.jpg/);

    await publisher.recover();
    const ok = await publisher.publish({ pages: ['home'], requestedBy: 'test' });
    assert.ok(['committed', 'done', 'noop'].includes(ok.state), JSON.stringify(ok));
    for (const key of draftKeys) assert.equal((await get(app.origin, `/${key}`)).status, 200, key);
  });

  test('a cold origin with no SQLite reconstructs eligibility from the store', async () => {
    const cold = await startTestOrigin(store);
    try {
      const html = await (await get(cold.origin, '/')).text();
      const media = html.match(/src="(\/media\/[^"]+)"/)[1];
      assert.equal((await get(cold.origin, media)).status, 200);
    } finally {
      await cold.close();
    }
  });

  test('unpublish removes the page but keeps previously committed media', async () => {
    const html = await (await get(app.origin, '/help')).text();
    assert.ok(html.includes('We are here to help'));
    const result = await publisher.unpublish({ pages: ['help'], requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
    assert.equal((await get(app.origin, '/help')).status, 404);
    const homeMedia = (await (await get(app.origin, '/')).text()).match(/src="(\/media\/[^"]+)"/)[1];
    assert.equal((await get(app.origin, homeMedia)).status, 200);
  });

  test('a full rollback restores an earlier release as a new generation', async () => {
    const status = await publisher.status();
    const generation = status.live.generation;
    const history = status.operations.filter((o) => o.kind === 'content_publish' && ['committed', 'invalidation_pending', 'done'].includes(o.state));
    assert.ok(history.length >= 1);
    // Roll back to the release that contained all three pages.
    const target = history.at(-1).site_release ?? history.at(-1).siteRelease;
    assert.ok(target, `operations should expose their site release: ${JSON.stringify(history.at(-1))}`);
    const result = await publisher.rollback({ to: target, requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
    assert.equal(result.generation, generation + 1);
    assert.equal((await get(app.origin, '/help')).status, 200);
  });

  test('a store outage gives a controlled 503 that is never cached', async () => {
    store.injectFault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable', times: 1 });
    const res = await get(app.origin, '/');
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('retry-after'), '30');
    assert.equal((await get(app.origin, '/')).status, 200);
  });

  test('unverifiable eligibility is 503, not a guess', async () => {
    const cold = await startTestOrigin(store);
    try {
      const html = await (await get(app.origin, '/')).text();
      const media = html.match(/src="(\/media\/[^"]+)"/)[1];
      store.injectFault({ op: 'get', key: /^site-releases\//, when: 'before', kind: 'unavailable', times: 1 });
      assert.equal((await get(cold.origin, media)).status, 503);
      store.clearFaults();
      assert.equal((await get(cold.origin, media)).status, 200);
    } finally {
      await cold.close();
    }
  });

  test('the live site works in a browser with and without JavaScript', async () => {
    const browser = await launchBrowser();
    try {
      const withJs = await openPage(browser);
      await withJs.page.goto(`${app.origin}/questions`, { waitUntil: 'networkidle' });
      await withJs.page.waitForSelector('[data-component="accordion"][data-component-status="ready"]');
      const paths = withJs.requests.map((url) => new URL(url).pathname);
      assert.ok(paths.every((p) => p === '/questions' || p.startsWith('/code/') || p === '/favicon.ico'), paths.join(', '));
      await withJs.context.close();

      const noJs = await openPage(browser, { javaScriptEnabled: false });
      await noJs.page.goto(`${app.origin}/`, { waitUntil: 'load' });
      assert.equal(await noJs.page.textContent('h1'), 'Welcome');
      assert.ok(await noJs.page.$eval('.hero > img', (img) => img.naturalWidth > 0));
      await noJs.context.close();
    } finally {
      await browser.close();
    }
  });
});

