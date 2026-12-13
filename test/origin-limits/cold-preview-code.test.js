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
const PREVIEW_MEDIA = `media/${'e'.repeat(64)}.png`;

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
  put(`preview/content-releases/${idOf('cr', 0)}.json`, { entries: { '/page': { media: [PREVIEW_MEDIA] } } });
  put(PREVIEW_MEDIA, 'image');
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

// `put` changes the store while the origin runs; a read for which `isHeld(key)` is true waits for `release()`.
function recordingStore({ isHeld = () => false } = {}) {
  const objects = new Map();
  const put = (key, value) => objects.set(key, Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));
  putChains(put);
  putBranch(put);
  const reads = [];
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const store = {
    async get(key) {
      reads.push(key);
      if (isHeld(key)) await held;
      const body = objects.get(key);
      return body ? { status: 'ok', body, token: '"t"', contentType: null } : { status: 'missing' };
    },
  };
  const remove = (key) => objects.delete(key);
  return { store, reads, put, remove, release };
}

async function previewOrigin(options) {
  const { store, ...recorded } = recordingStore(options);
  const server = await startOrigin({ port: 0, store, channel: 'preview', log: () => {} });
  servers.push(server);
  const get = (pathname) => fetch(`http://127.0.0.1:${server.address().port}${pathname}`);
  return { get, ...recorded };
}

/** Waits until `isTrue()`, checking every millisecond, for at most two seconds. */
async function until(isTrue) {
  for (let waited = 0; !isTrue(); waited++) {
    if (waited > 2000) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

const branchRefKey = `branches/${LABEL}/ref.json`;
const headSelectionKey = `branches/${LABEL}/selections/${selectionOf(2)}.json`;
const liveHeadReads = ['refs/live.json', `site-releases/${idOf('sr', 0)}.json`, `code-releases/${idOf('cd', 0)}.json`];
const retiredRef = {
  schema: 'branch-ref/1',
  branch: 'main',
  generation: 3,
  selection: selectionOf(2),
  retired: '2026-12-13T00:00:00.000Z',
};

test('the code of the release live now is proved from that release alone', async () => {
  const { get, reads } = await previewOrigin();
  assert.equal((await get(codeFileOf(idOf('cd', 0)))).status, 200);
  assert.deepEqual(reads, [...liveHeadReads, `code/${idOf('cd', 0)}/app.js`]);
});

test('the code of the branch head is proved from the live head and the selection alone', async () => {
  const { get, reads } = await previewOrigin();
  assert.equal((await get(codeFileOf(idOf('cd', 102)))).status, 200);
  const branchHead = [branchRefKey, headSelectionKey, `code-releases/${idOf('cd', 102)}.json`];
  assert.deepEqual(reads, [...liveHeadReads, ...branchHead, `code/${idOf('cd', 102)}/app.js`]);
});

test('older code is still proved by the walks, and code outside every history is not', async () => {
  const { get } = await previewOrigin();
  assert.equal((await get(codeFileOf(idOf('cd', RELEASES - 1)))).status, 200, 'oldest live release');
  assert.equal((await get(codeFileOf(idOf('cd', 100)))).status, 200, 'oldest branch selection');
  const prepared = await get(codeFileOf(idOf('cd', 103)));
  assert.equal(prepared.status, 404, 'a selection the branch reference never named');
});

test('a request for live code keeps no branch evidence: deleting the branch then takes its code away', async () => {
  const { get, put } = await previewOrigin();
  assert.equal((await get(codeFileOf(idOf('cd', 0)))).status, 200);
  put(branchRefKey, retiredRef);
  assert.equal((await get(codeFileOf(idOf('cd', 102)))).status, 404);
});

test('a branch found deleted by the head shortcut loses its code, even when live code answers', async () => {
  const { get, put } = await previewOrigin();
  assert.equal((await get(codeFileOf(idOf('cd', 102)))).status, 200, 'branch head code');
  put(branchRefKey, retiredRef);
  assert.equal((await get(codeFileOf(idOf('cd', RELEASES - 1)))).status, 200, 'older live code, after the deletion');
  assert.equal((await get(codeFileOf(idOf('cd', 102)))).status, 404, 'branch code is no longer eligible');
});

// The read held open is released in `finally`; the timeout is a last guard against a hang.
test('older live code read while the branch is deleted keeps no branch evidence', { timeout: 10000 }, async () => {
  const { get, put, reads, release } = await previewOrigin({ isHeld: (key) => key === headSelectionKey });
  const older = get(codeFileOf(idOf('cd', RELEASES - 1)));
  try {
    await until(() => reads.includes(headSelectionKey));
    put(branchRefKey, retiredRef);
  } finally {
    release();
  }
  assert.equal((await older).status, 200);
  assert.equal((await get(codeFileOf(idOf('cd', 102)))).status, 404);
});

test('preview media of the current preview is proved from that release alone', async () => {
  const { get, reads } = await previewOrigin();
  assert.equal((await get(`/${PREVIEW_MEDIA}`)).status, 200);
  const currentPreview = [
    `preview/site-releases/${idOf('sr', 0)}.json`,
    `preview/content-releases/${idOf('cr', 0)}.json`,
  ];
  assert.deepEqual(reads, ['refs/preview.json', ...currentPreview, PREVIEW_MEDIA]);
});

test('preview media of a current migration preview also reads its code release', async () => {
  const { get, reads, put } = await previewOrigin();
  const migration = { content_release: idOf('cr', 0), code_release: idOf('cd', 0), parent: idOf('sr', 1) };
  put(`preview/site-releases/${idOf('sr', 0)}.json`, { ...migration, preview_update: 'migration' });
  assert.equal((await get(`/${PREVIEW_MEDIA}`)).status, 200);
  const currentPreview = [
    `preview/site-releases/${idOf('sr', 0)}.json`,
    `preview/content-releases/${idOf('cr', 0)}.json`,
  ];
  const code = `code-releases/${idOf('cd', 0)}.json`;
  assert.deepEqual(reads, ['refs/preview.json', ...currentPreview, code, PREVIEW_MEDIA]);
});

test('a failed request for a file the branch head does not declare keeps no branch evidence', async () => {
  const unreadable = `site-releases/${idOf('sr', 10)}.json`;
  const { get, put, remove } = await previewOrigin();
  remove(unreadable);
  assert.equal((await get(`/code/${idOf('cd', 102)}/undeclared.js`)).status, 503, 'the live walk cannot finish');
  put(branchRefKey, retiredRef);
  put(unreadable, { content_release: idOf('cr', 0), code_release: idOf('cd', 10), parent: idOf('sr', 11) }); // back
  assert.equal((await get(codeFileOf(idOf('cd', 102)))).status, 404, 'deleted branch: its code is not eligible');
});

test('a branch head selection that is JSON null: older live code answers, branch code is a 503', async () => {
  const { get, put } = await previewOrigin();
  put(headSelectionKey, 'null');
  assert.equal((await get(codeFileOf(idOf('cd', RELEASES - 1)))).status, 200, 'older live code');
  assert.equal((await get(codeFileOf(idOf('cd', 102)))).status, 503, 'branch code needs the branch: unreadable');
});
