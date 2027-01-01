// Site chrome through the real publisher and origin (memory store): every page shows the header and footer
// pages of its own channel's release, a page may name its own header, a fragment page is not a page of its
// own, the page ETag follows the fragment bodies, and publishing or rolling back a fragment purges all HTML.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { appendFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createReadBroker } from '@foliwake/origin/read-broker';
import { readGrants, startOrigin } from '@foliwake/origin/server';
import { canonicalBytes, digestRecord, sha256Hex } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, git, live, makeWorkspace, open, writeContent } from './helpers.js';

const TOKEN = 'chrome-preview-token-0123456789abcdef';
const AUTH = { Authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
const SITE_YAML = 'version: 1\nchrome:\n  header: /nav\n  footer: /footer\n';
const QUERY =
  'version: 1\nindices:\n  pages:\n    include: ["/**"]\n    target: /query-index.json\n    properties: [title]\n';
const ALL = ['nav', 'footer', 'a', 'b', 'b-nav'];

after(cleanupAll);

const page = (id, pagePath, body, extra = '') =>
  `---\nid: ${id}\npath: ${pagePath}\ntitle: ${id}\n${extra}---\n\n${body}\n`;

async function writePages(ws, navText) {
  await writeContent(ws, 'nav.md', page('nav', '/nav', `- [A](/a)\n- [B](/b) ${navText}`, 'fragment: header\n'));
  await writeContent(ws, 'footer.md', page('footer', '/footer', 'Site footer', 'fragment: footer\n'));
  await writeContent(ws, 'a.md', page('a', '/a', '# Page A'));
  await writeContent(ws, 'b.md', page('b', '/b', '# Page B', 'header: /b-nav\n'));
  await writeContent(ws, 'b-nav.md', page('b-nav', '/b-nav', 'Docs menu', 'fragment: header\n'));
}

async function addPictures(ws) {
  for (const id of ALL) {
    await appendFile(path.join(ws, 'content', `${id}.md`), `\n![${id}](./images/road.jpg)\n`);
  }
}

async function chromeWorkspace() {
  const ws = await makeWorkspace();
  for (const name of await readdir(path.join(ws, 'content'))) {
    if (name === 'images') continue;
    await rm(path.join(ws, 'content', name), { recursive: true, force: true });
  }
  await writeFile(path.join(ws, 'site.yaml'), SITE_YAML);
  await writeFile(path.join(ws, 'query.yaml'), QUERY);
  git(ws, 'add', 'site.yaml', 'query.yaml');
  commitCode(ws, 'site chrome');
  await writePages(ws, 'v1');
  return ws;
}

// The validator of the same release before the origin removed high priority from fragments.
function previousEtag({ cr, sr }, route, slots) {
  const { page_id, body, metadata, media } = cr.entries[route];
  const entry = digestRecord({ page_id, body, metadata, media, html_contract: cr.html_contract });
  const validator = { entry, code: sr.code_release, compose: 'compose/5', env: 'live' };
  const chrome = {};
  for (const [slot, path] of Object.entries(slots)) {
    const { page_id, body, media } = cr.entries[path];
    chrome[slot] = { page_id, body, media };
  }
  if (Object.keys(chrome).length > 0) validator.chrome = chrome;
  return `"h1-${sha256Hex(canonicalBytes(validator))}"`;
}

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

const landmark = (html, tag) => new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`).exec(html)?.[1] ?? null;

function committed(result) {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return result;
}

test('only the main picture keeps priority with a site header or a page override', async (t) => {
  const ws = await chromeWorkspace();
  await addPictures(ws);
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  t.after(() => publisher.close());
  committed(await publisher.init({}));
  committed(await publisher.publish({ pages: ALL }));
  const release = await live(store);
  const origin = await listen(store, { channel: 'live' });
  t.after(origin.close);
  for (const [route, header] of [
    ['/a', '/nav'],
    ['/b', '/b-nav'],
  ]) {
    const slots = { header, footer: '/footer' };
    const old = previousEtag(release, route, slots);
    const res = await request(origin.port, route, { 'If-None-Match': old });
    assert.equal(res.status, 200);
    assert.notEqual(res.headers.etag, old);
    assert.equal((await request(origin.port, route, { 'If-None-Match': res.headers.etag })).status, 304);
    assert.equal(res.text.match(/fetchpriority="high"/g)?.length, 1);
    assert.match(landmark(res.text, 'main'), /fetchpriority="high"/);
    for (const [slot, path] of Object.entries(slots)) {
      const plain = await request(origin.port, `${path}.plain.html`);
      assert.equal(plain.status, 200);
      assert.match(plain.text, /fetchpriority="high"/);
      assert.equal(landmark(res.text, slot), plain.text.replace(' fetchpriority="high"', ''));
    }
  }
  committed(await publisher.unpublish({ pages: ['nav', 'footer'] }));
  const unchanged = previousEtag(await live(store), '/a', {});
  const page = await request(origin.port, '/a', { 'If-None-Match': unchanged });
  assert.equal(page.status, 304, 'no shown fragments, even with chrome configured');
  assert.equal(page.headers.etag, unchanged);
});

describe('site chrome on preview and live', () => {
  let ws;
  let store;
  let publisher;
  let liveOrigin;
  let previewOrigin;
  let firstRelease;

  before(async () => {
    ws = await chromeWorkspace();
    store = createMemoryStore();
    publisher = await open(ws, store);
    committed(await publisher.init({ requestedBy: 'test' }));
    committed(await publisher.publish({ pages: ALL, requestedBy: 'test' }));
    firstRelease = (await live(store)).ref.site_release;
    liveOrigin = await listen(store, { channel: 'live' });
    previewOrigin = await listen(store, { channel: 'preview', authToken: TOKEN });
  });

  after(async () => {
    await liveOrigin?.close();
    await previewOrigin?.close();
    publisher?.close();
  });

  test('a page gets the header and footer bodies around <main>', async () => {
    const res = await request(liveOrigin.port, '/a');
    assert.equal(res.status, 200, res.text);
    const slots = { header: '/nav', footer: '/footer' };
    assert.equal(res.headers.etag, previousEtag(await live(store), '/a', slots), 'no hint removed');
    assert.match(landmark(res.text, 'header'), /<a href="\/a">A<\/a>[\s\S]*v1/);
    assert.match(landmark(res.text, 'footer'), /Site footer/);
    assert.match(res.text, /<\/header>\n<main>\n[\s\S]*Page A[\s\S]*<\/main>\n<footer>/);
  });

  test('a page override names another header; the footer stays the site one', async () => {
    const res = await request(liveOrigin.port, '/b');
    assert.match(landmark(res.text, 'header'), /Docs menu/);
    assert.match(landmark(res.text, 'footer'), /Site footer/);
  });

  test('fragment pages: 404 as pages, plain bodies stay (noindex), not in the index', async () => {
    for (const fragment of ['/nav', '/footer', '/b-nav']) {
      assert.equal((await request(liveOrigin.port, fragment)).status, 404, fragment);
    }
    const plain = await request(liveOrigin.port, '/nav.plain.html');
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['x-robots-tag'], 'noindex');
    assert.match(plain.text, /v1/);
    const index = JSON.parse((await request(liveOrigin.port, '/query-index.json')).text);
    const paths = index.data.map((row) => row.path).sort();
    assert.deepEqual(paths, ['/a', '/b']);
  });

  test('preview shows the preview nav; live keeps its own until the nav is published', async () => {
    const before = await request(liveOrigin.port, '/a');
    await writePages(ws, 'v2');
    committed(await publisher.preview({ requestedBy: 'test' }));
    const preview = await request(previewOrigin.port, '/a', AUTH);
    assert.equal(preview.status, 200, preview.text);
    assert.match(landmark(preview.text, 'header'), /v2/);
    assert.equal((await request(previewOrigin.port, '/nav', AUTH)).status, 404);
    const stillLive = await request(liveOrigin.port, '/a');
    assert.match(landmark(stillLive.text, 'header'), /v1/);
    assert.equal(stillLive.headers.etag, before.headers.etag);
  });

  test('publishing the nav alone: every page that shows it changes, all HTML is purged', async () => {
    const [a, b] = [await request(liveOrigin.port, '/a'), await request(liveOrigin.port, '/b')];
    const mark = publisher.purgeLog().length;
    committed(await publisher.publish({ pages: ['nav'], requestedBy: 'test' }));
    const purges = publisher.purgeLog().slice(mark);
    assert.ok(purges.length > 0 && purges.every((purge) => purge.allHtml), JSON.stringify(purges));
    const aAfter = await request(liveOrigin.port, '/a');
    assert.match(landmark(aAfter.text, 'header'), /v2/);
    assert.notEqual(aAfter.headers.etag, a.headers.etag, 'the ETag names the nav body');
    assert.equal((await request(liveOrigin.port, '/a', { 'If-None-Match': a.headers.etag })).status, 200);
    const bAfter = await request(liveOrigin.port, '/b');
    assert.equal(bAfter.headers.etag, b.headers.etag, '/b shows another header: unchanged');
  });

  test('an ordinary page publication purges its paths only', async () => {
    await writeContent(ws, 'a.md', page('a', '/a', '# Page A, edited'));
    const mark = publisher.purgeLog().length;
    committed(await publisher.publish({ pages: ['a'], requestedBy: 'test' }));
    const purges = publisher.purgeLog().slice(mark);
    assert.ok(purges.length > 0 && purges.every((purge) => !purge.allHtml && purge.urls.includes('/a')));
  });

  test('a rollback that changes the nav purges all HTML and shows the old nav', async () => {
    const mark = publisher.purgeLog().length;
    committed(await publisher.rollback({ to: firstRelease, requestedBy: 'test' }));
    const purges = publisher.purgeLog().slice(mark);
    assert.ok(purges.length > 0 && purges.every((purge) => purge.allHtml), JSON.stringify(purges));
    assert.match(landmark((await request(liveOrigin.port, '/a')).text, 'header'), /v1/);
  });

  test('a fragment the release does not have gives no landmark', async () => {
    committed(await publisher.unpublish({ pages: ['footer'], requestedBy: 'test' }));
    const res = await request(liveOrigin.port, '/a');
    assert.equal(res.status, 200);
    assert.equal(landmark(res.text, 'footer'), null);
    assert.match(res.text, /<\/main>\n<\/body>/);
  });
});

describe('site chrome through the read broker', () => {
  test('an open page shows an open nav; a closed nav is shown on no page', async (t) => {
    const ws = await chromeWorkspace();
    await writeFile(path.join(ws, 'access.yaml'), 'version: 1\nallow: ["/**"]\ndeny: ["/footer"]\n');
    git(ws, 'add', 'access.yaml');
    commitCode(ws, 'rules');
    const store = createMemoryStore();
    const publisher = await open(ws, store);
    t.after(() => publisher.close());
    committed(await publisher.init({ requestedBy: 'test' }));
    committed(await publisher.publish({ pages: ALL, requestedBy: 'test' }));

    const verifyToken = async () => false;
    const broker = createReadBroker({ store, site: 'test', verifyToken });
    const viaBroker = { get: (key) => broker.read(key, readGrants.getStore() ?? null) };
    const origin = await listen(viaBroker, { channel: 'live', access: { verifyToken } });
    t.after(() => origin.close());

    const res = await request(origin.port, '/a');
    assert.equal(res.status, 200, res.text);
    assert.match(landmark(res.text, 'header'), /v1/);
    assert.equal(landmark(res.text, 'footer'), null);
    const footerBody = (await live(store)).cr.entries['/footer'].body.replace('sha256:', '');
    await assert.rejects(broker.read(`blobs/sha256/${footerBody}`, { path: '/a', token: null }), /refused/);
    const navBody = (await live(store)).cr.entries['/nav'].body.replace('sha256:', '');
    assert.equal((await broker.read(`blobs/sha256/${navBody}`, { path: '/a', token: null })).status, 'ok');
    await assert.rejects(broker.read(`blobs/sha256/${navBody}`, { path: '/a.plain.html', token: null }), /refused/);
  });
});
