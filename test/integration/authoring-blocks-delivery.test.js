// Markdown authoring blocks through the real delivery path
// (markdown-authoring-plan.md §14): a `:::question` page needs code whose
// descriptor declares `question`. With live code prepared before `question`
// existed, the question page is refused by HTTP preview (409) and by live
// publish (before any write); a `:::hero` page publishes on that same code.
// A branch whose code declares `question` previews it, and after promoting
// that code the page publishes and renders on live. Memory store, real
// publisher, branch manager and origin (same setup as lesson-branch-preview).
import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { codeProvenanceKey, codeProvenanceRecord } from '../../dist/publish/records.js';
import { canonicalBytes, digestBytes, digestRecord, hexOf } from '../../dist/shared/canonical.js';
import { putImmutable } from '../../dist/store/immutable.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { PROJECT_ROOT, createWorkspace } from './helpers.js';

const FIXTURE = path.join(PROJECT_ROOT, 'test/fixtures/content/authoring/content');
const LEGACY_SHA = '2'.repeat(40);

async function listen(store, options) {
  const server = await startOrigin({ store, site: 'test', port: 0, log() {}, ...options });
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

function request(port, pathname, { host = `127.0.0.1:${port}` } = {}) {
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

async function readJson(store, key) {
  const result = await store.get(key);
  assert.equal(result.status, 'ok', key);
  return JSON.parse(result.body.toString('utf8'));
}

const liveSiteRelease = async (store) => readJson(store, `site-releases/${(await readJson(store, 'refs/live.json')).site_release}.json`);
const WRITE_OPS = new Set(['putCreateOnly', 'putStreamCreateOnly', 'putIfMatch']);
const writes = (store, from) => store.log.slice(from).filter(([op]) => WRITE_OPS.has(op));
const codeIdsIn = (html) => [...new Set([...html.matchAll(/\/code\/(cd_[0-9a-f]+)\//g)].map((m) => m[1]))];

// The code an existing site has: the current release without `question` in
// the descriptor and without components/question/*. Prepared (with a
// provenance record) so it can be promoted through the normal path.
async function prepareLegacy(store, baseCd) {
  const base = await readJson(store, `code-releases/${baseCd}.json`);
  const files = new Map();
  for (const file of Object.keys(base.files)) {
    if (!file.startsWith('components/question/')) files.set(file, (await store.get(`code/${baseCd}/${file}`)).body);
  }
  const descriptor = JSON.parse(files.get(base.component_assets).toString('utf8'));
  delete descriptor.components.question;
  files.set(base.component_assets, Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`));
  const digests = {};
  for (const file of [...files.keys()].sort()) digests[file] = digestBytes(files.get(file));
  const record = { ...base, files: digests };
  const id = `cd_${hexOf(digestRecord(record))}`;
  for (const [file, bytes] of files) await putImmutable(store, `code/${id}/${file}`, bytes, 'application/octet-stream');
  await putImmutable(store, `code-releases/${id}.json`, canonicalBytes(record), 'application/json');
  await putImmutable(store, codeProvenanceKey(id, LEGACY_SHA), canonicalBytes(codeProvenanceRecord(id, `git:${LEGACY_SHA}`)), 'application/json');
  return id;
}

describe('authoring blocks: question in branch code, not yet in live code', () => {
  let workspace;
  let store;
  let publisher;
  let branches;
  let live;
  let preview;
  let questionCode;
  let questionRevision;
  let legacyCode;

  before(async () => {
    workspace = await createWorkspace();
    store = createMemoryStore();
    const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
    publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
    assert.ok(['committed', 'done'].includes((await publisher.init({ requestedBy: 'test' })).state));
    const initial = await liveSiteRelease(store);
    questionCode = initial.code_release;
    questionRevision = initial.source_revision;
    legacyCode = await prepareLegacy(store, questionCode);
    const promoted = await publisher.promoteCode({ codeRelease: legacyCode, sourceRevision: `git:${LEGACY_SHA}`, requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(promoted.state), JSON.stringify(promoted));
    // Existing pages (no blocks) are live on the legacy code.
    assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: ['home', 'questions'], requestedBy: 'test' })).state));
    // The block pages exist only as working content (the authoring fixtures).
    for (const name of ['question-single.md', 'hero-block.md']) {
      await workspace.write(`content/${name}`, await readFile(path.join(FIXTURE, name), 'utf8'));
    }
    await mkdir(workspace.file('content/images'), { recursive: true });
    await copyFile(path.join(FIXTURE, 'images/road.jpg'), workspace.file('content/images/road.jpg'));
    live = await listen(store, { channel: 'live' });
    preview = await listen(store, { channel: 'preview', defaultBranch: 'main' });
  });

  after(async () => {
    publisher?.close();
    branches?.close();
    await live?.close();
    await preview?.close();
    await workspace?.remove();
  });

  test('the current code declares question with its assets; the legacy code does not', async () => {
    const current = await readJson(store, `code/${questionCode}/components/components.json`);
    assert.deepEqual(current.components.question, { css: true, js: true });
    const legacy = await readJson(store, `code/${legacyCode}/components/components.json`);
    assert.equal(Object.hasOwn(legacy.components, 'question'), false);
    assert.equal((await liveSiteRelease(store)).code_release, legacyCode);
  });

  test('saving block pages to preview records the used components', async () => {
    const result = await publisher.preview({ pages: ['question-single', 'hero-block'], requestedBy: 'test' });
    assert.equal(result.state, 'done', JSON.stringify(result));
  });

  test('HTTP preview with legacy code: the question page is refused (409), the hero block page renders', async () => {
    const res = await request(preview.port, '/question-single');
    assert.equal(res.status, 409);
    assert.match(res.text, /Incompatible preview/);
    assert.match(res.text, /question/);
    assert.equal(res.headers['cache-control'], 'no-store, private');
    assert.doesNotMatch(res.text, /data-component="question"/, 'no page substituted');
    const hero = await request(preview.port, '/hero-block');
    assert.equal(hero.status, 200, hero.text);
    assert.match(hero.text, /<div data-component="hero" class="hero">/);
  });

  test('a branch whose code declares question previews it over HTTP; main (legacy code) is refused', async () => {
    assert.equal((await branches.bootstrap({ requestedBy: 'test' })).state, 'done');
    const selected = await branches.select({ branch: 'feature/question', codeRelease: questionCode, sourceRevision: questionRevision, requestedBy: 'test' });
    assert.equal(selected.state, 'done', JSON.stringify(selected));
    const host = `${branchLabel('feature/question')}.localhost:${preview.port}`;

    const page = await request(preview.port, '/question-single', { host });
    assert.equal(page.status, 200, page.text);
    assert.match(page.text, /<div data-component="question" class="question">/);
    assert.match(page.text, /<form data-field="question" data-correct="2" method="dialog">/);
    assert.deepEqual(codeIdsIn(page.text), [questionCode]);
    assert.equal(page.headers['x-preview-branch'], 'feature/question');
    for (const file of ['components/components.json', 'components/question/question.js', 'components/question/question.css']) {
      assert.equal((await request(preview.port, `/code/${questionCode}/${file}`, { host })).status, 200, file);
    }

    const main = await request(preview.port, '/question-single', { host: `${branchLabel('main')}.localhost:${preview.port}` });
    assert.equal(main.status, 409);
    assert.match(main.text, /does not declare component\(s\) used by the preview content: question/);
  });

  test('live publish of the question page is rejected before any write; the hero block page publishes', async () => {
    const before = (await store.get('refs/live.json')).body.toString('utf8');
    const mark = store.log.length;
    const result = await publisher.publish({ pages: ['question-single'], requestedBy: 'test' });
    assert.equal(result.state, 'failed');
    assert.equal(result.code, 'INCOMPATIBLE_HTML_CONTRACT');
    assert.match(result.message, new RegExp(`${legacyCode}.*page "question-single" uses component "question"`));
    assert.deepEqual(writes(store, mark), []);
    assert.equal((await store.get('refs/live.json')).body.toString('utf8'), before);
    assert.equal((await request(live.port, '/question-single')).status, 404);

    const hero = await publisher.publish({ pages: ['hero-block'], requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(hero.state), JSON.stringify(hero));
    const page = await request(live.port, '/hero-block');
    assert.equal(page.status, 200);
    assert.match(page.text, /<div data-component="hero" class="hero">/);
    assert.deepEqual(codeIdsIn(page.text), [legacyCode]);
    // Existing pages (no blocks) keep rendering with the legacy frontend.
    const existing = await request(live.port, '/questions');
    assert.equal(existing.status, 200);
    assert.deepEqual(codeIdsIn(existing.text), [legacyCode]);
  });

  test('after promoting code that declares question, the page publishes and renders on live', async () => {
    const promoted = await publisher.promoteCode({ codeRelease: questionCode, sourceRevision: questionRevision, requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(promoted.state), JSON.stringify(promoted));
    const result = await publisher.publish({ pages: ['question-single'], requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
    const page = await request(live.port, '/question-single');
    assert.equal(page.status, 200);
    assert.deepEqual(codeIdsIn(page.text), [questionCode]);
    assert.match(page.text, /<html lang="en" data-env="live"/);
    assert.match(page.text, /<summary>Answer and explanation<\/summary>/);
    const content = await readJson(store, `content-releases/${(await liveSiteRelease(store)).content_release}.json`);
    assert.deepEqual(content.entries['/question-single'].metadata.components, ['question']);
    assert.equal(content.entries['/question-single'].metadata.authoring, 'blocks-v1', 'contract 2 records the effective dialect');
    // Code rollback to the legacy code is refused now that live content uses question.
    const rollback = await publisher.rollbackCode({ to: legacyCode, requestedBy: 'test' });
    assert.equal(rollback.code, 'INCOMPATIBLE_HTML_CONTRACT', JSON.stringify(rollback));
  });
});
