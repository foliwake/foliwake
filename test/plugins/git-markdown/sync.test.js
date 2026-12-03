// The git-markdown connector through the real engine: registry (installed
// package + foliwake.plugins.json), coordinator sync and connection check,
// engine acquisition against the forge emulator (TEST-ONLY seam) for GitHub
// and GitLab. Selection, unchanged resync with minimal requests, a one-page
// update, private repositories, documented failures passed through, and the
// connector's explicit errors (hidden or submodule images) at sync level.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { checkSourceConnection, syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { readLatestAttempts } from '../../../dist/sources/attempts.js';
import { readSelection } from '../../../dist/sources/snapshots.js';
import { NO_PUBLISHED, ROAD, makeSite } from '../../sources/helpers.js';
import { startForge, perHost } from './forge.js';
import { PNG, installed, page, removeDir, tempDir } from './helpers.js';

const TOKEN = 'glpat-SYNCTESTTOKEN-0123456789';
let forge;
let registry;
let road;
const dirs = [];
before(async () => {
  forge = await startForge({ private: { 'acme/private': TOKEN, 'group/private': TOKEN } });
  registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
  assert.deepEqual(registry.problems, []);
  road = await readFile(ROAD);
});
after(async () => {
  await forge?.close();
  await Promise.all(dirs.map(removeDir));
});

const files = (extra = {}) => ({
  'docs/index.md': page('home', 'Home', 'Welcome.\n\n![Road](images/road.jpg)', { path: '/docs' }),
  'docs/guide/intro.md': page('intro', 'Intro', 'Intro v1.', { path: '/docs/intro' }),
  'docs/guide/more.md': page('more', 'More', 'More text.', { path: '/docs/more' }),
  'docs/images/road.jpg': road,
  'docs/notes.txt': 'not a page\n',
  'other.md': page('other', 'Other'),
  ...extra,
});

async function siteFor(settings, { credentials } = {}) {
  const dir = await tempDir('sync');
  dirs.push(dir);
  const site = makeSite({ dir, registry, sources: [{ id: 'docs', plugin: 'git-markdown', owns: ['/docs'], settings, ...(credentials ? { credentials } : {}) }] });
  return { dir, site };
}
const options = (extra = {}) => ({ registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: new HostLedger({ dir: null }), testSeams: { acquisition: forge.seam }, acquisition: { idleMs: 5000 }, ...extra });

for (const [provider, host, project] of [['github', 'github.com', 'acme/site'], ['gitlab', 'gitlab.com', 'group/sub/site']]) {
  describe(`${provider}: sync through the engine acquisition`, () => {
    const settings = { repository: `https://${host}/${project}`, branch: 'main', subfolder: 'docs' };
    before(() => forge.repos.create(project, files()));

    test('selected → unchanged with minimal requests → one-page update changes exactly that page', async () => {
      const { site } = await siteFor(settings);
      const commit = await forge.repos.head(project);
      const m1 = forge.mark();
      const first = await syncSource(site, 'docs', options());
      assert.equal(first.status, 'selected', `${first.code}: ${first.message} ${JSON.stringify(first.diagnostics)}`);
      assert.equal(first.revision, commit);
      assert.equal(first.binding, `https://${host}/${project}#docs`);
      assert.deepEqual(first.items.map((i) => i.document).sort(), ['guide/intro.md', 'guide/more.md', 'index.md']);
      assert.equal(first.acquisition.provider, provider);
      const firstTraffic = forge.since(m1);
      // Every regular blob the include filter selects is stored (3 pages + 1 image); notes.txt and other.md are not.
      assert.equal(first.acquisition.readable, 4);
      assert.equal(first.acquisition.requests, firstTraffic.requests.length, 'the engine counts exactly the requests the forge saw');

      // Repeated sync, no upstream change: no new snapshot, only the branch resolution.
      const m2 = forge.mark();
      const second = await syncSource(site, 'docs', options());
      assert.equal(second.status, 'unchanged', `${second.code}: ${second.message}`);
      assert.equal(second.snapshot, first.snapshot);
      assert.equal(second.acquisition.method, 'cache-commit');
      const idle = forge.since(m2);
      assert.deepEqual(perHost(idle.requests), { [host]: 1 }, 'one ls-refs request, nothing else');
      assert.equal(second.acquisition.downloaded, 0);

      // One page changes upstream: a new snapshot in which only that page differs.
      const changed = await forge.repos.commit(project, { 'docs/guide/intro.md': page('intro', 'Intro', 'Intro v2.', { path: '/docs/intro' }) });
      const m3 = forge.mark();
      const third = await syncSource(site, 'docs', options());
      assert.equal(third.status, 'selected', `${third.code}: ${third.message}`);
      assert.equal(third.revision, changed);
      assert.equal(third.acquisition.downloaded, 1, 'exactly the changed blob is downloaded');
      const before = new Map(first.items.map((i) => [i.document, i.digest]));
      assert.deepEqual(third.items.filter((i) => before.get(i.document) !== i.digest).map((i) => i.document), ['guide/intro.md']);
      assert.deepEqual(third.items.map((i) => [i.native_id, i.page_id]).sort(), first.items.map((i) => [i.native_id, i.page_id]).sort(), 'page ids are kept');
      const update = forge.since(m3);
      assert.ok(update.requests.length <= 6, `few requests for a one-page update: ${JSON.stringify(update.requests.map((r) => `${r.host}${r.path}`))}`);
      assert.ok(update.bytes < firstTraffic.bytes, `fewer bytes than the first sync (${update.bytes} < ${firstTraffic.bytes})`);
      // Record the numbers for the handoff.
      console.log(`# ${provider} traffic: first ${firstTraffic.requests.length} req / ${firstTraffic.bytes} B; unchanged ${idle.requests.length} req / ${idle.bytes} B; one-page update ${update.requests.length} req / ${update.bytes} B (${JSON.stringify(perHost(update.requests))})`);
    });

    test('connection check: one resolution request, nothing acquired', async () => {
      const { dir, site } = await siteFor(settings);
      await mkdir(path.join(dir, 'checks'));
      const m = forge.mark();
      const result = await checkSourceConnection(site, 'docs', { ...options(), scratchDir: path.join(dir, 'checks') });
      assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
      assert.equal(result.revision, await forge.repos.head(project));
      assert.deepEqual(perHost(forge.since(m).requests), { [host]: 1 });
    });
  });
}

describe('private repositories, failures and the connector policy at sync level', () => {
  before(async () => {
    await forge.repos.create('acme/private', files());
    await forge.repos.create('group/private', files());
    await forge.repos.create('acme/hidden', {
      'docs/a.md': page('a', 'A', '![hidden](.assets/x.png)', { path: '/docs/a' }),
      'docs/c.md': page('c', 'C', 'Fine.', { path: '/docs/c' }),
      'docs/.assets/x.png': PNG,
    });
    await forge.repos.create('acme/unused-submodule', {
      'docs/c.md': page('c', 'C', 'Fine.', { path: '/docs/c' }),
      'docs/vendor/lib': { gitlink: '4'.repeat(40) },
    });
    await forge.repos.create('acme/submodule', {
      'docs/b.md': page('b', 'B', '![sub](vendor/lib/x.png)', { path: '/docs/b' }),
      'docs/c.md': page('c', 'C', 'Fine.', { path: '/docs/c' }),
      'docs/vendor/lib': { gitlink: '4'.repeat(40) },
    });
  });

  for (const [host, project] of [['github.com', 'acme/private'], ['gitlab.com', 'group/private']]) {
    test(`${host} private repository: with the token selected, no token in results, attempts or logs; without it SOURCE_UNAUTHORIZED, with a wrong one "not found or not accessible"`, async () => {
      const logs = [];
      const settings = { repository: `https://${host}/${project}`, branch: 'main', subfolder: 'docs' };
      const { site } = await siteFor(settings, { credentials: { token: 'DOCS_GIT_TOKEN' } });
      const r = await syncSource(site, 'docs', options({ env: { DOCS_GIT_TOKEN: TOKEN }, log: (_level, m) => logs.push(m) }));
      assert.equal(r.status, 'selected', `${r.code}: ${r.message}`);
      const attempts = await readLatestAttempts(site.dbPath, site.id);
      const everything = JSON.stringify(r) + JSON.stringify([...attempts.values()]) + logs.join('\n');
      for (const form of [TOKEN, Buffer.from(TOKEN).toString('base64'), Buffer.from(`oauth2:${TOKEN}`).toString('base64'), Buffer.from(`x-access-token:${TOKEN}`).toString('base64')]) assert.ok(!everything.includes(form));
      // Without a token the host asks for credentials (401); with a wrong one it hides the project (404).
      const anonymous = await siteFor(settings);
      const a = await syncSource(anonymous.site, 'docs', options());
      assert.equal(a.code, 'SOURCE_UNAUTHORIZED');
      assert.equal(a.diagnostics.find((x) => x.code === 'SOURCE_UNAUTHORIZED').retryable, false);
      assert.equal(await readSelection(anonymous.site, 'docs'), null);
      const wrong = await siteFor(settings, { credentials: { token: 'DOCS_GIT_TOKEN' } });
      const w = await syncSource(wrong.site, 'docs', options({ env: { DOCS_GIT_TOKEN: 'glpat-not-the-right-token' } }));
      assert.equal(w.code, 'SOURCE_UNAVAILABLE');
      const d = w.diagnostics.find((x) => x.code === 'SOURCE_UNAVAILABLE');
      assert.equal(d.retryable, false);
      assert.match(d.message, /not found or not accessible/);
      assert.equal(await readSelection(wrong.site, 'docs'), null);
    });
  }

  test('a missing branch is SOURCE_UNAVAILABLE, retryable false, with its own text; a missing folder is SOURCE_CONFIG_INVALID', async () => {
    const a = await siteFor({ repository: 'https://github.com/acme/site', branch: 'gone', subfolder: 'docs' });
    const r = await syncSource(a.site, 'docs', options());
    assert.equal(r.code, 'SOURCE_UNAVAILABLE');
    const d = r.diagnostics.find((x) => x.code === 'SOURCE_UNAVAILABLE');
    assert.equal(d.retryable, false);
    assert.match(d.message, /reachable but has no branch "gone"/);
    const b = await siteFor({ repository: 'https://github.com/acme/site', branch: 'main', subfolder: 'nope' });
    const rb = await syncSource(b.site, 'docs', options());
    assert.equal(rb.code, 'SOURCE_CONFIG_INVALID');
    assert.equal(await readSelection(b.site, 'docs'), null);
  });

  test('a redirect (renamed repository) is never followed: SOURCE_UNAVAILABLE naming the binding transfer', async () => {
    forge.faults.push((req, res, info) => {
      if (info.host === 'github.com' && info.path === '/acme/renamed.git/git-upload-pack') {
        res.writeHead(301, { location: 'https://github.com/acme/site.git/git-upload-pack' }).end();
        return true;
      }
      return false;
    });
    const { site } = await siteFor({ repository: 'https://github.com/acme/renamed', branch: 'main', subfolder: 'docs' });
    const m = forge.mark();
    const r = await syncSource(site, 'docs', options());
    assert.equal(r.code, 'SOURCE_UNAVAILABLE');
    assert.match(r.message + JSON.stringify(r.diagnostics), /binding/);
    assert.deepEqual(forge.since(m).requests.map((x) => x.path), ['/acme/renamed.git/git-upload-pack'], 'the redirect target was never requested');
  });

  test('connector policy at sync level: a hidden image (engine page rule) and an image inside a submodule (connector) reject the snapshot with errors naming the page', async () => {
    const a = await siteFor({ repository: 'https://github.com/acme/hidden', branch: 'main', subfolder: 'docs' });
    const ra = await syncSource(a.site, 'docs', options());
    assert.deepEqual([ra.accepted, ra.snapshot, ra.code], [false, null, 'CONTENT_IMAGE_PATH']);
    const hidden = ra.diagnostics.find((d) => d.severity === 'error' && d.code === 'CONTENT_IMAGE_PATH');
    assert.ok(hidden, JSON.stringify(ra.diagnostics));
    assert.equal(hidden.nativeId, 'a');
    assert.match(hidden.message, /hidden file or directory/);
    assert.deepEqual(hidden.origin, { kind: 'file', file: 'docs/a.md', line: 9, column: 1 });
    assert.equal(await readSelection(a.site, 'docs'), null);
    const b = await siteFor({ repository: 'https://github.com/acme/submodule', branch: 'main', subfolder: 'docs' });
    const rb = await syncSource(b.site, 'docs', options());
    assert.deepEqual([rb.accepted, rb.snapshot], [false, null]);
    const sub = rb.diagnostics.find((d) => d.severity === 'error' && d.operation === 'readMedia' && d.code === 'SOURCE_UNSUPPORTED');
    assert.ok(sub, JSON.stringify(rb.diagnostics));
    assert.equal(sub.nativeId, 'b');
    assert.match(sub.message, /inside the Git submodule docs\/vendor\/lib; submodules are not read/);
    assert.deepEqual(sub.origin, { kind: 'file', file: 'docs/b.md', line: 9, column: 1 });
    assert.equal(await readSelection(b.site, 'docs'), null);
  });
  test('Q2: an unused submodule is a warning and the snapshot is selected; a referenced file inside one is an error (above)', async () => {
    const logs = [];
    const { site } = await siteFor({ repository: 'https://github.com/acme/unused-submodule', branch: 'main', subfolder: 'docs' });
    const r = await syncSource(site, 'docs', options({ log: (level, m) => logs.push(`${level} ${m}`) }));
    assert.equal(r.status, 'selected', `${r.code}: ${r.message}`);
    assert.deepEqual(r.items.map((i) => i.document), ['c.md']);
    assert.ok(logs.some((l) => /^warn .*docs\/vendor\/lib is a Git submodule; it is not read/.test(l)), logs.join('\n'));
  });

  test('Q3: username goes only through requestRepository auth: GitLab ls-refs uses Basic <username>:<token>, the REST calls use Bearer <token> (why GitLab deploy tokens cannot work end to end)', async () => {
    const seen = [];
    forge.faults.push((req, _res, info) => {
      if (info.path.includes('group/private') || /projects\/group%2Fprivate/.test(req.url)) seen.push({ host: info.host, path: info.path, authorization: String(req.headers.authorization ?? '') });
      return false;
    });
    const settings = { repository: 'https://gitlab.com/group/private', branch: 'main', subfolder: 'docs', username: 'gitlab+deploy-token-7' };
    const { site } = await siteFor(settings, { credentials: { token: 'DOCS_GIT_TOKEN' } });
    const r = await syncSource(site, 'docs', options({ env: { DOCS_GIT_TOKEN: TOKEN } }));
    assert.equal(r.status, 'selected', `${r.code}: ${r.message}`);
    const lsRefs = seen.filter((x) => x.path.endsWith('/git-upload-pack'));
    const rest = seen.filter((x) => x.path.startsWith('/api/v4/'));
    assert.ok(lsRefs.length >= 1 && rest.length >= 1, JSON.stringify(seen.map((x) => x.path)));
    for (const x of lsRefs) assert.equal(x.authorization, `Basic ${Buffer.from(`gitlab+deploy-token-7:${TOKEN}`).toString('base64')}`);
    for (const x of rest) assert.equal(x.authorization, `Bearer ${TOKEN}`, 'REST never uses the user name: a GitLab deploy token would be refused there by a real GitLab');
    assert.ok(!JSON.stringify(r).includes(TOKEN));
  });
});
