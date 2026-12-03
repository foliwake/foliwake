// The author review
// URL (the PLAIN preview host, the address of the dashboard's "Open preview"
// links) always renders the preview content pinned with the code recorded in
// the preview site release (the live code at preview time), never the code a
// branch selects. `publish --expect <preview site release>` binds exactly that
// content/code pair. Branch code stays visible on labelled branch hosts only.
// Through the actual preview HTTP handler (startOrigin), the real publisher
// and branch manager, on the memory store.
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';

import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { startOrigin } from '@foliwake/origin/server';
import { cleanupAll, commitCode, dbIn, editFile, live, questionsPage, readJson, setup, writeContent } from './helpers.js';

const servers = [];
after(async () => {
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  await cleanupAll();
});

async function listen(store, channel) {
  const server = await startOrigin({ store, site: 'test', port: 0, channel, defaultBranch: 'main', log() {} });
  servers.push(server);
  return server.address().port;
}

// node:http, because fetch() does not let us set Host.
function request(port, pathname, host = `127.0.0.1:${port}`) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers: { host } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}
const codeIdsIn = (html) => [...new Set([...html.matchAll(/\/code\/(cd_[0-9a-f]+)\//g)].map((m) => m[1]))];
const mainHost = (port) => `${branchLabel('main')}.localhost:${port}`;

async function newCode(ws, publisher, label) {
  await editFile(ws, 'styles/styles.css', (t) => `${t}\n/* ${label} */\n`);
  const sha = commitCode(ws, label);
  const prepared = await publisher.prepareCode({});
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  return { codeRelease: prepared.codeRelease, sha };
}

// Live on code A with a reviewed content preview; `main` bootstrapped from live.
async function reviewedOnA() {
  const { ws, store, publisher } = await setup();
  assert.equal((await publisher.publish({ pages: ['home', 'questions'] })).state, 'committed');
  const codeA = (await live(store)).sr.code_release;
  await writeContent(ws, 'questions.md', questionsPage('Reviewed answer.'));
  const reviewed = await publisher.preview({ pages: ['questions'] });
  assert.equal(reviewed.state, 'done', JSON.stringify(reviewed));
  assert.equal((await readJson(store, `preview/site-releases/${reviewed.siteRelease}.json`)).code_release, codeA);
  const branches = await createBranchManager({ store, dbPath: dbIn(ws), defaultBranch: 'main' });
  assert.equal((await branches.bootstrap({ requestedBy: 'test' })).state, 'done');
  return { ws, store, publisher, branches, codeA, reviewed };
}

async function selectMain(branches, code) {
  const selected = await branches.select({ branch: 'main', codeRelease: code.codeRelease, sourceRevision: `git:${code.sha}`, requestedBy: 'test' });
  assert.equal(selected.state, 'done', JSON.stringify(selected));
}

// The author URL renders exactly the reviewed pair: preview site release + its code.
async function assertAuthorView(port, reviewed, codeA) {
  for (const host of [undefined, `localhost:${port}`]) {
    const page = await request(port, '/questions', host);
    assert.equal(page.status, 200, page.text);
    assert.equal(page.headers['x-preview-release'], reviewed.siteRelease, String(host));
    assert.equal(page.headers['x-code-release'], codeA, String(host));
    assert.equal(page.headers['x-preview-branch'], undefined, String(host));
    assert.deepEqual(codeIdsIn(page.text), [codeA], String(host));
    assert.match(page.text, /Reviewed answer\./);
    // Every code URL of the page loads from the plain host.
    for (const url of [...new Set([...page.text.matchAll(/(?:src|href)="(\/code\/[^"]+)"/g)].map((m) => m[1]))]) {
      assert.equal((await request(port, url, host)).status, 200, `${host} ${url}`);
    }
  }
}

test('(a) default branch on code B, live on A: the author URL renders A and publish --expect commits content + A; the branch host renders B', async () => {
  const { ws, store, publisher, branches, codeA, reviewed } = await reviewedOnA();
  const codeB = await newCode(ws, publisher, 'variant B');
  await selectMain(branches, codeB);
  const port = await listen(store, 'preview');

  await assertAuthorView(port, reviewed, codeA);
  const branch = await request(port, '/questions', mainHost(port));
  assert.equal(branch.status, 200);
  assert.equal(branch.headers['x-preview-branch'], 'main');
  assert.equal(branch.headers['x-code-release'], codeB.codeRelease);
  assert.deepEqual(codeIdsIn(branch.text), [codeB.codeRelease]);

  const version = await publisher.previewVersion();
  assert.equal(version.site_release, reviewed.siteRelease);
  assert.equal(version.code_release, codeA, 'the expected version names the code the author URL rendered');
  const published = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed.siteRelease } });
  assert.equal(published.state, 'committed', JSON.stringify(published));
  assert.equal((await live(store)).sr.code_release, codeA, 'content goes live with the reviewed code A');
  const livePort = await listen(store, 'live');
  const livePage = await request(livePort, '/questions');
  assert.match(livePage.text, /Reviewed answer\./);
  assert.deepEqual(codeIdsIn(livePage.text), [codeA]);
  publisher.close();
  branches.close();
});

test('(b) the branch selection moves after review: the author URL and the expected version are unaffected', async () => {
  const { ws, store, publisher, branches, codeA, reviewed } = await reviewedOnA();
  const port = await listen(store, 'preview');
  await assertAuthorView(port, reviewed, codeA);
  const before = await request(port, '/questions');

  const codeC = await newCode(ws, publisher, 'variant C');
  await selectMain(branches, codeC);
  assert.equal((await request(port, '/questions', mainHost(port))).headers['x-code-release'], codeC.codeRelease);
  await assertAuthorView(port, reviewed, codeA);
  const after = await request(port, '/questions');
  assert.equal(after.headers.etag, before.headers.etag, 'the author view is byte-for-byte the reviewed page');
  assert.equal(after.text, before.text);

  const published = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed.siteRelease } });
  assert.equal(published.state, 'committed', JSON.stringify(published));
  assert.equal((await live(store)).sr.code_release, codeA);
  publisher.close();
  branches.close();
});

test('(c) live code promoted after the preview: the author URL keeps the pinned code and publish --expect is PUBLISH_CODE_CHANGED', async () => {
  const { ws, store, publisher, branches, codeA, reviewed } = await reviewedOnA();
  const codeB = await newCode(ws, publisher, 'promoted B');
  assert.ok(['done', 'committed'].includes((await publisher.promoteCode({ codeRelease: codeB.codeRelease, sourceRevision: codeB.sha })).state));
  const port = await listen(store, 'preview');
  await assertAuthorView(port, reviewed, codeA);

  const liveBefore = (await store.get('refs/live.json')).body;
  const refused = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed.siteRelease } });
  assert.equal(refused.state, 'failed');
  assert.equal(refused.code, 'PUBLISH_CODE_CHANGED');
  assert.match(refused.message, new RegExp(`rendered with code ${codeA}, live now runs code ${codeB.codeRelease}`));
  assert.deepEqual((await store.get('refs/live.json')).body, liveBefore, 'refs/live.json unchanged');
  publisher.close();
  branches.close();
});
