// Branch preview delivery (releases contract §3.4.1). Shared draft content from
// refs/preview.json, per-branch code from branch selections, selected by the
// Host header on the protected preview listener. Uses the memory store, the
// real publisher for content (init/publish/preview) and the branch manager;
// branch code releases are uploaded directly (no dependency on prepareCode).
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

const TOKEN = 'branch-preview-token-for-tests-0123456789';
const AUTH = { Authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
const REV = (n) => `git:${String(n).repeat(40).slice(0, 40)}`;

async function listen(store, options) {
  const server = await startOrigin({ store, site: 'test', port: 0, log() {}, ...options });
  const port = server.address().port;
  return { port, close: () => new Promise((resolve) => server.close(resolve)) };
}

// node:http, because fetch() does not let us set Host. Connects to 127.0.0.1
// whatever the Host says, so no *.localhost DNS is needed.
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

const hostFor = (branch, port) => `${branchLabel(branch)}.localhost:${port}`;
const codeIdsIn = (html) => [...new Set([...html.matchAll(/\/code\/(cd_[0-9a-f]+)\//g)].map((m) => m[1]))];
const codeUrlsIn = (html) => [...new Set([...html.matchAll(/(?:src|href)="(\/code\/[^"]+)"/g)].map((m) => m[1]))];

function assertProtected(res, what) {
  assert.equal(res.headers['cache-control'], 'no-store, private', what);
  assert.equal(res.headers['x-robots-tag'], 'noindex', what);
  assert.equal(res.headers['cdn-cache-control'], undefined, what);
}

async function readJson(store, key) {
  const result = await store.get(key);
  assert.equal(result.status, 'ok', key);
  return JSON.parse(result.body.toString('utf8'));
}

// A prepared code release derived from `baseCd`: same files with a marker
// appended to styles/styles.css; optionally a different html_contract in the
// record, shell and descriptor (an incompatible release).
async function prepareVariant(store, baseCd, marker, { htmlContract = 2, dropComponent = null } = {}) {
  const base = await readJson(store, `code-releases/${baseCd}.json`);
  const files = new Map();
  for (const file of Object.keys(base.files)) files.set(file, (await store.get(`code/${baseCd}/${file}`)).body);
  files.set('styles/styles.css', Buffer.concat([files.get('styles/styles.css'), Buffer.from(`\n/* ${marker} */\n`)]));
  if (htmlContract !== base.html_contract) {
    files.set(base.shell, canonicalBytes({ ...JSON.parse(files.get(base.shell).toString('utf8')), html_contract: htmlContract }));
    const descriptor = JSON.parse(files.get(base.component_assets).toString('utf8'));
    files.set(base.component_assets, Buffer.from(JSON.stringify({ ...descriptor, htmlContract }, null, 2)));
  }
  if (dropComponent) {
    // Same html_contract, but the descriptor no longer declares a component.
    const descriptor = JSON.parse(files.get(base.component_assets).toString('utf8'));
    delete descriptor.components[dropComponent];
    files.set(base.component_assets, Buffer.from(JSON.stringify(descriptor, null, 2)));
    for (const file of [...files.keys()]) if (file.startsWith(`components/${dropComponent}/`)) files.delete(file);
  }
  const digests = {};
  for (const file of [...files.keys()].sort()) digests[file] = digestBytes(files.get(file));
  const record = { ...base, html_contract: htmlContract, files: digests };
  const id = `cd_${hexOf(digestRecord(record))}`;
  for (const [file, bytes] of files) await putImmutable(store, `code/${id}/${file}`, bytes, 'application/octet-stream');
  await putImmutable(store, `code-releases/${id}.json`, canonicalBytes(record), 'application/json');
  return id;
}

describe('branch preview', () => {
  let workspace;
  let store;
  let publisher;
  let branches;
  let live;
  let preview;
  let liveCd;
  const cd = {};

  before(async () => {
    workspace = await createWorkspace();
    store = createMemoryStore();
    const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
    publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
    for (const result of [
      await publisher.init({ requestedBy: 'test' }),
      await publisher.publish({ pages: ['home', 'questions'], requestedBy: 'test' }),
    ]) {
      assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
    }
    await workspace.replace('content/questions.md', 'Can I study offline?', 'Draft one - can I study on the train?');
    assert.equal((await publisher.preview({ pages: ['questions'], requestedBy: 'test' })).state, 'done');
    liveCd = (await readJson(store, `site-releases/${(await readJson(store, 'refs/live.json')).site_release}.json`)).code_release;
    cd.a = await prepareVariant(store, liveCd, 'feature A');
    cd.b = await prepareVariant(store, liveCd, 'feature B');
    cd.a2 = await prepareVariant(store, liveCd, 'feature A, second');
    cd.old = await prepareVariant(store, liveCd, 'contract 1', { htmlContract: 1 });
    cd.noAccordion = await prepareVariant(store, liveCd, 'no accordion', { dropComponent: 'accordion' });
    live = await listen(store, { channel: 'live' });
    preview = await listen(store, { channel: 'preview', defaultBranch: 'main' });
  });

  after(async () => {
    publisher?.close();
    branches?.close();
    await live?.close();
    await preview?.close();
    await workspace?.remove();
  });

  test('before bootstrap the default host keeps the single-preview behaviour; explicit main is unknown', async () => {
    const res = await request(preview.port, '/questions');
    assert.equal(res.status, 200);
    assert.match(res.text, /Draft one - /);
    assert.deepEqual(codeIdsIn(res.text), [liveCd]);
    assert.equal(res.headers['x-preview-branch'], undefined);
    assertProtected(res, 'default host page');

    const explicit = await request(preview.port, '/questions', { host: hostFor('main', preview.port) });
    assert.equal(explicit.status, 404);
    assert.match(explicit.text, /Unknown branch preview/);
    assert.ok(explicit.text.includes(branchLabel('main')));
    assertProtected(explicit, 'unknown main');
  });

  // The plain preview host is the
  // author review view (preview content + the code of the preview site release),
  // also after bootstrap; main's code is shown on its labelled host.
  test('bootstrap seeds main from live code once; main is served on its labelled host, the plain host stays the pinned author view', async () => {
    const first = await branches.bootstrap({ requestedBy: 'test' });
    assert.equal(first.state, 'done', JSON.stringify(first));
    assert.equal(first.codeRelease, liveCd);
    assert.equal((await branches.bootstrap()).state, 'noop');
    const previewRelease = JSON.parse((await store.get('refs/preview.json')).body.toString('utf8')).site_release;
    for (const host of [undefined, `localhost:${preview.port}`]) {
      const res = await request(preview.port, '/questions', host ? { host } : {});
      assert.equal(res.status, 200, String(host));
      assert.equal(res.headers['x-preview-branch'], undefined, String(host));
      assert.equal(res.headers['x-preview-release'], previewRelease, String(host));
      assert.equal(res.headers['x-code-release'], liveCd, String(host));
      assert.deepEqual(codeIdsIn(res.text), [liveCd]);
    }
    const main = await request(preview.port, '/questions', { host: hostFor('main', preview.port) });
    assert.equal(main.status, 200);
    assert.equal(main.headers['x-preview-branch'], 'main');
    assert.equal(main.headers['x-code-release'], liveCd);
    assert.deepEqual(codeIdsIn(main.text), [liveCd]);
  });

  test('main and two feature branches render the same draft content with their own code', async () => {
    const liveRef = (await store.get('refs/live.json')).body.toString('utf8');
    const previewRef = (await store.get('refs/preview.json')).body.toString('utf8');
    assert.equal((await branches.select({ branch: 'feature/hero', codeRelease: cd.a, sourceRevision: REV(1), requestedBy: 'test' })).state, 'done');
    assert.equal((await branches.select({ branch: 'feature-hero', codeRelease: cd.b, sourceRevision: REV(2), requestedBy: 'test' })).state, 'done');
    assert.equal((await store.get('refs/live.json')).body.toString('utf8'), liveRef, 'selection never writes live');
    assert.equal((await store.get('refs/preview.json')).body.toString('utf8'), previewRef, 'selection never writes preview content');

    const pages = {
      main: await request(preview.port, '/questions', { host: hostFor('main', preview.port) }),
      'feature/hero': await request(preview.port, '/questions', { host: hostFor('feature/hero', preview.port) }),
      'feature-hero': await request(preview.port, '/questions', { host: hostFor('feature-hero', preview.port) }),
    };
    const expected = { main: liveCd, 'feature/hero': cd.a, 'feature-hero': cd.b };
    for (const [branch, res] of Object.entries(pages)) {
      assert.equal(res.status, 200, branch);
      assert.match(res.text, /Draft one - can I study on the train\?/, branch);
      assert.deepEqual(codeIdsIn(res.text), [expected[branch]], branch);
      assert.equal(res.headers['x-preview-branch'], branch);
      assert.equal(res.headers['x-code-release'], expected[branch]);
      assertProtected(res, branch);
      // Every code URL of the page loads on its own branch host.
      const host = hostFor(branch, preview.port);
      const urls = codeUrlsIn(res.text);
      assert.ok(urls.length >= 2, urls.join(', '));
      for (const url of urls) {
        const asset = await request(preview.port, url, host ? { host } : {});
        assert.equal(asset.status, 200, `${branch} ${url}`);
        assertProtected(asset, url);
      }
    }
    // Live is unaffected.
    const livePage = await request(live.port, '/questions');
    assert.deepEqual(codeIdsIn(livePage.text), [liveCd]);
    assert.doesNotMatch(livePage.text, /Draft one/);
  });

  test('each page response reads refs/preview.json once and its branch ref once, never live', async () => {
    for (const branch of ['feature/hero', 'main']) {
      store.log.length = 0;
      const res = await request(preview.port, '/questions', { host: hostFor(branch, preview.port) });
      assert.equal(res.status, 200);
      const reads = (key) => store.log.filter(([op, k]) => op === 'get' && k === key).length;
      assert.equal(reads('refs/preview.json'), 1, branch);
      assert.equal(reads(`branches/${branchLabel(branch)}/ref.json`), 1, branch);
      assert.equal(reads('refs/live.json'), 0, branch);
    }
  });

  test('updating preview content keeps every branch code selection', async () => {
    const before = await branches.list();
    await workspace.replace('content/questions.md', 'Draft one - can I study on the train?', 'Draft two - and on the bus?');
    assert.equal((await publisher.preview({ pages: ['questions'], requestedBy: 'test' })).state, 'done');
    assert.deepEqual(await branches.list(), before);
    for (const [branch, id] of [['feature/hero', cd.a], ['feature-hero', cd.b]]) {
      const res = await request(preview.port, '/questions', { host: hostFor(branch, preview.port) });
      assert.match(res.text, /Draft two - and on the bus\?/, branch);
      assert.deepEqual(codeIdsIn(res.text), [id], branch);
    }
    assert.deepEqual(codeIdsIn((await request(preview.port, '/questions')).text), [liveCd]);
  });

  test('advancing branch A changes neither B, main nor live; A’s old code stays retained', async () => {
    const savedA = await request(preview.port, '/questions', { host: hostFor('feature/hero', preview.port) });
    const oldUrls = codeUrlsIn(savedA.text);
    const bRef = (await store.get(`branches/${branchLabel('feature-hero')}/ref.json`)).body.toString('utf8');
    const liveRef = (await store.get('refs/live.json')).body.toString('utf8');

    assert.equal((await branches.select({ branch: 'feature/hero', codeRelease: cd.a2, sourceRevision: REV(3) })).state, 'done');
    const a = await request(preview.port, '/questions', { host: hostFor('feature/hero', preview.port) });
    assert.deepEqual(codeIdsIn(a.text), [cd.a2]);
    assert.equal(a.headers['x-branch-generation'], '2');
    assert.deepEqual(codeIdsIn((await request(preview.port, '/questions', { host: hostFor('feature-hero', preview.port) })).text), [cd.b]);
    assert.deepEqual(codeIdsIn((await request(preview.port, '/questions')).text), [liveCd]);
    assert.equal((await store.get(`branches/${branchLabel('feature-hero')}/ref.json`)).body.toString('utf8'), bRef);
    assert.equal((await store.get('refs/live.json')).body.toString('utf8'), liveRef);

    // The already-open page's delayed loads still resolve within its old release.
    for (const url of oldUrls) assert.equal((await request(preview.port, url, { host: hostFor('feature/hero', preview.port) })).status, 200, url);
  });

  test('preview code is scoped to the requesting branch history or live history', async () => {
    const aUrl = `/code/${cd.a}/styles/styles.css`;
    assert.equal((await request(preview.port, aUrl, { host: hostFor('feature/hero', preview.port) })).status, 200);
    for (const host of [hostFor('feature-hero', preview.port), `127.0.0.1:${preview.port}`]) {
      const res = await request(preview.port, aUrl, { host });
      assert.equal(res.status, 404, host);
      assertProtected(res, host);
    }
    // Live code is available on every branch host; undeclared files never are.
    assert.equal((await request(preview.port, `/code/${liveCd}/styles/styles.css`, { host: hostFor('feature-hero', preview.port) })).status, 200);
    assert.equal((await request(preview.port, `/code/${cd.a}/styles/nope.css`, { host: hostFor('feature/hero', preview.port) })).status, 404);
    assert.equal((await request(preview.port, `/code/${cd.a}/../ref.json`, { host: hostFor('feature/hero', preview.port) })).status, 404);
  });

  test('preview-only code is 404 on the live listener, even with the exact URL and a spoofed Host', async () => {
    for (const id of [cd.a, cd.a2, cd.b]) {
      for (const host of [undefined, hostFor('feature/hero', live.port), hostFor('feature-hero', live.port), hostFor('main', live.port)]) {
        const res = await request(live.port, `/code/${id}/styles/styles.css`, host ? { host } : {});
        assert.equal(res.status, 404, `${id} ${host}`);
        assert.equal(res.headers['cache-control'], 'no-store');
      }
    }
    // The live listener ignores Host labels for pages too.
    const spoofed = await request(live.port, '/questions', { host: hostFor('feature/hero', live.port) });
    assert.equal(spoofed.status, 200);
    assert.deepEqual(codeIdsIn(spoofed.text), [liveCd]);
    assert.doesNotMatch(spoofed.text, /Draft/);
    assert.equal(spoofed.headers['x-preview-branch'], undefined);
    const unknown = await request(live.port, '/questions', { host: 'nope--12345678.localhost' });
    assert.equal(unknown.status, 200, 'no branch diagnostics on live');
    assert.equal((await request(live.port, `/code/${liveCd}/styles/styles.css`)).status, 200);
  });

  test('unknown or invalid branch hosts get protected 404 diagnostics, never the default branch', async () => {
    for (const host of [`${branchLabel('never-selected')}.localhost:${preview.port}`, 'not-a-label.localhost', 'feature-hero--00000000.localhost']) {
      for (const url of ['/questions', '/', `/code/${liveCd}/styles/styles.css`]) {
        const res = await request(preview.port, url, { host });
        assert.equal(res.status, 404, `${host} ${url}`);
        assert.match(res.text, /Unknown branch preview/);
        assert.ok(res.text.includes(host.split('.')[0]), 'names the label');
        assert.doesNotMatch(res.text, /Draft/);
        assertProtected(res, host);
      }
    }
  });

  test('an incompatible content/code pair gives protected diagnostics, no substitution', async () => {
    assert.equal((await branches.select({ branch: 'compat/old', codeRelease: cd.old, sourceRevision: REV(4) })).state, 'done');
    const res = await request(preview.port, '/questions', { host: hostFor('compat/old', preview.port) });
    assert.equal(res.status, 409);
    assert.match(res.text, /Incompatible branch preview/);
    assert.ok(res.text.includes(cd.old));
    assert.match(res.text, /html_contract 1/);
    assert.deepEqual(codeIdsIn(res.text), [], 'no code URL is emitted');
    assert.doesNotMatch(res.text, /Draft/);
    assertProtected(res, 'incompatible');
    // Other branches are unaffected.
    assert.equal((await request(preview.port, '/questions', { host: hostFor('feature-hero', preview.port) })).status, 200);
  });

  test('same contract version but a missing component gives protected diagnostics', async () => {
    assert.equal((await branches.select({ branch: 'compat/no-accordion', codeRelease: cd.noAccordion, sourceRevision: REV(5) })).state, 'done');
    for (const pathname of ['/questions', '/']) {
      const res = await request(preview.port, pathname, { host: hostFor('compat/no-accordion', preview.port) });
      assert.equal(res.status, 409, pathname);
      assert.match(res.text, /does not declare component\(s\) used by the preview content: accordion/);
      assert.deepEqual(codeIdsIn(res.text), [], 'no code URL is emitted');
      assertProtected(res, 'missing component');
    }
  });

  test('a cold origin reconstructs branch eligibility from the store alone', async () => {
    const cold = await listen(store, { channel: 'preview', defaultBranch: 'main' });
    try {
      for (const [branch, id] of [['feature/hero', cd.a], ['feature/hero', cd.a2], ['feature-hero', cd.b], ['main', liveCd]]) {
        const res = await request(cold.port, `/code/${id}/styles/styles.css`, { host: hostFor(branch, cold.port) });
        assert.equal(res.status, 200, `${branch} ${id}`);
      }
      assert.equal((await request(cold.port, `/code/${cd.b}/styles/styles.css`, { host: hostFor('feature/hero', cold.port) })).status, 404);
    } finally {
      await cold.close();
    }
  });

  test('the preview token applies to every branch host, including unknown ones', async () => {
    const secured = await listen(store, { channel: 'preview', defaultBranch: 'main', authToken: TOKEN });
    try {
      const host = hostFor('feature/hero', secured.port);
      for (const [url, h] of [['/questions', host], [`/code/${cd.a2}/styles/styles.css`, host], ['/questions', 'nope.localhost'], ['/questions', undefined]]) {
        const res = await request(secured.port, url, h ? { host: h } : {});
        assert.equal(res.status, 401, `${url} ${h}`);
        assertProtected(res, url);
      }
      const page = await request(secured.port, '/questions', { host, headers: AUTH });
      assert.equal(page.status, 200);
      assert.deepEqual(codeIdsIn(page.text), [cd.a2]);
      assert.equal((await request(secured.port, `/code/${cd.a2}/styles/styles.css`, { host, headers: AUTH })).status, 200);
      assert.equal((await request(secured.port, '/questions', { host: 'nope.localhost', headers: AUTH })).status, 404);
    } finally {
      await secured.close();
    }
  });

  test('an unavailable store is 503 no-store, never a fallback', async () => {
    const key = `branches/${branchLabel('feature-hero')}/ref.json`;
    store.injectFault({ op: 'get', key, when: 'before', kind: 'unavailable', times: 1 });
    const page = await request(preview.port, '/questions', { host: hostFor('feature-hero', preview.port) });
    assert.equal(page.status, 503);
    assertProtected(page, '503 page');

    const cold = await listen(store, { channel: 'preview', defaultBranch: 'main' });
    try {
      store.injectFault({ op: 'get', key, when: 'before', kind: 'unavailable', times: 1 });
      const asset = await request(cold.port, `/code/${cd.b}/styles/styles.css`, { host: hostFor('feature-hero', cold.port) });
      assert.equal(asset.status, 503);
      assertProtected(asset, '503 asset');
      assert.equal((await request(cold.port, `/code/${cd.b}/styles/styles.css`, { host: hostFor('feature-hero', cold.port) })).status, 200);
    } finally {
      store.clearFaults();
      await cold.close();
    }
  });
});
