// Preview Markdown URLs: `<page>.md` on the
// protected preview listener serves the pinned Markdown artifact of the content
// release refs/preview.json selects. Memory store, real publisher, real origin.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createBranchManager, branchLabel } from '../../dist/branches/index.js';
import { startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { canonicalBytes, digestBytes, digestRecord, hexOf } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createWorkspace } from './helpers.js';

const TOKEN = 'preview-token-for-markdown-tests-0123456789';
const AUTH = { authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };

// node:http so the Host header and raw (unnormalised) paths are sent as given.
function request(port, pathname, { method = 'GET', host = `127.0.0.1:${port}`, headers = AUTH } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks), text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function listen(store, options) {
  const server = await startOrigin({ store, site: 'test', port: 0, log() {}, ...options });
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function readJson(store, key) {
  const result = await store.get(key);
  assert.equal(result.status, 'ok', key);
  return JSON.parse(result.body.toString('utf8'));
}

async function previewState(store) {
  const ref = await readJson(store, 'refs/preview.json');
  const sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  const cr = await readJson(store, `preview/content-releases/${sr.content_release}.json`);
  return { ref, sr, cr };
}

// Writes a preview content release derived from the current one (`edit` changes its
// entries) and moves refs/preview.json to it: an "old" or damaged release for the tests.
async function craftPreview(store, edit) {
  const { ref, sr, cr } = await previewState(store);
  const entries = structuredClone(cr.entries);
  edit(entries);
  const record = { ...cr, entries };
  const crId = `cr_${hexOf(digestRecord(record))}`;
  await store.putCreateOnly(`preview/content-releases/${crId}.json`, canonicalBytes(record), 'application/json');
  const srId = `sr_${randomBytes(16).toString('hex')}`;
  await store.putCreateOnly(`preview/site-releases/${srId}.json`, canonicalBytes({ ...sr, content_release: crId, parent: ref.site_release }), 'application/json');
  const current = await store.get('refs/preview.json');
  const result = await store.putIfMatch('refs/preview.json', canonicalBytes({ ...ref, generation: ref.generation + 1, site_release: srId }), current.token, 'application/json');
  assert.equal(result.status, 'ok');
  return srId;
}

const SCRIPT_PAGE = `---
id: help
path: /help
title: Help
---

# Help

\`\`\`html
<script>alert("not executed")</script>
\`\`\`

\`\`\`component
name: hero
title: We are here to help
\`\`\`
`;

describe('preview Markdown URLs', () => {
  let workspace;
  let store;
  let publisher;
  let branches;
  let live;
  let preview;
  let open; // preview listener without a token

  before(async () => {
    workspace = await createWorkspace();
    store = createMemoryStore();
    const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
    publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
    for (const result of [
      await publisher.init({ requestedBy: 'test' }),
      await publisher.publish({ pages: ['home', 'questions'], requestedBy: 'test' }),
    ]) assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
    await workspace.write('content/help.md', SCRIPT_PAGE);
    await workspace.replace('content/questions.md', 'Can I study offline?', 'Draft - can I study on the train?');
    const full = await publisher.preview({ requestedBy: 'test' });
    assert.equal(full.state, 'done', JSON.stringify(full));
    live = await listen(store, { channel: 'live' });
    preview = await listen(store, { channel: 'preview', authToken: TOKEN, defaultBranch: 'main' });
    open = await listen(store, { channel: 'preview', defaultBranch: 'main' });
  });

  after(async () => {
    publisher?.close();
    branches?.close();
    await live?.close();
    await preview?.close();
    await open?.close();
    await workspace?.remove();
  });

  test('every prepared page serves its exact pinned Markdown with the source-view headers', async () => {
    const { ref, cr } = await previewState(store);
    for (const [url, file, pagePath] of [['/questions.md', 'content/questions.md', '/questions'], ['/help.md', 'content/help.md', '/help'], ['/index.md', 'content/index.md', '/']]) {
      const res = await request(preview.port, url);
      assert.equal(res.status, 200, url);
      assert.deepEqual(res.bytes, Buffer.from(await workspace.read(file)), `${url}: byte-identical to the captured source`);
      assert.equal(res.headers['content-type'], 'text/markdown; charset=utf-8');
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['cache-control'], 'no-store, private');
      assert.equal(res.headers['x-robots-tag'], 'noindex');
      assert.equal(res.headers['content-security-policy'], "default-src 'none'; sandbox");
      assert.equal(res.headers['x-preview-release'], ref.site_release);
      assert.equal(res.headers['etag'], `"md-${hexOf(cr.entries[pagePath].markdown)}"`);
      assert.equal(cr.entries[pagePath].markdown, digestBytes(res.bytes));
      assert.equal(Number(res.headers['content-length']), res.bytes.length);
    }
  });

  test('literal <script> is delivered as Markdown text, never as HTML', async () => {
    const res = await request(preview.port, '/help.md');
    assert.ok(res.text.includes('<script>alert("not executed")</script>'));
    assert.match(res.headers['content-type'], /^text\/markdown/);
    assert.doesNotMatch(res.text, /<!doctype html>/i);
  });

  test('HEAD has the same status and headers and no body; 304 on the representation ETag', async () => {
    const get = await request(preview.port, '/questions.md');
    const head = await request(preview.port, '/questions.md', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.bytes.length, 0);
    for (const name of ['content-type', 'content-length', 'etag', 'cache-control', 'x-content-type-options', 'x-preview-release']) assert.equal(head.headers[name], get.headers[name], name);
    const again = await request(preview.port, '/questions.md', { headers: { ...AUTH, 'if-none-match': get.headers.etag } });
    assert.equal(again.status, 304);
    assert.equal(again.headers['cache-control'], 'no-store, private');
    const missing = await request(preview.port, '/nope.md', { method: 'HEAD' });
    assert.equal(missing.status, 404);
    assert.equal(missing.bytes.length, 0);
  });

  test('other methods are refused consistently', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const res = await request(preview.port, '/questions.md', { method });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.allow, 'GET, HEAD');
    }
  });

  test('anonymous or wrong credentials never reach the Markdown, whatever the URL form', async () => {
    const wrong = { authorization: `Basic ${Buffer.from('preview:wrong-token').toString('base64')}` };
    for (const url of ['/questions.md', '/questions.md?x=1', '/questions%2Emd', '/index.md', '/./questions.md', '/questions.md#x', '/code/../questions.md']) {
      for (const headers of [{}, wrong, { authorization: `Bearer ${TOKEN}` }]) {
        const res = await request(preview.port, url, { headers });
        assert.equal(res.status, 401, `${url} ${JSON.stringify(headers)}`);
        assert.doesNotMatch(res.text, /Draft - can I study/);
      }
      const head = await request(preview.port, url, { method: 'HEAD', headers: {} });
      assert.equal(head.status, 401);
    }
  });

  test('query strings are ignored; encoded, traversal, case and non-page forms are not mapped', async () => {
    assert.equal((await request(preview.port, '/questions.md?raw=1&path=/help')).status, 200);
    for (const url of ['/questions%2Emd', '/questions%2emd', '/%71uestions.md', '/questions.MD', '/QUESTIONS.md', '/questions.md/', '/questions/.md', '/.md', '/questions.html.md',
      '/./questions.md', '/x/../questions.md', '/questions\\.md', '/media/questions.md', '/code/questions.md', '/_preview/questions.md', '/components/hero.md', '/nope.md', '/index.md.md']) {
      const res = await request(preview.port, url);
      assert.equal(res.status, 404, url);
      assert.notEqual(res.headers['content-type'], 'text/markdown; charset=utf-8', url);
      assert.equal(res.headers['cache-control'], 'no-store, private', url);
    }
  });

  test('CSS/JS/media and HTML routes are unaffected; HTML delivery reads no Markdown artifact', async () => {
    const page = await request(preview.port, '/questions');
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /^text\/html/);
    const urls = [...new Set([...page.text.matchAll(/(?:src|href)="(\/(?:code|media)\/[^"]+)"/g)].map((m) => m[1]))];
    assert.ok(urls.length > 0);
    for (const url of urls) assert.equal((await request(preview.port, url)).status, 200, url);
    const home = await request(preview.port, '/');
    for (const url of [...home.text.matchAll(/(?:src)="(\/media\/[^"]+)"/g)].map((m) => m[1])) assert.equal((await request(preview.port, url)).status, 200, url);
    const mark = store.log.length;
    for (const url of ['/questions', '/help', '/']) assert.equal((await request(open.port, url)).status, 200);
    assert.deepEqual(store.log.slice(mark).filter(([, key]) => key.includes('markdown/')), [], 'no Markdown reads for HTML');
  });

  test('the live listener has no .md route and live storage has no Markdown', async () => {
    for (const url of ['/questions.md', '/index.md', '/help.md']) {
      const res = await request(live.port, url, { headers: {} });
      assert.equal(res.status, 404, url);
      assert.match(res.headers['content-type'], /^text\/html/);
    }
    assert.deepEqual(store.keys().filter((key) => key.startsWith('markdown/') || key.includes('/markdown/') && !key.startsWith('preview/')), []);
    const liveRef = await readJson(store, 'refs/live.json');
    const liveCr = await readJson(store, `content-releases/${(await readJson(store, `site-releases/${liveRef.site_release}.json`)).content_release}.json`);
    for (const entry of Object.values(liveCr.entries)) assert.equal(entry.markdown, undefined);
  });

  test('the Markdown stays pinned when the source changes; updating the preview advances HTML and Markdown together', async () => {
    const before = await request(preview.port, '/questions.md');
    const html = await request(preview.port, '/questions');
    await workspace.replace('content/questions.md', 'Draft - can I study on the train?', 'Draft two - on the bus?');
    const pinned = await request(preview.port, '/questions.md');
    assert.deepEqual(pinned.bytes, before.bytes, 'unchanged until the preview is updated');
    assert.equal((await publisher.preview({ pages: ['questions'], requestedBy: 'test' })).state, 'done');
    const after1 = await request(preview.port, '/questions.md');
    const html1 = await request(preview.port, '/questions');
    assert.ok(after1.text.includes('Draft two - on the bus?'));
    assert.notEqual(after1.headers.etag, before.headers.etag);
    assert.notEqual(html1.headers.etag, html.headers.etag);
    assert.ok(html1.text.includes('Draft two - on the bus?'));
    assert.equal(after1.headers['x-preview-release'], html1.headers['x-preview-release']);
  });

  test('a selected update of another page keeps the Markdown of kept entries and of matching copies of live', async () => {
    const q = await request(preview.port, '/questions.md');
    const home = await request(preview.port, '/index.md');
    await workspace.replace('content/help.md', 'We are here to help', 'We are always here to help');
    assert.equal((await publisher.preview({ pages: ['help'], requestedBy: 'test' })).state, 'done');
    const { cr } = await previewState(store);
    const q2 = await request(preview.port, '/questions.md');
    assert.equal(q2.status, 200, 'kept unpublished edit keeps its Markdown');
    assert.deepEqual(q2.bytes, q.bytes);
    const home2 = await request(preview.port, '/index.md');
    assert.equal(home2.status, 200, 'copy of live inherits the Markdown of the matching base entry');
    assert.deepEqual(home2.bytes, home.bytes);
    assert.ok(cr.entries['/'].media.every((key) => /^media\/[0-9a-f]{64}\./.test(key)), 'shared media keys');
    assert.ok((await request(preview.port, '/help.md')).text.includes('We are always here to help'));
  });

  test('publishing one page puts no Markdown on live; the next update keeps that page’s Markdown via the matching source digest', async () => {
    const help = await request(preview.port, '/help.md');
    const { ref } = await previewState(store);
    const published = await publisher.publish({ pages: ['help'], requestedBy: 'test', expect: { preview: ref.site_release } });
    assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
    assert.deepEqual(store.keys().filter((key) => /^markdown\//.test(key)), []);
    const liveHelp = await request(live.port, '/help.md', { headers: {} });
    assert.equal(liveHelp.status, 404);
    // help is now a copy of live in the next selected update of another page.
    await workspace.replace('content/questions.md', 'Draft two - on the bus?', 'Draft three');
    assert.equal((await publisher.preview({ pages: ['questions'], requestedBy: 'test' })).state, 'done');
    const help2 = await request(preview.port, '/help.md');
    assert.equal(help2.status, 200);
    assert.deepEqual(help2.bytes, help.bytes);
  });

  test('branch hosts serve the same preview release; unknown branch hosts get the protected 404', async () => {
    assert.ok(['committed', 'done'].includes((await branches.bootstrap({ requestedBy: 'test' })).state));
    const host = `${branchLabel('main')}.localhost:${preview.port}`;
    const plain = await request(preview.port, '/questions.md');
    const branch = await request(preview.port, '/questions.md', { host });
    assert.equal(branch.status, 200);
    assert.deepEqual(branch.bytes, plain.bytes);
    assert.equal(branch.headers['x-preview-branch'], 'main');
    assert.equal(branch.headers['x-preview-release'], undefined, 'a bare release means the plain host pair');
    for (const other of [`${branchLabel('never-selected')}.localhost:${preview.port}`, 'not-a-label.localhost', 'feature-hero--00000000.localhost']) {
      const res = await request(preview.port, '/questions.md', { host: other });
      assert.equal(res.status, 404, other);
      assert.notEqual(res.headers['content-type'], 'text/markdown; charset=utf-8');
    }
    assert.equal((await request(preview.port, '/questions.md', { host, headers: {} })).status, 401);
  });

  test('/index.md is refused as ambiguous when a real /index page exists too', async () => {
    await craftPreview(store, (entries) => {
      entries['/index'] = { ...entries['/help'], page_id: 'index-page' };
    });
    const res = await request(preview.port, '/index.md');
    assert.equal(res.status, 409);
    assert.equal(res.headers['x-markdown-unavailable'], 'ambiguous');
    assert.match(res.headers['content-type'], /^text\/plain/);
  });

  test('an old release without Markdown artifacts still serves HTML; .md is the documented unavailable response', async () => {
    const srId = await craftPreview(store, (entries) => {
      delete entries['/index'];
      for (const entry of Object.values(entries)) delete entry.markdown;
    });
    assert.equal((await request(preview.port, '/questions')).status, 200);
    const res = await request(preview.port, '/questions.md');
    assert.equal(res.status, 404);
    assert.equal(res.headers['x-markdown-unavailable'], 'not-in-release');
    assert.match(res.headers['content-type'], /^text\/plain/);
    assert.ok(res.text.includes(srId));
    assert.ok(!res.text.includes('Draft'), 'no source content');
  });

  test('a missing, corrupt or malformed artifact is a no-store 503, never a guess', async () => {
    const bogus = `sha256:${'ab'.repeat(32)}`;
    await craftPreview(store, (entries) => {
      entries['/questions'].markdown = bogus; // no such object
    });
    assert.equal((await request(preview.port, '/questions.md')).status, 503);
    await store.putCreateOnly(`preview/markdown/sha256/${'cd'.repeat(32)}`, Buffer.from('tampered'), 'text/markdown; charset=utf-8');
    await craftPreview(store, (entries) => {
      entries['/questions'].markdown = `sha256:${'cd'.repeat(32)}`; // bytes do not match the address
    });
    const corrupt = await request(preview.port, '/questions.md');
    assert.equal(corrupt.status, 503);
    assert.equal(corrupt.headers['cache-control'], 'no-store, private');
    assert.ok(!corrupt.text.includes('tampered'));
    await craftPreview(store, (entries) => {
      entries['/questions'].markdown = '../../refs/live.json';
    });
    assert.equal((await request(preview.port, '/questions.md')).status, 503);
  });
});
