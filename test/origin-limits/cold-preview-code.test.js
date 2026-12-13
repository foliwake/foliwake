// A restarted preview origin proves the code it is asked for from the heads, not from whole histories.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { branchLabel } from '@foliwake/release-formats/branches';
import { startOrigin } from '@foliwake/origin/server';

const servers = [];
after(() => servers.forEach((server) => server.close()));

const RELEASES = 30;
const LABEL = branchLabel('main');
const idOf = (prefix, index) => `${prefix}_${String(index).padStart(32, '0')}`;
const selectionOf = (index) => `sel_${String(index).padStart(32, '0')}`;
const codeFileOf = (codeId) => `/code/${codeId}/app.js`;

function putCodeRelease(put, codeId) {
  put(`code-releases/${codeId}.json`, { files: { 'app.js': `sha256:${'a'.repeat(64)}` } });
  put(`code/${codeId}/app.js`, 'code');
}

// Live and preview chains of RELEASES each, newest first, each live release with code of its own.
function putChains(put) {
  put('refs/live.json', { site_release: idOf('sr', 0), generation: RELEASES });
  put('refs/preview.json', { site_release: idOf('sr', 0), generation: RELEASES });
  for (let index = 0; index < RELEASES; index++) {
    const parent = index + 1 < RELEASES ? idOf('sr', index + 1) : null;
    const codeId = idOf('cd', index);
    put(`site-releases/${idOf('sr', index)}.json`, { content_release: idOf('cr', 0), code_release: codeId, parent });
    put(`preview/site-releases/${idOf('sr', index)}.json`, {
      content_release: idOf('cr', 0),
      code_release: codeId,
      parent,
    });
    putCodeRelease(put, codeId);
  }
  put(`content-releases/${idOf('cr', 0)}.json`, { entries: {} });
  put(`preview/content-releases/${idOf('cr', 0)}.json`, { entries: {} });
}

// The branch `main`: three committed selections, newest first, and one prepared above them.
function putBranch(put) {
  put(`branches/${LABEL}/ref.json`, {
    schema: 'branch-ref/1',
    branch: 'main',
    generation: 3,
    selection: selectionOf(2),
  });
  for (let index = 0; index <= 3; index++) {
    const parent = index > 0 ? selectionOf(index - 1) : null;
    put(`branches/${LABEL}/selections/${selectionOf(index)}.json`, { code_release: idOf('cd', 100 + index), parent });
    putCodeRelease(put, idOf('cd', 100 + index));
  }
}

// `put` changes the store while the origin runs.
function recordingStore() {
  const objects = new Map();
  const put = (key, value) => objects.set(key, Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));
  putChains(put);
  putBranch(put);
  const reads = [];
  const store = {
    async get(key) {
      reads.push(key);
      const body = objects.get(key);
      return body ? { status: 'ok', body, token: '"t"', contentType: null } : { status: 'missing' };
    },
  };
  return { store, reads, put };
}

async function previewOrigin() {
  const { store, ...recorded } = recordingStore();
  const server = await startOrigin({ port: 0, store, channel: 'preview', log: () => {} });
  servers.push(server);
  const get = (pathname) => fetch(`http://127.0.0.1:${server.address().port}${pathname}`);
  return { get, ...recorded };
}

const branchRefKey = `branches/${LABEL}/ref.json`;
const headReads = [
  branchRefKey,
  `branches/${LABEL}/selections/${selectionOf(2)}.json`,
  `code-releases/${idOf('cd', 102)}.json`,
];

test('the code of the branch head is proved from its selection alone', async () => {
  const { get, reads } = await previewOrigin();
  assert.equal((await get(codeFileOf(idOf('cd', 102)))).status, 200);
  assert.deepEqual(reads, [...headReads, `code/${idOf('cd', 102)}/app.js`]);
});

test('the code of the release live now is proved from that release alone', async () => {
  const { get, reads } = await previewOrigin();
  assert.equal((await get(codeFileOf(idOf('cd', 0)))).status, 200);
  const liveHead = ['refs/live.json', `site-releases/${idOf('sr', 0)}.json`, `code-releases/${idOf('cd', 0)}.json`];
  assert.deepEqual(reads, [...headReads, ...liveHead, `code/${idOf('cd', 0)}/app.js`]);
});

test('older code is still proved by the walks, and code outside every history is not', async () => {
  const { get } = await previewOrigin();
  assert.equal((await get(codeFileOf(idOf('cd', RELEASES - 1)))).status, 200, 'oldest live release');
  assert.equal((await get(codeFileOf(idOf('cd', 100)))).status, 200, 'oldest branch selection');
  const prepared = await get(codeFileOf(idOf('cd', 103)));
  assert.equal(prepared.status, 404, 'a selection the branch reference never named');
});

test('a branch found deleted by the head shortcut loses its code, even when live code answers', async () => {
  const { get, put } = await previewOrigin();
  assert.equal((await get(codeFileOf(idOf('cd', 102)))).status, 200, 'branch head code');
  const ref = { schema: 'branch-ref/1', branch: 'main', generation: 3, selection: selectionOf(2) };
  put(branchRefKey, { ...ref, retired: '2026-12-13T00:00:00.000Z' });
  assert.equal((await get(codeFileOf(idOf('cd', 0)))).status, 200, 'live code, proved after the deletion was seen');
  assert.equal((await get(codeFileOf(idOf('cd', 102)))).status, 404, 'branch code is no longer eligible');
});
