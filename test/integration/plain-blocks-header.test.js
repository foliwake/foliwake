// X-Foliwake-Blocks on `.plain.html` (releases-delivery.md, plain HTML URLs; content-components.md §8.1):
// a code release whose descriptor has `blocks` names it on every 200 and 304, live and preview (a branch
// host too); without the key there is no header. The ETag stays a function of the code release.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';

import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createWorkspace } from './helpers.js';

const TOKEN = 'preview-token-for-plain-blocks-header-0123456789';
const AUTH = { authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
const BLOCKS = { entry: 'scripts/blocks.js', contract: 2, eventPrefix: 'demo' };
const HEADER = 'entry="scripts/blocks.js", contract=2, prefix="demo"';
const REV = `git:${'1'.repeat(40)}`;
const done = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));

function request(port, pathname, { method = 'GET', host = `127.0.0.1:${port}`, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port, path: pathname, method, headers: { host, ...headers } };
    const req = http.request(options, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function listen(store, options) {
  const server = await startOrigin({ store, site: 'test', port: 0, log() {}, ...options });
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

// The 200 and the 304 of its own ETag carry the same X-Foliwake-Blocks (or both none).
async function assertBlocksHeader(send, url, expected) {
  const res = await send(url);
  assert.equal(res.status, 200, url);
  assert.equal(res.headers['x-foliwake-blocks'], expected, `200 ${url}`);
  const again = await send(url, { headers: { 'if-none-match': res.headers.etag } });
  assert.equal(again.status, 304, url);
  assert.equal(again.headers['x-foliwake-blocks'], expected, `304 ${url}`);
  return res;
}

describe('X-Foliwake-Blocks on plain URLs', () => {
  let workspace;
  let store;
  let publisher;
  let branches;
  let live;
  let preview;
  const get = (url, options = {}) => request(live.port, url, options);
  const pget = (url, options = {}) =>
    request(preview.port, url, { ...options, headers: { ...AUTH, ...options.headers } });

  async function codeWithBlocks() {
    const descriptor = JSON.parse(await workspace.read('components/components.json'));
    await workspace.write('components/components.json', JSON.stringify({ ...descriptor, blocks: BLOCKS }, null, 2));
    await workspace.write('scripts/blocks.js', 'export default {};\n');
    await workspace.commit('blocks entry');
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(prepared.state, 'done', JSON.stringify(prepared));
    return prepared.codeRelease;
  }

  before(async () => {
    workspace = await createWorkspace();
    store = createMemoryStore();
    const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
    publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
    done(await publisher.init({ requestedBy: 'test' }));
    done(await publisher.publish({ pages: ['home', 'questions'], requestedBy: 'test' }));
    done(await publisher.preview({ requestedBy: 'test' }));
    live = await listen(store, { channel: 'live' });
    preview = await listen(store, { channel: 'preview', authToken: TOKEN, defaultBranch: 'main' });
  });

  after(async () => {
    publisher?.close();
    branches?.close();
    await live?.close();
    await preview?.close();
    await workspace?.remove();
  });

  test('without "blocks" in the descriptor: no header, live and preview', async () => {
    await assertBlocksHeader(get, '/questions.plain.html', undefined);
    await assertBlocksHeader(pget, '/questions.plain.html', undefined);
  });

  test('live: a promoted code release with "blocks" names it on 200 and 304', async () => {
    const before = await get('/questions.plain.html');
    const code = await codeWithBlocks();
    done(await publisher.promoteCode({ codeRelease: code, requestedBy: 'test' }));
    const res = await assertBlocksHeader(get, '/questions.plain.html', HEADER);
    assert.equal(res.headers['x-code-release'], code);
    assert.notEqual(res.headers.etag, before.headers.etag, 'other code, other ETag');
    await assertBlocksHeader(get, '/index.plain.html', HEADER);
    const missing = await get('/nope.plain.html');
    assert.equal(missing.status, 404);
    assert.equal(missing.headers['x-foliwake-blocks'], undefined, 'only on a page answer');
  });

  test('preview branch host: the selected code release names its blocks entry', async () => {
    const code = (await publisher.prepareCode({ requestedBy: 'test' })).codeRelease;
    done(
      await branches.select({ branch: 'feature/blocks', codeRelease: code, sourceRevision: REV, requestedBy: 'test' }),
    );
    const host = `${branchLabel('feature/blocks')}.localhost:${preview.port}`;
    const send = (url, options = {}) =>
      request(preview.port, url, { ...options, host, headers: { ...AUTH, ...options.headers } });
    const res = await assertBlocksHeader(send, '/questions.plain.html', HEADER);
    assert.equal(res.headers['x-code-release'], code);
  });
});
