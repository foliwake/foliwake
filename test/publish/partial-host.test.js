// One section of a host another system serves (docs: guide/migrate-step-by-step.md): site.yaml
// `delivery` (asset prefix, live CSP), the canonical link from the site's public address, `fw:` cache
// tags on every response, and `links.external`.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { assetKeyOf } from '@foliwake/origin/asset-urls';
import { mutableTag, pathTag } from '@foliwake/origin/response-cache';
import { startOrigin } from '@foliwake/origin/server';
import { assetPrefixProblem, unprefixedAssetPath } from '@foliwake/release-formats/delivery-paths';
import { prefixedMediaUrls } from '@foliwake/release-formats/media-urls';
import { importMapHashSource, livePageCsp } from '@foliwake/release-formats/page-csp';
import { composeReleasePage } from '@foliwake/release-formats/release-page';
import { compileGlob } from '@foliwake/release-formats/query';
import { SITE_FILE, parseSiteConfig } from '@foliwake/release-formats/site-config';
import { buildSite } from '../../dist/content/site.js';
import { readSiteCode } from '../../dist/content/site-code.js';
import { verifyCodeArtifact } from '../../dist/publish/code.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, git, live, makeWorkspace, open } from './helpers.js';

after(cleanupAll);

const HASH = 'a'.repeat(64);
const SETTINGS = 'version: 1\ndelivery:\n  assetPrefix: /news/_fw\n  csp: strict\nlinks:\n  external: [/about, /shop/**]\n';

function request(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** A live site whose code has `settings` as site.yaml (null: none), and an origin serving it. */
async function liveSite(t, settings, originOptions = {}) {
  const ws = await makeWorkspace();
  if (settings !== null) {
    await writeFile(path.join(ws, SITE_FILE), settings);
    git(ws, 'add', SITE_FILE);
    commitCode(ws, 'site settings');
  }
  const store = createMemoryStore();
  const publisher = await open(ws, store, { site: 'news' });
  t.after(() => publisher.close());
  await publisher.init({ requestedBy: 'test' });
  await publisher.publish({ pages: ['home', 'questions', 'help'] });
  const { sr, cr } = await live(store);
  const server = await startOrigin({ store, site: 'news', port: 0, log() {}, ...originOptions });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { store, sr, cr, port: server.address().port };
}

test('asset prefixes: page-like segments ending in one `_` segment; both URL forms name one asset', () => {
  for (const good of ['/_fw', '/news/_fw', '/news/world/_assets-1']) assert.equal(assetPrefixProblem(good), null, good);
  for (const bad of ['/news', '/news/_fw/', 'news/_fw', '/_fw/news', '/News/_fw', '/code/_fw', '/media/_x', 42]) {
    assert.ok(assetPrefixProblem(bad), String(bad));
  }
  assert.ok(assetPrefixProblem(`/${'a'.repeat(100)}/_fw`), 'too long');
  const media = `/media/${HASH}.png`;
  assert.equal(unprefixedAssetPath(`/news/_fw${media}`), media);
  assert.equal(unprefixedAssetPath('/news/_fw/code/cd_1/app.js'), '/code/cd_1/app.js');
  assert.equal(unprefixedAssetPath(media), media);
  assert.equal(unprefixedAssetPath('/news/_fw/page'), '/news/_fw/page', 'not an asset URL');
  assert.equal(unprefixedAssetPath(`/news${media}`), `/news${media}`, 'a prefix needs its `_` segment');
  assert.equal(unprefixedAssetPath(`/code/_fw${media}`), `/code/_fw${media}`, 'never under a reserved prefix');
  assert.equal(assetKeyOf(`/news/_fw${media}`), media.slice(1), 'the Worker cache takes both forms');
  assert.equal(assetKeyOf('/news/_fw/code/cd_1/site.yaml'), null, 'unserved files stay unserved');
});

test('prefixed media URLs: src, srcset, href and poster; other URLs and attributes unchanged', () => {
  const media = `/media/${HASH}.png`;
  const cdn = `https://img.example.com/cdn-cgi/image/width=640/media/${HASH}.png`;
  const body = `<p><img src="${media}" srcset="${media} 640w, ${cdn} 1280w" data-src="${media}" alt="x">`
    + `<a href="${media}">file</a><a href="/media">no</a><video poster="${media}"></video></p>`;
  const out = prefixedMediaUrls(Buffer.from(body), '/news/_fw').toString('utf8');
  assert.equal(out, `<p><img src="/news/_fw${media}" srcset="/news/_fw${media} 640w, ${cdn} 1280w" data-src="${media}" alt="x">`
    + `<a href="/news/_fw${media}">file</a><a href="/media">no</a><video poster="/news/_fw${media}"></video></p>`);
  const plain = Buffer.from('<p>no media</p>');
  assert.equal(prefixedMediaUrls(plain, '/news/_fw'), plain, 'a body without attributes is returned as it is');
});

test('site.yaml delivery and links: defaults, values and problems', () => {
  const parse = (text) => parseSiteConfig(Buffer.from(text));
  const { config } = parse(SETTINGS);
  assert.deepEqual(config.delivery, { assetPrefix: '/news/_fw', csp: 'strict' });
  assert.deepEqual(config.externalLinks, ['/about', '/shop/**']);
  for (const [text, expected] of [
    ['version: 1\ndelivery:\n  assetPrefix: /news\n', /delivery\.assetPrefix/],
    ['version: 1\ndelivery:\n  csp: on\n', /delivery\.csp: unknown policy "on"/],
    ['version: 1\ndelivery:\n  cdn: x\n', /delivery: unknown key "cdn"/],
    ['version: 1\ndelivery: /news/_fw\n', /delivery must be a mapping/],
    ['version: 1\nlinks:\n  external: /about\n', /links\.external must be a list/],
    ['version: 1\nlinks:\n  external: [about]\n', /links\.external: glob "about"/],
    ['version: 1\nlinks:\n  internal: []\n', /links: unknown key "internal"/],
  ]) {
    assert.match(parse(text).problems?.join('\n') ?? '', expected, text);
  }
});

test('live pages under an asset prefix: code and media URLs, the strict policy, canonical link; body as stored', async (t) => {
  const { store, sr, cr, port } = await liveSite(t, SETTINGS, { liveUrl: 'https://www.example.com/' });
  const codeBase = `/news/_fw/code/${sr.code_release}/`;
  const res = await request(port, '/');
  assert.equal(res.status, 200);
  const html = res.body.toString('utf8');
  assert.match(html, new RegExp(`"@foliwake/block-kit":"${codeBase}_foliwake/block-kit\\.js"`));
  assert.match(html, new RegExp(`<link rel="stylesheet" href="${codeBase}`));
  assert.doesNotMatch(html, /"\/code\//, 'no code URL at the host root');
  const mediaUrls = [...html.matchAll(/(?:src|srcset)="([^"]*\/media\/[^"]*)"/g)].map((match) => match[1]);
  assert.ok(mediaUrls.length > 0, 'the home page has an image');
  for (const url of mediaUrls) assert.ok(url.startsWith('/news/_fw/media/'), url);
  assert.match(html, /<link rel="canonical" href="https:\/\/www\.example\.com\/">/);
  assert.equal(res.headers['content-security-policy'], livePageCsp(codeBase));
  assert.ok(res.headers['content-security-policy'].includes(importMapHashSource(codeBase)));

  const home = cr.entries['/'];
  const stored = (await store.get(`blobs/sha256/${home.body.slice('sha256:'.length)}`)).body.toString('utf8');
  assert.match(stored, /src="\/media\//, 'the stored body keeps the engine URLs');

  const mediaPath = mediaUrls[0].split(' ')[0];
  const prefixed = await request(port, mediaPath);
  const plain = await request(port, mediaPath.slice('/news/_fw'.length));
  assert.equal(prefixed.status, 200);
  assert.deepEqual(prefixed.body, plain.body);
  assert.equal((await request(port, `${codeBase}_foliwake/block-kit.js`)).status, 200);
  assert.equal((await request(port, `${codeBase}site.yaml`)).status, 404);
  const notModified = await request(port, '/', { 'If-None-Match': res.headers.etag });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers['content-security-policy'], res.headers['content-security-policy']);
});

test('without site settings or a public address, a live page is composed as before', async (t) => {
  const { sr, port } = await liveSite(t, null);
  const res = await request(port, '/');
  const html = res.body.toString('utf8');
  assert.match(html, new RegExp(`"/code/${sr.code_release}/_foliwake/block-kit\\.js"`));
  assert.doesNotMatch(html, /rel="canonical"|\/_fw\//);
  assert.equal(res.headers['content-security-policy'], undefined);
});

test('the public address is part of the page ETag; the canonical link names the page path', async (t) => {
  const withAddress = await liveSite(t, null, { liveUrl: 'https://www.example.com' });
  const without = await liveSite(t, null);
  const [a, b] = await Promise.all([request(withAddress.port, '/questions'), request(without.port, '/questions')]);
  assert.notEqual(a.headers.etag, b.headers.etag);
  assert.match(a.body.toString('utf8'), /<link rel="canonical" href="https:\/\/www\.example\.com\/questions">/);
  assert.throws(
    () => startOrigin({ store: withAddress.store, port: 0, liveUrl: 'ftp://x', log() {} }),
    /liveUrl "ftp:\/\/x" must be an http\(s\) address/,
  );
});

test('every live response carries `fw:` tags, the ones the purgers send', async (t) => {
  const { cr, port } = await liveSite(t, null);
  const page = await request(port, '/questions');
  const tags = page.headers['cache-tag'].split(',');
  assert.deepEqual(tags.slice(0, 2), [mutableTag('news'), pathTag('news', '/questions')]);
  assert.equal(tags[2], `fw:news:page:${cr.entries['/questions'].page_id}`);
  assert.ok(tags.every((tag) => tag.startsWith('fw:news:')));
  const plain = await request(port, '/questions.plain.html');
  assert.equal(plain.headers['cache-tag'], page.headers['cache-tag']);
  const missing = await request(port, '/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers['cache-tag'], `${mutableTag('news')},${pathTag('news', '/nope')}`);
});

test('an emergency restriction on /media/** also holds under an asset prefix', async (t) => {
  const { port } = await liveSite(t, SETTINGS, {
    access: { verifyToken: async () => false, emergencyDeny: [compileGlob('/media/**')] },
  });
  assert.equal((await request(port, `/media/${HASH}.png`)).status, 403);
  assert.equal((await request(port, `/news/_fw/media/${HASH}.png`)).status, 403);
});

test('canonical and hreflang in the page shell', () => {
  const shell = { schema: 'page-shell/1', html_contract: 3, lang: 'en', stylesheets: [], module_scripts: [], metadata_fields: [] };
  const entry = { page_id: 'p', body: 'sha256:x', media: [], metadata: { title: 'T', lang: 'de' } };
  const page = (canonicalUrl) => composeReleasePage({
    entry, codeBase: '/code/cd_1/', shell, htmlContract: 3, body: Buffer.from('<p>x</p>'), env: 'live', canonicalUrl,
  });
  const html = page('https://www.example.com/news/a');
  assert.match(html, /<link rel="canonical" href="https:\/\/www\.example\.com\/news\/a">/);
  assert.match(html, /<link rel="alternate" hreflang="de" href="https:\/\/www\.example\.com\/news\/a">/);
  assert.doesNotMatch(page(null), /canonical|hreflang/);
  const noLang = composeReleasePage({
    entry: { ...entry, metadata: { title: 'T' } }, codeBase: '/code/cd_1/', shell, htmlContract: 3,
    body: Buffer.from(''), env: 'live', canonicalUrl: 'https://www.example.com/',
  });
  assert.doesNotMatch(noLang, /hreflang/, 'no authored language: no alternate');
});

test('links.external: links to pages of the other system are not reported', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-links-'));
  await mkdir(path.join(root, 'content'));
  const page = '---\nid: a\npath: /news/a\ntitle: A\n---\n\n[About](/about) [Shop](/shop/x/y) [Gone](/gone)\n';
  await writeFile(path.join(root, 'content', 'a.md'), page);
  const codes = async (externalLinks) => {
    const site = await buildSite({ cwd: root, contentRoot: path.join(root, 'content'), externalLinks });
    return site.diagnostics.filter((d) => d.code === 'CONTENT_LINK_UNKNOWN_PATH').map((d) => d.message);
  };
  assert.equal((await codes(undefined)).length, 3);
  assert.deepEqual(await codes(['/about', '/shop/**']), ['Link target "/gone" matches no page.']);

  const ws = await makeWorkspace();
  await writeFile(path.join(ws, SITE_FILE), SETTINGS);
  assert.deepEqual((await readSiteCode(ws)).externalLinks, ['/about', '/shop/**']);
  git(ws, 'add', SITE_FILE);
  commitCode(ws, 'site settings');
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  t.after(() => publisher.close());
  await publisher.init({ requestedBy: 'test' });
  const { sr } = await live(store);
  assert.deepEqual((await verifyCodeArtifact(store, sr.code_release)).externalLinks, ['/about', '/shop/**']);
});

test('the Node live listener gets the site public address', async () => {
  const { forChannel, servedSite } = await import('../../dist/server/origin-sites.js');
  const site = { id: 'news', liveHosts: ['www.example.com'], previewBaseHost: 'preview.example.com', previewToken: null, defaultBranch: 'main', storageTarget: 'x', branchHostDomain: null, liveUrl: 'https://www.example.com' };
  const served = servedSite(site, createMemoryStore());
  assert.equal(served.liveUrl, 'https://www.example.com');
  assert.equal(servedSite({ ...site, liveUrl: null }, createMemoryStore()).liveUrl, undefined);
  assert.equal(forChannel([served], 'live')[0].liveUrl, 'https://www.example.com');
});
