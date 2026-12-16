// The origin page shell links the stylesheet of each component a page uses
// when the code release's descriptor declares it with "css": true (live, the
// plain preview host and branch hosts). Memory store, the real publisher and
// branch manager; the live code declares accordion with "css": false.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { canonicalBytes, digestBytes, digestRecord, hexOf } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { putImmutable } from '../../dist/store/immutable.js';
import { createWorkspace } from './helpers.js';

const TOKEN = 'shell-css-preview-token-0123456789abcdef';
const AUTH = { Authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
const REV = `git:${'1'.repeat(40)}`;

async function listen(store, options) {
  const server = await startOrigin({ store, site: 'test', port: 0, log() {}, ...options });
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

// node:http, because fetch() does not let us set Host.
function request(port, pathname, { host = `127.0.0.1:${port}`, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function readJson(store, key) {
  const result = await store.get(key);
  assert.equal(result.status, 'ok', key);
  return JSON.parse(result.body.toString('utf8'));
}

// The <head> lines that link stylesheets or module scripts, in order.
const headLinks = (html) => html.slice(html.indexOf('<head>'), html.indexOf('</head>')).split('\n').filter((line) => /^<(link|script)\b/.test(line));

// The import map of the release's block-kit comes first (compose/4), then the stylesheets and module scripts.
const shellLinks = (cd, components) => [
  `<script type="importmap">{"imports":{"@foliwake/block-kit":"/code/${cd}/_foliwake/block-kit.js"}}</script>`,
  `<link rel="stylesheet" href="/code/${cd}/styles/styles.css">`,
  ...components.map((name) => `<link rel="stylesheet" href="/code/${cd}/components/${name}/${name}.css" data-component-css="${name}">`),
  `<script type="module" src="/code/${cd}/scripts/components.js"></script>`,
];

// A code release like `baseCd` whose descriptor declares every component's CSS
// (and a marker in styles.css, so its ID differs).
async function withAllCss(store, baseCd) {
  const base = await readJson(store, `code-releases/${baseCd}.json`);
  const files = new Map();
  for (const file of Object.keys(base.files)) files.set(file, (await store.get(`code/${baseCd}/${file}`)).body);
  files.set('styles/styles.css', Buffer.concat([files.get('styles/styles.css'), Buffer.from('\n/* all css */\n')]));
  const descriptor = JSON.parse(files.get(base.component_assets).toString('utf8'));
  for (const entry of Object.values(descriptor.components)) entry.css = true;
  files.set(base.component_assets, Buffer.from(JSON.stringify(descriptor, null, 2)));
  const digests = {};
  for (const file of [...files.keys()].sort()) digests[file] = digestBytes(files.get(file));
  const record = { ...base, files: digests };
  const id = `cd_${hexOf(digestRecord(record))}`;
  for (const [file, bytes] of files) await putImmutable(store, `code/${id}/${file}`, bytes, 'application/octet-stream');
  await putImmutable(store, `code-releases/${id}.json`, canonicalBytes(record), 'application/json');
  return id;
}

describe('page shell component stylesheets', () => {
  let workspace;
  let store;
  let publisher;
  let branches;
  let live;
  let preview;
  let ghostLive; // a live listener whose content release says /help also uses an undeclared component
  const broken = {}; // listeners whose store answers the live code's descriptor as missing or not JSON
  let liveCd;
  let allCssCd;

  before(async () => {
    workspace = await createWorkspace();
    const descriptor = JSON.parse(await workspace.read('components/components.json'));
    descriptor.components.accordion.css = false;
    await workspace.write('components/components.json', `${JSON.stringify(descriptor, null, 2)}\n`);
    await workspace.commit('accordion without CSS');
    store = createMemoryStore();
    const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
    publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
    for (const result of [
      await publisher.init({ requestedBy: 'test' }),
      await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' }),
    ]) {
      assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
    }
    await workspace.replace('content/help.md', 'We are here to help', 'Draft help');
    assert.equal((await publisher.preview({ pages: ['help'], requestedBy: 'test' })).state, 'done');
    const liveSr = await readJson(store, `site-releases/${(await readJson(store, 'refs/live.json')).site_release}.json`);
    liveCd = liveSr.code_release;
    allCssCd = await withAllCss(store, liveCd);
    assert.equal((await branches.bootstrap({ requestedBy: 'test' })).state, 'done');
    assert.equal((await branches.select({ branch: 'feature', codeRelease: allCssCd, sourceRevision: REV, requestedBy: 'test' })).state, 'done');

    const crKey = `content-releases/${liveSr.content_release}.json`;
    const ghostStore = {
      async get(key, ...rest) {
        const got = await store.get(key, ...rest);
        if (key !== crKey || got.status !== 'ok') return got;
        const record = JSON.parse(got.body.toString('utf8'));
        record.entries['/help'].metadata.components = ['ghost', ...record.entries['/help'].metadata.components, 'hero'];
        return { ...got, body: Buffer.from(JSON.stringify(record)) };
      },
    };
    live = await listen(store, { channel: 'live' });
    preview = await listen(store, { channel: 'preview', authToken: TOKEN, defaultBranch: 'main' });
    ghostLive = await listen(ghostStore, { channel: 'live' });
    const descriptorKey = `code/${liveCd}/components/components.json`;
    for (const [name, answer] of [['missing', () => ({ status: 'missing' })], ['invalid', (got) => ({ ...got, body: Buffer.from('{ not json') })]]) {
      const logs = [];
      const brokenStore = { get: async (key, ...rest) => { const got = await store.get(key, ...rest); return key === descriptorKey ? answer(got) : got; } };
      broken[name] = {
        logs,
        live: await listen(brokenStore, { channel: 'live', log: (line) => logs.push(line) }),
        preview: await listen(brokenStore, { channel: 'preview', authToken: TOKEN, defaultBranch: 'main', log: (line) => logs.push(line) }),
      };
    }
  });

  after(async () => {
    publisher?.close();
    branches?.close();
    await live?.close();
    await preview?.close();
    await ghostLive?.close();
    for (const { live: l, preview: p } of Object.values(broken)) {
      await l.close();
      await p.close();
    }
    await workspace?.remove();
  });

  test('live: only the css:true component is linked, after styles.css and before the loader', async () => {
    const res = await request(live.port, '/help');
    assert.equal(res.status, 200);
    assert.deepEqual(headLinks(res.text), shellLinks(liveCd, ['hero']));
    const linked = await request(live.port, `/code/${liveCd}/components/hero/hero.css`);
    assert.equal(linked.status, 200, 'the linked stylesheet is served');
  });

  test('live: an undeclared component and a repeated name add nothing', async () => {
    const res = await request(ghostLive.port, '/help');
    assert.equal(res.status, 200);
    assert.deepEqual(headLinks(res.text), shellLinks(liveCd, ['hero']));
  });

  test('live: a page without components gets no component links', async () => {
    await workspace.write('content/plain.md', '---\nid: plain\npath: /plain\ntitle: Plain\n---\n\n# Plain\n\nJust prose.\n');
    const result = await publisher.publish({ pages: ['plain'], requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
    const res = await request(live.port, '/plain');
    assert.equal(res.status, 200);
    assert.deepEqual(headLinks(res.text), shellLinks(liveCd, []));
    assert.doesNotMatch(res.text, /data-component-css/);
  });

  test('live: the composed page still answers If-None-Match with 304', async () => {
    const res = await request(live.port, '/help');
    assert.match(res.headers.etag, /^"h1-[0-9a-f]{64}"$/);
    const again = await request(live.port, '/help', { headers: { 'If-None-Match': res.headers.etag } });
    assert.equal(again.status, 304);
  });

  test('plain preview host: the pinned code links css:true components only', async () => {
    const res = await request(preview.port, '/help', { headers: AUTH });
    assert.equal(res.status, 200);
    assert.match(res.text, /Draft help/);
    assert.equal(res.headers['x-code-release'], liveCd);
    assert.deepEqual(headLinks(res.text), shellLinks(liveCd, ['hero']));
  });

  test('branch hosts: each branch links per its own code, sorted by name', async () => {
    const main = await request(preview.port, '/help', { host: `${branchLabel('main')}.localhost:${preview.port}`, headers: AUTH });
    assert.equal(main.status, 200);
    assert.equal(main.headers['x-code-release'], liveCd);
    assert.deepEqual(headLinks(main.text), shellLinks(liveCd, ['hero']));

    const feature = await request(preview.port, '/help', { host: `${branchLabel('feature')}.localhost:${preview.port}`, headers: AUTH });
    assert.equal(feature.status, 200);
    assert.equal(feature.headers['x-code-release'], allCssCd);
    assert.match(feature.text, /Draft help/);
    // The page uses hero, then accordion; the links are in name order.
    assert.deepEqual(headLinks(feature.text), shellLinks(allCssCd, ['accordion', 'hero']));
    const css = await request(preview.port, `/code/${allCssCd}/components/accordion/accordion.css`, { host: `${branchLabel('feature')}.localhost:${preview.port}`, headers: AUTH });
    assert.equal(css.status, 200, 'the linked stylesheet is served on the branch host');
  });

  test('live, a descriptor whose read rejects: a 500 that no cache keeps, never a 304 for the whole page', async () => {
    const descriptorKey = `code/${liveCd}/components/components.json`;
    let isDown = true;
    const get = async (key, ...rest) => {
      if (isDown && key === descriptorKey) throw new Error('socket hang up');
      return store.get(key, ...rest);
    };
    const { etag } = (await request(live.port, '/help')).headers;
    const failing = await listen({ get }, { channel: 'live' });
    try {
      for (const headers of [{}, { 'If-None-Match': etag }]) {
        const res = await request(failing.port, '/help', { headers });
        assert.equal(res.status, 500);
        assert.equal(res.headers['cache-control'], 'no-store');
        assert.equal(res.headers.etag, undefined);
      }
      isDown = false;
      const recovered = await request(failing.port, '/help');
      assert.equal(recovered.status, 200);
      assert.equal(recovered.headers.etag, etag);
      assert.deepEqual(headLinks(recovered.text), shellLinks(liveCd, ['hero']));
    } finally {
      await failing.close();
    }
  });

  for (const name of ['missing', 'invalid']) {
    test(`live, descriptor ${name}: the page is served without component links, logged once`, async () => {
      for (let i = 0; i < 2; i += 1) {
        const res = await request(broken[name].live.port, '/help');
        assert.equal(res.status, 200);
        assert.deepEqual(headLinks(res.text), shellLinks(liveCd, []));
      }
      assert.equal(broken[name].logs.filter((line) => line.includes('without component stylesheet links')).length, 1, broken[name].logs.join('\n'));
    });

    test(`plain preview, descriptor ${name}: still 503 as before (its compatibility check needs it)`, async () => {
      const res = await request(broken[name].preview.port, '/help', { headers: AUTH });
      assert.equal(res.status, 503);
    });
  }
});
