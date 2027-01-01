// Site setting `media.resize: "cdn"` (src/media/resize.ts): the engine encodes
// each image once, at its source width (metadata stripped, decoding checked);
// the stored body lists CDN transform URLs in `srcset` and the engine's own
// file as `src`. Live serves that body; the preview listener serves every CDN
// URL as the engine's own `/media/…` path, because the media host serves
// live images only. The reviewed preview body is exactly what goes live.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { withTimings } from '../../dist/observability/timings.js';
import { fixtureImages } from '../media/fixture-images.js';
import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { cleanupAll, commitCode, editFile, live, open, readJson, setup } from './helpers.js';

const closers = [];
after(async () => {
  for (const close of closers.reverse()) await close();
  await cleanupAll();
});

const CDN = 'https://media.example.test';
const RESIZE = { by: 'cdn', cdnBase: CDN };
const OPTIONS = 'format=auto,quality=80,metadata=none';
// Author text and a link that look exactly like a CDN image URL of this site: never rewritten.
const LOOKALIKE = `${CDN}/cdn-cgi/image/width=480,${OPTIONS}/media/${'a'.repeat(64)}.png`;
const count = (text, part) => text.split(part).length - 1;
const PLAIN_CSP = "default-src 'none'; img-src 'self'; sandbox";
// A live plain body lists the CDN's srcset URLs, so its policy allows that origin for images too.
const LIVE_CDN_PLAIN_CSP = `default-src 'none'; img-src 'self' ${CDN}; sandbox`;

async function addGallery(ws) {
  const images = await fixtureImages();
  await mkdir(path.join(ws, 'content', 'gallery'), { recursive: true });
  for (const [name, bytes] of images) await writeFile(path.join(ws, 'content', 'gallery', name), bytes);
  const figures = [...images.keys()].map((name) => `![${name}](gallery/${name})`).join('\n\n');
  await writeFile(
    path.join(ws, 'content', 'gallery.md'),
    `---\nid: gallery\npath: /gallery\ntitle: Gallery\n---\n\n# Gallery\n\n` +
      `Text: ${LOOKALIKE} 480w. A [link](${LOOKALIKE}).\n\n${figures}\n`,
  );
  return images.size;
}

async function counted(work) {
  let totals;
  const result = await withTimings('test', work, (report) => {
    totals = report.totals;
  });
  return { result, encoded: totals['media.variants.encoded'] ?? 0 };
}

async function serve(store, channel) {
  const server = await startOrigin({ store, site: 'test', channel, port: 0, defaultBranch: 'main', log() {} });
  closers.push(() => new Promise((resolve) => server.close(resolve)));
  return (pathname, host = 'localhost') =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: server.address().port,
          path: pathname,
          headers: { host: `${host}:${server.address().port}` },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    });
}

// Preview HTML: the author's look-alike text and link unchanged, no other CDN URL, every candidate the one stored file.
function assertPreviewImages(html, images) {
  assert.equal(count(html, '/cdn-cgi/'), 2, 'only the author text and link mention the CDN');
  assert.equal(count(html, `Text: ${LOOKALIKE} 480w.`), 1);
  assert.equal(count(html, `href="${LOOKALIKE}"`), 1);
  assert.equal(imgTags(html).length, images);
  for (const tag of imgTags(html)) {
    const src = attr(tag, 'src');
    assert.match(src, /^\/media\/[0-9a-f]{64}\.\w+$/);
    for (const candidate of attr(tag, 'srcset').split(', '))
      assert.equal(candidate.split(' ')[0], src, 'every preview candidate is the one stored file');
  }
}

const imgTags = (html) => html.match(/<img [^>]*>/g) ?? [];
const attr = (tag, name) => new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1];

test('CDN resize stores one file, serves it in preview and offers transforms on live', async () => {
  const { ws, store, publisher } = await setup({ imageResize: RESIZE });
  const images = await addGallery(ws);

  const previewed = await counted(() => publisher.preview({ pages: ['gallery'], requestedBy: 'owner' }));
  assert.equal(previewed.result.state, 'done', JSON.stringify(previewed.result));
  assert.equal(previewed.encoded, images, 'one encode per image, at its source width');

  const previewRef = await readJson(store, 'refs/preview.json');
  const preview = await serve(store, 'preview');
  for (const pathname of ['/gallery', '/gallery.plain.html']) {
    const page = await preview(pathname);
    assert.equal(page.status, 200, pathname);
    assertPreviewImages(page.text, images);
  }
  assert.equal(
    (await preview('/gallery.plain.html')).headers['content-security-policy'],
    PLAIN_CSP,
    'preview serves own URLs only',
  );

  const published = await counted(() =>
    publisher.publish({ pages: ['gallery'], requestedBy: 'owner', expect: { preview: previewRef.site_release } }),
  );
  assert.equal(published.result.state, 'committed', JSON.stringify(published.result));
  const { cr } = await live(store);
  const entry = Object.values(cr.entries).find((e) => e.page_id === 'gallery');
  assert.equal(entry.media.length, images, 'one stored file per image');
  assert.equal(entry.metadata.image_cdn, CDN, 'the entry records the CDN origin of its srcset');
  for (const key of entry.media) {
    const object = await store.get(key);
    assert.equal(object.status, 'ok', key);
    assert.ok(!object.body.includes('SECRET-OWNER'), `${key}: metadata stripped`);
  }

  const liveGet = await serve(store, 'live');
  const livePage = await liveGet('/gallery');
  assert.equal(livePage.status, 200);
  const livePlain = await liveGet('/gallery.plain.html');
  assert.equal(livePlain.status, 200);
  assert.equal(livePlain.headers['content-security-policy'], LIVE_CDN_PLAIN_CSP);
  assert.ok(livePlain.text.includes(`${CDN}/cdn-cgi/image/`), 'the live plain body keeps the CDN srcset');
  const tags = imgTags(livePage.text);
  assert.equal(tags.length, images);
  for (const tag of tags) {
    const src = attr(tag, 'src');
    assert.ok(entry.media.includes(src.slice(1)), `${src} is a stored file`);
    const width = Number(attr(tag, 'width'));
    const isGif = src.endsWith('.gif');
    const widths = isGif ? [width] : [...[480, 960, 1600].filter((w) => w < width), width];
    assert.equal(
      attr(tag, 'srcset'),
      widths.map((w) => `${CDN}/cdn-cgi/image/width=${w},${OPTIONS}${src} ${w}w`).join(', '),
    );
  }
  assert.equal(count(livePage.text, `Text: ${LOOKALIKE} 480w.`), 1);
  assert.equal(count(livePage.text, `href="${LOOKALIKE}"`), 1);
  publisher.close();
});

test('cdn: branch preview hosts serve own image URLs too', async () => {
  const { ws, store, publisher } = await setup({ imageResize: RESIZE });
  const images = await addGallery(ws);
  assert.equal((await publisher.preview({ pages: ['gallery'], requestedBy: 'owner' })).state, 'done');
  await editFile(ws, 'styles/styles.css', (t) => `${t}\n/* branch */\n`);
  commitCode(ws, 'branch');
  const code = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(code.state, 'done', JSON.stringify(code));
  publisher.close();
  const branches = await createBranchManager({
    store,
    dbPath: path.join(ws, '.foliwake-branches', 'branches.sqlite'),
    defaultBranch: 'main',
  });
  const selected = await branches.select({
    branch: 'feature/media',
    codeRelease: code.codeRelease,
    sourceRevision: code.sourceRevision,
    requestedBy: 'test',
  });
  assert.equal(selected.state, 'done', JSON.stringify(selected));
  const host = `${branchLabel('feature/media')}.localhost`;
  const preview = await serve(store, 'preview');
  for (const pathname of ['/gallery', '/gallery.plain.html']) {
    const page = await preview(pathname, host);
    assert.equal(page.status, 200, `${pathname}: ${page.text.slice(0, 200)}`);
    assertPreviewImages(page.text, images);
  }
  assert.equal((await preview('/gallery.plain.html', host)).headers['content-security-policy'], PLAIN_CSP);
  branches.close?.();
});

test('cdn: a reviewed preview is refused for publication after the mode or the CDN origin changed', async () => {
  for (const changed of [{ by: 'engine' }, { by: 'cdn', cdnBase: 'https://images.example.test' }]) {
    const { ws, store, publisher } = await setup({ imageResize: RESIZE });
    await addGallery(ws);
    assert.equal((await publisher.preview({ pages: ['gallery'], requestedBy: 'owner' })).state, 'done');
    const reviewed = (await readJson(store, 'refs/preview.json')).site_release;
    publisher.close();
    const reopened = await open(ws, store, { imageResize: changed });
    const result = await reopened.publish({ pages: ['gallery'], requestedBy: 'owner', expect: { preview: reviewed } });
    assert.equal(result.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(result));
    reopened.close();
  }
});

test('engine (default): encode every width and store the ones that save bytes', async () => {
  const { ws, store, publisher } = await setup();
  await addGallery(ws);
  const published = await counted(() => publisher.publish({ pages: ['gallery'], requestedBy: 'owner' }));
  assert.equal(published.result.state, 'committed');
  const { cr } = await live(store);
  const entry = Object.values(cr.entries).find((e) => e.page_id === 'gallery');
  assert.equal(published.encoded, 11);
  assert.equal(entry.media.length, 10, 'the 480 px WebP is heavier than the 500 px file');
  assert.equal(entry.media.filter((key) => key.endsWith('.webp')).length, 1);
  const liveGet = await serve(store, 'live');
  const page = await liveGet('/gallery');
  assert.equal(count(page.text, '/cdn-cgi/'), 2, 'only the author text and link');
  assert.equal(entry.metadata.image_cdn, undefined);
  assert.equal(
    (await liveGet('/gallery.plain.html')).headers['content-security-policy'],
    PLAIN_CSP,
    'no CDN: self only',
  );
  assert.equal(count(page.text, `href="${LOOKALIKE}"`), 1);
  publisher.close();
});
