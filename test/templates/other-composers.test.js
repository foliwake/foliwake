// The page shell in the other composition callers: history, integration review and the dev server.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HistoryService } from '../../dist/history/origin.js';
import { startIntegrationServer } from '../../dist/integration/server.js';
import { canonicalBytes, digestBytes, hexOf } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { LIVE_HOST, SITE, buildHistoryFixture } from '../history/fixture.js';
import { cleanupAll, readJson } from '../publish/helpers.js';
import { createWorkspace, startServer } from '../integration/helpers.js';

const REGISTRY = canonicalBytes({
  schema: 'foliwake-templates/1',
  templates: { lesson: { label: 'Lesson', paths: ['/', '/lessons/**'], css: true, js: true } },
});

function request(port, host, pathName, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathName, method: 'GET', headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

function headLinks(html) {
  const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'));
  return head.split('\n').map((line) => line.trim()).filter((line) => /^<(link|script)\b/.test(line));
}

function withoutComponentLinks(lines) {
  return lines.filter((line) => !line.includes('data-component-css'));
}

describe('history', () => {
  let fx;
  let service;
  let server;
  const transform = new Map();
  const extra = new Map();

  before(async () => {
    const memory = createMemoryStore();
    fx = await buildHistoryFixture(memory);
    const r1 = await readJson(memory, `site-releases/${fx.releases.R1}.json`);
    transform.set(`content-releases/${r1.content_release}.json`, (bytes) => {
      const record = JSON.parse(bytes.toString('utf8'));
      record.entries['/'].metadata.template = 'lesson';
      record.entries['/'].metadata.components = [];
      return Buffer.from(JSON.stringify(record));
    });
    transform.set(`code-releases/${r1.code_release}.json`, (bytes) => {
      const record = JSON.parse(bytes.toString('utf8'));
      record.files['templates.json'] = digestBytes(REGISTRY);
      return Buffer.from(JSON.stringify(record));
    });
    extra.set(`code/${r1.code_release}/templates.json`, REGISTRY);
    const r3 = await readJson(memory, `site-releases/${fx.releases.R3}.json`);
    transform.set(`content-releases/${r3.content_release}.json`, (bytes) => {
      const record = JSON.parse(bytes.toString('utf8'));
      record.entries['/'].metadata.template = 'lesson';
      return Buffer.from(JSON.stringify(record));
    });
    transform.set(`code-releases/${r3.code_release}.json`, (bytes) => {
      const record = JSON.parse(bytes.toString('utf8'));
      record.files['templates.json'] = digestBytes(REGISTRY);
      return Buffer.from(JSON.stringify(record));
    });
    extra.set(`code/${r3.code_release}/templates.json`, Buffer.from('{"altered":true}'));
    const store = {
      async get(key) {
        if (extra.has(key)) return { status: 'ok', body: extra.get(key), token: '"x"', contentType: 'application/json' };
        const got = await memory.get(key);
        return got.status === 'ok' && transform.has(key) ? { ...got, body: transform.get(key)(got.body) } : got;
      },
      async putCreateOnly() { throw new Error('history must never write'); },
      async putIfMatch() { throw new Error('history must never write'); },
    };
    service = new HistoryService({
      sites: [{ id: SITE, store, liveHosts: [LIVE_HOST], liveUrl: 'http://127.0.0.1:9', dbPath: fx.dbPath }],
      adminAlive: () => true,
      adminOrigin: 'http://127.0.0.1:8099',
      log: () => {},
    });
    server = await service.listen({ port: 0 });
  });

  after(async () => {
    server?.close();
    server?.closeAllConnections();
    fx?.publisher.close();
    await cleanupAll();
  });

  async function home(release) {
    const opened = await service.open({ site: SITE, release, adminSession: 'admin-A', timeZone: 'Europe/Berlin' });
    const url = new URL(opened.url);
    const entered = await request(service.port, url.host, `${url.pathname}${url.search}`);
    assert.equal(entered.status, 303);
    const cookie = entered.headers['set-cookie'][0].split(';')[0];
    return request(service.port, url.host, '/', { cookie });
  }

  test('a retained page with no blocks gets the template of its own code release', async () => {
    const res = await home(fx.releases.R1);
    assert.equal(res.status, 200, res.text);
    assert.match(res.text, /<html [^>]*data-template="lesson">/);
    const code = fx.codeX;
    assert.deepEqual(withoutComponentLinks(headLinks(res.text)).slice(0, 5), [
      `<script type="importmap">{"imports":{"@foliwake/block-kit":"/code/${code}/_foliwake/block-kit.js"}}</script>`,
      `<link rel="stylesheet" href="/code/${code}/styles/styles.css">`,
      `<link rel="stylesheet" href="/code/${code}/templates/lesson/lesson.css" data-template-css>`,
      `<script type="module" src="/code/${code}/scripts/components.js"></script>`,
      `<script type="module" src="/code/${code}/templates/lesson/lesson.js"></script>`,
    ]);
  });

  test('a registry that fails its digest check makes the version unavailable', async () => {
    const res = await home(fx.releases.R3);
    assert.equal(res.status, 500);
    assert.match(res.text, /template registry/);
  });
});

describe('integration review', () => {
  const CD = `cd_${'a'.repeat(64)}`;
  const CR = `cr_${'2'.repeat(64)}`;
  const SR = `sr_${'a'.repeat(32)}`;
  const USER = 'reviewer';
  const PASSWORD = 'review-password';
  const AUTH = { Authorization: `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}` };
  const BODY = Buffer.from('<p>Hi</p>');
  const SHELL = { html_contract: 1, lang: 'en', metadata_fields: ['title'], stylesheets: ['styles/styles.css'], module_scripts: ['scripts/components.js'] };
  let server;
  let origin;
  let target;

  const put = (store, key, value) => store.putCreateOnly(key, Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value)), 'application/json');

  before(async () => {
    const store = createMemoryStore();
    await put(store, `preview/site-releases/${SR}.json`, { content_release: CR, code_release: CD, html_contract: 1 });
    await put(store, `preview/content-releases/${CR}.json`, {
      html_contract: 1,
      entries: {
        '/lessons/one': { page_id: 'p1', body: digestBytes(BODY), media: [], metadata: { title: 'P', description: null, components: [], template: 'lesson' } },
        '/about': { page_id: 'p2', body: digestBytes(BODY), media: [], metadata: { title: 'A', description: null, components: [] } },
      },
    });
    await put(store, `code-releases/${CD}.json`, { html_contract: 1, shell: 'shell.json', component_assets: 'components/components.json', files: { 'templates.json': digestBytes(REGISTRY) } });
    await put(store, `code/${CD}/shell.json`, SHELL);
    await put(store, `code/${CD}/templates.json`, REGISTRY);
    await put(store, `preview/blobs/sha256/${hexOf(digestBytes(BODY))}`, BODY);
    target = { targetId: `rt_${'a'.repeat(32)}`, connectionId: 'c1', previewRelease: SR, codeRelease: CD, pages: [{ path: '/lessons/one', pageId: 'p1', nid: 1 }, { path: '/about', pageId: 'p2', nid: 2 }], related: [], createdAt: '2026-11-01T00:00:00.000Z' };
    const runtimes = new Map([['a', {
      config: { id: 'c1', drupalOrigin: 'http://drupal.example.test' },
      engine: { store },
      store: { getTarget: (id) => (id === target.targetId ? target : null) },
      secrets: { reviewUser: USER, reviewPassword: PASSWORD },
      isActive: () => true,
    }]]);
    server = startIntegrationServer({ runtimes, worker: {}, log: () => {} });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => new Promise((resolve) => server?.close(resolve)));

  test('a template page gets its assets under the review code base; another page none', async () => {
    const base = `/review/${target.targetId}/code/${CD}/`;
    const res = await fetch(`${origin}/review/${target.targetId}/lessons/one`, { headers: AUTH });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /<html [^>]*data-template="lesson">/);
    assert.deepEqual(headLinks(html), [
      `<script type="importmap">{"imports":{"@foliwake/block-kit":"${base}_foliwake/block-kit.js"}}</script>`,
      `<link rel="stylesheet" href="${base}styles/styles.css">`,
      `<link rel="stylesheet" href="${base}templates/lesson/lesson.css" data-template-css>`,
      `<script type="module" src="${base}scripts/components.js"></script>`,
      `<script type="module" src="${base}templates/lesson/lesson.js"></script>`,
    ]);
    const plain = await (await fetch(`${origin}/review/${target.targetId}/about`, { headers: AUTH })).text();
    assert.doesNotMatch(plain, /data-template/);
  });
});

describe('dev server', () => {
  let workspace;
  let dev;

  before(async () => {
    workspace = await createWorkspace();
    const folder = workspace.file('templates/lesson');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'lesson.json'), JSON.stringify({ label: 'Lesson', paths: ['/lessons/**'] }));
    await writeFile(path.join(folder, 'lesson.css'), '/* lesson */');
    await writeFile(path.join(folder, 'lesson.js'), '// lesson');
    await mkdir(workspace.file('content/lessons'), { recursive: true });
    await writeFile(workspace.file('content/lessons/one.md'), '---\nid: one\npath: /lessons/one\ntitle: One\ntemplate: lesson\n---\n\n# One\n');
    await writeFile(workspace.file('content/lessons/two.md'), '---\nid: two\npath: /lessons/two\ntitle: Two\ntemplate: ghost\n---\n\n# Two\n');
    await mkdir(workspace.file('content/templates'), { recursive: true });
    await writeFile(workspace.file('content/templates/catalog.md'), '---\nid: catalog\npath: /templates/catalog\ntitle: Catalog\n---\n\n# Catalog\n');
    await writeFile(workspace.file('content/templates/guide.md'), '---\nid: guide\npath: /templates/lesson/guide\ntitle: Guide\n---\n\n# Guide\n');
    dev = await startServer(workspace);
  });

  after(async () => {
    await new Promise((resolve) => {
      dev.server.close(resolve);
      dev.server.closeAllConnections();
    });
    await workspace?.remove();
  });

  test('a template page gets its local assets, in the order of the origin', async () => {
    const res = await fetch(`${dev.origin}/lessons/one`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /data-template="lesson">/);
    assert.deepEqual(headLinks(html), [
      '<script type="importmap">{"imports":{"@foliwake/block-kit":"/_foliwake/block-kit.js"}}</script>',
      '<link rel="stylesheet" href="/styles/styles.css">',
      '<link rel="stylesheet" href="/templates/lesson/lesson.css" data-template-css>',
      '<script type="module" src="/scripts/components.js"></script>',
      '<script type="module" src="/templates/lesson/lesson.js"></script>',
    ]);
    assert.equal((await fetch(`${dev.origin}/templates/lesson/lesson.css`)).status, 200);
  });

  test('a template asset is served as code, with its type', async () => {
    await fetch(`${dev.origin}/lessons/one`);
    const css = await fetch(`${dev.origin}/templates/lesson/lesson.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);
    const js = await fetch(`${dev.origin}/templates/lesson/lesson.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /text\/javascript/);
  });

  test('a content page under /templates/ is served as a page once the site has templates', async () => {
    await fetch(`${dev.origin}/lessons/one`);
    for (const [pagePath, heading] of [['/templates/catalog', 'Catalog'], ['/templates/lesson/guide', 'Guide']]) {
      const res = await fetch(`${dev.origin}${pagePath}`);
      assert.equal(res.status, 200, pagePath);
      assert.match(await res.text(), new RegExp(heading));
    }
  });

  test('a missing template asset and an undeclared template folder answer 404', async () => {
    await fetch(`${dev.origin}/lessons/one`);
    for (const assetPath of ['/templates/lesson/missing.css', '/templates/other/other.css', '/templates/missing']) {
      assert.equal((await fetch(`${dev.origin}${assetPath}`)).status, 404, assetPath);
    }
  });

  test('a page breaking the rules shows the diagnostic', async () => {
    const res = await fetch(`${dev.origin}/lessons/two`);
    assert.equal(res.status, 500);
    assert.match(await res.text(), /TEMPLATE_UNKNOWN/);
  });
});
