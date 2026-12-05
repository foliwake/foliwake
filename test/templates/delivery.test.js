// A template page in every place that composes one: live, plain preview, branch preview,
// a closed page through the read broker. Memory store, the real publisher and branch manager.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { startOrigin, readGrants } from '@foliwake/origin/server';
import { createReadBroker } from '@foliwake/origin/read-broker';
import { routeCacheKey } from '@foliwake/origin/response-cache';
import { COMPOSE_VERSION } from '@foliwake/release-formats/release-page';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, git, helpPage, live as liveRelease, makeWorkspace, open, writeContent } from '../publish/helpers.js';
import { LESSON, lessonPage, prepareCode, promoteCode, writeTemplate } from './helpers.js';

const TOKEN = 'templates-preview-token-0123456789abcdef';
const AUTH = { Authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
const REV = `git:${'2'.repeat(40)}`;
const BLOCK = JSON.stringify({ fields: [{ name: 'text', type: 'text' }] });

after(cleanupAll);

function request(port, pathname, { host = `127.0.0.1:${port}`, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function listen(store, options) {
  const server = await startOrigin({ store, site: 'test', port: 0, log() {}, ...options });
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

function headLinks(html) {
  const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'));
  return head.split('\n').filter((line) => /^<(link|script)\b/.test(line));
}

function htmlTag(html) {
  return /<html [^>]*>/.exec(html)[0];
}

function templateHead(code, { css = true, js = true, components = [] } = {}) {
  const base = `/code/${code}/templates/lesson/lesson`;
  return [
    `<script type="importmap">{"imports":{"@foliwake/block-kit":"/code/${code}/_foliwake/block-kit.js"}}</script>`,
    `<link rel="stylesheet" href="/code/${code}/styles/styles.css">`,
    ...(css ? [`<link rel="stylesheet" href="${base}.css" data-template-css>`] : []),
    ...components.map((name) => `<link rel="stylesheet" href="/code/${code}/components/${name}/${name}.css" data-component-css="${name}">`),
    `<script type="module" src="/code/${code}/scripts/components.js"></script>`,
    ...(js ? [`<script type="module" src="${base}.js"></script>`] : []),
  ];
}

function plainHead(code) {
  return [
    `<script type="importmap">{"imports":{"@foliwake/block-kit":"/code/${code}/_foliwake/block-kit.js"}}</script>`,
    `<link rel="stylesheet" href="/code/${code}/styles/styles.css">`,
    `<script type="module" src="/code/${code}/scripts/components.js"></script>`,
  ];
}

async function writeLesson(ws, source, file = 'one.md') {
  await mkdir(path.join(ws, 'content/lessons'), { recursive: true });
  await writeFile(path.join(ws, 'content/lessons', file), source);
}

test('compose/5 (site chrome; canonical links and head settings needed no new version) and cache format v9', () => {
  assert.equal(COMPOSE_VERSION, 'compose/5');
  assert.match(routeCacheKey('s', '/x'), /^v9\//);
});

describe('live', () => {
  let ws;
  let store;
  let publisher;
  let origin;
  let code;
  const reads = [];

  before(async () => {
    ws = await makeWorkspace();
    store = createMemoryStore();
    publisher = await open(ws, store);
    await publisher.init({ requestedBy: 'test' });
    await mkdir(path.join(ws, 'components/scene'), { recursive: true });
    await writeFile(path.join(ws, 'components/scene/scene.json'), BLOCK);
    await writeFile(path.join(ws, 'components/scene/scene.css'), '/* scene */');
    const descriptorText = (await store.get(`code/${(await liveRelease(store)).sr.code_release}/components/components.json`)).body.toString('utf8');
    const descriptor = JSON.parse(descriptorText);
    descriptor.components.scene = { css: true, js: false };
    await writeFile(path.join(ws, 'components/components.json'), JSON.stringify(descriptor));
    await writeTemplate(ws, 'lesson', LESSON, { css: '/* lesson */', js: '// lesson' });
    code = await promoteCode(publisher, ws);
    await writeLesson(ws, lessonPage());
    await writeLesson(ws, lessonPage('authoring: blocks-v2\n', { id: 'lesson-two', pagePath: '/lessons/two', body: '# Two\n\n:::scene\n\nHello.\n\n:::\n' }), 'two.md');
    await writeContent(ws, 'help.md', helpPage('Help.'));
    const published = await publisher.publish({ pages: ['lesson-one', 'lesson-two', 'help'], requestedBy: 'test' });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    const counting = { get: (key, ...rest) => (reads.push(key), store.get(key, ...rest)) };
    origin = await listen(counting, { channel: 'live' });
  });

  after(async () => {
    await origin?.close();
    publisher?.close();
  });

  test('a template-only page gets attribute, CSS and JS under /code/<id>/, and they are served', async () => {
    const res = await request(origin.port, '/lessons/one');
    assert.equal(res.status, 200);
    assert.match(htmlTag(res.text), /data-html-contract="2" data-template="lesson">$/);
    assert.deepEqual(headLinks(res.text), templateHead(code));
    assert.equal((await request(origin.port, `/code/${code}/templates/lesson/lesson.css`)).status, 200);
    assert.equal((await request(origin.port, `/code/${code}/templates/lesson/lesson.js`)).status, 200);
  });

  test('template CSS sits between site and component CSS; the script after the site scripts', async () => {
    const res = await request(origin.port, '/lessons/two');
    assert.deepEqual(headLinks(res.text), templateHead(code, { components: ['scene'] }));
  });

  test('a page without a template gets none of it, and does not read the registry', async () => {
    reads.length = 0;
    const res = await request(origin.port, '/help');
    assert.equal(res.status, 200);
    assert.doesNotMatch(htmlTag(res.text), /data-template/);
    assert.deepEqual(headLinks(res.text).filter((line) => line.includes('templates/')), []);
    assert.equal(reads.includes(`code/${code}/templates.json`), false);
  });

  test('the plain body of a template page does not change: no attribute, no assets', async () => {
    const res = await request(origin.port, '/lessons/one.plain.html');
    assert.equal(res.status, 200);
    assert.doesNotMatch(res.text, /template/);
  });

  test('a listed registry that cannot be read answers 503, not a page without its files', async () => {
    const damaged = {
      get: async (key, ...rest) => (key === `code/${code}/templates.json` ? { status: 'missing' } : store.get(key, ...rest)),
    };
    const broken = await listen(damaged, { channel: 'live' });
    try {
      assert.equal((await request(broken.port, '/lessons/one')).status, 503);
      assert.equal((await request(broken.port, '/help')).status, 200);
    } finally {
      await broken.close();
    }
  });
});

describe('closed page through the read broker', () => {
  test('a closed template page composes with the registry; without a token it stays closed', async (t) => {
    const ws = await makeWorkspace();
    await writeFile(path.join(ws, 'access.yaml'), 'version: 1\nallow: ["/open"]\ndeny: ["/lessons/**"]\n');
    git(ws, 'add', 'access.yaml');
    commitCode(ws, 'rules');
    const store = createMemoryStore();
    const publisher = await open(ws, store);
    t.after(() => publisher.close());
    await publisher.init({ requestedBy: 'test' });
    await writeTemplate(ws, 'lesson', LESSON, { css: '/* lesson */' });
    const code = await promoteCode(publisher, ws);
    await writeLesson(ws, lessonPage());
    assert.equal((await publisher.publish({ pages: ['lesson-one'], requestedBy: 'test' })).state, 'committed');

    const verifyToken = async (token, { path: route }) => token === `good:${route}`;
    const broker = createReadBroker({ store, site: 'test', verifyToken });
    const viaBroker = { get: (key) => broker.read(key, readGrants.getStore() ?? null) };
    const origin = await listen(viaBroker, { channel: 'live', access: { verifyToken } });
    t.after(() => origin.close());

    const refused = await request(origin.port, '/lessons/one');
    assert.notEqual(refused.status, 200);
    const res = await request(origin.port, '/lessons/one', { headers: { authorization: 'Bearer good:/lessons/one' } });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(headLinks(res.text), templateHead(code, { js: false }));
  });
});

describe('preview', () => {
  let ws;
  let store;
  let publisher;
  let branches;
  let preview;
  let liveCode;
  let templateCode;
  let narrowCode;
  let wideCode;

  const onBranch = (branch) => ({ host: `${branchLabel(branch)}.localhost:${preview.port}`, headers: AUTH });

  before(async () => {
    ws = await makeWorkspace();
    store = createMemoryStore();
    const dbPath = path.join(ws, '.foliwake', 'publisher.sqlite');
    publisher = await open(ws, store, { dbPath });
    await publisher.init({ requestedBy: 'test' });
    liveCode = (await liveRelease(store)).sr.code_release;

    await writeContent(ws, 'help.md', helpPage('Help.'));
    assert.equal((await publisher.publish({ pages: ['help'], requestedBy: 'test' })).state, 'committed');

    await writeTemplate(ws, 'lesson', LESSON, { css: '/* lesson */', js: '// lesson' });
    templateCode = await prepareCode(publisher, ws);
    await writeTemplate(ws, 'lesson', { ...LESSON, paths: ['/courses/**'] }, { css: '/* lesson */', js: '// lesson' });
    narrowCode = await prepareCode(publisher, ws);
    await writeTemplate(ws, 'lesson', { ...LESSON, paths: ['/lessons/**', '/help'] }, { css: '/* lesson */', js: '// lesson' });
    wideCode = await prepareCode(publisher, ws);

    branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
    assert.equal((await branches.bootstrap({ requestedBy: 'test' })).state, 'done');
    for (const [branch, codeRelease] of [['feature', templateCode], ['narrow', narrowCode], ['wide', wideCode]]) {
      assert.equal((await branches.select({ branch, codeRelease, sourceRevision: REV, requestedBy: 'test' })).state, 'done');
    }
    await writeLesson(ws, lessonPage());
    preview = await listen(store, { channel: 'preview', authToken: TOKEN, defaultBranch: 'main' });
  });

  after(async () => {
    await preview?.close();
    branches?.close();
    publisher?.close();
  });

  test('compiled against live code, a page with a template only a branch has is left out', async () => {
    const result = await publisher.preview({ requestedBy: 'test' });
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.match(result.message, /lesson-one/);
    assert.equal((await request(preview.port, '/lessons/one', { headers: AUTH })).status, 404);
  });

  test('compilationCode must be a prepared code release', async () => {
    const malformed = await publisher.preview({ requestedBy: 'test', compilationCode: 'nope' });
    assert.equal(malformed.code, 'PUBLISH_BAD_REQUEST');
    const unknown = await publisher.preview({ requestedBy: 'test', compilationCode: `cd_${'0'.repeat(64)}` });
    assert.equal(unknown.code, 'CODE_RELEASE_NOT_PREPARED');
  });

  describe('compiled against the prepared code', () => {
    before(async () => {
      const result = await publisher.preview({ requestedBy: 'test', compilationCode: templateCode });
      assert.equal(result.state, 'done', JSON.stringify(result));
    });

    test('the site release still pairs with live code', async () => {
      const ref = JSON.parse((await store.get('refs/preview.json')).body.toString('utf8'));
      const siteRelease = JSON.parse((await store.get(`preview/site-releases/${ref.site_release}.json`)).body.toString('utf8'));
      assert.equal(siteRelease.code_release, liveCode);
    });

    test('branch host: the template page gets its assets from the selected code', async () => {
      const res = await request(preview.port, '/lessons/one', onBranch('feature'));
      assert.equal(res.status, 200, res.text);
      assert.match(htmlTag(res.text), /data-env="preview" data-html-contract="2" data-template="lesson">$/);
      assert.deepEqual(headLinks(res.text), templateHead(templateCode));
      const css = await request(preview.port, `/code/${templateCode}/templates/lesson/lesson.css`, onBranch('feature'));
      assert.equal(css.status, 200);
    });

    test('plain preview host: live code has no such template, so the pair is refused', async () => {
      const res = await request(preview.port, '/lessons/one', { headers: AUTH });
      assert.equal(res.status, 409);
      assert.match(res.text, /TEMPLATE_UNKNOWN/);
      assert.equal(res.headers['x-code-release'], liveCode);
      const other = await request(preview.port, '/help', { headers: AUTH });
      assert.equal(other.status, 200, 'a page the code can render is still served');
      assert.deepEqual(headLinks(other.text), plainHead(liveCode));
    });

    test('branch host: code whose paths exclude a page is refused for the whole preview', async () => {
      const res = await request(preview.port, '/help', onBranch('narrow'));
      assert.equal(res.status, 409);
      assert.match(res.text, /TEMPLATE_PATH \/lessons\/one/);
    });

    test('branch host: code whose paths cover an untemplated page still serves it (paths never assign)', async () => {
      const res = await request(preview.port, '/help', onBranch('wide'));
      assert.equal(res.status, 200, res.text);
    });
  });

  test('after promotion, the plain preview host serves the template page with its assets', async () => {
    const promoted = await publisher.promoteCode({ codeRelease: templateCode, requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(promoted.state), JSON.stringify(promoted));
    const result = await publisher.preview({ requestedBy: 'test' });
    assert.equal(result.state, 'done', JSON.stringify(result));
    const res = await request(preview.port, '/lessons/one', { headers: AUTH });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(headLinks(res.text), templateHead(templateCode));
    const plain = await request(preview.port, '/help', { headers: AUTH });
    assert.deepEqual(headLinks(plain.text), plainHead(templateCode));
  });
});
