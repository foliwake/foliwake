// Frontend branch previews: readable
// branch hosts (`feature-hero.<previewBaseHost>`) with collision handling,
// Basic auth on every branch host, one code ID per page (also across a code
// update during a page load), branch deletion and preview cleanup, and the
// unchanged author-preview-address validation. Real origin (single-site and
// multi-site listeners), memory store, real publisher and branch manager.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { branchLabel, createBranchManager, isValidLabel, readableHostName } from '../../dist/branches/index.js';
import { authorPreviewHostProblem } from '@foliwake/origin/hosts';
import { startOrigin, startSitesOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { canonicalBytes, digestBytes, digestRecord, hexOf } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { putImmutable } from '../../dist/store/immutable.js';
import { createWorkspace } from './helpers.js';

const TOKEN = 'frontend-branch-preview-token-0123456789';
const AUTH = { Authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
const WRONG = { Authorization: `Basic ${Buffer.from('preview:not-the-token-0123456789abcdef').toString('base64')}` };
const REV = (n) => `git:${String(n).repeat(40).slice(0, 40)}`;
const BASE = 'preview.foliwake.test';

function request(port, pathname, { host, headers = AUTH } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

const codeIdsIn = (html) => [...new Set([...html.matchAll(/\/code\/(cd_[0-9a-f]+)\//g)].map((m) => m[1]))];
const codeUrlsIn = (html) => [...new Set([...html.matchAll(/(?:src|href)="(\/code\/[^"]+)"/g)].map((m) => m[1]))];

async function readJson(store, key) {
  const result = await store.get(key);
  assert.equal(result.status, 'ok', key);
  return JSON.parse(result.body.toString('utf8'));
}

// A prepared code release derived from `baseCd` (styles/styles.css + marker).
async function prepareVariant(store, baseCd, marker) {
  const base = await readJson(store, `code-releases/${baseCd}.json`);
  const files = new Map();
  for (const file of Object.keys(base.files)) files.set(file, (await store.get(`code/${baseCd}/${file}`)).body);
  files.set('styles/styles.css', Buffer.concat([files.get('styles/styles.css'), Buffer.from(`\n/* ${marker} */\n`)]));
  const digests = {};
  for (const file of [...files.keys()].sort()) digests[file] = digestBytes(files.get(file));
  const record = { ...base, files: digests };
  const id = `cd_${hexOf(digestRecord(record))}`;
  for (const [file, bytes] of files) await putImmutable(store, `code/${id}/${file}`, bytes, 'application/octet-stream');
  await putImmutable(store, `code-releases/${id}.json`, canonicalBytes(record), 'application/json');
  return id;
}

describe('frontend branch previews', () => {
  let workspace;
  let store;
  let publisher;
  let branches;
  let other; // a second branch manager with its own state (a concurrent operator)
  let sites; // multi-site preview listener (<host>.preview.foliwake.test)
  let single; // single-site preview listener (<host>.localhost)
  let liveCd;
  const cd = {};
  const host = (name) => `${name}.${BASE}`;

  before(async () => {
    workspace = await createWorkspace();
    store = createMemoryStore();
    const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
    publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
    other = await createBranchManager({ store, dbPath: path.join(workspace.cwd, '.other', 'branches.sqlite'), defaultBranch: 'main' });
    for (const result of [await publisher.init({ requestedBy: 'test' }), await publisher.publish({ pages: ['home', 'questions'], requestedBy: 'test' })]) {
      assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
    }
    await workspace.replace('content/questions.md', 'Can I study offline?', 'Draft one - can I study on the train?');
    assert.equal((await publisher.preview({ pages: ['questions'], requestedBy: 'test' })).state, 'done');
    liveCd = (await readJson(store, `site-releases/${(await readJson(store, 'refs/live.json')).site_release}.json`)).code_release;
    for (const [key, marker] of [['a', 'hero A'], ['a2', 'hero A, second'], ['b', 'hero B'], ['c', 'hero C']]) cd[key] = await prepareVariant(store, liveCd, marker);
    const server = await startSitesOrigin({ channel: 'preview', port: 0, sites: [{ id: 'test', store, previewBaseHost: BASE, authToken: TOKEN, defaultBranch: 'main' }], log() {} });
    sites = { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
    const legacy = await startOrigin({ store, site: 'test', channel: 'preview', authToken: TOKEN, port: 0, log() {} });
    single = { port: legacy.address().port, close: () => new Promise((resolve) => legacy.close(resolve)) };
  });

  after(async () => {
    publisher?.close();
    branches?.close();
    other?.close();
    await sites?.close();
    await single?.close();
    await workspace?.remove();
  });

  test('readable host names: slug of the branch, one DNS label, never a label, reserved names excluded', () => {
    assert.equal(readableHostName('feature/hero'), 'feature-hero');
    assert.equal(readableHostName('feature-hero'), 'feature-hero');
    assert.equal(readableHostName('Feature/Hero'), 'feature-hero');
    assert.equal(readableHostName('feature/hero_v2.1'), 'feature-hero-v2-1');
    assert.equal(readableHostName('a--b'), 'a-b');
    assert.equal(readableHostName('www'), null);
    assert.equal(readableHostName('preview'), null);
    const long = readableHostName(`${'x'.repeat(39)}/yy/${'z'.repeat(50)}`);
    assert.ok(long.length <= 40 && !long.endsWith('-'), long);
    for (const name of ['feature/hero', 'a--b', 'x'.repeat(100), 'UPPER/case']) {
      const readable = readableHostName(name);
      assert.ok(!readable.includes('--'), readable);
      assert.ok(!isValidLabel(readable), `${readable} must never parse as a label`);
      assert.match(readable, /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/);
    }
  });

  test('first branch claims feature-hero; colliding names keep their label hosts; every host serves its own code', async () => {
    const first = await branches.select({ branch: 'feature/hero', codeRelease: cd.a, sourceRevision: REV(1), requestedBy: 'test' });
    assert.equal(first.state, 'done', JSON.stringify(first));
    assert.equal(first.host, 'feature-hero');
    for (const [name, code, rev] of [['feature-hero', cd.b, 2], ['Feature/Hero', cd.c, 3]]) {
      const result = await branches.select({ branch: name, codeRelease: code, sourceRevision: REV(rev), requestedBy: 'test' });
      assert.equal(result.state, 'done', JSON.stringify(result));
      assert.equal(result.host, null, name);
      assert.match(result.hostNote, /belongs to branch "feature\/hero"/);
    }
    const mapping = await readJson(store, 'branch-hosts/feature-hero.json');
    assert.deepEqual({ ...mapping, operation: undefined, at: undefined }, {
      schema: 'branch-host/1', host: 'feature-hero', branch: 'feature/hero', label: branchLabel('feature/hero'), state: 'active', generation: 1, operation: undefined, at: undefined,
    });

    const expected = [
      [host('feature-hero'), 'feature/hero', cd.a, 'feature-hero'],
      [host(branchLabel('feature/hero')), 'feature/hero', cd.a, undefined],
      [host(branchLabel('feature-hero')), 'feature-hero', cd.b, undefined],
      [host(branchLabel('Feature/Hero')), 'Feature/Hero', cd.c, undefined],
    ];
    for (const [name, branch, code, readable] of expected) {
      const res = await request(sites.port, '/questions', { host: name });
      assert.equal(res.status, 200, name);
      assert.equal(res.headers['x-preview-branch'], branch, name);
      assert.equal(res.headers['x-code-release'], code, name);
      assert.equal(res.headers['x-preview-branch-host'], readable, name);
      assert.equal(res.headers['cache-control'], 'no-store, private', name);
      assert.match(res.text, /Draft one - can I study on the train\?/, name);
      assert.deepEqual(codeIdsIn(res.text), [code], name);
    }
    // Single-site listener: the same rule on <name>.localhost.
    const local = await request(single.port, '/questions', { host: `feature-hero.localhost:${single.port}` });
    assert.equal(local.status, 200);
    assert.equal(local.headers['x-preview-branch'], 'feature/hero');

    // `branch list` data: explicit code mapping plus the owned readable host.
    const rows = Object.fromEntries((await branches.list()).map((row) => [row.branch, row]));
    assert.equal(rows['feature/hero'].codeRelease, cd.a);
    assert.equal(rows['feature/hero'].sourceRevision, REV(1));
    assert.equal(rows['feature/hero'].host, 'feature-hero');
    assert.equal(rows['feature-hero'].host, null);
    assert.equal(rows['feature/hero'].retired, null);
  });

  test('reserved and unowned names, deeper names and invalid labels are never served', async () => {
    const www = await branches.select({ branch: 'www', codeRelease: cd.b, sourceRevision: REV(4), requestedBy: 'test' });
    assert.equal(www.state, 'done');
    assert.equal(www.host, null);
    assert.match(www.hostNote, /reserved/);
    for (const name of [host('www'), host('nobody-owns-this'), host('Feature-Hero--00000000'), host('feature-hero--00000000')]) {
      const res = await request(sites.port, '/questions', { host: name });
      assert.equal(res.status, 404, name);
      assert.match(res.text, /Unknown branch preview/, name);
      assert.equal(res.headers['x-preview-branch'], undefined, name);
      assert.equal(res.headers['cache-control'], 'no-store, private', name);
    }
    // Deeper names and other domains are not hosts of any site.
    for (const name of [`a.${host('feature-hero')}`, 'feature-hero.preview.example.test', 'feature-hero.localhost']) {
      const res = await request(sites.port, '/questions', { host: name });
      assert.equal(res.status, 404, name);
      assert.equal(res.text, 'Unknown host\n', name);
    }
    // An unowned readable name's assets are refused as well.
    const asset = await request(sites.port, `/code/${cd.a}/styles/styles.css`, { host: host('nobody-owns-this') });
    assert.equal(asset.status, 404);
  });

  test('Basic auth is required on every branch host, before any branch is looked up', async () => {
    const names = [BASE, host('feature-hero'), host(branchLabel('feature/hero')), host('nobody-owns-this'), host('not--a-label')];
    for (const name of names) {
      for (const [what, headers] of [['none', {}], ['wrong', WRONG]]) {
        for (const pathname of ['/questions', `/code/${cd.a}/styles/styles.css`]) {
          const res = await request(sites.port, pathname, { host: name, headers });
          assert.equal(res.status, 401, `${what} ${name}${pathname}`);
          assert.match(res.headers['www-authenticate'] ?? '', /^Basic /);
          assert.equal(res.headers['x-preview-branch'], undefined);
          assert.doesNotMatch(res.text, /feature|Unknown branch/);
        }
      }
    }
    const local = await request(single.port, '/questions', { host: `feature-hero.localhost:${single.port}`, headers: {} });
    assert.equal(local.status, 401);
  });

  test('one code ID per page: a code update during a page load never mixes assets', async () => {
    const name = host('feature-hero');
    const page = await request(sites.port, '/questions', { host: name });
    assert.equal(page.status, 200);
    const urls = codeUrlsIn(page.text);
    assert.ok(urls.length >= 2, urls.join(', '));
    assert.deepEqual(codeIdsIn(page.text), [cd.a]);
    for (const url of urls) assert.ok(url.startsWith(`/code/${cd.a}/`), url);
    // The component loader resolves every further file relative to its own
    // (pinned) URL, so dynamically loaded component files stay on cd.a too.
    const loader = urls.find((url) => url.endsWith('.js'));
    const loaderText = (await request(sites.port, loader, { host: name })).text;
    assert.match(loaderText, /new URL\('\.\.\/', import\.meta\.url\)/);
    assert.doesNotMatch(loaderText, /["'`]\/code\//);
    const descriptor = await request(sites.port, `/code/${cd.a}/components/components.json`, { host: name });
    assert.equal(descriptor.status, 200);

    // The branch moves on while the first page is still loading its assets.
    assert.equal((await branches.select({ branch: 'feature/hero', codeRelease: cd.a2, sourceRevision: REV(5), requestedBy: 'test' })).state, 'done');
    for (const url of [...urls, `/code/${cd.a}/components/components.json`]) {
      const res = await request(sites.port, url, { host: name });
      assert.equal(res.status, 200, `old page asset ${url} still loads`);
      assert.equal(res.headers['cache-control'], 'no-store, private');
    }
    const css = await request(sites.port, `/code/${cd.a}/styles/styles.css`, { host: name });
    assert.match(css.text, /hero A \*\//);
    assert.doesNotMatch(css.text, /hero A, second/);
    // A new page load uses only the new code.
    const next = await request(sites.port, '/questions', { host: name });
    assert.deepEqual(codeIdsIn(next.text), [cd.a2]);
    assert.equal(next.headers['x-code-release'], cd.a2);
    // Code of another branch is not loadable through this branch's hosts.
    const foreign = await request(sites.port, `/code/${cd.c}/styles/styles.css`, { host: name });
    assert.equal(foreign.status, 404);
  });

  test('branch delete: every host of the branch answers 404; code stays in storage; the readable name is released', async () => {
    const label = branchLabel('feature/hero');
    const asset = `/code/${cd.a2}/styles/styles.css`;
    assert.equal((await request(sites.port, asset, { host: host(label) })).status, 200, 'warm: asset proven before deletion');

    const removed = await branches.remove({ branch: 'feature/hero', requestedBy: 'test' });
    assert.equal(removed.state, 'done', JSON.stringify(removed));
    assert.equal(removed.releasedHost, 'feature-hero');
    assert.equal(removed.codeRelease, cd.a2);
    const ref = await readJson(store, `branches/${label}/ref.json`);
    assert.equal(ref.retired.operation, removed.operationId);
    assert.equal((await readJson(store, 'branch-hosts/feature-hero.json')).state, 'released');
    assert.equal((await store.get(`code-releases/${cd.a2}.json`)).status, 'ok', 'prepared code is retained');

    for (const name of [host('feature-hero'), host(label)]) {
      const res = await request(sites.port, '/questions', { host: name });
      assert.equal(res.status, 404, name);
      assert.match(res.text, /Unknown branch preview/);
    }
    // After the page miss the warm origin dropped the branch's evidence: its code stops too.
    assert.equal((await request(sites.port, asset, { host: host(label) })).status, 404);
    assert.equal((await request(sites.port, asset, { host: host('feature-hero') })).status, 404);
    // A cold origin never learns it.
    const cold = await startSitesOrigin({ channel: 'preview', port: 0, sites: [{ id: 'test', store, previewBaseHost: BASE, authToken: TOKEN }], log() {} });
    try {
      assert.equal((await request(cold.address().port, asset, { host: host(label) })).status, 404);
    } finally {
      await new Promise((resolve) => cold.close(resolve));
    }

    const rows = Object.fromEntries((await branches.list()).map((row) => [row.branch, row]));
    assert.equal(rows['feature/hero'].retired.operation, removed.operationId);
    assert.equal(rows['feature/hero'].host, null);
    assert.equal((await branches.history('feature/hero')).retired.operation, removed.operationId);
    // Deleting again is a no-op; the default branch and unknown branches are refused.
    assert.equal((await branches.remove({ branch: 'feature/hero' })).state, 'noop');
    assert.equal((await branches.remove({ branch: 'main' })).code, 'BRANCH_DEFAULT_PROTECTED');
    assert.equal((await branches.remove({ branch: 'never/existed' })).code, 'BRANCH_NOT_FOUND');
  });

  test('a released name goes to the next branch that updates; a deleted branch is revived by an update', async () => {
    const claimed = await branches.select({ branch: 'feature-hero', codeRelease: cd.b, sourceRevision: REV(2), requestedBy: 'test' });
    assert.equal(claimed.state, 'noop', 'same code: no new selection, but the free name is claimed');
    assert.equal(claimed.host, 'feature-hero');
    const res = await request(sites.port, '/questions', { host: host('feature-hero') });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-preview-branch'], 'feature-hero');
    assert.deepEqual(codeIdsIn(res.text), [cd.b]);

    const revived = await branches.select({ branch: 'feature/hero', codeRelease: cd.a2, sourceRevision: REV(5), requestedBy: 'test' });
    assert.equal(revived.state, 'done', 'same code as before deletion still makes a new selection');
    assert.equal(revived.host, null);
    const page = await request(sites.port, '/questions', { host: host(branchLabel('feature/hero')) });
    assert.equal(page.status, 200);
    assert.deepEqual(codeIdsIn(page.text), [cd.a2]);
    const history = await branches.history('feature/hero');
    assert.equal(history.retired, null);
    assert.deepEqual(history.selections.map((s) => s.codeRelease), [cd.a2, cd.a2, cd.a]);
    assert.deepEqual(history.selections.map((s) => s.generation), [3, 2, 1]);
  });

  test('a selection that loses its CAS to a concurrent deletion conflicts instead of reviving silently', async () => {
    const racing = await createBranchManager({
      store,
      dbPath: path.join(workspace.cwd, '.racing', 'branches.sqlite'),
      defaultBranch: 'main',
      hooks: { beforeCas: async () => assert.equal((await other.remove({ branch: 'Feature/Hero' })).state, 'done') },
    });
    try {
      const result = await racing.select({ branch: 'Feature/Hero', codeRelease: cd.a, sourceRevision: REV(6), requestedBy: 'test' });
      assert.equal(result.state, 'failed', JSON.stringify(result));
      assert.equal(result.code, 'BRANCH_CONFLICT');
      assert.match(result.message, /deleted while this selection was pending/);
    } finally {
      racing.close();
    }
    const res = await request(sites.port, '/questions', { host: host(branchLabel('Feature/Hero')) });
    assert.equal(res.status, 404);
  });

  test('author preview addresses still refuse every branch host form, readable names included', () => {
    for (const name of [host('feature-hero'), host(branchLabel('feature/hero')), host('anything')]) {
      assert.match(authorPreviewHostProblem(name, { ownBase: BASE, bases: [BASE] }), /branch preview host/, name);
    }
    assert.equal(authorPreviewHostProblem(BASE, { ownBase: BASE, bases: [BASE] }), null);
    assert.match(authorPreviewHostProblem('feature-hero.localhost', { ownBase: BASE, bases: [BASE] }), /branch preview host/);
  });
});
