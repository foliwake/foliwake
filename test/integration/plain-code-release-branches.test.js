// plain/2 on branch hosts, failure cases (contract §3.4.4, §7): the body is checked against the code
// the branch selects, not the preview's pinned code. A mismatch is the controlled 500, an unreadable
// selection or code record a 503; neither names a code release.
import { codeReleaseId } from '@foliwake/versioned-repository/foliwake-records';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { canonicalBytes } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createWorkspace } from './helpers.js';

const TOKEN = 'preview-token-for-plain-code-branches-0123456789';
const AUTH = { authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
const REV = (n) => `git:${String(n).repeat(40).slice(0, 40)}`;
const done = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));

function request(port, pathname, { host = `127.0.0.1:${port}`, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers: { host, ...AUTH, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('plain/2: branch host failures', () => {
  let workspace;
  let store;
  let publisher;
  let branches;
  let origin;
  let port;
  let liveCode;
  const read = async (key) => JSON.parse((await store.get(key)).body.toString('utf8'));
  const onBranch = (branch, url = '/questions.plain.html') => request(port, url, { host: `${branchLabel(branch)}.localhost:${port}` });

  // A code release record like the live one but with another html_contract; selectable (only its record is checked).
  async function codeWithContract(htmlContract) {
    const record = { ...(await read(`code-releases/${liveCode}.json`)), html_contract: htmlContract };
    record.variant = randomBytes(16).toString('hex');
    const id = codeReleaseId(record);
    await store.putCreateOnly(`code-releases/${id}.json`, canonicalBytes(record), 'application/json');
    return id;
  }

  async function select(branch, codeRelease, n) {
    done(await branches.select({ branch, codeRelease, sourceRevision: REV(n), requestedBy: 'test' }));
  }

  // Points the preview reference at a copy of its site release with another code release.
  async function pinPreviewCode(codeRelease) {
    const ref = await read('refs/preview.json');
    const sr = await read(`preview/site-releases/${ref.site_release}.json`);
    const srId = `sr_${randomBytes(16).toString('hex')}`;
    await store.putCreateOnly(`preview/site-releases/${srId}.json`, canonicalBytes({ ...sr, code_release: codeRelease, parent: ref.site_release }), 'application/json');
    const current = await store.get('refs/preview.json');
    const next = { ...ref, generation: ref.generation + 1, site_release: srId };
    assert.equal((await store.putIfMatch('refs/preview.json', canonicalBytes(next), current.token, 'application/json')).status, 'ok');
  }

  before(async () => {
    workspace = await createWorkspace();
    store = createMemoryStore();
    const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
    publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
    done(await publisher.init({ requestedBy: 'test' }));
    done(await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' }));
    done(await publisher.preview({ requestedBy: 'test' }));
    liveCode = (await read(`site-releases/${(await read('refs/live.json')).site_release}.json`)).code_release;
    const server = await startOrigin({ store, site: 'test', channel: 'preview', authToken: TOKEN, defaultBranch: 'main', port: 0, log() {} });
    port = server.address().port;
    origin = server;
  });

  after(async () => {
    publisher?.close();
    branches?.close();
    await new Promise((resolve) => (origin ? origin.close(resolve) : resolve()));
    await workspace?.remove();
  });

  test('selected code with another html_contract: controlled 500, no code release named', async () => {
    await select('feature/mismatch', await codeWithContract(99), 1);
    const res = await onBranch('feature/mismatch');
    assert.equal(res.status, 500);
    assert.equal(res.headers['cache-control'], 'no-store, private');
    assert.equal(res.headers['x-code-release'], undefined);
    assert.equal(res.headers.etag, undefined);
    assert.equal((await request(port, '/questions.plain.html')).status, 200, 'the plain host (pinned code) is unaffected');
  });

  test('an unreadable selection or selected code record: 503, no code release named', async () => {
    const code = await codeWithContract((await read(`code-releases/${liveCode}.json`)).html_contract);
    await select('feature/unreadable', code, 2);
    assert.equal((await onBranch('feature/unreadable')).status, 200, 'control');
    for (const key of [/\/selections\//, new RegExp(`^code-releases/${code}\\.json$`)]) {
      // A fresh listener: no record cached by an earlier request.
      const fresh = await startOrigin({ store, site: 'test', channel: 'preview', authToken: TOKEN, defaultBranch: 'main', port: 0, log() {} });
      const freshPort = fresh.address().port;
      store.injectFault({ op: 'get', key, when: 'before', kind: 'unavailable', times: 1000 });
      try {
        const res = await request(freshPort, '/questions.plain.html', { host: `${branchLabel('feature/unreadable')}.localhost:${freshPort}` });
        assert.equal(res.status, 503, String(key));
        assert.equal(res.headers['cache-control'], 'no-store, private');
        assert.equal(res.headers['x-code-release'], undefined);
      } finally {
        store.clearFaults();
        await new Promise((resolve) => fresh.close(resolve));
      }
    }
  });

  test('compatible selected code is served although the pinned code is incompatible', async () => {
    const compatible = await codeWithContract((await read(`code-releases/${liveCode}.json`)).html_contract);
    await select('feature/compatible', compatible, 3);
    await pinPreviewCode(await codeWithContract(99));
    assert.equal((await request(port, '/questions.plain.html')).status, 500, 'the plain host checks its pinned code');
    const res = await onBranch('feature/compatible');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.headers['x-code-release'], compatible);
  });
});
