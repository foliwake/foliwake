// A configured author preview address (`previewUrl`)
// must never resolve to a branch-selected rendering. The rule is the origin's
// own preview routing (src/origin/hosts.ts: classifyPreviewHost for the
// multi-site listener, branchHostOf for the single-site one); it is applied
// when the configuration is loaded or saved and again when links are built.
//
// Through the dashboard link path (siteLinks → joinPageUrl) and the actual
// preview HTTP handlers (startSitesOrigin, startOrigin), with the real
// publisher and branch manager on the memory store; the configuration save
// through the real admin API (422).
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { validateCandidate } from '../../dist/admin/config-file.js';
import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { startOrigin, startSitesOrigin } from '@foliwake/origin/server';
import { ConfigError, parseProjectConfig } from '../../dist/sites/config.js';
import { joinPageUrl, previewUrlProblem, siteLinks } from '../../dist/sites/urls.js';
import { folderSite, signIn, startAdmin, tempProject, writeConfig } from '../admin/helpers.js';
import { cleanupAll, commitCode, dbIn, editFile, live, questionsPage, setup, writeContent } from './helpers.js';

const closers = [];
after(async () => {
  for (const close of closers.reverse()) await close();
  await cleanupAll();
});

// node:http with the Host of a URL (fetch() does not let us set Host); connects to 127.0.0.1.
function get(port, url) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: u.pathname, method: 'GET', headers: { host: u.host } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}
const codeIdsIn = (html) => [...new Set([...html.matchAll(/\/code\/(cd_[0-9a-f]+)\//g)].map((m) => m[1]))];
const MAIN = branchLabel('main');
const FEATURE = branchLabel('feature/x');

// Live and the reviewed preview on code A; `main` selects prepared code B (not promoted).
async function reviewedOnAWithMainOnB() {
  const { ws, store, publisher } = await setup();
  assert.equal((await publisher.publish({ pages: ['home', 'questions'] })).state, 'committed');
  const codeA = (await live(store)).sr.code_release;
  await writeContent(ws, 'questions.md', questionsPage('Reviewed answer.'));
  const reviewed = await publisher.preview({ pages: ['questions'] });
  assert.equal(reviewed.state, 'done', JSON.stringify(reviewed));
  await editFile(ws, 'styles/styles.css', (t) => `${t}\n/* variant B */\n`);
  const sha = commitCode(ws, 'variant B');
  const prepared = await publisher.prepareCode({});
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  const branches = await createBranchManager({ store, dbPath: dbIn(ws), defaultBranch: 'main' });
  closers.push(() => branches.close());
  assert.equal((await branches.bootstrap({ requestedBy: 'test' })).state, 'done');
  for (const branch of ['main', 'feature/x']) {
    assert.equal((await branches.select({ branch, codeRelease: prepared.codeRelease, sourceRevision: `git:${sha}`, requestedBy: 'test' })).state, 'done');
  }
  return { store, publisher, codeA, codeB: prepared.codeRelease, reviewed };
}

async function listenSites(store) {
  const server = await startSitesOrigin({ channel: 'preview', port: 0, sites: [{ id: 'a', store, liveHosts: ['a.localhost'], previewBaseHost: 'preview.a.localhost', authToken: null, defaultBranch: 'main' }], log() {} });
  closers.push(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}
async function listenSingle(store) {
  const server = await startOrigin({ store, site: 'local', port: 0, channel: 'preview', defaultBranch: 'main', log() {} });
  closers.push(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}
const linkSite = (previewUrl, extra = {}) => ({ previewUrl, previewBaseHost: 'preview.a.localhost', liveHosts: ['a.localhost'], previewPort: 8081, originPort: 8080, ...extra });

describe('configured author preview address vs the origin routing', () => {
  test('multi-site: <label>.<previewBaseHost> renders branch code B, so it is never an author link; the plain host renders the pinned A and publish --expect commits A', async () => {
    const { store, publisher, codeA, codeB, reviewed } = await reviewedOnAWithMainOnB();
    const port = await listenSites(store);
    const refused = [`http://${MAIN}.preview.a.localhost:${port}`, `http://${MAIN.toUpperCase()}.PREVIEW.A.LOCALHOST:${port}`, `http://${MAIN}.preview.a.localhost.:${port}`, `http://${FEATURE}.preview.a.localhost:${port}`];
    for (const url of refused) {
      // The real handler routes this host to a branch: branch-selected code B.
      const page = await get(port, `${url}/questions`);
      assert.equal(page.status, 200, url);
      assert.equal(page.headers['x-code-release'], codeB, url);
      assert.ok(page.headers['x-preview-branch'], url);
      // …so the dashboard link path refuses it and builds no link.
      const links = siteLinks(linkSite(url));
      assert.equal(links.preview.base, null, url);
      assert.equal(links.preview.origin, null, url);
      assert.match(links.preview.missing, /must not be a branch preview address: .* is a branch preview host/, url);
      assert.equal(joinPageUrl(links.preview.base, '/questions'), null, url);
    }
    // The plain preview host: the link is built and renders exactly the reviewed pair.
    const links = siteLinks(linkSite(`http://preview.a.localhost:${port}`));
    assert.equal(links.preview.origin, 'explicit');
    const url = joinPageUrl(links.preview.base, '/questions');
    assert.equal(url, `http://preview.a.localhost:${port}/questions`);
    const page = await get(port, url);
    assert.equal(page.status, 200);
    assert.equal(page.headers['x-code-release'], codeA);
    assert.equal(page.headers['x-preview-release'], reviewed.siteRelease);
    assert.equal(page.headers['x-preview-branch'], undefined);
    assert.deepEqual(codeIdsIn(page.text), [codeA]);
    assert.match(page.text, /Reviewed answer\./);
    const published = await publisher.publish({ pages: ['questions'], expect: { preview: page.headers['x-preview-release'] } });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    assert.equal((await live(store)).sr.code_release, page.headers['x-code-release'], 'live content goes out with the code the author link rendered');
    publisher.close();
  });

  test('single-site listener: <label>.localhost renders branch code B, so it is never an author link either', async () => {
    const { store, publisher, codeA, codeB } = await reviewedOnAWithMainOnB();
    const port = await listenSingle(store);
    const url = `http://${MAIN}.localhost:${port}`;
    const page = await get(port, `${url}/questions`);
    assert.equal(page.headers['x-code-release'], codeB);
    const links = siteLinks(linkSite(url));
    assert.equal(links.preview.base, null);
    assert.match(links.preview.missing, /branch preview host \(<label>\.localhost\)/);
    // Its plain host renders the pinned A.
    assert.equal((await get(port, `http://127.0.0.1:${port}/questions`)).headers['x-code-release'], codeA);
    publisher.close();
  });

  test('public aliases are accepted (what they forward to cannot be verified); another site\'s preview host is refused', () => {
    const hosts = { ownBase: 'preview.a.example.com', bases: ['preview.a.example.com', 'preview.b.example.com'] };
    assert.equal(previewUrlProblem('https://review.example.org', 'previewUrl', hosts), null);
    assert.equal(previewUrlProblem('https://preview.a.example.com', 'previewUrl', hosts), null);
    assert.equal(previewUrlProblem('https://x.y.preview.a.example.com', 'previewUrl', hosts), null, 'two labels: an unknown host for the origin, never a branch');
    assert.match(previewUrlProblem(`https://${MAIN}.preview.b.example.com`, 'previewUrl', hosts), /branch preview host \(under preview\.b\.example\.com\)/);
    assert.match(previewUrlProblem('https://preview.b.example.com', 'previewUrl', hosts), /preview host of another site/);
    assert.match(previewUrlProblem('http://anything.localhost:8081', 'previewUrl', hosts), /<label>\.localhost/);
    // A configured preview base host under .localhost stays a valid plain host.
    assert.equal(previewUrlProblem('http://preview.a.localhost:8081', 'previewUrl', { ownBase: 'preview.a.localhost' }), null);
  });
});

describe('configuration load and save refuse a branch author address', () => {
  const site = (id, extra = {}) => folderSite(id, extra);
  test('loader and validateCandidate: by field, for this site\'s and another site\'s branch hosts', async () => {
    const file = path.join(os.tmpdir(), 'foliwake-author-url-test', 'foliwake.config.json');
    for (const previewUrl of [`http://${MAIN}.preview.alpha.localhost:8081`, `https://${MAIN}.preview.beta.localhost`, `http://${MAIN}.localhost:8081`, 'http://preview.beta.localhost:8081']) {
      const raw = { version: 1, sites: [site('alpha', { previewUrl }), site('beta')] };
      await assert.rejects(parseProjectConfig({ raw, file, env: {} }), (error) => error instanceof ConfigError && error.problems.some((p) => /^site "alpha": "previewUrl" must not be a branch preview address/.test(p)), previewUrl);
      const v = await validateCandidate({ raw, file, env: {}, siteIndex: 0, siteId: 'alpha' });
      assert.equal(v.valid, false, previewUrl);
      assert.match(v.fields.previewUrl, /must not be a branch preview address/, previewUrl);
    }
    const ok = await parseProjectConfig({ raw: { version: 1, sites: [site('alpha', { previewUrl: 'http://preview.alpha.localhost:8081' }), site('beta')] }, file, env: {} });
    assert.equal(ok.sites.get('alpha').previewUrl, 'http://preview.alpha.localhost:8081');
    assert.deepEqual(ok.sites.get('alpha').previewBaseHosts, ['preview.alpha.localhost', 'preview.beta.localhost']);
  });

  test('dashboard save (PUT /api/sites/:id): 422 at the previewUrl field, the file unchanged; the plain host saves', async () => {
    const p = await tempProject(['alpha', 'beta']);
    closers.push(() => rm(p.dir, { recursive: true, force: true }));
    await writeConfig(p.file, { version: 1, sites: [site('alpha'), site('beta')] });
    const admin = await startAdmin(p.file);
    closers.push(() => admin.stop());
    const client = await signIn(admin);
    const { revision } = (await client.get('/api/project')).json;
    const alpha = (await client.get('/api/sites/alpha')).json.raw;
    const before = await readFile(p.file, 'utf8');
    for (const previewUrl of [`http://${MAIN}.preview.alpha.localhost:8081`, `http://${FEATURE}.preview.beta.localhost:8081`]) {
      const res = await client.put('/api/sites/alpha', { revision, site: { ...alpha, previewUrl } });
      assert.equal(res.status, 422, previewUrl);
      assert.equal(res.json.error.code, 'CONFIG_INVALID', previewUrl);
      assert.match(res.json.error.fields.previewUrl, /must not be a branch preview address/, previewUrl);
    }
    assert.equal(await readFile(p.file, 'utf8'), before, 'nothing written');
    const saved = await client.put('/api/sites/alpha', { revision, site: { ...alpha, previewUrl: 'http://preview.alpha.localhost:8081' } });
    assert.equal(saved.status, 200, saved.text);
  });
});
