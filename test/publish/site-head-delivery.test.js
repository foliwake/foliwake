// Site head settings through the real publisher and origin (memory store): icons, theme colour and the social
// preview on live and preview, the page image through the media pipeline, /favicon.ico, the page ETag, the
// strict policy, the same answers through the read broker (the Worker path), and `foliwake dev`.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createReadBroker } from '@foliwake/origin/read-broker';
import { pathTag } from '@foliwake/origin/response-cache';
import { readGrants, startOrigin } from '@foliwake/origin/server';
import { livePageCsp } from '@foliwake/release-formats/page-csp';
import { SITE_FILE } from '@foliwake/release-formats/site-config';
import { createDevServer } from '../../dist/server/server.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, git, live, makeWorkspace, open, writeContent } from './helpers.js';

after(cleanupAll);

const TOKEN = 'head-preview-token-0123456789abcdef';
const AUTH = { Authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
const LIVE_URL = 'https://www.example.com';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>\n';
const HEAD_SETTINGS = [
  'version: 1',
  'delivery:',
  '  csp: strict',
  'head:',
  '  icon: styles/icons/favicon.svg',
  '  appleTouchIcon: styles/icons/apple-touch-icon.png',
  '  themeColor: { light: "#ffffff", dark: "#0d1117" }',
  '  siteName: Example',
  '  image: styles/social.png',
  '',
].join('\n');

const PAGE_WITH_IMAGE =
  '---\nid: help\npath: /help\ntitle: Help\ndescription: How to get help\nimage: ./images/road.jpg\n---\n\n# Help\n';

function request(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

async function listen(store, options) {
  const server = await startOrigin({ store, site: 'test', port: 0, log() {}, ...options });
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

function committed(result) {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return result;
}

/** A workspace whose code has `settings` as site.yaml and the icon and image files, and a page with an image. */
async function headWorkspace(settings = HEAD_SETTINGS) {
  const ws = await makeWorkspace();
  await mkdir(path.join(ws, 'styles', 'icons'), { recursive: true });
  await writeFile(path.join(ws, 'styles', 'icons', 'favicon.svg'), SVG);
  await writeFile(path.join(ws, 'styles', 'icons', 'apple-touch-icon.png'), PNG);
  await writeFile(path.join(ws, 'styles', 'social.png'), PNG);
  await writeFile(path.join(ws, SITE_FILE), settings);
  git(ws, 'add', SITE_FILE, 'styles');
  commitCode(ws, 'head settings');
  await writeContent(ws, 'help.md', PAGE_WITH_IMAGE);
  return ws;
}

async function publishedStore(ws) {
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  committed(await publisher.init({ requestedBy: 'test' }));
  committed(await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' }));
  return { store, publisher };
}

const metaContent = (html, attribute, name) =>
  new RegExp(`<meta ${attribute}="${name}" content="([^"]*)"`).exec(html)?.[1] ?? null;

describe('site head settings on live and preview', () => {
  let store;
  let publisher;
  let liveOrigin;
  let previewOrigin;
  let codeBase;

  before(async () => {
    ({ store, publisher } = await publishedStore(await headWorkspace()));
    committed(await publisher.preview({ requestedBy: 'test' }));
    codeBase = `/code/${(await live(store)).sr.code_release}/`;
    liveOrigin = await listen(store, { channel: 'live', liveUrl: LIVE_URL });
    previewOrigin = await listen(store, { channel: 'preview', authToken: TOKEN });
  });

  after(async () => {
    await liveOrigin?.close();
    await previewOrigin?.close();
    publisher?.close();
  });

  test('icons and theme colours from the code release, after the canonical link', async () => {
    const { status, text } = await request(liveOrigin.port, '/questions');
    assert.equal(status, 200, text);
    const tags = [
      `<link rel="canonical" href="${LIVE_URL}/questions">`,
      `<link rel="icon" href="${codeBase}styles/icons/favicon.svg" type="image/svg+xml">`,
      `<link rel="apple-touch-icon" href="${codeBase}styles/icons/apple-touch-icon.png">`,
      '<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">',
      '<meta name="theme-color" content="#0d1117" media="(prefers-color-scheme: dark)">',
    ];
    assert.ok(text.includes(tags.join('\n')), text);
    assert.equal((await request(liveOrigin.port, `${codeBase}styles/icons/favicon.svg`)).status, 200);
  });

  test('a page without its own image: the site image as og:image, absolute', async () => {
    const { text } = await request(liveOrigin.port, '/questions');
    assert.equal(metaContent(text, 'property', 'og:type'), 'website');
    assert.equal(metaContent(text, 'property', 'og:site_name'), 'Example');
    assert.equal(metaContent(text, 'property', 'og:title'), 'Questions');
    assert.equal(metaContent(text, 'property', 'og:description'), null, 'the page has no description');
    assert.equal(metaContent(text, 'property', 'og:url'), `${LIVE_URL}/questions`);
    assert.equal(metaContent(text, 'property', 'og:image'), `${LIVE_URL}${codeBase}styles/social.png`);
    assert.equal(metaContent(text, 'name', 'twitter:card'), 'summary_large_image');
  });

  test('a page with `image`: its largest variant, published with the page', async () => {
    const entry = (await live(store)).cr.entries['/help'];
    assert.match(entry.metadata.image, /^\/media\/[0-9a-f]{64}\.jpg$/);
    assert.ok(entry.media.includes(entry.metadata.image.slice(1)), 'the image is a media file of the entry');
    const { text } = await request(liveOrigin.port, '/help');
    assert.equal(metaContent(text, 'property', 'og:description'), 'How to get help');
    assert.equal(metaContent(text, 'property', 'og:image'), `${LIVE_URL}${entry.metadata.image}`);
    assert.equal((await request(liveOrigin.port, entry.metadata.image)).status, 200);
  });

  test('the strict policy is the one of a page without head settings', async () => {
    const res = await request(liveOrigin.port, '/help');
    assert.equal(res.headers['content-security-policy'], livePageCsp(codeBase));
  });

  test('preview: icons and the social preview without the tags that need the public address', async () => {
    const { status, text } = await request(previewOrigin.port, '/help', AUTH);
    assert.equal(status, 200, text);
    assert.match(text, /<link rel="icon" href="\/code\/cd_[0-9a-f]+\/styles\/icons\/favicon\.svg"/);
    assert.equal(metaContent(text, 'property', 'og:title'), 'Help');
    assert.equal(metaContent(text, 'property', 'og:url'), null);
    assert.equal(metaContent(text, 'property', 'og:image'), null);
    assert.equal(metaContent(text, 'name', 'twitter:card'), 'summary');
  });

  test('/favicon.ico redirects to the PNG icon of the selected code release, on live and preview', async () => {
    const res = await request(liveOrigin.port, '/favicon.ico');
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, `${codeBase}styles/icons/apple-touch-icon.png`);
    assert.equal(res.headers['cache-control'], 'public, max-age=0');
    assert.ok(res.headers['cache-tag'].split(',').includes(pathTag('test', '/favicon.ico')), res.headers['cache-tag']);
    assert.equal((await request(liveOrigin.port, res.headers.location)).status, 200);
    const preview = await request(previewOrigin.port, '/favicon.ico', AUTH);
    assert.equal(preview.status, 302);
    assert.match(preview.headers.location, /^\/code\/cd_[0-9a-f]+\/styles\/icons\/apple-touch-icon\.png$/);
  });

  test('the ETag answers 304 and differs from the same release composed without head settings', async () => {
    const res = await request(liveOrigin.port, '/questions');
    assert.equal((await request(liveOrigin.port, '/questions', { 'If-None-Match': res.headers.etag })).status, 304);
    const plain = await publishedStore(await makeWorkspace());
    const plainOrigin = await listen(plain.store, { channel: 'live', liveUrl: LIVE_URL });
    try {
      const other = await request(plainOrigin.port, '/questions');
      assert.notEqual(other.headers.etag, res.headers.etag);
    } finally {
      await plainOrigin.close();
      plain.publisher.close();
    }
  });
});

describe('a site without head settings', () => {
  test('no head tags, /favicon.ico is the 404 of a missing page', async (t) => {
    const { store, publisher } = await publishedStore(await makeWorkspace());
    t.after(() => publisher.close());
    const origin = await listen(store, { channel: 'live', liveUrl: LIVE_URL });
    t.after(() => origin.close());
    const { text } = await request(origin.port, '/');
    assert.doesNotMatch(text, /rel="icon"|theme-color|og:|twitter:/);
    const favicon = await request(origin.port, '/favicon.ico');
    assert.equal(favicon.status, 404);
    assert.match(favicon.text, /<h1>Not found<\/h1>/);
  });

  test('a page image alone gives the page a social preview', async (t) => {
    const ws = await makeWorkspace();
    await writeContent(ws, 'help.md', PAGE_WITH_IMAGE);
    const { store, publisher } = await publishedStore(ws);
    t.after(() => publisher.close());
    const origin = await listen(store, { channel: 'live', liveUrl: LIVE_URL });
    t.after(() => origin.close());
    const { text } = await request(origin.port, '/help');
    assert.equal(metaContent(text, 'property', 'og:site_name'), null);
    assert.match(metaContent(text, 'property', 'og:image'), /^https:\/\/www\.example\.com\/media\//);
    assert.doesNotMatch(text, /rel="icon"/);
  });

  test('a head file the site code does not have refuses the code release', async () => {
    const ws = await makeWorkspace();
    await writeFile(path.join(ws, SITE_FILE), 'version: 1\nhead:\n  icon: styles/icons/missing.svg\n');
    git(ws, 'add', SITE_FILE);
    commitCode(ws, 'missing icon');
    const store = createMemoryStore();
    const publisher = await open(ws, store);
    try {
      const result = await publisher.init({ requestedBy: 'test' }).catch((error) => error);
      assert.match(String(result?.message ?? JSON.stringify(result)), /head\.icon: the site code has no file/);
    } finally {
      publisher.close();
    }
  });
});

describe('site head settings through the read broker', () => {
  test('pages and /favicon.ico answer as from the store', async (t) => {
    const ws = await headWorkspace();
    await writeFile(path.join(ws, 'access.yaml'), 'version: 1\nallow: ["/**"]\n');
    git(ws, 'add', 'access.yaml');
    commitCode(ws, 'rules');
    const { store, publisher } = await publishedStore(ws);
    t.after(() => publisher.close());
    const verifyToken = async () => false;
    const broker = createReadBroker({ store, site: 'test', verifyToken });
    const viaBroker = { get: (key) => broker.read(key, readGrants.getStore() ?? null) };
    const origin = await listen(viaBroker, { channel: 'live', liveUrl: LIVE_URL, access: { verifyToken } });
    t.after(() => origin.close());
    const page = await request(origin.port, '/help');
    assert.equal(page.status, 200, page.text);
    assert.match(metaContent(page.text, 'property', 'og:image'), /^https:\/\/www\.example\.com\/media\//);
    const favicon = await request(origin.port, '/favicon.ico');
    assert.equal(favicon.status, 302);
    assert.match(favicon.headers.location, /\/styles\/icons\/apple-touch-icon\.png$/);
  });
});

describe('site head settings in foliwake dev', () => {
  test('the working page has the icons and social preview; its page image is a local media URL', async (t) => {
    const ws = await headWorkspace();
    const server = createDevServer({ cwd: ws, log: () => {} });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const { status, text } = await request(server.address().port, '/help', { Host: 'localhost' });
    assert.equal(status, 200, text);
    assert.match(text, /<link rel="icon" href="\/styles\/icons\/favicon\.svg" type="image\/svg\+xml">/);
    assert.equal(metaContent(text, 'property', 'og:site_name'), 'Example');
    assert.equal(metaContent(text, 'property', 'og:image'), null, 'no public address');
    assert.equal(
      (await request(server.address().port, '/styles/icons/favicon.svg', { Host: 'localhost' })).status,
      200,
    );
  });
});
