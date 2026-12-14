// AC6: "JS/CSS release changes behavior with zero
// Markdown reparses or stored-content regeneration." promoteCode is covered in
// code-releases.test.js; this file covers the two remaining code paths:
//   1. rollbackCode (contract §6.10)
//   2. branch preview: a branch update selecting an already prepared code
//      release (src/branches, contract §3.4.1), served by the preview origin.
// Technique (as in the promoteCode test): content/ is renamed away while the
// operation runs (any Markdown read would fail), the publisher's
// afterPin/afterSnapshot hooks count snapshots/renders, the store write log
// must contain no body/media/content-release writes, and the stored content
// release is byte-identical before and after.
import assert from 'node:assert/strict';
import http from 'node:http';
import { rename } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { startOrigin } from '@foliwake/origin/server';
import { createMemoryStore } from '../../dist/store/memory.js';
import {
  cleanupAll,
  commitCode,
  editFile,
  isStoreWrite,
  live,
  makeWorkspace,
  open,
  questionsPage,
  writeContent,
} from './helpers.js';

after(cleanupAll);

const writesSince = (store, from) =>
  store.log
    .slice(from)
    .filter(([op]) => isStoreWrite(op))
    .map(([, key]) => key);

async function prepareVariant(publisher, ws, label) {
  await editFile(ws, 'styles/styles.css', (t) => `${t}\n/* ${label} */\n`);
  const sha = commitCode(ws, label);
  const result = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(result.state, 'done', JSON.stringify(result));
  return { ...result, sha };
}

async function rawObject(store, key) {
  const result = await store.get(key);
  assert.equal(result.status, 'ok', key);
  return result.body;
}

// Every stored body/content object reachable from a content release, as raw bytes.
async function contentBytes(store, crId, prefix = '') {
  const crKey = `${prefix}content-releases/${crId}.json`;
  const out = new Map([[crKey, await rawObject(store, crKey)]]);
  const cr = JSON.parse(out.get(crKey).toString('utf8'));
  for (const entry of Object.values(cr.entries)) {
    const blob = `${prefix}blobs/sha256/${entry.body.slice(7)}`;
    out.set(blob, await rawObject(store, blob));
    for (const media of entry.media) out.set(media, await rawObject(store, media));
  }
  return out;
}

function assertSameBytes(before, after) {
  assert.deepEqual([...after.keys()], [...before.keys()]);
  for (const [key, bytes] of before) assert.ok(after.get(key).equals(bytes), `${key} byte-identical`);
}

const isContentWrite = (key) => /^(preview\/)?(blobs|media|content-releases)\//.test(key);

test('AC6 rollbackCode: earlier code goes live with zero Markdown reads/renders and no stored-content regeneration', async () => {
  let snapshots = 0;
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  const publisher = await open(ws, store, { hooks: { afterPin: () => snapshots++, afterSnapshot: () => snapshots++ } });
  const init = await publisher.init({});
  assert.equal((await publisher.publish({ pages: ['home', 'questions', 'help'] })).state, 'committed');
  const c1 = await prepareVariant(publisher, ws, 'C1');
  assert.equal((await publisher.promoteCode({ codeRelease: c1.codeRelease })).state, 'committed');
  await writeContent(ws, 'questions.md', questionsPage('Content edited after C1.'));
  assert.equal((await publisher.publish({ pages: ['questions'] })).state, 'committed');
  const before = await live(store);
  assert.equal(before.sr.code_release, c1.codeRelease);
  const bytesBefore = await contentBytes(store, before.sr.content_release);

  const server = await startOrigin({ store, site: 'test', channel: 'live', port: 0, log() {} });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const pageBefore = await (await fetch(`${origin}/questions`)).text();
  assert.match(pageBefore, new RegExp(`/code/${c1.codeRelease}/`));

  snapshots = 0;
  await rename(path.join(ws, 'content'), path.join(ws, 'content-away')); // any Markdown read would fail
  const mark = store.log.length;
  let result;
  try {
    result = await publisher.rollbackCode({ to: init.codeRelease, requestedBy: 'test' });
  } finally {
    await rename(path.join(ws, 'content-away'), path.join(ws, 'content'));
  }
  assert.equal(result.state, 'committed', JSON.stringify(result));
  assert.equal(snapshots, 0, 'no content snapshot was pinned or rendered');
  const written = writesSince(store, mark);
  const afterLive = await live(store);
  assert.deepEqual(written, [`site-releases/${afterLive.ref.site_release}.json`, 'refs/live.json'], 'no body, media, content or code written');
  assert.equal(afterLive.sr.code_release, init.codeRelease);
  assert.equal(afterLive.sr.content_release, before.sr.content_release, 'same content release ID');
  assertSameBytes(bytesBefore, await contentBytes(store, afterLive.sr.content_release));

  // Behavior changed: the served page now loads the rolled-back code, same body content.
  const res = await fetch(`${origin}/questions`);
  const pageAfter = await res.text();
  assert.equal(res.status, 200);
  assert.match(pageAfter, new RegExp(`/code/${init.codeRelease}/`));
  assert.doesNotMatch(pageAfter, new RegExp(`/code/${c1.codeRelease}/`));
  assert.match(pageAfter, /Content edited after C1/);
  await new Promise((resolve) => server.close(resolve));
  publisher.close();
});

// node:http, because fetch() cannot set Host (branch selection is by Host).
function request(port, pathname, host, headers = {}) {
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

test('AC6 branch preview: selecting a prepared code release for a branch parses no Markdown and regenerates no content', async () => {
  let snapshots = 0;
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  const publisher = await open(ws, store, { hooks: { afterPin: () => snapshots++, afterSnapshot: () => snapshots++ } });
  await publisher.init({});
  assert.equal((await publisher.publish({ pages: ['home', 'questions'] })).state, 'committed');
  await writeContent(ws, 'questions.md', questionsPage('Draft answer for the preview.'));
  assert.equal((await publisher.preview({ pages: ['questions'] })).state, 'done');
  const cA = await prepareVariant(publisher, ws, 'feature A');
  const cB = await prepareVariant(publisher, ws, 'feature B');
  publisher.close();

  // Branch manager on its own SQLite file (not shared with the publisher).
  const branches = await createBranchManager({ store, dbPath: path.join(ws, '.foliwake-branches', 'branches.sqlite'), defaultBranch: 'main' });
  const server = await startOrigin({ store, site: 'test', channel: 'preview', port: 0, defaultBranch: 'main', log() {} });
  const port = server.address().port;
  const host = `${branchLabel('feature/ac6')}.localhost:${port}`;

  const liveBefore = await live(store);
  const liveBytes = await contentBytes(store, liveBefore.sr.content_release);
  const previewRef = JSON.parse((await rawObject(store, 'refs/preview.json')).toString('utf8'));
  const previewSr = JSON.parse((await rawObject(store, `preview/site-releases/${previewRef.site_release}.json`)).toString('utf8'));
  const previewBytes = await contentBytes(store, previewSr.content_release, 'preview/');
  const refsBefore = { live: await rawObject(store, 'refs/live.json'), preview: await rawObject(store, 'refs/preview.json') };

  snapshots = 0;
  await rename(path.join(ws, 'content'), path.join(ws, 'content-away'));
  try {
    for (const [i, code] of [cA, cB].entries()) {
      const mark = store.log.length;
      const selected = await branches.select({ branch: 'feature/ac6', codeRelease: code.codeRelease, sourceRevision: code.sourceRevision, requestedBy: 'test' });
      assert.equal(selected.state, 'done', JSON.stringify(selected));
      assert.equal(selected.generation, i + 1);
      const written = writesSince(store, mark);
      assert.ok(written.length > 0 && written.every((key) => key.startsWith(`branches/${branchLabel('feature/ac6')}/`) || key === 'branch-hosts/feature-ac6.json'), `only branch objects written: ${written.join(', ')}`);
      assert.ok(!written.some(isContentWrite));

      const page = await request(port, '/questions', host);
      assert.equal(page.status, 200, page.text.slice(0, 200));
      assert.match(page.text, new RegExp(`/code/${code.codeRelease}/`), 'served with the branch code');
      assert.match(page.text, /Draft answer for the preview/, 'shared draft content, unchanged');
    }
  } finally {
    await rename(path.join(ws, 'content-away'), path.join(ws, 'content'));
  }
  assert.equal(snapshots, 0, 'no content snapshot was pinned or rendered');
  assertSameBytes(liveBytes, await contentBytes(store, liveBefore.sr.content_release));
  assertSameBytes(previewBytes, await contentBytes(store, previewSr.content_release, 'preview/'));
  assert.ok((await rawObject(store, 'refs/live.json')).equals(refsBefore.live), 'refs/live.json untouched');
  assert.ok((await rawObject(store, 'refs/preview.json')).equals(refsBefore.preview), 'refs/preview.json untouched');

  // The default branch preview is not affected by the feature branch.
  const main = await request(port, '/questions', `127.0.0.1:${port}`);
  assert.equal(main.status, 200);
  assert.match(main.text, new RegExp(`/code/${liveBefore.sr.code_release}/`), 'default branch serves the live code');
  assert.doesNotMatch(main.text, new RegExp(`/code/${cB.codeRelease}/`));
  await new Promise((resolve) => server.close(resolve));
  branches.close();
});
