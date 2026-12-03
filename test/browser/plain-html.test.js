// Plain HTML URLs in a real browser (CSP):
// opened as a document, a body's same-origin images load and nothing in it executes
// (`default-src 'none'; img-src 'self'; sandbox`). A body whose images a CDN resizes
// (`metadata.image_cdn`) also loads its CDN `srcset` candidates (stub CDN origin). Memory store,
// real publisher, real live origin; system Chrome via playwright-core.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { canonicalBytes, digestBytes, digestRecord, hexOf } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { launchBrowser, openPage } from '../helpers/browser.js';
import { createWorkspace } from '../integration/helpers.js';

const CDN = 'https://media.example.test';
const OPTIONS = 'format=auto,quality=80,metadata=none';
// A 1×1 PNG answered by the stub CDN.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function readJson(store, key) {
  const result = await store.get(key);
  assert.equal(result.status, 'ok', key);
  return JSON.parse(result.body.toString('utf8'));
}

describe('plain HTML URL opened as a document', () => {
  let workspace;
  let store;
  let publisher;
  let origin;
  let browser;
  let base;

  before(async () => {
    workspace = await createWorkspace();
    store = createMemoryStore();
    publisher = await createPublisher({ store, dbPath: path.join(workspace.cwd, '.foliwake', 'publisher.sqlite'), cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    assert.ok(['committed', 'done'].includes((await publisher.init({ requestedBy: 'test' })).state));
    assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: ['home', 'help'], requestedBy: 'test' })).state));
    // A live release whose /help body also carries active markup (a stored body never
    // does; this proves the response headers keep it inert anyway).
    const ref = await readJson(store, 'refs/live.json');
    const sr = await readJson(store, `site-releases/${ref.site_release}.json`);
    const cr = await readJson(store, `content-releases/${sr.content_release}.json`);
    const home = await store.get(`blobs/sha256/${hexOf(cr.entries['/'].body)}`);
    const body = Buffer.from(`${home.body.toString('utf8')}
<script>console.log('plain-script-ran')</script>
<img src="/media/missing.png" alt="" onerror="console.log('plain-handler-ran')">
<form action="https://example.invalid/"><button>send</button></form>
`);
    const digest = digestBytes(body);
    await store.putCreateOnly(`blobs/sha256/${hexOf(digest)}`, body, 'text/html; charset=utf-8');
    // Two bodies whose only image lists CDN transform URLs in srcset (as `media.resize: "cdn"` writes
    // them): /cdn-gallery records the CDN as its image_cdn; /cdn-unrecorded does not (the CSP before
    // the fix: the candidates are blocked and the browser never falls back to src).
    const mediaKey = cr.entries['/'].media.find((key) => /\.(?:png|jpe?g|webp)$/.test(key));
    assert.ok(mediaKey, JSON.stringify(cr.entries['/'].media));
    const own = `/${mediaKey}`;
    const cdnBody = Buffer.from(`<p>CDN</p>\n<img src="${own}" srcset="${CDN}/cdn-cgi/image/width=480,${OPTIONS}${own} 480w, ${CDN}/cdn-cgi/image/width=960,${OPTIONS}${own} 960w" sizes="100vw" alt="cdn" width="960" height="540">\n`);
    const cdnDigest = digestBytes(cdnBody);
    await store.putCreateOnly(`blobs/sha256/${hexOf(cdnDigest)}`, cdnBody, 'text/html; charset=utf-8');
    const cdnEntry = (pageId, metadata) => ({ ...cr.entries['/help'], page_id: pageId, body: cdnDigest, media: [mediaKey], metadata });
    const content = {
      ...cr,
      entries: {
        ...cr.entries,
        '/help': { ...cr.entries['/help'], body: digest, media: cr.entries['/'].media },
        '/cdn-gallery': cdnEntry('cdn-gallery', { ...cr.entries['/help'].metadata, image_cdn: CDN }),
        '/cdn-unrecorded': cdnEntry('cdn-unrecorded', { ...cr.entries['/help'].metadata }),
      },
    };
    const crId = `cr_${hexOf(digestRecord(content))}`;
    await store.putCreateOnly(`content-releases/${crId}.json`, canonicalBytes(content), 'application/json');
    const srId = `sr_${randomBytes(16).toString('hex')}`;
    await store.putCreateOnly(`site-releases/${srId}.json`, canonicalBytes({ ...sr, content_release: crId, parent: ref.site_release }), 'application/json');
    const current = await store.get('refs/live.json');
    assert.equal((await store.putIfMatch('refs/live.json', canonicalBytes({ ...ref, generation: ref.generation + 1, site_release: srId }), current.token, 'application/json')).status, 'ok');
    origin = await startOrigin({ store, site: 'test', channel: 'live', port: 0, log() {} });
    base = `http://127.0.0.1:${origin.address().port}`;
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    publisher?.close();
    await new Promise((r) => (origin ? origin.close(r) : r()));
    await workspace?.remove();
  });

  test('same-origin images load; scripts, handlers and forms stay inert', async () => {
    const { context, page, requests, consoleMessages } = await openPage(browser);
    try {
      const media = [];
      page.on('response', (response) => {
        if (new URL(response.url()).pathname.startsWith('/media/')) media.push([new URL(response.url()).pathname, response.status()]);
      });
      const response = await page.goto(`${base}/help.plain.html`, { waitUntil: 'load' });
      assert.equal(response.status(), 200);
      assert.equal(response.headers()['content-security-policy'], "default-src 'none'; img-src 'self'; sandbox");
      const images = media.filter(([pathname]) => /^\/media\/[0-9a-f]{64}\./.test(pathname));
      assert.ok(images.length > 0, JSON.stringify(media));
      for (const [pathname, status] of images) assert.equal(status, 200, pathname);
      const loaded = await page.evaluate(() => [...document.images].filter((img) => !img.src.endsWith('/missing.png')).map((img) => img.complete && img.naturalWidth > 0));
      assert.ok(loaded.length > 0 && loaded.every(Boolean), `images rendered: ${JSON.stringify(loaded)}`);
      await page.waitForTimeout(300);
      const texts = consoleMessages.map((m) => m.text);
      assert.ok(!texts.some((t) => /plain-(script|handler)-ran/.test(t)), JSON.stringify(texts));
      assert.equal(await page.evaluate(() => document.querySelector('script') !== null), true, 'the script element is there, inert');
      await page.click('button');
      await page.waitForTimeout(300);
      assert.ok(!requests.some((url) => url.includes('example.invalid')), 'the form is not submitted');
      assert.equal(new URL(page.url()).pathname, '/help.plain.html');
    } finally {
      await context.close();
    }
  });

  async function openCdnPage(pathname) {
    const opened = await openPage(browser);
    const cdnRequests = [];
    await opened.page.route(`${CDN}/**`, (route) => {
      cdnRequests.push(route.request().url());
      return route.fulfill({ status: 200, contentType: 'image/png', body: PIXEL });
    });
    const response = await opened.page.goto(`${base}${pathname}`, { waitUntil: 'load' });
    assert.equal(response.status(), 200);
    await opened.page.waitForTimeout(300);
    const image = await opened.page.evaluate(() => {
      const img = document.querySelector('img');
      return { currentSrc: img.currentSrc, complete: img.complete, naturalWidth: img.naturalWidth };
    });
    return { ...opened, response, cdnRequests, image };
  }

  test('a body with CDN srcset candidates: the CDN origin is allowed for images and the image loads', async () => {
    const { context, response, cdnRequests, image, consoleMessages } = await openCdnPage('/cdn-gallery.plain.html');
    try {
      assert.equal(response.headers()['content-security-policy'], `default-src 'none'; img-src 'self' ${CDN}; sandbox`);
      assert.ok(cdnRequests.length > 0 && cdnRequests.every((url) => url.startsWith(`${CDN}/cdn-cgi/image/width=`)), JSON.stringify(cdnRequests));
      assert.ok(image.currentSrc.startsWith(`${CDN}/`), JSON.stringify(image));
      assert.ok(image.complete && image.naturalWidth > 0, `the image rendered: ${JSON.stringify(image)}`);
      assert.ok(!consoleMessages.some((m) => /Content Security Policy/i.test(m.text)), JSON.stringify(consoleMessages));
    } finally {
      await context.close();
    }
  });

  test('without a recorded CDN the policy stays self-only, and the CDN candidate is blocked (no src fallback)', async () => {
    const { context, response, cdnRequests, image } = await openCdnPage('/cdn-unrecorded.plain.html');
    try {
      assert.equal(response.headers()['content-security-policy'], "default-src 'none'; img-src 'self'; sandbox");
      assert.deepEqual(cdnRequests, [], 'the CSP blocks the CDN before any request');
      assert.equal(image.naturalWidth, 0, `the image is broken: ${JSON.stringify(image)}`);
    } finally {
      await context.close();
    }
  });
});
