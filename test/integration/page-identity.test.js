// Page identity on full HTML pages: the composed page sends the same `X-Page-Id` and `Content-Language`
// as its `.plain.html` body, on 200, HEAD and 304, on live, preview and a branch host. Memory store, real
// publisher, real origin.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createWorkspace } from './helpers.js';

const TOKEN = 'preview-token-for-page-identity-tests-0123456';
const AUTH = { authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
const IDENTITY = ['x-page-id', 'content-language'];

function request(port, pathname, { method = 'GET', host = `127.0.0.1:${port}`, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port, path: pathname, method, headers: { host, ...headers } };
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function listen(store, options) {
  const server = await startOrigin({ store, site: 'test', port: 0, log() {}, ...options });
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

function identityOf(response) {
  return Object.fromEntries(IDENTITY.map((name) => [name, response.headers[name]]));
}

async function publishedSite() {
  const workspace = await createWorkspace();
  await workspace.replace('content/help.md', 'path: /help\n', 'path: /help\nlang: ru\n');
  await workspace.commit('help in Russian');
  const store = createMemoryStore();
  const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
  const publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
  const branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
  const results = [
    await publisher.init({ requestedBy: 'test' }),
    await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' }),
    await publisher.preview({ requestedBy: 'test' }),
    await branches.bootstrap({ requestedBy: 'test' }),
  ];
  for (const result of results) {
    assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  }
  return { workspace, store, publisher, branches };
}

describe('page identity on full HTML pages', () => {
  let site;
  let live;
  let preview;
  const get = (pathname, options) => request(live.port, pathname, options);
  const pget = (pathname, options = {}) =>
    request(preview.port, pathname, { ...options, headers: { ...AUTH, ...options.headers } });

  before(async () => {
    site = await publishedSite();
    live = await listen(site.store, { channel: 'live' });
    preview = await listen(site.store, { channel: 'preview', authToken: TOKEN, defaultBranch: 'main' });
  });

  after(async () => {
    site?.publisher.close();
    site?.branches.close();
    await live?.close();
    await preview?.close();
    await site?.workspace.remove();
  });

  test('live: the page and its plain body name the same page and language', async () => {
    const help = await get('/help');
    assert.equal(help.status, 200);
    assert.match(help.headers['x-page-id'], /\S/);
    assert.equal(help.headers['content-language'], 'ru');
    assert.deepEqual(identityOf(help), identityOf(await get('/help.plain.html')));
    const questions = await get('/questions');
    assert.equal(questions.headers['content-language'], undefined, 'no authored lang: no header');
    assert.match(questions.text, /<html lang="en"/, 'the shell fallback is not an authored language');
    assert.deepEqual(identityOf(questions), identityOf(await get('/questions.plain.html')));
    assert.notEqual(help.headers['x-page-id'], questions.headers['x-page-id']);
  });

  test('HEAD and 304 carry the identity of the 200; the ETag is unchanged in kind', async () => {
    const page = await get('/help');
    assert.match(page.headers.etag, /^"h1-[0-9a-f]{64}"$/);
    assert.deepEqual(identityOf(await get('/help', { method: 'HEAD' })), identityOf(page));
    for (const method of ['GET', 'HEAD']) {
      const again = await get('/help', { method, headers: { 'if-none-match': page.headers.etag } });
      assert.equal(again.status, 304, method);
      assert.deepEqual(identityOf(again), identityOf(page), method);
    }
  });

  test('no identity on a page that is not served', async () => {
    const miss = await get('/nope');
    assert.equal(miss.status, 404);
    for (const name of IDENTITY) assert.equal(miss.headers[name], undefined, name);
    const refused = await request(preview.port, '/help');
    assert.equal(refused.status, 401);
    for (const name of IDENTITY) assert.equal(refused.headers[name], undefined, name);
  });

  test('preview and a branch host: the same identity as their plain bodies', async () => {
    const mainHost = `${branchLabel('main')}.localhost:${preview.port}`;
    for (const host of [undefined, mainHost]) {
      const page = await pget('/help', { host });
      assert.equal(page.status, 200, host);
      assert.equal(page.headers['content-language'], 'ru', host);
      assert.deepEqual(identityOf(page), identityOf(await pget('/help.plain.html', { host })), host);
      const again = await pget('/help', { host, headers: { 'if-none-match': page.headers.etag } });
      assert.equal(again.status, 304, host);
      assert.deepEqual(identityOf(again), identityOf(page), host);
    }
  });
});
