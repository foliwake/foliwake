// Plain HTML URLs: `<page>.plain.html` on the live and
// preview listeners answers the page's stored body blob without the shell. Memory store,
// real publisher, real origin.
import { codeReleaseId } from '@foliwake/versioned-repository/foliwake-records';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { ifNoneMatchHits, plainPagePath, startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { canonicalBytes, digestBytes, digestRecord, hexOf } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createWorkspace } from './helpers.js';

const TOKEN = 'preview-token-for-plain-html-tests-0123456789';
const AUTH = { authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
const CSP = "default-src 'none'; img-src 'self'; sandbox";
const REV = (n) => `git:${String(n).repeat(40).slice(0, 40)}`;

// node:http so the Host header and raw (unnormalised) paths are sent as given.
function request(port, pathname, { method = 'GET', host = `127.0.0.1:${port}`, headers = {} } = {}) {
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

const PREFIX = { live: '', preview: 'preview/' };

async function channelState(store, channel) {
  const ref = await readJson(store, `refs/${channel}.json`);
  const sr = await readJson(store, `${PREFIX[channel]}site-releases/${ref.site_release}.json`);
  const cr = await readJson(store, `${PREFIX[channel]}content-releases/${sr.content_release}.json`);
  return { ref, sr, cr };
}

// The stored body blob of a page in the channel's current release.
async function storedBody(store, channel, pagePath) {
  const { cr } = await channelState(store, channel);
  const result = await store.get(`${PREFIX[channel]}blobs/sha256/${hexOf(cr.entries[pagePath].body)}`);
  assert.equal(result.status, 'ok');
  return { bytes: result.body, entry: cr.entries[pagePath], cr };
}

// Writes a release derived from the channel's current one (`edit` changes its entries,
// `record` its content release fields) and moves the channel ref to it.
async function craft(store, channel, edit, { record = {}, site = {} } = {}) {
  const { ref, sr, cr } = await channelState(store, channel);
  const entries = structuredClone(cr.entries);
  edit(entries);
  const content = { ...cr, ...record, entries };
  const crId = `cr_${hexOf(digestRecord(content))}`;
  await store.putCreateOnly(`${PREFIX[channel]}content-releases/${crId}.json`, canonicalBytes(content), 'application/json');
  const srId = `sr_${randomBytes(16).toString('hex')}`;
  await store.putCreateOnly(`${PREFIX[channel]}site-releases/${srId}.json`, canonicalBytes({ ...sr, ...site, content_release: crId, parent: ref.site_release }), 'application/json');
  const current = await store.get(`refs/${channel}.json`);
  const result = await store.putIfMatch(`refs/${channel}.json`, canonicalBytes({ ...ref, generation: ref.generation + 1, site_release: srId }), current.token, 'application/json');
  assert.equal(result.status, 'ok');
  return srId;
}

describe('plain HTML URL helpers', () => {
  test('plainPagePath maps page paths only', () => {
    assert.equal(plainPagePath('/questions.plain.html'), '/questions');
    assert.equal(plainPagePath('/a/b-c.plain.html'), '/a/b-c');
    assert.equal(plainPagePath('/a/b_c.plain.html'), '/a/b_c');
    for (const url of ['/a__b.plain.html', '/_a.plain.html', '/a_.plain.html']) assert.equal(plainPagePath(url), null, url);
    assert.equal(plainPagePath('/index.plain.html'), '/index');
    for (const url of ['/.plain.html', '/a.b.plain.html', '/questions.html', '/questions.plain.htm', '/Questions.plain.html', '/questions/.plain.html', '/questions.plain.html/', '/plain.html', '/a--b.plain.html', '/a.plain.html.plain.html']) {
      assert.equal(plainPagePath(url), null, url);
    }
  });

  test('If-None-Match follows RFC 9110 §13.1.2 (weak comparison, *, lists)', () => {
    const etag = '"p1-abc"';
    assert.equal(ifNoneMatchHits(undefined, etag), false);
    assert.equal(ifNoneMatchHits('"p1-abc"', etag), true);
    assert.equal(ifNoneMatchHits('W/"p1-abc"', etag), true, 'weak comparison');
    assert.equal(ifNoneMatchHits(' * ', etag), true);
    assert.equal(ifNoneMatchHits('"x", W/"p1-abc"', etag), true);
    assert.equal(ifNoneMatchHits('"x",,"p1-abc" ,', etag), true, 'empty list elements');
    assert.equal(ifNoneMatchHits(', , "p1-abc"', etag), true, 'empty elements with whitespace (RFC 9110 §5.6.1.2)'); // oss-scan: allow RFC 9110 section number
    assert.equal(ifNoneMatchHits('"x", , , "p1-abc"', etag), true);
    assert.equal(ifNoneMatchHits('\t"x" ,\t"p1-abc"\t', etag), true);
    assert.equal(ifNoneMatchHits('"a,b", "p1-abc"', etag), true, 'a comma inside a tag');
    assert.equal(ifNoneMatchHits('"a,b"', '"a"'), false);
    assert.equal(ifNoneMatchHits('"p1-ABC"', etag), false);
    assert.equal(ifNoneMatchHits('p1-abc', etag), false, 'unquoted is malformed');
    assert.equal(ifNoneMatchHits('"x", *', etag), false, '* only as the whole field');
    assert.equal(ifNoneMatchHits('w/"p1-abc"', etag), false, 'W/ is case-sensitive');
    assert.equal(ifNoneMatchHits('"p1-abc', etag), false);
  });
});

describe('plain HTML URLs', () => {
  let workspace;
  let store;
  let publisher;
  let branches;
  let live;
  let preview;
  let empty; // a live listener on a store with no reference yet
  const get = (pathname, options) => request(live.port, pathname, options);
  const pget = (pathname, options = {}) => request(preview.port, pathname, { ...options, headers: { ...AUTH, ...options.headers } });

  before(async () => {
    workspace = await createWorkspace();
    await workspace.replace('content/help.md', 'path: /help\n', 'path: /help\nlang: ru\n');
    await workspace.commit('help in Russian');
    store = createMemoryStore();
    const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
    publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
    for (const result of [
      await publisher.init({ requestedBy: 'test' }),
      await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' }),
    ]) assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
    await workspace.replace('content/questions.md', 'Can I study offline?', 'Draft - can I study on the train?');
    assert.equal((await publisher.preview({ requestedBy: 'test' })).state, 'done');
    live = await listen(store, { channel: 'live' });
    preview = await listen(store, { channel: 'preview', authToken: TOKEN, defaultBranch: 'main' });
    empty = await listen(createMemoryStore(), { channel: 'live' });
  });

  after(async () => {
    publisher?.close();
    branches?.close();
    await live?.close();
    await preview?.close();
    await empty?.close();
    await workspace?.remove();
  });

  test('live: the body is the stored body blob, byte for byte, with the plain headers', async () => {
    const { ref } = await channelState(store, 'live');
    for (const pagePath of ['/questions', '/help']) {
      const { bytes, entry, cr } = await storedBody(store, 'live', pagePath);
      const res = await get(`${pagePath}.plain.html`);
      assert.equal(res.status, 200, pagePath);
      assert.deepEqual(res.bytes, bytes, `${pagePath}: the body blob, not <main> text`);
      assert.equal(digestBytes(res.bytes), entry.body);
      assert.doesNotMatch(res.text, /<!doctype|<html|<head|<main|<script|<link|\/code\//i);
      const page = await get(pagePath);
      assert.ok(page.text.includes(`<main>\n${res.text}\n</main>`), 'the page wraps exactly these bytes');
      assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(res.headers['cache-control'], 'public, max-age=0');
      assert.equal(res.headers['cdn-cache-control'], 'max-age=300, stale-if-error=86400');
      assert.match(res.headers.etag, /^"p2-[0-9a-f]{64}"$/);
      assert.notEqual(res.headers.etag, page.headers.etag);
      assert.match(res.headers['cache-tag'], new RegExp(`^fw:test:mutable,fw:test:p:[0-9a-f]{40},fw:test:page:${entry.page_id}$`));
      assert.equal(res.headers['x-site-generation'], String(ref.generation));
      assert.equal(res.headers['x-html-contract'], String(cr.html_contract));
      assert.equal(res.headers['x-page-id'], entry.page_id);
      assert.equal(res.headers['x-robots-tag'], 'noindex');
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['content-security-policy'], CSP);
      assert.equal(Number(res.headers['content-length']), bytes.length);
      assert.equal(res.headers['x-preview-release'], undefined);
    }
  });

  test('Content-Language is the authored lang only (no shell fallback)', async () => {
    assert.equal((await get('/help.plain.html')).headers['content-language'], 'ru');
    assert.equal((await get('/questions.plain.html')).headers['content-language'], undefined);
    assert.match((await get('/questions')).text, /<html lang="en"/, 'the full page falls back to the shell');
  });

  test('HEAD: same status and headers, Content-Length included, no body; other methods 405', async () => {
    const res = await get('/questions.plain.html');
    const head = await get('/questions.plain.html', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.bytes.length, 0);
    for (const name of ['content-type', 'content-length', 'etag', 'cache-control', 'cdn-cache-control', 'cache-tag', 'x-page-id', 'content-security-policy', 'x-robots-tag']) {
      assert.equal(head.headers[name], res.headers[name], name);
    }
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const refused = await get('/questions.plain.html', { method });
      assert.equal(refused.status, 405, method);
      assert.equal(refused.headers.allow, 'GET, HEAD');
    }
  });

  test('conditional requests: exact, weak, *, list → 304 with the 200 headers; others → 200', async () => {
    const res = await get('/questions.plain.html');
    const { etag } = res.headers;
    for (const value of [etag, `W/${etag}`, '*', `"nope", ${etag}`, `W/"nope",W/${etag}`]) {
      for (const method of ['GET', 'HEAD']) {
        const again = await get('/questions.plain.html', { method, headers: { 'if-none-match': value } });
        assert.equal(again.status, 304, `${method} ${value}`);
        assert.equal(again.bytes.length, 0);
        for (const name of ['etag', 'cache-control', 'cdn-cache-control', 'cache-tag', 'x-page-id', 'x-html-contract', 'x-robots-tag', 'x-content-type-options', 'content-security-policy', 'x-site-generation']) {
          assert.equal(again.headers[name], res.headers[name], `${value}: ${name}`);
        }
      }
    }
    for (const value of ['"nope"', etag.replace('p2-', 'h1-'), 'garbage']) {
      assert.equal((await get('/questions.plain.html', { headers: { 'if-none-match': value } })).status, 200, value);
    }
    // A * on a missing page is not a 304.
    assert.equal((await get('/nope.plain.html', { headers: { 'if-none-match': '*' } })).status, 404);
  });

  test('query strings are ignored; invalid and asset paths are not mapped', async () => {
    const res = await get('/questions.plain.html');
    const query = await get('/questions.plain.html?x=1&y=/help');
    assert.equal(query.status, 200);
    assert.deepEqual(query.bytes, res.bytes);
    for (const url of ['/a.b.plain.html', '/.plain.html', '/questions%2Eplain.html', '/questions.plain%2Ehtml', '/questions.PLAIN.html', '/questions.plain.html/', '/./questions.plain.html', '/x/../questions.plain.html', '/questions.html']) {
      const miss = await get(url);
      assert.equal(miss.status, 404, url);
      assert.equal(miss.headers['x-page-id'], undefined, url);
      assert.doesNotMatch(miss.text, /Can I study/, url);
    }
    // Asset routes keep precedence: a code file named *.plain.html stays a code file (404: not declared).
    const html = (await get('/questions')).text;
    const cdId = /\/code\/(cd_[0-9a-f]+)\//.exec(html)[1];
    const code = await get(`/code/${cdId}/questions.plain.html`);
    assert.equal(code.status, 404);
    assert.equal(code.headers['cache-control'], 'no-store');
    assert.equal((await get('/media/questions.plain.html')).headers['cache-control'], 'no-store');
  });

  test('a missing page is the live page 404 (negative-cacheable); no reference yet is 404 no-store', async () => {
    const miss = await get('/nope.plain.html');
    assert.equal(miss.status, 404);
    assert.equal(miss.headers['cdn-cache-control'], 'max-age=60');
    assert.equal(miss.headers['cache-control'], 'public, max-age=0');
    const none = await request(empty.port, '/questions.plain.html');
    assert.equal(none.status, 404);
    assert.equal(none.headers['cache-control'], 'no-store');
  });

  test('/index.plain.html is the root page body', async () => {
    const { bytes } = await storedBody(store, 'live', '/');
    const res = await get('/index.plain.html');
    assert.equal(res.status, 200);
    assert.deepEqual(res.bytes, bytes);
  });

  test('preview: auth, no-store, preview content, X-Preview-Release; live keeps live content', async () => {
    for (const headers of [{}, { authorization: `Basic ${Buffer.from('preview:wrong').toString('base64')}` }]) {
      const res = await request(preview.port, '/questions.plain.html', { headers });
      assert.equal(res.status, 401);
      assert.doesNotMatch(res.text, /Draft/);
    }
    const { ref } = await channelState(store, 'preview');
    const { bytes, entry } = await storedBody(store, 'preview', '/questions');
    const res = await pget('/questions.plain.html');
    assert.equal(res.status, 200);
    assert.deepEqual(res.bytes, bytes);
    assert.match(res.text, /Draft - can I study on the train\?/);
    assert.equal(res.headers['cache-control'], 'no-store, private');
    assert.equal(res.headers['cdn-cache-control'], undefined);
    assert.equal(res.headers['cache-tag'], undefined);
    assert.equal(res.headers['x-robots-tag'], 'noindex');
    assert.equal(res.headers['content-security-policy'], CSP);
    assert.equal(res.headers['x-preview-release'], ref.site_release);
    assert.equal(res.headers['x-page-id'], entry.page_id);
    assert.notEqual(res.headers.etag, (await get('/questions.plain.html')).headers.etag, 'env is part of the ETag');
    assert.doesNotMatch((await get('/questions.plain.html')).text, /Draft/);
    const again = await pget('/questions.plain.html', { headers: { 'if-none-match': res.headers.etag } });
    assert.equal(again.status, 304);
    assert.equal(again.headers['cache-control'], 'no-store, private');
    const miss = await pget('/nope.plain.html');
    assert.equal(miss.status, 404);
    assert.equal(miss.headers['cache-control'], 'no-store, private');
  });

  test('branch hosts: existing (label and readable name), unknown, retired after a success (no cached positive)', async () => {
    assert.ok(['committed', 'done'].includes((await branches.bootstrap({ requestedBy: 'test' })).state));
    const plain = await pget('/questions.plain.html');
    const mainHost = `${branchLabel('main')}.localhost:${preview.port}`;
    const branch = await pget('/questions.plain.html', { host: mainHost });
    assert.equal(branch.status, 200);
    assert.deepEqual(branch.bytes, plain.bytes, 'content still from refs/preview.json');
    assert.equal(branch.headers.etag, plain.headers.etag);
    assert.equal(branch.headers['x-preview-branch'], 'main');
    assert.equal(branch.headers['x-preview-branch-label'], branchLabel('main'));
    assert.equal(branch.headers['x-preview-release'], undefined, 'a bare release means the plain host pair');
    assert.equal((await request(preview.port, '/questions.plain.html', { host: mainHost })).status, 401);

    const cdId = (await channelState(store, 'live')).sr.code_release;
    const selected = await branches.select({ branch: 'feature/hero', codeRelease: cdId, sourceRevision: REV(1), requestedBy: 'test' });
    assert.equal(selected.state, 'done', JSON.stringify(selected));
    assert.equal(selected.host, 'feature-hero');
    const readable = await pget('/questions.plain.html', { host: `feature-hero.localhost:${preview.port}` });
    assert.equal(readable.status, 200);
    assert.deepEqual(readable.bytes, plain.bytes);
    assert.equal(readable.headers['x-preview-branch'], 'feature/hero');
    assert.equal(readable.headers['x-preview-branch-host'], 'feature-hero');

    for (const other of [`${branchLabel('never-selected')}.localhost`, 'not-a-label.localhost', 'feature-hero--00000000.localhost']) {
      const res = await pget('/questions.plain.html', { host: other });
      assert.equal(res.status, 404, other);
      assert.equal(res.headers['x-page-id'], undefined, other);
      assert.equal(res.headers['cache-control'], 'no-store, private');
    }

    const label = `${branchLabel('feature/hero')}.localhost:${preview.port}`;
    assert.equal((await pget('/questions.plain.html', { host: label })).status, 200);
    assert.equal((await branches.remove({ branch: 'feature/hero', requestedBy: 'test' })).state, 'done');
    const retired = await pget('/questions.plain.html', { host: label });
    assert.equal(retired.status, 404, 'retired after a successful request: the next one is 404');
    assert.equal(retired.headers['x-page-id'], undefined);
    assert.equal((await pget('/questions.plain.html', { host: `feature-hero.localhost:${preview.port}` })).status, 404);
  });

  test('a code-only release changes the ETag, not the body (plain/2); rollback serves the earlier body', async () => {
    const before = await get('/questions.plain.html');
    const pageBefore = await get('/questions');
    await workspace.write('styles/styles.css', `${await workspace.read('styles/styles.css')}\n/* code B */\n`);
    await workspace.commit('Code B');
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(prepared.state, 'done', JSON.stringify(prepared));
    assert.ok(['committed', 'done'].includes((await publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' })).state));
    const after = await get('/questions.plain.html');
    assert.notEqual(after.headers['x-site-generation'], before.headers['x-site-generation']);
    assert.notEqual(after.headers.etag, before.headers.etag, 'the code release is part of the ETag');
    assert.deepEqual(after.bytes, before.bytes);
    assert.notEqual((await get('/questions')).headers.etag, pageBefore.headers.etag, 'the page ETag does change');

    const { ref } = await channelState(store, 'live');
    assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: ['questions'], requestedBy: 'test' })).state));
    const published = await get('/questions.plain.html');
    assert.match(published.text, /Draft - can I study on the train\?/);
    assert.notEqual(published.headers.etag, before.headers.etag);
    const rolled = await publisher.rollback({ to: ref.site_release, requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(rolled.state), JSON.stringify(rolled));
    const back = await get('/questions.plain.html');
    assert.deepEqual(back.bytes, before.bytes);
    assert.equal(back.headers.etag, after.headers.etag, 'the release rolled back to: its body and its code');
  });

  test('preview: the body of a page whose full page is 409 (undeclared component) is served', async () => {
    await craft(store, 'preview', (entries) => {
      entries['/help'].metadata.components = [...entries['/help'].metadata.components, 'not-declared'];
    });
    assert.equal((await pget('/help')).status, 409);
    const res = await pget('/help.plain.html');
    assert.equal(res.status, 200);
    assert.deepEqual(res.bytes, (await storedBody(store, 'preview', '/help')).bytes);
  });

  test('root/index: all four presence combinations', async () => {
    const { bytes: root, entry: rootEntry } = await storedBody(store, 'live', '/');
    const helpEntry = (await channelState(store, 'live')).cr.entries['/help'];
    const helpBytes = (await storedBody(store, 'live', '/help')).bytes;
    // both
    await craft(store, 'live', (entries) => {
      entries['/index'] = { ...helpEntry, page_id: 'index-page' };
    });
    const both = await get('/index.plain.html');
    assert.equal(both.status, 409);
    assert.equal(both.headers['x-plain-unavailable'], 'ambiguous');
    assert.equal(both.headers['cache-control'], 'no-store');
    assert.equal(both.headers['cdn-cache-control'], undefined);
    // only /index
    await craft(store, 'live', (entries) => {
      delete entries['/'];
    });
    const index = await get('/index.plain.html');
    assert.equal(index.status, 200);
    assert.deepEqual(index.bytes, helpBytes);
    assert.equal(index.headers['x-page-id'], 'index-page');
    // neither
    await craft(store, 'live', (entries) => {
      delete entries['/index'];
    });
    const neither = await get('/index.plain.html');
    assert.equal(neither.status, 404);
    assert.equal(neither.headers['cdn-cache-control'], 'max-age=60');
    // only /
    await craft(store, 'live', (entries) => {
      entries['/'] = rootEntry;
    });
    const only = await get('/index.plain.html');
    assert.equal(only.status, 200);
    assert.deepEqual(only.bytes, root);
    assert.equal(only.headers['x-page-id'], rootEntry.page_id);
  });

  test('removing the authored lang changes the ETag (a 304 could not remove Content-Language)', async () => {
    const before = await get('/help.plain.html');
    assert.equal(before.headers['content-language'], 'ru');
    await craft(store, 'live', (entries) => {
      delete entries['/help'].metadata.lang;
    });
    const after = await get('/help.plain.html', { headers: { 'if-none-match': before.headers.etag } });
    assert.equal(after.status, 200);
    assert.equal(after.headers['content-language'], undefined);
    assert.notEqual(after.headers.etag, before.headers.etag);
    assert.equal(after.text, before.text, 'same body bytes');
  });

  test('image_cdn: a live body allows the recorded CDN origin for images (200 and 304); anything else is ignored', async () => {
    const cdn = 'https://media.example.test';
    await craft(store, 'live', (entries) => {
      entries['/questions'].metadata.image_cdn = cdn;
    });
    const res = await get('/questions.plain.html');
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-security-policy'], `default-src 'none'; img-src 'self' ${cdn}; sandbox`);
    const again = await get('/questions.plain.html', { headers: { 'if-none-match': res.headers.etag } });
    assert.equal(again.status, 304);
    assert.equal(again.headers['content-security-policy'], res.headers['content-security-policy'], 'the 304 carries the 200 policy');
    const head = await get('/questions.plain.html', { method: 'HEAD' });
    assert.equal(head.headers['content-security-policy'], res.headers['content-security-policy']);
    for (const bad of [
      'http://media.example.test',
      'https://media.example.test/images',
      'https://media.example.test:8443',
      'https://*.example.test',
      'https://user:pw@media.example.test',
      'https://192.0.2.1',
      "https://media.example.test; script-src 'unsafe-inline'",
      '*',
      42,
    ]) {
      await craft(store, 'live', (entries) => {
        entries['/questions'].metadata.image_cdn = bad;
      });
      assert.equal((await get('/questions.plain.html')).headers['content-security-policy'], CSP, JSON.stringify(bad));
    }
    await craft(store, 'live', (entries) => {
      delete entries['/questions'].metadata.image_cdn;
    });
    assert.equal((await get('/questions.plain.html')).headers['content-security-policy'], CSP);
  });

  test('a missing or corrupt body is a no-store 503, never a 304; a contract mismatch is a 500', async () => {
    const res = await get('/questions.plain.html');
    const bogus = `sha256:${'ab'.repeat(32)}`;
    await craft(store, 'live', (entries) => {
      entries['/questions'].body = bogus;
    });
    for (const headers of [{}, { 'if-none-match': '*' }, { 'if-none-match': res.headers.etag }]) {
      const missing = await get('/questions.plain.html', { headers });
      assert.equal(missing.status, 503, JSON.stringify(headers));
      assert.equal(missing.headers['cache-control'], 'no-store');
      assert.equal(missing.headers['retry-after'], '30');
    }
    await store.putCreateOnly(`blobs/sha256/${'cd'.repeat(32)}`, Buffer.from('tampered'), 'text/html; charset=utf-8');
    await craft(store, 'live', (entries) => {
      entries['/questions'].body = `sha256:${'cd'.repeat(32)}`;
    });
    const corrupt = await get('/questions.plain.html');
    assert.equal(corrupt.status, 503);
    assert.doesNotMatch(corrupt.text, /tampered/);
    store.injectFault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable', times: 1 });
    assert.equal((await get('/help.plain.html')).status, 503, 'store unavailable');
    store.clearFaults();

    await craft(store, 'live', () => {}, { record: { html_contract: 99 } });
    const mismatch = await get('/help.plain.html');
    assert.equal(mismatch.status, 500);
    assert.equal(mismatch.headers['cache-control'], 'no-store');
    // Preview also checks the pinned code release record.
    const { sr } = await channelState(store, 'preview');
    const cd = await readJson(store, `code-releases/${sr.code_release}.json`);
    const otherCd = codeReleaseId({ ...cd, html_contract: 99 });
    const record = canonicalBytes({ ...cd, html_contract: 99 });
    await store.putCreateOnly(`code-releases/${otherCd}.json`, record, 'application/json');
    await craft(store, 'preview', () => {}, { site: { code_release: otherCd } });
    assert.equal((await pget('/help.plain.html')).status, 500);
  });
});
